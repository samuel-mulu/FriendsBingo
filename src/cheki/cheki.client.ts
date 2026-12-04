import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { maskDepositRef } from '../deposits/deposit-verification.observability';

/** The receipt fields the backend reads from a cheki `/verify` answer. */
export interface ChekiReceipt {
  verified: boolean;
  bank?: string;
  bankCode?: string;
  reference?: string;
  sourceUrl?: string;
  amount?: number;
  currency?: string;
  receiverName?: string;
  receiverAccount?: string;
  senderName?: string;
  date?: string;
  invoiceNumber?: string;
  transactionStatus?: string;
  settledAmount?: number;
  decodedOnly?: boolean;
  [key: string]: unknown;
}

export interface ChekiVerifyRequest {
  bank: string;
  reference: string;
  accountNumber?: string;
  phoneNumber?: string;
}

/**
 * - `receipt`: the bank answered and cheki confirmed the receipt (`verified`).
 * - `rejected`: the bank answered and the receipt is not valid (not found,
 *   wrong status/reference, or not confirmed). Not worth retrying elsewhere.
 * - `unavailable`: cheki or the bank could not be reached or read; another
 *   verifier may still answer.
 */
export type ChekiVerifyResult =
  | { kind: 'receipt'; receipt: ChekiReceipt; raw: Record<string, unknown> }
  | {
      kind: 'rejected';
      code?: string;
      message: string;
      raw: Record<string, unknown>;
    }
  | { kind: 'unavailable'; reason: string; raw: Record<string, unknown> };

/** cheki codes that mean the bank answered but could not be read. */
const UNREADABLE_CODES = new Set(['unreadable']);

@Injectable()
export class ChekiClient {
  private readonly logger = new Logger(ChekiClient.name);

  constructor(private readonly configService: ConfigService) {}

  isConfigured(): boolean {
    return Boolean(this.baseUrl() && this.apiKey());
  }

  async verify(request: ChekiVerifyRequest): Promise<ChekiVerifyResult> {
    const baseUrl = this.baseUrl();
    const apiKey = this.apiKey();
    const refSuffix = maskDepositRef(request.reference);
    if (!baseUrl || !apiKey) {
      return {
        kind: 'unavailable',
        reason: 'cheki is not configured',
        raw: {},
      };
    }

    const timeoutMs = Number(
      this.configService.get<string | number>('CHEKI_TIMEOUT_MS') ?? 45_000,
    );
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `cheki ${request.bank} ${refSuffix}: request failed: ${reason}`,
      );
      return { kind: 'unavailable', reason, raw: {} };
    }

    let body: Record<string, unknown> = {};
    try {
      body = (await response.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }

    const code = typeof body.code === 'string' ? body.code : undefined;
    const message =
      typeof body.error === 'string' ? body.error : `HTTP ${response.status}`;

    if (response.ok && body.success === true) {
      const receipt = body as unknown as ChekiReceipt;
      if (receipt.verified === true && receipt.decodedOnly !== true) {
        return { kind: 'receipt', receipt, raw: body };
      }
      this.logger.warn(
        `cheki ${request.bank} ${refSuffix}: answered but not confirmed`,
      );
      return {
        kind: 'rejected',
        code: 'unconfirmed',
        message: 'Receipt not confirmed by the bank.',
        raw: body,
      };
    }

    // 422: the bank answered and did not confirm the receipt.
    if (response.status === 422 && !UNREADABLE_CODES.has(code ?? '')) {
      this.logger.log(
        `cheki ${request.bank} ${refSuffix}: rejected (${code ?? 'no code'})`,
      );
      return { kind: 'rejected', code, message, raw: body };
    }
    // 400: cheki refused the reference itself (bad format for this bank).
    if (response.status === 400) {
      this.logger.log(
        `cheki ${request.bank} ${refSuffix}: bad input: ${message}`,
      );
      return { kind: 'rejected', code: code ?? 'badInput', message, raw: body };
    }

    // 401/404/429/5xx, unreadable answers, geo-blocks: try again or elsewhere.
    this.logger.warn(
      `cheki ${request.bank} ${refSuffix}: unavailable (HTTP ${response.status}${code ? ` ${code}` : ''}): ${message}`,
    );
    return { kind: 'unavailable', reason: message, raw: body };
  }

  private baseUrl(): string {
    return (this.configService.get<string>('CHEKI_BASE_URL') ?? '')
      .trim()
      .replace(/\/+$/, '');
  }

  private apiKey(): string {
    return (this.configService.get<string>('CHEKI_API_KEY') ?? '').trim();
  }
}
