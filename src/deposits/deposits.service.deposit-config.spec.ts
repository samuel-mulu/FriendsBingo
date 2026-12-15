import type { ConfigService } from '@nestjs/config';
import { PaymentProvider } from '@prisma/client';
import type { DepositAccountsReader } from '../deposit-accounts/deposit-accounts.types';
import { EnvDepositAccountsReader } from '../deposit-accounts/env-deposit-accounts.reader';
import { DepositsService } from './deposits.service';

const ENV: Record<string, string> = {
  TELEBIRR_SETTLEMENT_ACCOUNT: '0952723287',
  TELEBIRR_RECEIVER_PHONE: '0952723287',
  TELEBIRR_RECEIVER_NAME: 'Yonas',
  TELEBIRR_SETTLEMENT_ACCOUNT_2: '0961355799',
  TELEBIRR_RECEIVER_NAME_2: 'Abebe',
  CBE_SETTLEMENT_ACCOUNT: '1000123456789',
  CBE_RECEIVER_NAME: 'Friends CBE',
  BOA_SETTLEMENT_ACCOUNT: '123456789',
  BOA_RECEIVER_NAME: 'Friends BOA',
};

function createService(
  env: Record<string, string>,
  reader?: DepositAccountsReader,
) {
  const configService = {
    get: (key: string) => env[key],
  } as unknown as ConfigService;
  const depositApprovalConfigService = {
    getPlayerProviderConfigs: jest.fn(async () => []),
  };
  return new DepositsService(
    {} as never,
    {} as never,
    {} as never,
    depositApprovalConfigService as never,
    {} as never,
    {} as never,
    configService,
    {} as never,
    {} as never,
    undefined,
    undefined,
    reader,
  );
}

describe('DepositsService.getDepositConfig receiving accounts', () => {
  it('returns the same response from database accounts as from the same .env values', async () => {
    const fromEnv = await createService(ENV).getDepositConfig();

    // Database rows carrying the env values (what the one-time import creates),
    // while .env itself no longer holds any account.
    const envReader = new EnvDepositAccountsReader({
      get: (key: string) => ENV[key],
    } as never);
    const databaseReader: DepositAccountsReader = {
      getDisplayAccounts: async (provider) =>
        envReader
          .getProviderAccounts(provider)
          .map((account) => ({ ...account, source: 'database' as const })),
      getAcceptedAccounts: async () => [],
      getReportAccounts: async () => [],
    };
    const fromDatabase = await createService(
      {},
      databaseReader,
    ).getDepositConfig();

    expect(fromDatabase).toEqual(fromEnv);
    expect(fromDatabase.telebirr.accounts).toEqual([
      {
        settlementAccount: '0952723287',
        receiverName: 'Yonas',
        receiverPhoneLast4: '3287',
      },
      {
        settlementAccount: '0961355799',
        receiverName: 'Abebe',
        receiverPhoneLast4: '5799',
      },
    ]);
    const cbe = fromDatabase.providers.find(
      (provider) => provider.key === PaymentProvider.CBE,
    );
    expect(cbe).toMatchObject({
      settlementAccount: '1000123456789',
      receiverName: 'Friends CBE',
    });
  });

  it('shows accounts in the admin sort order and survives a provider with no active account', async () => {
    const reader: DepositAccountsReader = {
      getDisplayAccounts: async (provider) =>
        provider === PaymentProvider.TELEBIRR
          ? ['0922000002', '0911000001'].map((accountNumber) => ({
              id: accountNumber,
              key: accountNumber,
              provider,
              label: null,
              accountNumber,
              receiverName: `Owner ${accountNumber.slice(-1)}`,
              receiverPhoneLast4: accountNumber.slice(-4),
              accountSuffix: null,
              isActive: true,
              deactivatedAt: null,
              createdAt: null,
              source: 'database' as const,
            }))
          : [],
      getAcceptedAccounts: async () => [],
      getReportAccounts: async () => [],
    };

    const config = await createService({}, reader).getDepositConfig();

    expect(
      config.telebirr.accounts.map((account) => account.settlementAccount),
    ).toEqual(['0922000002', '0911000001']);
    expect(config.telebirr.receiverPhoneLast4).toBe('0002');
    expect(
      config.providers.find((provider) => provider.key === PaymentProvider.CBE)
        ?.settlementAccount,
    ).toBe('');

    const empty = await createService(
      {},
      {
        getDisplayAccounts: async () => [],
        getAcceptedAccounts: async () => [],
        getReportAccounts: async () => [],
      },
    ).getDepositConfig();
    expect(empty.telebirr).toMatchObject({
      accounts: [],
      receiverPhoneLast4: '',
      receiverName: '',
    });
  });
});
