import type { PaymentProvider } from '@prisma/client';

/** A disabled or replaced account keeps verifying for this long. */
export const DEPOSIT_ACCOUNT_RETIRE_GRACE_MS = 24 * 60 * 60 * 1000;

export type DepositAccountSource = 'database' | 'env';

/** A receiving account with its verification values already resolved. */
export interface ResolvedDepositAccount {
  /** Database id, or null for an env fallback account. */
  id: string | null;
  /** Stable report key: the database id, or the legacy env key (telebirr_1, cbe…). */
  key: string;
  provider: PaymentProvider;
  label: string | null;
  accountNumber: string;
  receiverName: string;
  /** TELEBIRR: last 4 digits printed on receipts ('' when unknown). */
  receiverPhoneLast4: string;
  /** CBE: 8 digits, BOA: 5 digits; null when it cannot be resolved. */
  accountSuffix: string | null;
  isActive: boolean;
  deactivatedAt: Date | null;
  /** When the database row was created; null for env accounts. */
  createdAt: Date | null;
  source: DepositAccountSource;
}

/** Read side used by deposits, Verify.ET and reports. */
export interface DepositAccountsReader {
  /** Accounts shown to players: active only, in admin sort order. */
  getDisplayAccounts(
    provider: PaymentProvider,
  ): Promise<ResolvedDepositAccount[]>;
  /** Accounts a receipt may be paid to: active, then recently retired. */
  getAcceptedAccounts(
    provider: PaymentProvider,
    now?: Date,
  ): Promise<ResolvedDepositAccount[]>;
  /** Every account, including retired ones, for report attribution. */
  getReportAccounts(): Promise<ResolvedDepositAccount[]>;
}

export type DepositAccountStatus = 'ACTIVE' | 'ACCEPTING' | 'RETIRED';

export interface AdminDepositAccountResponse {
  id: string;
  provider: PaymentProvider;
  label: string | null;
  accountNumber: string;
  receiverName: string;
  receiverPhoneLast4: string | null;
  accountSuffix: string | null;
  resolvedReceiverPhoneLast4: string;
  resolvedAccountSuffix: string | null;
  sortOrder: number;
  isActive: boolean;
  deactivatedAt: string | null;
  status: DepositAccountStatus;
  /** Set while status is ACCEPTING: receipts verify until this time. */
  acceptedUntil: string | null;
  updatedAt: string;
  updatedById: string | null;
}

export interface AdminDepositAccountsResponse {
  accounts: AdminDepositAccountResponse[];
  /** Providers with no database rows, still served from .env. */
  envFallback: Array<{
    provider: PaymentProvider;
    accounts: Array<{
      label: string | null;
      accountNumber: string;
      receiverName: string;
      receiverPhoneLast4: string;
      accountSuffix: string | null;
    }>;
  }>;
  retireGraceHours: number;
}
