import { PaymentProvider } from '@prisma/client';
import { EnvDepositAccountsReader } from './env-deposit-accounts.reader';

function readerWith(values: Record<string, string>) {
  return new EnvDepositAccountsReader({
    get: (key: string) => values[key],
  } as never);
}

describe('EnvDepositAccountsReader (legacy .env accounts)', () => {
  it('builds Telebirr 1 and 2 exactly like the old deposits service', () => {
    const reader = readerWith({
      TELEBIRR_SETTLEMENT_ACCOUNT: '0952723287',
      TELEBIRR_RECEIVER_PHONE: '0952723287',
      TELEBIRR_RECEIVER_NAME: 'Yonas',
      TELEBIRR_SETTLEMENT_ACCOUNT_2: '0911223344',
      TELEBIRR_RECEIVER_NAME_2: 'Abebe',
      TELEBIRR_RECEIVER_PHONE_LAST4_2: '9999',
    });

    expect(
      reader.getProviderAccounts(PaymentProvider.TELEBIRR).map((account) => ({
        key: account.key,
        accountNumber: account.accountNumber,
        receiverName: account.receiverName,
        receiverPhoneLast4: account.receiverPhoneLast4,
      })),
    ).toEqual([
      {
        key: 'telebirr_1',
        accountNumber: '0952723287',
        receiverName: 'Yonas',
        receiverPhoneLast4: '3287',
      },
      {
        key: 'telebirr_2',
        accountNumber: '0911223344',
        receiverName: 'Abebe',
        receiverPhoneLast4: '9999',
      },
    ]);
  });

  it('falls back to the receiver phone when no Telebirr settlement account is set', () => {
    const [account] = readerWith({
      TELEBIRR_RECEIVER_PHONE: '0952723287',
    }).getProviderAccounts(PaymentProvider.TELEBIRR);
    expect(account.accountNumber).toBe('0952723287');
    expect(account.receiverPhoneLast4).toBe('3287');
  });

  it('resolves the CBE suffix from CBE_ACCOUNT_SUFFIX, then CBE_ACCOUNT_LAST8, then the account', () => {
    expect(
      readerWith({
        CBE_SETTLEMENT_ACCOUNT: '1000111122223',
        CBE_ACCOUNT_SUFFIX: '87654321',
      }).getProviderAccounts(PaymentProvider.CBE)[0].accountSuffix,
    ).toBe('87654321');
    expect(
      readerWith({
        CBE_SETTLEMENT_ACCOUNT: '1000111122223',
        CBE_ACCOUNT_LAST8: '11112222',
      }).getProviderAccounts(PaymentProvider.CBE)[0].accountSuffix,
    ).toBe('11112222');
    expect(
      readerWith({
        CBE_SETTLEMENT_ACCOUNT: '1000111122223',
      }).getProviderAccounts(PaymentProvider.CBE)[0].accountSuffix,
    ).toBe('11122223');
  });

  it('returns no bank account when the settlement account is empty', () => {
    expect(readerWith({}).getProviderAccounts(PaymentProvider.AWASH)).toEqual(
      [],
    );
  });

  it('report catalog keeps the legacy keys and labels (Telebirr and CBE only)', async () => {
    const accounts = await readerWith({
      TELEBIRR_SETTLEMENT_ACCOUNT: '0952723287',
      TELEBIRR_SETTLEMENT_ACCOUNT_2: '0911223344',
      TELEBIRR_RECEIVER_NAME_2: 'Abebe',
      CBE_SETTLEMENT_ACCOUNT: '1000111122223',
      AWASH_SETTLEMENT_ACCOUNT: '01320000000',
    }).getReportAccounts();

    expect(accounts.map((account) => [account.key, account.label])).toEqual([
      ['telebirr_1', 'Telebirr 1'],
      ['telebirr_2', 'Abebe'],
      ['cbe', 'CBE'],
    ]);
  });
});
