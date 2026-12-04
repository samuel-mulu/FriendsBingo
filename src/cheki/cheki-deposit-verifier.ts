import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentProvider } from '@prisma/client';
import { DEPOSIT_ERROR_MESSAGES } from '../deposits/deposit-verification.errors';
import {
  receiverMatchesSettlement,
  resolveSettlementAccounts,
} from '../deposits/settlement-accounts';
import type {
  VerifyDepositInput,
  VerifyDepositResult,
} from '../verify-et/verify-et.types';
import { ChekiClient, type ChekiVerifyRequest } from './cheki.client';

/**
 * Providers cheki can check from the reference the backend stores. Awash is
 * missing on purpose: cheki needs Awash's full share link, not a reference.
 */
export const CHEKI_BANK_IDS: Partial<Record<PaymentProvider, string>> = {
  [PaymentProvider.TELEBIRR]: 'telebirr',
  [PaymentProvider.CBE]: 'cbe',
  [PaymentProvider.BOA]: 'boa',
};

/** What the deposit verifier gets back: a decision, or "ask someone else". */
export type ChekiDepositOutcome =
  | { kind: 'result'; result: VerifyDepositResult }
  | { kind: 'unsupported' }
  | { kind: 'unavailable'; reason: string; raw: Record<string, unknown> };

@Injectable()
export class ChekiDepositVerifier {
  constructor(
    private readonly chekiClient: ChekiClient,
    private readonly configService: ConfigService,
  ) {}

  isConfigured(): boolean {
    return this.chekiClient.isConfigured();
  }

  supports(provider: PaymentProvider): boolean {
    return Boolean(CHEKI_BANK_IDS[provider]);
  }

  async verifyDeposit(input: VerifyDepositInput): Promise<ChekiDepositOutcome> {
    const bank = CHEKI_BANK_IDS[input.provider];
    if (!bank) return { kind: 'unsupported' };

    const request = this.buildRequest(input.provider, bank, input.reference);
    if (!request) return { kind: 'unsupported' };

    const answer = await this.chekiClient.verify(request);
    if (answer.kind === 'unavailable') {
      return { kind: 'unavailable', reason: answer.reason, raw: answer.raw };
    }

    const rawResponse = { verifier: 'cheki', ...answer.raw };
    if (answer.kind === 'rejected') {
      return {
        kind: 'result',
        result: {
          verified: false,
          settlementMatched: false,
          rawResponse,
          errorCode: 'INVALID_TRANSACTION',
          reason: DEPOSIT_ERROR_MESSAGES.INVALID_TRANSACTION,
        },
      };
    }

    const receipt = answer.receipt;
    const currency = receipt.currency?.trim().toUpperCase();
    // Telebirr's settled amount is the transfer itself; fees are separate.
    const amountValue = receipt.settledAmount ?? receipt.amount;
    const amount =
      typeof amountValue === 'number' && Number.isFinite(amountValue)
        ? String(amountValue)
        : undefined;
    const receiverName = receipt.receiverName?.trim() || undefined;
    const settlementMatched = receiverMatchesSettlement(
      resolveSettlementAccounts(this.configService, input.provider),
      receiverName,
      receipt.receiverAccount,
    );

    if (currency && currency !== 'ETB') {
      return {
        kind: 'result',
        result: {
          verified: false,
          amount,
          receiverName,
          settlementMatched,
          rawResponse,
          errorCode: 'INVALID_TRANSACTION',
          reason: 'Deposit currency is not supported.',
        },
      };
    }

    return {
      kind: 'result',
      result: {
        verified: true,
        amount,
        receiverName,
        settlementMatched,
        rawResponse,
        ...(settlementMatched
          ? {}
          : {
              errorCode: 'SETTLEMENT_MISMATCH' as const,
              reason: DEPOSIT_ERROR_MESSAGES.SETTLEMENT_MISMATCH,
            }),
      },
    };
  }

  /** cheki's input for each bank. Returns null when the config can't build it. */
  private buildRequest(
    provider: PaymentProvider,
    bank: string,
    reference: string,
  ): ChekiVerifyRequest | null {
    switch (provider) {
      case PaymentProvider.TELEBIRR:
        return { bank, reference };
      case PaymentProvider.CBE: {
        // FT references are looked up with the receiving account's last 8 digits.
        const suffix = this.accountSuffix('CBE', 8, [
          'CBE_ACCOUNT_SUFFIX',
          'CBE_ACCOUNT_LAST8',
        ]);
        return suffix ? { bank, reference, accountNumber: suffix } : null;
      }
      case PaymentProvider.BOA: {
        const suffix = this.accountSuffix('BOA', 5, ['BOA_ACCOUNT_SUFFIX']);
        return suffix ? { bank, reference, accountNumber: suffix } : null;
      }
      default:
        return null;
    }
  }

  private accountSuffix(
    provider: string,
    digits: number,
    explicitKeys: string[],
  ): string | null {
    for (const key of [...explicitKeys, `${provider}_SETTLEMENT_ACCOUNT`]) {
      const value = (this.configService.get<string>(key) ?? '').replace(
        /\D/g,
        '',
      );
      if (value.length >= digits) return value.slice(-digits);
    }
    return null;
  }
}
