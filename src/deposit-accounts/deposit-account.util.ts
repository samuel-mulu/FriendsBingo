import { PaymentProvider } from '@prisma/client';
import { DEPOSIT_ACCOUNT_RETIRE_GRACE_MS } from './deposit-accounts.types';

/** Banks keep exactly one active receiving account; Telebirr may have many. */
export const SINGLE_ACTIVE_ACCOUNT_PROVIDERS: readonly PaymentProvider[] = [
  PaymentProvider.CBE,
  PaymentProvider.AWASH,
  PaymentProvider.BOA,
];

/** Verify.ET suffix length per provider (CBE 8, BOA 5); others use none. */
export const ACCOUNT_SUFFIX_LENGTH: Partial<Record<PaymentProvider, number>> = {
  [PaymentProvider.CBE]: 8,
  [PaymentProvider.BOA]: 5,
};

/** Advisory-lock key that serialises writes to one provider's accounts. */
export function depositAccountProviderLockKey(
  provider: PaymentProvider,
): string {
  return `deposit_receiving_account:${provider}`;
}

export function digitsOnly(value: string | null | undefined): string {
  return (value ?? '').replace(/\D/g, '');
}

/** Same rule as the old env reader: explicit last4, else the account's last 4 digits. */
export function resolveTelebirrLast4(
  explicitLast4: string | null | undefined,
  accountNumber: string,
): string {
  const explicit = explicitLast4?.trim();
  if (explicit) {
    return explicit;
  }
  return digitsOnly(accountNumber).slice(-4);
}

/**
 * Same rule as the old Verify.ET helpers: an explicit suffix with enough
 * digits wins (its last N digits), else the account's last N digits.
 * Null when neither resolves to N digits.
 */
export function resolveAccountSuffix(
  provider: PaymentProvider,
  explicitSuffix: string | null | undefined,
  accountNumber: string,
): string | null {
  const length = ACCOUNT_SUFFIX_LENGTH[provider];
  if (!length) {
    return null;
  }

  const explicitDigits = digitsOnly(explicitSuffix);
  if (explicitDigits.length >= length) {
    return explicitDigits.slice(-length);
  }

  const derived = digitsOnly(accountNumber).slice(-length);
  return derived.length === length ? derived : null;
}

/** True while a deactivated account is still accepted for verification. */
export function isWithinRetireGrace(
  deactivatedAt: Date | null,
  now: Date,
): boolean {
  return (
    deactivatedAt !== null &&
    now.getTime() - deactivatedAt.getTime() < DEPOSIT_ACCOUNT_RETIRE_GRACE_MS
  );
}

export function retireGraceEndsAt(deactivatedAt: Date): Date {
  return new Date(deactivatedAt.getTime() + DEPOSIT_ACCOUNT_RETIRE_GRACE_MS);
}

/**
 * Normalises and validates an account number entered by an admin.
 * Returns the stored form (digits only) or an error message.
 */
export function normalizeAccountNumber(
  provider: PaymentProvider,
  raw: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const value = digitsOnly(raw);

  if (provider === PaymentProvider.TELEBIRR) {
    if (!/^(?:251|0)?[79]\d{8}$/.test(value)) {
      return {
        ok: false,
        message:
          'Telebirr number must be an Ethiopian mobile number, e.g. 0912345678.',
      };
    }
    return { ok: true, value };
  }

  if (value.length < 8 || value.length > 20) {
    return {
      ok: false,
      message: 'Bank account number must have 8 to 20 digits.',
    };
  }
  return { ok: true, value };
}
