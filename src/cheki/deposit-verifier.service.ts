import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DEPOSIT_ERROR_MESSAGES } from '../deposits/deposit-verification.errors';
import { maskDepositRef } from '../deposits/deposit-verification.observability';
import { VerifyEtService } from '../verify-et/verify-et.service';
import type {
  VerifyDepositInput,
  VerifyDepositResult,
} from '../verify-et/verify-et.types';
import { ChekiDepositVerifier } from './cheki-deposit-verifier';

export type DepositVerifierName = 'cheki' | 'verify_et';

/**
 * Automatic-mode deposit verification.
 *
 * DEPOSIT_VERIFIER picks the primary verifier: `cheki` (the self-hosted
 * receipt checker) or `verify_et`. It defaults to cheki whenever
 * CHEKI_BASE_URL is set. With cheki primary, verify.et is the fallback when
 * cheki is unreachable or does not support the provider (Awash), as long as
 * VERIFY_ET_API_KEY is set and CHEKI_FALLBACK_TO_VERIFY_ET is not "false".
 */
@Injectable()
export class DepositVerifierService {
  private readonly logger = new Logger(DepositVerifierService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly cheki: ChekiDepositVerifier,
    private readonly verifyEt: VerifyEtService,
  ) {}

  primary(): DepositVerifierName {
    const configured = (
      this.configService.get<string>('DEPOSIT_VERIFIER') ?? ''
    )
      .trim()
      .toLowerCase();
    if (configured === 'verify_et') return 'verify_et';
    if (configured === 'cheki') return 'cheki';
    return this.cheki.isConfigured() ? 'cheki' : 'verify_et';
  }

  async verifyDeposit(input: VerifyDepositInput): Promise<VerifyDepositResult> {
    // Resuming a verify.et request (Check Again) always goes back to verify.et.
    if (input.existingRequestId || this.primary() === 'verify_et') {
      return this.verifyEt.verifyDeposit(input);
    }

    const outcome = await this.cheki.verifyDeposit(input);
    if (outcome.kind === 'result') return outcome.result;

    const why =
      outcome.kind === 'unsupported' ? 'unsupported provider' : outcome.reason;
    if (this.canFallBack()) {
      this.logger.log(
        `cheki ${input.provider} ${maskDepositRef(input.reference)}: ${why}; falling back to verify.et`,
      );
      return this.verifyEt.verifyDeposit(input);
    }

    return {
      verified: false,
      settlementMatched: false,
      rawResponse:
        outcome.kind === 'unavailable'
          ? { verifier: 'cheki', reason: outcome.reason, ...outcome.raw }
          : { verifier: 'cheki', reason: why },
      errorCode: 'VERIFICATION_UNAVAILABLE',
      reason: DEPOSIT_ERROR_MESSAGES.VERIFICATION_UNAVAILABLE,
    };
  }

  private canFallBack(): boolean {
    // Joi turns this into a boolean; raw process.env gives a string.
    const flag = this.configService.get<boolean | string>(
      'CHEKI_FALLBACK_TO_VERIFY_ET',
    );
    const disabled =
      String(flag ?? '')
        .trim()
        .toLowerCase() === 'false';
    const hasKey = Boolean(
      String(this.configService.get<string>('VERIFY_ET_API_KEY') ?? '').trim(),
    );
    return !disabled && hasKey;
  }
}
