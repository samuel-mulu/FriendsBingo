import { Injectable, Logger } from '@nestjs/common';
import { Prisma, UserStatus } from '@prisma/client';
import { BigGameTicketService } from '../games/big-game-ticket.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  ethiopianPhoneLookupVariants,
  maskEthiopianPhone,
  normalizeEthiopianPhone,
} from '../common/utils/phone.util';

export type TelegramBalanceResult =
  | { status: 'BLOCKED'; blockReason: string | null }
  | {
      status: 'ACTIVE';
      fullName: string;
      maskedPhone: string;
      balance: string;
      lockedBalance: string;
      totalBalance: string;
      bonusCartelaBalance: number;
      bigGameTickets: number;
    };

export type TelegramContactRegistrationInput = {
  telegramId: string;
  phoneNumber: string;
  firstName?: string;
  lastName?: string;
  username?: string;
};

export type TelegramContactRegistrationResult =
  | { outcome: 'invalid_phone' }
  | { outcome: 'blocked'; blockReason: string | null }
  | { outcome: 'phone_taken' }
  | {
      outcome: 'already_registered' | 'linked' | 'registered';
      balance: string;
      lockedBalance: string;
      bonusCartelaBalance: number;
    };

const ETHIO_TELECOM_PHONE_PATTERN = /^2519\d{8}$/;

function toDecimal(
  value: Prisma.Decimal | string | number | null | undefined,
): Prisma.Decimal {
  if (value instanceof Prisma.Decimal) return value;
  try {
    return new Prisma.Decimal(value ?? 0);
  } catch {
    return new Prisma.Decimal(0);
  }
}

function formatMoney(
  value: Prisma.Decimal | string | number | null | undefined,
): string {
  return toDecimal(value).toFixed(2);
}

function buildDisplayName(
  firstName?: string,
  lastName?: string,
  username?: string,
): string {
  const full = [firstName?.trim(), lastName?.trim()]
    .filter(Boolean)
    .join(' ')
    .trim();
  const resolved = full || username?.trim() || 'Telegram Player';
  return resolved.slice(0, 120);
}

/**
 * Handles Telegram bot account lookups, balance summaries, and direct
 * contact-share registration/linking without introducing AuthModule cycles.
 */
@Injectable()
export class TelegramAccountService {
  private readonly logger = new Logger(TelegramAccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly bigGameTicketService: BigGameTicketService,
  ) {}

  async getBalanceByTelegramId(
    telegramId: string,
  ): Promise<TelegramBalanceResult | null> {
    const user = await this.prisma.user.findUnique({
      where: { telegramId },
      select: {
        id: true,
        fullName: true,
        phoneNumber: true,
        status: true,
        blockReason: true,
        wallet: {
          select: {
            balance: true,
            lockedBalance: true,
            bonusCartelaBalance: true,
          },
        },
      },
    });

    if (!user) return null;
    if (user.status === UserStatus.BLOCKED) {
      return { status: 'BLOCKED', blockReason: user.blockReason };
    }

    if (!user.wallet) {
      this.logger.warn(
        `Active Telegram user id=${user.id} is missing a wallet row`,
      );
    }

    const ticketFields = await this.bigGameTicketService.getWalletTicketFields(
      user.id,
    );
    const availableDecimal = toDecimal(user.wallet?.balance);
    const lockedDecimal = toDecimal(user.wallet?.lockedBalance);

    return {
      status: 'ACTIVE',
      fullName: user.fullName,
      maskedPhone: maskEthiopianPhone(user.phoneNumber),
      balance: availableDecimal.toFixed(2),
      lockedBalance: lockedDecimal.toFixed(2),
      totalBalance: availableDecimal.plus(lockedDecimal).toFixed(2),
      bonusCartelaBalance: user.wallet?.bonusCartelaBalance ?? 0,
      bigGameTickets: ticketFields.bigGameTicketBalance,
    };
  }

  async registerOrLinkFromContact(
    input: TelegramContactRegistrationInput,
  ): Promise<TelegramContactRegistrationResult> {
    const normalizedPhone = normalizeEthiopianPhone(input.phoneNumber);
    if (!ETHIO_TELECOM_PHONE_PATTERN.test(normalizedPhone)) {
      return { outcome: 'invalid_phone' };
    }

    const existingByTelegram = await this.prisma.user.findUnique({
      where: { telegramId: input.telegramId },
      select: {
        id: true,
        status: true,
        blockReason: true,
        wallet: {
          select: {
            balance: true,
            lockedBalance: true,
            bonusCartelaBalance: true,
          },
        },
      },
    });

    if (existingByTelegram) {
      if (existingByTelegram.status === UserStatus.BLOCKED) {
        return {
          outcome: 'blocked',
          blockReason: existingByTelegram.blockReason,
        };
      }
      return {
        outcome: 'already_registered',
        balance: formatMoney(existingByTelegram.wallet?.balance),
        lockedBalance: formatMoney(existingByTelegram.wallet?.lockedBalance),
        bonusCartelaBalance:
          existingByTelegram.wallet?.bonusCartelaBalance ?? 0,
      };
    }

    const existingByPhone = await this.prisma.user.findFirst({
      where: {
        phoneNumber: { in: ethiopianPhoneLookupVariants(normalizedPhone) },
      },
      select: {
        id: true,
        status: true,
        blockReason: true,
        telegramId: true,
        wallet: {
          select: {
            balance: true,
            lockedBalance: true,
            bonusCartelaBalance: true,
          },
        },
      },
    });

    if (existingByPhone) {
      if (existingByPhone.status === UserStatus.BLOCKED) {
        return { outcome: 'blocked', blockReason: existingByPhone.blockReason };
      }
      if (
        existingByPhone.telegramId &&
        existingByPhone.telegramId !== input.telegramId
      ) {
        return { outcome: 'phone_taken' };
      }

      const wallet = await this.prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: existingByPhone.id },
          data: {
            telegramId: input.telegramId,
            telegramUsername: input.username?.trim() || null,
            telegramFirstName: input.firstName?.trim() || null,
          },
        });
        if (existingByPhone.wallet) {
          return existingByPhone.wallet;
        }
        return tx.wallet.upsert({
          where: { userId: existingByPhone.id },
          create: {
            userId: existingByPhone.id,
            balance: new Prisma.Decimal(0),
            lockedBalance: new Prisma.Decimal(0),
            bonusCartelaBalance: 0,
          },
          update: {},
          select: {
            balance: true,
            lockedBalance: true,
            bonusCartelaBalance: true,
          },
        });
      });

      return {
        outcome: 'linked',
        balance: formatMoney(wallet.balance),
        lockedBalance: formatMoney(wallet.lockedBalance),
        bonusCartelaBalance: wallet.bonusCartelaBalance,
      };
    }

    const fullName = buildDisplayName(
      input.firstName,
      input.lastName,
      input.username,
    );

    try {
      const wallet = await this.prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            fullName,
            phoneNumber: normalizedPhone,
            password: null,
            telegramId: input.telegramId,
            telegramUsername: input.username?.trim() || null,
            telegramFirstName: input.firstName?.trim() || null,
          },
          select: { id: true },
        });
        return tx.wallet.create({
          data: {
            userId: created.id,
            balance: new Prisma.Decimal(0),
            lockedBalance: new Prisma.Decimal(0),
            bonusCartelaBalance: 0,
          },
          select: {
            balance: true,
            lockedBalance: true,
            bonusCartelaBalance: true,
          },
        });
      });

      return {
        outcome: 'registered',
        balance: formatMoney(wallet.balance),
        lockedBalance: formatMoney(wallet.lockedBalance),
        bonusCartelaBalance: wallet.bonusCartelaBalance,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.warn(
          `Concurrent Telegram contact registration conflict for telegramId=${input.telegramId}`,
        );
        return { outcome: 'phone_taken' };
      }
      throw error;
    }
  }
}
