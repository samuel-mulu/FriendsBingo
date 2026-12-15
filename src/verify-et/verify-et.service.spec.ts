import { ConfigService } from '@nestjs/config';
import { PaymentProvider } from '@prisma/client';
import type {
  DepositAccountsReader,
  ResolvedDepositAccount,
} from '../deposit-accounts/deposit-accounts.types';
import { VerifyEtClient, VerifyEtClientResult } from './verify-et.client';
import { VerifyEtService } from './verify-et.service';

describe('VerifyEtService', () => {
  function createService(clientResultFactory: (
    body: Record<string, string>,
  ) => Promise<VerifyEtClientResult>) {
    const configService = {
      get: (key: string) => {
        const values: Record<string, string> = {
          TELEBIRR_SETTLEMENT_ACCOUNT: '0952723287',
          TELEBIRR_SETTLEMENT_ACCOUNT_2: '0961355799',
          CBE_SETTLEMENT_ACCOUNT: '1000123456789',
          CBE_ACCOUNT_SUFFIX: '12345678',
        };
        return values[key];
      },
    } as unknown as ConfigService;

    const verifyEtClient = {
      submitAndPoll: jest.fn(
        async (body: Record<string, string>) => clientResultFactory(body),
      ),
    } as unknown as VerifyEtClient;

    return {
      service: new VerifyEtService(configService, verifyEtClient),
      verifyEtClient,
    };
  }

  it('stops dual settlement when first candidate returns verified:false', async () => {
    const calls: string[] = [];
    const { service, verifyEtClient } = createService(async (body) => {
      calls.push(body.settlementAccount);
      return {
        verified: false,
        unavailable: false,
        processingStatus: 'completed',
        requestId: 'req-a',
        rawResponse: {},
        record: {
          verified: false,
          status: 'failed',
          settlementAccountMatch: { matched: false },
        },
      };
    });

    const result = await service.verifyDeposit({
      provider: PaymentProvider.TELEBIRR,
      reference: 'REFDUAL1',
      amount: '10',
      correlationId: 'corr-dual',
    });

    expect(calls).toEqual(['0952723287']);
    expect((verifyEtClient.submitAndPoll as jest.Mock).mock.calls).toHaveLength(
      1,
    );
    expect(result).toMatchObject({
      verified: false,
      errorCode: 'INVALID_TRANSACTION',
    });
  });

  it('tries second settlement account when verified and unmatched', async () => {
    const calls: string[] = [];
    const { service } = createService(async (body) => {
      calls.push(body.settlementAccount);
      if (body.settlementAccount === '0952723287') {
        return {
          verified: true,
          unavailable: false,
          processingStatus: 'completed',
          requestId: 'req-1',
          rawResponse: {},
          record: {
            verified: true,
            status: 'success',
            amount: '10',
            currency: 'ETB',
            settlementAccountMatch: { matched: false },
          },
        };
      }

      return {
        verified: true,
        unavailable: false,
        processingStatus: 'completed',
        requestId: 'req-2',
        rawResponse: {},
        record: {
          verified: true,
          status: 'success',
          amount: '10',
          currency: 'ETB',
          settlementAccountMatch: { matched: true },
        },
      };
    });

    const result = await service.verifyDeposit({
      provider: PaymentProvider.TELEBIRR,
      reference: 'REFDUAL2',
      amount: '10',
    });

    expect(calls).toEqual(['0952723287', '0961355799']);
    expect(result).toMatchObject({
      verified: true,
      settlementMatched: true,
      matchedSettlementAccount: '0961355799',
    });
  });

  it('maps pending poll exhaustion to VERIFICATION_PENDING', async () => {
    const { service } = createService(async () => ({
      verified: false,
      unavailable: true,
      processingStatus: 'pending',
      requestId: 'req-pending',
      rawResponse: {},
      pollCount: 10,
      pollElapsedMs: 15000,
    }));

    const result = await service.verifyDeposit({
      provider: PaymentProvider.CBE,
      reference: 'FTPENDING1',
      amount: '50',
    });

    expect(result).toMatchObject({
      verified: false,
      errorCode: 'VERIFICATION_PENDING',
      processingStatus: 'pending',
    });
  });

  it('maps network unavailable to VERIFICATION_UNAVAILABLE', async () => {
    const { service } = createService(async () => ({
      verified: false,
      unavailable: true,
      processingStatus: 'error',
      rawResponse: { error: 'submit_failed' },
    }));

    const result = await service.verifyDeposit({
      provider: PaymentProvider.CBE,
      reference: 'FTERR1',
      amount: '50',
    });

    expect(result.errorCode).toBe('VERIFICATION_UNAVAILABLE');
  });

  it('returns SETTLEMENT_MISMATCH for permanent unmatched settlement', async () => {
    const { service } = createService(async () => ({
      verified: true,
      unavailable: false,
      processingStatus: 'completed',
      requestId: 'req-mismatch',
      rawResponse: {},
      record: {
        verified: true,
        status: 'success',
        amount: '50',
        currency: 'ETB',
        settlementAccountMatch: { matched: false },
      },
    }));

    // Use CBE (single settlement) so unmatched is final.
    const result = await service.verifyDeposit({
      provider: PaymentProvider.CBE,
      reference: 'FTMISMATCH1',
      amount: '50',
    });

    expect(result).toMatchObject({
      verified: true,
      settlementMatched: false,
      errorCode: 'SETTLEMENT_MISMATCH',
    });
  });

  describe('database-backed accounts', () => {
    const matched = (requestId: string): VerifyEtClientResult => ({
      verified: true,
      unavailable: false,
      processingStatus: 'completed',
      requestId,
      rawResponse: {},
      record: {
        verified: true,
        status: 'success',
        amount: '10',
        currency: 'ETB',
        settlementAccountMatch: { matched: true },
      },
    });
    const unmatched = (requestId: string): VerifyEtClientResult => ({
      ...matched(requestId),
      record: {
        ...matched(requestId).record!,
        settlementAccountMatch: { matched: false },
      },
    });

    function account(
      provider: PaymentProvider,
      accountNumber: string,
      accountSuffix: string | null,
    ): ResolvedDepositAccount {
      return {
        id: accountNumber,
        key: accountNumber,
        provider,
        label: null,
        accountNumber,
        receiverName: 'Receiver',
        receiverPhoneLast4: '',
        accountSuffix,
        isActive: true,
        deactivatedAt: null,
        createdAt: null,
        source: 'database',
      };
    }

    function createWithAccounts(
      accounts: ResolvedDepositAccount[],
      clientResultFactory: (
        body: Record<string, string>,
      ) => Promise<VerifyEtClientResult>,
    ) {
      const verifyEtClient = {
        submitAndPoll: jest.fn(async (body: Record<string, string>) =>
          clientResultFactory(body),
        ),
      } as unknown as VerifyEtClient;
      const reader: DepositAccountsReader = {
        getDisplayAccounts: jest.fn(async () => accounts.slice(0, 1)),
        getAcceptedAccounts: jest.fn(async () => accounts),
        getReportAccounts: jest.fn(async () => accounts),
      };
      return {
        service: new VerifyEtService(
          { get: () => undefined } as unknown as ConfigService,
          verifyEtClient,
          reader,
        ),
        verifyEtClient,
      };
    }

    it('tries the retiring CBE account, each with its own suffix', async () => {
      const bodies: Record<string, string>[] = [];
      const { service } = createWithAccounts(
        [
          account(PaymentProvider.CBE, '1000444455556', '44455556'),
          account(PaymentProvider.CBE, '1000111122223', '11122223'),
        ],
        async (body) => {
          bodies.push(body);
          return body.settlementAccount === '1000111122223'
            ? matched('req-old')
            : unmatched('req-new');
        },
      );

      const result = await service.verifyDeposit({
        provider: PaymentProvider.CBE,
        reference: 'FT123',
        amount: '10',
      });

      expect(bodies).toEqual([
        {
          bank: 'cbe',
          referenceNumber: 'FT123',
          settlementAccount: '1000444455556',
          accountSuffix: '44455556',
          suffix: '44455556',
        },
        {
          bank: 'cbe',
          referenceNumber: 'FT123',
          settlementAccount: '1000111122223',
          accountSuffix: '11122223',
          suffix: '11122223',
        },
      ]);
      expect(result).toMatchObject({
        verified: true,
        settlementMatched: true,
        matchedSettlementAccount: '1000111122223',
      });
    });

    it('keeps the single bank account request unchanged', async () => {
      const { service, verifyEtClient } = createWithAccounts(
        [account(PaymentProvider.BOA, '123456789', '56789')],
        async () => matched('req-boa'),
      );

      const result = await service.verifyDeposit({
        provider: PaymentProvider.BOA,
        reference: 'BOA1',
        amount: '10',
      });

      expect(
        (verifyEtClient.submitAndPoll as jest.Mock).mock.calls[0][0],
      ).toEqual({
        bank: 'boa',
        referenceNumber: 'BOA1',
        settlementAccount: '123456789',
        accountSuffix: '56789',
      });
      expect(result).toMatchObject({ verified: true, settlementMatched: true });
    });

    it('fails clearly when a provider has no accepted account', async () => {
      const { service, verifyEtClient } = createWithAccounts([], async () =>
        matched('unused'),
      );

      await expect(
        service.verifyDeposit({
          provider: PaymentProvider.AWASH,
          reference: 'AW1',
          amount: '10',
        }),
      ).rejects.toThrow('AWASH_SETTLEMENT_ACCOUNT is not configured');
      expect(
        (verifyEtClient.submitAndPoll as jest.Mock).mock.calls,
      ).toHaveLength(0);
    });

    it('fails clearly when a CBE account has no resolvable suffix', async () => {
      const { service } = createWithAccounts(
        [account(PaymentProvider.CBE, '1234567', null)],
        async () => matched('unused'),
      );

      await expect(
        service.verifyDeposit({
          provider: PaymentProvider.CBE,
          reference: 'FT1',
          amount: '10',
        }),
      ).rejects.toThrow('CBE_ACCOUNT_SUFFIX must be configured as 8 digits');
    });
  });
});
