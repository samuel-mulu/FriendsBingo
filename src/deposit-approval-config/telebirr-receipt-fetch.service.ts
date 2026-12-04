import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChekiClient, type ChekiReceipt } from '../cheki/cheki.client';
import { TelebirrClientReceiptDto } from '../deposits/dto/telebirr-client-receipt.dto';
import { maskDepositRef } from '../deposits/deposit-verification.observability';
import { parseTelebirrReceiptHtml } from './telebirr-receipt-html.parser';

/** cheki reached Telebirr and the receipt is not valid (not found, not completed). */
export class TelebirrReceiptRejectedError extends Error {
  constructor(readonly code: string | undefined) {
    super(`Telebirr receipt rejected${code ? ` (${code})` : ''}`);
    this.name = 'TelebirrReceiptRejectedError';
  }
}

/**
 * Server-side Telebirr receipt lookup for LOCAL mode when the client could
 * not parse the receipt itself (the Telegram mini app on Vercel).
 *
 * Ethio Telecom only answers Ethiopian IPs. When CHEKI_BASE_URL is set the
 * lookup goes through the cheki verification service, which runs on an
 * Ethiopian network; otherwise the receipt page is fetched directly (works
 * only when this backend itself runs in Ethiopia).
 */
@Injectable()
export class TelebirrReceiptFetchService {
  private readonly logger = new Logger(TelebirrReceiptFetchService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly chekiClient: ChekiClient,
  ) {}

  async fetchClientReceipt(
    transactionRef: string,
  ): Promise<TelebirrClientReceiptDto | null> {
    const normalizedRef = transactionRef.trim().toUpperCase();
    if (this.chekiClient.isConfigured()) {
      return this.fetchViaCheki(normalizedRef);
    }
    return this.fetchDirect(normalizedRef);
  }

  private async fetchViaCheki(
    ref: string,
  ): Promise<TelebirrClientReceiptDto | null> {
    const result = await this.chekiClient.verify({
      bank: 'telebirr',
      reference: ref,
    });
    // The bank answered and refused the receipt: no point in "try again".
    if (result.kind === 'rejected') {
      throw new TelebirrReceiptRejectedError(result.code);
    }
    if (result.kind !== 'receipt') return null;
    const mapped = toTelebirrClientReceipt(result.receipt);
    if (!mapped) {
      this.logger.warn(
        `cheki Telebirr receipt for ${maskDepositRef(ref)} is missing required fields`,
      );
    }
    return mapped;
  }

  private async fetchDirect(
    normalizedRef: string,
  ): Promise<TelebirrClientReceiptDto | null> {
    const baseUrl =
      this.configService.get<string>('TELEBIRR_RECEIPT_BASE_URL') ??
      'https://transactioninfo.ethiotelecom.et/receipt';
    const refSuffix = maskDepositRef(normalizedRef);
    const url = `${baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(normalizedRef)}`;

    try {
      const response = await fetch(url, {
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          'User-Agent': 'FriendsBingo/1.0',
        },
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        this.logger.warn(
          `Telebirr receipt fetch failed for ${refSuffix}: HTTP ${response.status}`,
        );
        return null;
      }

      const html = await response.text();
      const parsed = parseTelebirrReceiptHtml(html, normalizedRef);
      if (!parsed) {
        this.logger.warn(`Telebirr receipt parse failed for ${refSuffix}`);
      }

      return parsed;
    } catch (error) {
      this.logger.warn(
        `Telebirr receipt fetch error for ${refSuffix}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }
}

/** cheki's Telebirr receipt in the shape the LOCAL validator checks. */
export function toTelebirrClientReceipt(
  receipt: ChekiReceipt,
): TelebirrClientReceiptDto | null {
  const amount = receipt.settledAmount ?? receipt.amount;
  const fields = {
    invoiceNumber: receipt.invoiceNumber?.trim(),
    transactionStatus: receipt.transactionStatus?.trim(),
    settledAmount:
      typeof amount === 'number' && Number.isFinite(amount)
        ? amount.toFixed(2)
        : undefined,
    creditedPartyName: receipt.receiverName?.trim(),
    creditedPartyAccountNo: receipt.receiverAccount?.trim(),
  };
  if (Object.values(fields).some((value) => !value)) return null;
  return fields as TelebirrClientReceiptDto;
}
