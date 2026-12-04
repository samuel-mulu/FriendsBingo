import { ConfigService } from '@nestjs/config';
import { PaymentProvider } from '@prisma/client';

export interface SettlementAccount {
  settlementAccount: string;
  receiverName: string;
  /** Last 4 digits shown on the receipt; derived from settlementAccount when empty. */
  receiverPhoneLast4: string;
}

function digitsOnly(value: string): string {
  return value.replace(/\D/g, '');
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The accounts a deposit for `provider` may be paid into, from env config. */
export function resolveSettlementAccounts(
  config: ConfigService,
  provider: PaymentProvider,
): SettlementAccount[] {
  const get = (key: string) => (config.get<string>(key) ?? '').trim();

  if (provider === PaymentProvider.TELEBIRR) {
    const primaryPhone = get('TELEBIRR_RECEIVER_PHONE');
    const accounts: SettlementAccount[] = [
      {
        settlementAccount: get('TELEBIRR_SETTLEMENT_ACCOUNT') || primaryPhone,
        receiverName: get('TELEBIRR_RECEIVER_NAME'),
        receiverPhoneLast4:
          get('TELEBIRR_RECEIVER_PHONE_LAST4') ||
          digitsOnly(primaryPhone).slice(-4),
      },
    ];
    const secondary = get('TELEBIRR_SETTLEMENT_ACCOUNT_2');
    if (secondary) {
      const secondaryPhone = get('TELEBIRR_RECEIVER_PHONE_2') || secondary;
      accounts.push({
        settlementAccount: secondary,
        receiverName: get('TELEBIRR_RECEIVER_NAME_2'),
        receiverPhoneLast4:
          get('TELEBIRR_RECEIVER_PHONE_LAST4_2') ||
          digitsOnly(secondaryPhone).slice(-4),
      });
    }
    return accounts;
  }

  const settlementAccount = get(`${provider}_SETTLEMENT_ACCOUNT`);
  if (!settlementAccount) return [];
  return [
    {
      settlementAccount,
      receiverName: get(`${provider}_RECEIVER_NAME`),
      receiverPhoneLast4: '',
    },
  ];
}

/**
 * True when a receipt's receiver is one of our settlement accounts.
 *
 * The masked account number is the only stable identifier on a receipt.
 * Receiver names are free text and vary in spelling, so they are only
 * compared when no last4 can be resolved for the account.
 */
export function receiverMatchesSettlement(
  accounts: readonly SettlementAccount[],
  receiverName: string | undefined,
  receiverAccount: string | undefined,
): boolean {
  return accounts.some((account) => {
    const last4 = resolveConfiguredLast4(account);
    if (last4) {
      const receiverDigits = digitsOnly(receiverAccount ?? '');
      return receiverDigits.length >= 4 && receiverDigits.endsWith(last4);
    }
    const configuredName = normalizeText(account.receiverName);
    return (
      configuredName.length > 0 &&
      normalizeText(receiverName ?? '') === configuredName
    );
  });
}

function resolveConfiguredLast4(account: SettlementAccount): string | null {
  for (const candidate of [
    account.receiverPhoneLast4,
    account.settlementAccount,
  ]) {
    const digits = digitsOnly(candidate ?? '');
    if (digits.length >= 4) return digits.slice(-4);
  }
  return null;
}
