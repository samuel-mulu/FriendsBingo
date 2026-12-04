import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { receiverMatchesSettlement } from '../deposits/settlement-accounts';
import { TelebirrClientReceiptDto } from '../deposits/dto/telebirr-client-receipt.dto';
import { TelebirrReceiptParseStatus } from '../deposits/dto/telebirr-receipt-parse-status.enum';
import {
  DEPOSIT_ERROR_MESSAGES,
  DepositErrorCode,
} from '../deposits/deposit-verification.errors';

export interface TelebirrLocalValidationInput {
  transactionRef: string;
  amount: Prisma.Decimal;
  receiptParseStatus?: TelebirrReceiptParseStatus;
  clientReceipt?: TelebirrClientReceiptDto;
  telebirrAccounts: Array<{
    settlementAccount: string;
    receiverName: string;
    receiverPhoneLast4: string;
  }>;
}

export interface TelebirrLocalValidationResult {
  ok: true;
  verifiedAmount: Prisma.Decimal;
  verifiedReceiverName: string;
  clientReceipt: TelebirrClientReceiptDto;
}

export interface TelebirrLocalValidationFailure {
  ok: false;
  errorCode: DepositErrorCode;
  message: string;
}

export function validateTelebirrLocalReceipt(
  input: TelebirrLocalValidationInput,
): TelebirrLocalValidationResult | TelebirrLocalValidationFailure {
  // LOCAL expects Flutter-parsed receipt evidence (or a server fallback fill).
  // Missing/unparsed clientReceipt cannot be validated.
  if (
    input.receiptParseStatus !== TelebirrReceiptParseStatus.PARSED ||
    !input.clientReceipt
  ) {
    return {
      ok: false,
      errorCode: 'VERIFICATION_UNAVAILABLE',
      message: DEPOSIT_ERROR_MESSAGES.VERIFICATION_UNAVAILABLE,
    };
  }

  const clientReceipt = input.clientReceipt;

  if (normalizeText(clientReceipt.transactionStatus) !== 'completed') {
    return {
      ok: false,
      errorCode: 'INVALID_TRANSACTION',
      message: DEPOSIT_ERROR_MESSAGES.INVALID_TRANSACTION,
    };
  }

  if (
    !normalizeCode(clientReceipt.invoiceNumber).includes(
      normalizeCode(input.transactionRef),
    )
  ) {
    return {
      ok: false,
      errorCode: 'INVALID_TRANSACTION',
      message: DEPOSIT_ERROR_MESSAGES.INVALID_TRANSACTION,
    };
  }

  let settledAmount: Prisma.Decimal;
  try {
    settledAmount = new Prisma.Decimal(clientReceipt.settledAmount);
  } catch {
    return {
      ok: false,
      errorCode: 'INVALID_TRANSACTION',
      message: DEPOSIT_ERROR_MESSAGES.INVALID_TRANSACTION,
    };
  }

  if (!settledAmount.equals(input.amount)) {
    return {
      ok: false,
      errorCode: 'AMOUNT_MISMATCH',
      message: DEPOSIT_ERROR_MESSAGES.AMOUNT_MISMATCH,
    };
  }

  if (
    !receiverMatchesSettlement(
      input.telebirrAccounts,
      clientReceipt.creditedPartyName,
      clientReceipt.creditedPartyAccountNo,
    )
  ) {
    return {
      ok: false,
      errorCode: 'SETTLEMENT_MISMATCH',
      message: DEPOSIT_ERROR_MESSAGES.SETTLEMENT_MISMATCH,
    };
  }

  return {
    ok: true,
    verifiedAmount: settledAmount,
    verifiedReceiverName: clientReceipt.creditedPartyName.trim(),
    clientReceipt,
  };
}

export function assertTelebirrLocalReceipt(
  input: TelebirrLocalValidationInput,
): TelebirrLocalValidationResult {
  const result = validateTelebirrLocalReceipt(input);
  if (!result.ok) {
    throw new BadRequestException({
      message: result.message,
      code: result.errorCode,
    });
  }

  return result;
}

function normalizeCode(value: string): string {
  return value.trim().toUpperCase();
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}
