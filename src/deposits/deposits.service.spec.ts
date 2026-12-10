import { ConflictException } from '@nestjs/common';
import {
  DepositApprovalMode,
  DepositStatus,
  PaymentProvider,
  Prisma,
} from '@prisma/client';
import { DepositsService } from './deposits.service';

describe('DepositsService Idempotent Processing', () => {
  let service: DepositsService;
  let prismaMock: any;
  let walletServiceMock: any;
  let verifyEtServiceMock: any;
  let depositApprovalConfigServiceMock: any;
  let telebirrReceiptFetchServiceMock: any;
  let configServiceMock: any;
  let realtimeServiceMock: any;
  let auditLogServiceMock: any;

  beforeEach(() => {
    prismaMock = {
      deposit: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
      },
      depositVerificationAttempt: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    walletServiceMock = {
      creditWallet: jest.fn(),
    };
    verifyEtServiceMock = {
      verifyDeposit: jest.fn(),
    };
    depositApprovalConfigServiceMock = {
      getMode: jest.fn().mockResolvedValue(DepositApprovalMode.AUTOMATIC),
      getPlayerProviderConfigs: jest.fn().mockResolvedValue([]),
      recordLookupFailure: jest.fn().mockResolvedValue({ tripped: false }),
    };
    telebirrReceiptFetchServiceMock = {
      fetchClientReceipt: jest.fn().mockResolvedValue(null),
    };
    configServiceMock = {
      get: jest.fn().mockReturnValue('dummy'),
    };
    realtimeServiceMock = {
      emitToUser: jest.fn(),
      emitToAdmin: jest.fn(),
    };
    auditLogServiceMock = {
      create: jest.fn().mockResolvedValue(undefined),
    };

    service = new DepositsService(
      prismaMock,
      walletServiceMock,
      verifyEtServiceMock,
      depositApprovalConfigServiceMock,
      {} as any,
      telebirrReceiptFetchServiceMock,
      configServiceMock,
      realtimeServiceMock,
      auditLogServiceMock,
    );
  });

  it('returns existing approved deposit on duplicate submission by the same user without throwing', async () => {
    const existingDeposit = {
      id: 'dep-123',
      userId: 'user-1',
      provider: PaymentProvider.TELEBIRR,
      amount: new Prisma.Decimal(50),
      transactionRef: 'REF1234567890',
      status: DepositStatus.APPROVED,
      receiptUrl: null,
      walletTransactionId: 'wt-1',
      verifiedData: {},
      rejectionReason: null,
      verifyEtRequestId: null,
      verifyEtRawResponse: null,
      verifiedAmount: new Prisma.Decimal(50),
      verifiedReceiverName: 'BINGO',
      createdAt: new Date(),
      verifiedAt: new Date(),
      updatedAt: new Date(),
      user: {
        id: 'user-1',
        fullName: 'Player One',
        phoneNumber: '+251911223344',
      },
    };

    prismaMock.$queryRaw.mockResolvedValue([{ id: existingDeposit.id }]);
    prismaMock.deposit.findUnique.mockResolvedValue(existingDeposit);

    const result = await service.createDeposit('user-1', {
      provider: PaymentProvider.TELEBIRR,
      amount: '50.00',
      transactionRef: 'REF1234567890',
    });

    expect(result).toBeDefined();
    if ('id' in result) {
      expect(result.id).toBe('dep-123');
      expect(result.status).toBe(DepositStatus.APPROVED);
    } else {
      throw new Error('Expected completed deposit result');
    }
    expect(verifyEtServiceMock.verifyDeposit).not.toHaveBeenCalled();
  });

  it('throws ConflictException when a different user tries to claim an already used reference', async () => {
    const existingDeposit = {
      id: 'dep-123',
      userId: 'different-user',
      provider: PaymentProvider.TELEBIRR,
      amount: new Prisma.Decimal(50),
      transactionRef: 'REF1234567890',
      status: DepositStatus.APPROVED,
      user: { id: 'different-user', fullName: 'Other', phoneNumber: '123' },
    };

    prismaMock.$queryRaw.mockResolvedValue([{ id: existingDeposit.id }]);
    prismaMock.deposit.findUnique.mockResolvedValue(existingDeposit);

    await expect(
      service.createDeposit('user-1', {
        provider: PaymentProvider.TELEBIRR,
        amount: '50.00',
        transactionRef: 'REF1234567890',
      }),
    ).rejects.toThrow(ConflictException);
  });
});

describe('DepositsService cross-provider transaction reference uniqueness', () => {
  let service: DepositsService;
  let prismaMock: any;
  let depositApprovalConfigServiceMock: any;
  let pinServiceMock: any;

  const deposit = (overrides: Record<string, unknown> = {}) => ({
    id: 'dep-telebirr',
    userId: 'user-1',
    provider: PaymentProvider.TELEBIRR,
    amount: new Prisma.Decimal(50),
    transactionRef: 'DFE8V9NO7E',
    status: DepositStatus.APPROVED,
    receiptUrl: null,
    walletTransactionId: null,
    verifiedData: {},
    rejectionReason: null,
    verifyEtRequestId: null,
    verifyEtRawResponse: null,
    verifiedAmount: null,
    verifiedReceiverName: null,
    createdAt: new Date(),
    verifiedAt: null,
    updatedAt: new Date(),
    user: { id: 'user-1', fullName: 'Player', phoneNumber: '+251911000000' },
    ...overrides,
  });

  beforeEach(() => {
    prismaMock = {
      deposit: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        create: jest.fn(),
        updateMany: jest.fn(),
      },
      depositVerificationAttempt: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (cb: (tx: any) => unknown) => cb(prismaMock)),
    };
    depositApprovalConfigServiceMock = {
      getMode: jest.fn().mockResolvedValue(DepositApprovalMode.MANUAL),
      recordLookupFailure: jest.fn(),
    };
    pinServiceMock = {
      assertValidApprovalPin: jest.fn().mockResolvedValue(undefined),
    };

    service = new DepositsService(
      prismaMock,
      { creditWallet: jest.fn() } as any,
      { verifyDeposit: jest.fn() } as any,
      depositApprovalConfigServiceMock,
      pinServiceMock,
      { fetchClientReceipt: jest.fn().mockResolvedValue(null) } as any,
      { get: jest.fn().mockReturnValue(undefined) } as any,
      { emitToUser: jest.fn(), emitToAdmin: jest.fn() } as any,
      { create: jest.fn() } as any,
    );
  });

  /** Existing PENDING/APPROVED deposit found by the UPPER(transactionRef) lookup. */
  const mockExisting = (row: ReturnType<typeof deposit>) => {
    prismaMock.$queryRaw.mockResolvedValue([{ id: row.id }]);
    prismaMock.deposit.findUnique.mockResolvedValue(row);
  };

  it('rejects a CBE manual ref in small letters already approved under Telebirr', async () => {
    mockExisting(deposit());

    await expect(
      service.createDeposit('user-2', {
        provider: PaymentProvider.CBE,
        amount: '50.00',
        transactionRef: 'dfe8v9no7e',
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'ALREADY_USED' }),
    });

    const [sqlParts, ...values] = prismaMock.$queryRaw.mock.calls[0];
    expect(sqlParts.join('?')).toContain('UPPER("transactionRef")');
    expect(sqlParts.join('?')).not.toContain('provider');
    expect(values).toContain('DFE8V9NO7E');
    expect(prismaMock.deposit.create).not.toHaveBeenCalled();
  });

  it('returns UNDER_REVIEW when the ref is pending under another provider', async () => {
    mockExisting(deposit({ userId: 'user-9', status: DepositStatus.PENDING }));

    await expect(
      service.createDeposit('user-2', {
        provider: PaymentProvider.CBE,
        amount: '50.00',
        transactionRef: 'dfe8v9no7e',
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'UNDER_REVIEW' }),
    });
  });

  it('does not treat the same user re-sending under a different provider as an idempotent retry', async () => {
    mockExisting(deposit());

    await expect(
      service.createDeposit('user-1', {
        provider: PaymentProvider.CBE,
        amount: '50.00',
        transactionRef: 'DFE8V9NO7E',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('blocks a manual submit while another provider has an in-flight automatic attempt', async () => {
    prismaMock.depositVerificationAttempt.findFirst.mockResolvedValue({
      id: 'att-1',
      userId: 'user-1',
      provider: PaymentProvider.TELEBIRR,
      transactionRef: 'DFE8V9NO7E',
      status: 'AWAITING_PROVIDER',
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(
      service.createDeposit('user-1', {
        provider: PaymentProvider.CBE,
        amount: '50.00',
        transactionRef: 'dfe8v9no7e',
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'UNDER_REVIEW' }),
    });
    expect(prismaMock.deposit.create).not.toHaveBeenCalled();
  });

  it('stores CBE manual refs uppercase and keeps the typed value', async () => {
    prismaMock.deposit.create.mockImplementation(async ({ data }: any) =>
      deposit({
        ...data,
        id: 'dep-cbe',
        userId: 'user-2',
        status: DepositStatus.PENDING,
      }),
    );

    await service.createDeposit('user-2', {
      provider: PaymentProvider.CBE,
      amount: '50.00',
      transactionRef: 'fHCxyU3pPQIUBir8hu',
    });

    const data = prismaMock.deposit.create.mock.calls[0][0].data;
    expect(data.transactionRef).toBe('FHCXYU3PPQIUBIR8HU');
    expect(data.verifiedData.originalTransactionRef).toBe('fHCxyU3pPQIUBir8hu');
  });

  it('check-ref reports ALREADY_USED across providers', async () => {
    mockExisting(deposit());

    const result = await service.checkDepositReference('user-2', {
      provider: PaymentProvider.CBE,
      transactionRef: 'dfe8v9no7e',
    });

    expect(result.code).toBe('ALREADY_USED');
  });

  it('admin approve is blocked when the ref is already approved under another provider', async () => {
    // Legacy row in small letters is left untouched but still matched.
    prismaMock.deposit.findUnique
      .mockResolvedValueOnce(
        deposit({
          id: 'dep-cbe',
          provider: PaymentProvider.CBE,
          transactionRef: 'dfe8v9no7e',
          status: DepositStatus.PENDING,
        }),
      )
      .mockResolvedValueOnce(deposit());
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'dep-telebirr' }]);

    await expect(
      service.approveDeposit('dep-cbe', { approvalPin: '123456' }, 'admin-1'),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'ALREADY_USED',
        message: expect.stringContaining('TELEBIRR'),
      }),
    });
    expect(prismaMock.deposit.updateMany).not.toHaveBeenCalled();
  });
});
