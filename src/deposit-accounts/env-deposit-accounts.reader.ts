import type { ConfigService } from '@nestjs/config';
import { PaymentProvider } from '@prisma/client';
import { digitsOnly, resolveAccountSuffix } from './deposit-account.util';
import type {
  DepositAccountsReader,
  ResolvedDepositAccount,
} from './deposit-accounts.types';

/**
 * Receiving accounts from .env, built exactly as before accounts moved to the
 * database. Used for providers with no database rows, and as the default
 * reader where the database-backed service is not injected (unit tests).
 */
export class EnvDepositAccountsReader implements DepositAccountsReader {
  constructor(private readonly configService: Pick<ConfigService, 'get'>) {}

  getDisplayAccounts(
    provider: PaymentProvider,
  ): Promise<ResolvedDepositAccount[]> {
    return Promise.resolve(this.getProviderAccounts(provider));
  }

  getAcceptedAccounts(
    provider: PaymentProvider,
  ): Promise<ResolvedDepositAccount[]> {
    return Promise.resolve(this.getProviderAccounts(provider));
  }

  /** Same catalog the financial report used: Telebirr 1/2 and CBE only. */
  getReportAccounts(): Promise<ResolvedDepositAccount[]> {
    const telebirr = this.getProviderAccounts(PaymentProvider.TELEBIRR).map(
      (account, index) => ({
        ...account,
        label: account.receiverName.trim() || `Telebirr ${index + 1}`,
      }),
    );
    const cbe = this.getProviderAccounts(PaymentProvider.CBE).map(
      (account) => ({
        ...account,
        label: account.receiverName.trim() || 'CBE',
      }),
    );
    return Promise.resolve(
      [...telebirr, ...cbe].filter((account) => account.accountNumber),
    );
  }

  getProviderAccounts(provider: PaymentProvider): ResolvedDepositAccount[] {
    switch (provider) {
      case PaymentProvider.TELEBIRR:
        return this.getTelebirrAccounts();
      case PaymentProvider.CBE:
        return this.bankAccount(provider, 'cbe', 'CBE', [
          'CBE_ACCOUNT_SUFFIX',
          'CBE_ACCOUNT_LAST8',
        ]);
      case PaymentProvider.AWASH:
        return this.bankAccount(provider, 'awash', 'AWASH', []);
      case PaymentProvider.BOA:
        return this.bankAccount(provider, 'boa', 'BOA', ['BOA_ACCOUNT_SUFFIX']);
      default:
        return [];
    }
  }

  private getTelebirrAccounts(): ResolvedDepositAccount[] {
    const primaryPhone = this.get('TELEBIRR_RECEIVER_PHONE') ?? '';
    const primary = this.account({
      key: 'telebirr_1',
      provider: PaymentProvider.TELEBIRR,
      accountNumber: (
        this.get('TELEBIRR_SETTLEMENT_ACCOUNT') ?? primaryPhone
      ).trim(),
      receiverName: this.get('TELEBIRR_RECEIVER_NAME') ?? '',
      receiverPhoneLast4:
        this.get('TELEBIRR_RECEIVER_PHONE_LAST4') ??
        digitsOnly(primaryPhone).slice(-4),
      accountSuffix: null,
    });

    const secondarySettlement = this.get(
      'TELEBIRR_SETTLEMENT_ACCOUNT_2',
    )?.trim();
    if (!secondarySettlement) {
      return [primary];
    }

    const secondaryPhone =
      this.get('TELEBIRR_RECEIVER_PHONE_2') ?? secondarySettlement;
    const secondary = this.account({
      key: 'telebirr_2',
      provider: PaymentProvider.TELEBIRR,
      accountNumber: secondarySettlement,
      receiverName: this.get('TELEBIRR_RECEIVER_NAME_2') ?? '',
      receiverPhoneLast4:
        this.get('TELEBIRR_RECEIVER_PHONE_LAST4_2') ??
        digitsOnly(secondaryPhone).slice(-4),
      accountSuffix: null,
    });

    return [primary, secondary];
  }

  private bankAccount(
    provider: PaymentProvider,
    key: string,
    envPrefix: string,
    suffixKeys: string[],
  ): ResolvedDepositAccount[] {
    const accountNumber = (
      this.get(`${envPrefix}_SETTLEMENT_ACCOUNT`) ?? ''
    ).trim();
    if (!accountNumber) {
      return [];
    }

    const explicitSuffix = suffixKeys
      .map((suffixKey) => this.get(suffixKey))
      .find((value) => value !== undefined);

    return [
      this.account({
        key,
        provider,
        accountNumber,
        receiverName: this.get(`${envPrefix}_RECEIVER_NAME`) ?? '',
        receiverPhoneLast4: '',
        accountSuffix: resolveAccountSuffix(
          provider,
          explicitSuffix,
          accountNumber,
        ),
      }),
    ];
  }

  private account(
    fields: Pick<
      ResolvedDepositAccount,
      | 'key'
      | 'provider'
      | 'accountNumber'
      | 'receiverName'
      | 'receiverPhoneLast4'
      | 'accountSuffix'
    >,
  ): ResolvedDepositAccount {
    return {
      ...fields,
      id: null,
      label: null,
      isActive: true,
      deactivatedAt: null,
      createdAt: null,
      source: 'env',
    };
  }

  private get(key: string): string | undefined {
    return this.configService.get<string>(key);
  }
}
