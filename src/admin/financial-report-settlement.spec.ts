import { DepositStatus, PaymentProvider, Prisma } from '@prisma/client';
import type {
  DepositAccountsReader,
  ResolvedDepositAccount,
} from '../deposit-accounts/deposit-accounts.types';
import { AdminReportsService } from './admin-reports.service';

type Internals = {
  findApprovedDepositsWithSettlement(
    dateRange: Prisma.DateTimeFilter,
    accounts: unknown[],
  ): Promise<Array<{ settlementKey: string | null }>>;
  getSettlementAccountCatalog(): Promise<
    Array<{ key: string; label: string; account: string }>
  >;
};

function account(
  overrides: Partial<ResolvedDepositAccount> &
    Pick<ResolvedDepositAccount, 'key' | 'provider' | 'accountNumber'>,
): ResolvedDepositAccount {
  return {
    id: overrides.key,
    label: null,
    receiverName: 'Receiver',
    receiverPhoneLast4: '',
    accountSuffix: null,
    isActive: true,
    deactivatedAt: null,
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    source: 'database',
    ...overrides,
  };
}

function deposit(
  provider: PaymentProvider,
  verifiedAt: string,
  matchedSettlementAccount?: string,
) {
  return {
    amount: new Prisma.Decimal('10'),
    verifiedAt: new Date(verifiedAt),
    provider,
    status: DepositStatus.APPROVED,
    verifiedData: matchedSettlementAccount ? { matchedSettlementAccount } : {},
  };
}

function createService(
  accounts: ResolvedDepositAccount[],
  deposits: ReturnType<typeof deposit>[],
) {
  const reader: DepositAccountsReader = {
    getDisplayAccounts: async () => [],
    getAcceptedAccounts: async () => [],
    getReportAccounts: async () => accounts,
  };
  const prisma = {
    deposit: { findMany: jest.fn(async () => deposits) },
  };
  const service = new AdminReportsService(
    prisma as never,
    {} as never,
    { get: jest.fn() } as never,
    reader,
  );
  return service as unknown as Internals;
}

describe('financial report settlement attribution', () => {
  it('attributes deposits to a retired account and to its replacement', async () => {
    const oldCbe = account({
      key: 'old-cbe',
      provider: PaymentProvider.CBE,
      accountNumber: '1000111122223',
      isActive: false,
      deactivatedAt: new Date('2026-12-10T00:00:00.000Z'),
    });
    const newCbe = account({
      key: 'new-cbe',
      provider: PaymentProvider.CBE,
      accountNumber: '1000444455556',
      createdAt: new Date('2026-12-10T00:00:00.000Z'),
    });
    const service = createService(
      [oldCbe, newCbe],
      [
        // Legacy rows without matchedSettlementAccount, before / after the swap.
        deposit(PaymentProvider.CBE, '2026-12-01T00:00:00.000Z'),
        deposit(PaymentProvider.CBE, '2026-12-12T00:00:00.000Z'),
        // During the 24 h grace Verify.ET records which account matched.
        deposit(
          PaymentProvider.CBE,
          '2026-12-10T05:00:00.000Z',
          '1000111122223',
        ),
      ],
    );

    const catalog = await service.getSettlementAccountCatalog();
    const rows = await service.findApprovedDepositsWithSettlement({}, catalog);

    expect(catalog.map((entry) => entry.key)).toEqual(['old-cbe', 'new-cbe']);
    expect(rows.map((row) => row.settlementKey)).toEqual([
      'old-cbe',
      'new-cbe',
      'old-cbe',
    ]);
  });

  it('matches Telebirr by recorded account and leaves ambiguous legacy rows unattributed', async () => {
    const service = createService(
      [
        account({
          key: 'tb-1',
          provider: PaymentProvider.TELEBIRR,
          accountNumber: '0952723287',
        }),
        account({
          key: 'tb-2',
          provider: PaymentProvider.TELEBIRR,
          accountNumber: '0961355799',
          isActive: false,
          deactivatedAt: new Date('2026-12-01T00:00:00.000Z'),
        }),
      ],
      [
        deposit(
          PaymentProvider.TELEBIRR,
          '2026-11-01T00:00:00.000Z',
          '0961355799',
        ),
        deposit(PaymentProvider.TELEBIRR, '2026-11-02T00:00:00.000Z'),
      ],
    );

    const catalog = await service.getSettlementAccountCatalog();
    const rows = await service.findApprovedDepositsWithSettlement({}, catalog);

    expect(rows.map((row) => row.settlementKey)).toEqual(['tb-2', null]);
  });

  it('labels accounts by label, then receiver name, then provider', async () => {
    const service = createService(
      [
        account({
          key: 'a',
          provider: PaymentProvider.TELEBIRR,
          accountNumber: '0911000001',
          label: 'Main Telebirr',
        }),
        account({
          key: 'b',
          provider: PaymentProvider.AWASH,
          accountNumber: '01320000001',
          receiverName: ' ',
        }),
      ],
      [],
    );

    const catalog = await service.getSettlementAccountCatalog();
    expect(catalog.map((entry) => entry.label)).toEqual([
      'Main Telebirr',
      'AWASH',
    ]);
  });
});
