import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentProvider } from '@prisma/client';
import { DepositAccountsService } from '../deposit-accounts/deposit-accounts.service';
import type {
  DepositAccountsReader,
  ResolvedDepositAccount,
} from '../deposit-accounts/deposit-accounts.types';
import { EnvDepositAccountsReader } from '../deposit-accounts/env-deposit-accounts.reader';
import { DEPOSIT_ERROR_MESSAGES } from '../deposits/deposit-verification.errors';
import {
  logDepositVerificationEvent,
  maskAccountDigits,
  maskDepositRef,
} from '../deposits/deposit-verification.observability';
import { VERIFY_ET_BANK_KEYS } from './verify-et.constants';
import { VerifyEtClient } from './verify-et.client';
import { VerifyDepositInput, VerifyDepositResult } from './verify-et.types';

@Injectable()
export class VerifyEtService {
  private readonly logger = new Logger(VerifyEtService.name);

  constructor(
    configService: ConfigService,
    private readonly verifyEtClient: VerifyEtClient,
    @Inject(DepositAccountsService)
    private readonly depositAccounts: DepositAccountsReader = new EnvDepositAccountsReader(
      configService,
    ),
  ) {}

  async verifyDeposit(input: VerifyDepositInput): Promise<VerifyDepositResult> {
    if (input.existingRequestId) {
      return this.pollExistingAndEvaluate(input, input.existingRequestId);
    }

    // Active accounts first, then ones retired within the last 24 hours.
    const accounts = (
      await this.depositAccounts.getAcceptedAccounts(input.provider)
    ).filter((account) => account.accountNumber);
    if (accounts.length === 0) {
      throw new Error(`${input.provider}_SETTLEMENT_ACCOUNT is not configured`);
    }

    if (input.provider === PaymentProvider.TELEBIRR || accounts.length > 1) {
      return this.verifyAcrossSettlementAccounts(input, accounts);
    }

    const requestBody = this.buildRequestBody(input, accounts[0]);
    return this.submitAndEvaluate(input, requestBody);
  }

  /** Tries each accepted account in order until Verify.ET matches one. */
  private async verifyAcrossSettlementAccounts(
    input: VerifyDepositInput,
    accounts: ResolvedDepositAccount[],
  ): Promise<VerifyDepositResult> {
    let lastResult: VerifyDepositResult | undefined;
    const correlationId = input.correlationId ?? 'unspecified';

    for (let index = 0; index < accounts.length; index += 1) {
      const settlementAccount = accounts[index].accountNumber;
      const requestBody = this.buildRequestBody(input, accounts[index]);
      const result = await this.submitAndEvaluate(input, requestBody);

      logDepositVerificationEvent(this.logger, {
        correlationId,
        provider: input.provider,
        approvalMode: 'automatic',
        verificationSource: 'verify.et',
        providerRequestId: result.requestId,
        stage: 'settlement_candidate',
        processingStatus: result.processingStatus,
        pollCount: result.pollCount,
        pollElapsedMs: result.pollElapsedMs,
        errorCode: result.errorCode,
        settlementCandidateIndex: index,
        outcome: result.verified
          ? result.settlementMatched
            ? 'approved'
            : 'rejected'
          : result.errorCode === 'VERIFICATION_PENDING'
            ? 'pending'
            : result.errorCode === 'VERIFICATION_UNAVAILABLE'
              ? 'unavailable'
              : 'rejected',
        refSuffix: maskDepositRef(input.reference),
        message: `settlementCandidate=${maskAccountDigits(settlementAccount)} verified=${result.verified} matched=${result.settlementMatched}`,
      });

      if (result.verified && result.settlementMatched) {
        return {
          ...result,
          matchedSettlementAccount: settlementAccount,
        };
      }

      lastResult = result;

      // Documented behavior: verified:false stops the dual-settlement loop.
      // Do not treat this as settlement mismatch without Verify.ET evidence.
      if (!result.verified) {
        return result;
      }

      const hasAlternateAccount = index < accounts.length - 1;
      if (!result.settlementMatched && hasAlternateAccount) {
        continue;
      }

      return result;
    }

    return (
      lastResult ?? {
        verified: false,
        settlementMatched: false,
        rawResponse: {},
        errorCode: 'INVALID_TRANSACTION',
        reason: DEPOSIT_ERROR_MESSAGES.INVALID_TRANSACTION,
      }
    );
  }

  private async pollExistingAndEvaluate(
    input: VerifyDepositInput,
    requestId: string,
  ): Promise<VerifyDepositResult> {
    const clientResult = await this.verifyEtClient.pollExistingRequest(
      requestId,
      {
        correlationId: input.correlationId,
        provider: input.provider,
        referenceSuffix: maskDepositRef(input.reference),
        maxPollAttempts: input.maxPollAttempts ?? 5,
      },
    );
    return this.evaluateClientResult(clientResult);
  }

  private async submitAndEvaluate(
    input: VerifyDepositInput,
    requestBody: Record<string, string>,
  ): Promise<VerifyDepositResult> {
    const clientResult = await this.verifyEtClient.submitAndPoll(
      requestBody,
      `${input.provider.toLowerCase()}-${input.reference}`,
      {
        correlationId: input.correlationId,
        provider: input.provider,
        referenceSuffix: maskDepositRef(input.reference),
        onRequestId: input.onRequestId,
        maxPollAttempts: input.maxPollAttempts,
      },
    );

    return this.evaluateClientResult(clientResult);
  }

  private evaluateClientResult(
    clientResult: Awaited<
      ReturnType<VerifyEtClient['submitAndPoll']>
    >,
  ): VerifyDepositResult {
    if (clientResult.unavailable) {
      const pending =
        clientResult.processingStatus?.trim().toLowerCase() === 'pending';
      return {
        verified: false,
        settlementMatched: false,
        rawResponse: clientResult.rawResponse,
        requestId: clientResult.requestId,
        processingStatus: clientResult.processingStatus,
        pollCount: clientResult.pollCount,
        pollElapsedMs: clientResult.pollElapsedMs,
        errorCode: pending
          ? 'VERIFICATION_PENDING'
          : 'VERIFICATION_UNAVAILABLE',
        reason: pending
          ? DEPOSIT_ERROR_MESSAGES.VERIFICATION_PENDING
          : DEPOSIT_ERROR_MESSAGES.VERIFICATION_UNAVAILABLE,
      };
    }

    const record = clientResult.record;
    const recordVerified = record?.verified !== false;
    const recordStatus = record?.status?.trim().toLowerCase();
    const recordSuccess =
      recordStatus === undefined ||
      recordStatus === 'success' ||
      recordStatus === 'completed';
    const verified =
      clientResult.verified === true &&
      Boolean(record) &&
      recordVerified &&
      recordSuccess;

    const settlementMatched = record?.settlementAccountMatch?.matched === true;
    const amount = this.toOptionalString(record?.amount);
    const receiverName = record?.receiverName?.trim() || undefined;

    if (!verified) {
      return {
        verified: false,
        amount,
        receiverName,
        settlementMatched,
        rawResponse: clientResult.rawResponse,
        requestId: clientResult.requestId,
        processingStatus: clientResult.processingStatus,
        pollCount: clientResult.pollCount,
        pollElapsedMs: clientResult.pollElapsedMs,
        errorCode: 'INVALID_TRANSACTION',
        reason: DEPOSIT_ERROR_MESSAGES.INVALID_TRANSACTION,
      };
    }

    if (!settlementMatched) {
      return {
        verified: true,
        amount,
        receiverName,
        settlementMatched: false,
        rawResponse: clientResult.rawResponse,
        requestId: clientResult.requestId,
        processingStatus: clientResult.processingStatus,
        pollCount: clientResult.pollCount,
        pollElapsedMs: clientResult.pollElapsedMs,
        errorCode: 'SETTLEMENT_MISMATCH',
        reason: DEPOSIT_ERROR_MESSAGES.SETTLEMENT_MISMATCH,
      };
    }

    const currency = record?.currency?.trim().toUpperCase();
    if (currency && currency !== 'ETB') {
      return {
        verified: false,
        amount,
        receiverName,
        settlementMatched,
        rawResponse: clientResult.rawResponse,
        requestId: clientResult.requestId,
        processingStatus: clientResult.processingStatus,
        pollCount: clientResult.pollCount,
        pollElapsedMs: clientResult.pollElapsedMs,
        errorCode: 'INVALID_TRANSACTION',
        reason: 'Deposit currency is not supported.',
      };
    }

    if (!amount) {
      return {
        verified: true,
        amount,
        receiverName,
        settlementMatched: true,
        rawResponse: clientResult.rawResponse,
        requestId: clientResult.requestId,
        processingStatus: clientResult.processingStatus,
        pollCount: clientResult.pollCount,
        pollElapsedMs: clientResult.pollElapsedMs,
        errorCode: 'INVALID_TRANSACTION',
        reason: 'Provider amount could not be confirmed.',
      };
    }

    return {
      verified: true,
      amount,
      receiverName,
      settlementMatched: true,
      rawResponse: clientResult.rawResponse,
      requestId: clientResult.requestId,
      processingStatus: clientResult.processingStatus,
      pollCount: clientResult.pollCount,
      pollElapsedMs: clientResult.pollElapsedMs,
    };
  }

  private buildRequestBody(
    input: VerifyDepositInput,
    account: ResolvedDepositAccount,
  ): Record<string, string> {
    const settlementAccount = account.accountNumber.trim();
    switch (input.provider) {
      case PaymentProvider.TELEBIRR:
        return {
          bank: VERIFY_ET_BANK_KEYS.TELEBIRR,
          transactionNumber: input.reference,
          settlementAccount,
        };
      case PaymentProvider.CBE: {
        const accountSuffix = this.requireSuffix(
          account,
          8,
          'CBE_ACCOUNT_SUFFIX must be configured as 8 digits for Verify.ET',
        );
        return {
          bank: VERIFY_ET_BANK_KEYS.CBE,
          referenceNumber: input.reference,
          settlementAccount,
          accountSuffix,
          suffix: accountSuffix,
        };
      }
      case PaymentProvider.AWASH:
        return {
          bank: VERIFY_ET_BANK_KEYS.AWASH,
          referenceNumber: input.reference,
          settlementAccount,
        };
      case PaymentProvider.BOA: {
        const accountSuffix = this.requireSuffix(
          account,
          5,
          'BOA_ACCOUNT_SUFFIX must resolve to 5 digits for Verify.ET (set it explicitly or use a BOA_SETTLEMENT_ACCOUNT with at least 5 digits)',
        );
        return {
          bank: VERIFY_ET_BANK_KEYS.BOA,
          referenceNumber: input.reference,
          settlementAccount,
          accountSuffix,
        };
      }
      default:
        throw new Error(`Unsupported deposit provider: ${input.provider}`);
    }
  }

  private requireSuffix(
    account: ResolvedDepositAccount,
    length: number,
    message: string,
  ): string {
    const suffix = account.accountSuffix ?? '';
    if (suffix.length !== length) {
      throw new Error(message);
    }
    return suffix;
  }

  private toOptionalString(value?: string | number): string | undefined {
    if (value === undefined || value === null || value === '') {
      return undefined;
    }

    return String(value);
  }
}
