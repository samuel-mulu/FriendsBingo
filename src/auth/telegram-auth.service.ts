import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { TelegramAuthPayloadDto } from './dto/telegram-auth.dto';

const TELEGRAM_AUTH_MAX_AGE_SECONDS = 86400; // 24h
const TICKET_TTL_MINUTES = 15;
/** A shared contact is used immediately; reject old (replayed) responses. */
const CONTACT_RESPONSE_MAX_AGE_SECONDS = 600;

export type VerifiedTelegramContact = {
  telegramId: string;
  /** Raw number as Telegram reports it (e.g. "251912345678" or "+251…"). */
  phoneNumber: string;
};

export type VerifiedTelegramIdentity = {
  telegramId: string;
  telegramUsername: string | null;
  firstName: string | null;
  lastName: string | null;
  photoUrl: string | null;
};

@Injectable()
export class TelegramAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  getBotUsername(): string {
    const username = this.configService.get<string>('TELEGRAM_BOT_USERNAME');
    if (!username?.trim()) {
      throw new ServiceUnavailableException('Telegram login is not configured');
    }
    return username.trim().replace(/^@/, '');
  }

  private getBotToken(): string {
    const token = this.configService.get<string>('TELEGRAM_BOT_TOKEN');
    if (!token?.trim()) {
      throw new ServiceUnavailableException('Telegram login is not configured');
    }
    return token.trim();
  }

  verifyTelegramPayload(
    payload: TelegramAuthPayloadDto,
  ): VerifiedTelegramIdentity {
    const botToken = this.getBotToken();
    const nowSeconds = Math.floor(Date.now() / 1000);

    if (nowSeconds - payload.auth_date > TELEGRAM_AUTH_MAX_AGE_SECONDS) {
      throw new UnauthorizedException('Telegram login expired. Try again.');
    }

    const dataCheckMap: Record<string, string> = {
      auth_date: String(payload.auth_date),
      id: String(payload.id),
    };

    if (payload.first_name) {
      dataCheckMap.first_name = payload.first_name;
    }
    if (payload.last_name) {
      dataCheckMap.last_name = payload.last_name;
    }
    if (payload.username) {
      dataCheckMap.username = payload.username;
    }
    if (payload.photo_url) {
      dataCheckMap.photo_url = payload.photo_url;
    }

    const dataCheckString = Object.keys(dataCheckMap)
      .sort()
      .map((key) => `${key}=${dataCheckMap[key]}`)
      .join('\n');

    const secretKey = createHash('sha256').update(botToken).digest();
    const computedHash = createHmac('sha256', secretKey)
      .update(dataCheckString)
      .digest('hex');

    const provided = Buffer.from(payload.hash, 'utf8');
    const expected = Buffer.from(computedHash, 'utf8');

    if (
      provided.length !== expected.length ||
      !timingSafeEqual(provided, expected)
    ) {
      throw new UnauthorizedException('Invalid Telegram login payload');
    }

    return {
      telegramId: String(payload.id),
      telegramUsername: payload.username?.trim() || null,
      firstName: payload.first_name?.trim() || null,
      lastName: payload.last_name?.trim() || null,
      photoUrl: payload.photo_url?.trim() || null,
    };
  }

  /**
   * Verify a string signed by Telegram for this bot's Mini App (initData, or the
   * `response` of `WebApp.requestContact`): HMAC-SHA256 with key
   * HMAC_SHA256("WebAppData", botToken) over the sorted `key=value` lines.
   */
  private verifySignedWebAppData(
    raw: string,
    maxAgeSeconds: number,
  ): URLSearchParams {
    const botToken = this.getBotToken();
    const params = new URLSearchParams(raw.trim());
    const hash = params.get('hash');
    if (!hash) {
      throw new UnauthorizedException('Missing hash in Telegram data');
    }

    const authDate = Number(params.get('auth_date'));
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (
      !Number.isFinite(authDate) ||
      authDate <= 0 ||
      nowSeconds - authDate > maxAgeSeconds
    ) {
      throw new UnauthorizedException('Telegram login expired. Try again.');
    }

    const pairs: string[] = [];
    params.forEach((value, key) => {
      if (key !== 'hash') pairs.push(`${key}=${value}`);
    });
    pairs.sort();

    const secretKey = createHmac('sha256', 'WebAppData')
      .update(botToken)
      .digest();
    const computedHash = createHmac('sha256', secretKey)
      .update(pairs.join('\n'))
      .digest('hex');
    const provided = Buffer.from(hash, 'utf8');
    const expected = Buffer.from(computedHash, 'utf8');
    if (
      provided.length !== expected.length ||
      !timingSafeEqual(provided, expected)
    ) {
      throw new UnauthorizedException('Invalid Telegram data signature');
    }
    return params;
  }

  verifyTelegramInitData(initData: string): VerifiedTelegramIdentity {
    const params = this.verifySignedWebAppData(
      initData,
      TELEGRAM_AUTH_MAX_AGE_SECONDS,
    );
    const userRaw = params.get('user');
    if (!userRaw) {
      throw new BadRequestException('Missing user field in Telegram initData');
    }

    let user: {
      id?: number | string;
      username?: string;
      first_name?: string;
      last_name?: string;
      photo_url?: string;
    };
    try {
      user = JSON.parse(userRaw) as typeof user;
    } catch {
      throw new BadRequestException(
        'Failed to parse user data from Telegram initData',
      );
    }
    if (!user.id) {
      throw new BadRequestException('Invalid user ID in Telegram initData');
    }

    return {
      telegramId: String(user.id),
      telegramUsername: user.username?.trim() || null,
      firstName: user.first_name?.trim() || null,
      lastName: user.last_name?.trim() || null,
      photoUrl: user.photo_url?.trim() || null,
    };
  }

  /**
   * Verify the signed `response` of `Telegram.WebApp.requestContact()`: the phone is
   * the Telegram account's own number, verified by Telegram — no OTP needed.
   */
  verifyTelegramContactResponse(response: string): VerifiedTelegramContact {
    const params = this.verifySignedWebAppData(
      response,
      CONTACT_RESPONSE_MAX_AGE_SECONDS,
    );
    const contactRaw = params.get('contact');
    if (!contactRaw) {
      throw new BadRequestException('Missing contact in Telegram response');
    }

    let contact: { user_id?: number | string; phone_number?: string };
    try {
      contact = JSON.parse(contactRaw) as typeof contact;
    } catch {
      throw new BadRequestException(
        'Failed to parse the shared Telegram contact',
      );
    }
    if (!contact.user_id || !contact.phone_number) {
      throw new BadRequestException(
        'The shared Telegram contact is incomplete',
      );
    }
    return {
      telegramId: String(contact.user_id),
      phoneNumber: String(contact.phone_number),
    };
  }

  async createChallenge(
    identity: VerifiedTelegramIdentity,
  ): Promise<{ ticket: string; expiresAt: Date }> {
    const ticket = randomBytes(32).toString('base64url');
    const ticketHash = this.hashTicket(ticket);
    const expiresAt = new Date(Date.now() + TICKET_TTL_MINUTES * 60_000);

    await this.prisma.telegramAuthChallenge.create({
      data: {
        telegramId: identity.telegramId,
        telegramUsername: identity.telegramUsername,
        firstName: identity.firstName,
        lastName: identity.lastName,
        ticketHash,
        expiresAt,
      },
    });

    return { ticket, expiresAt };
  }

  async getValidChallenge(ticket: string) {
    const ticketHash = this.hashTicket(ticket);
    const challenge = await this.prisma.telegramAuthChallenge.findUnique({
      where: { ticketHash },
    });

    if (!challenge || challenge.consumedAt) {
      throw new UnauthorizedException('Invalid or expired Telegram session');
    }

    if (challenge.expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException('Telegram session expired. Try again.');
    }

    return challenge;
  }

  /**
   * Single-use ticket: consumed only if still unconsumed, so two concurrent completes
   * can't both pass. Pass the transaction client to consume atomically with the link.
   */
  async consumeChallenge(
    challengeId: string,
    client: Pick<Prisma.TransactionClient, 'telegramAuthChallenge'> = this
      .prisma,
  ): Promise<void> {
    const { count } = await client.telegramAuthChallenge.updateMany({
      where: { id: challengeId, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (count !== 1) {
      throw new UnauthorizedException(
        'This Telegram session was already used. Try again.',
      );
    }
  }

  /**
   * Bot fallback: the user shared their own contact in the bot chat (Telegram always
   * delivers it there). Attach the Telegram-verified phone to their open challenges.
   */
  async recordVerifiedContact(
    telegramId: string,
    phoneNumber: string,
  ): Promise<number> {
    const { count } = await this.prisma.telegramAuthChallenge.updateMany({
      where: { telegramId, consumedAt: null, expiresAt: { gt: new Date() } },
      data: { verifiedPhone: phoneNumber, phoneVerifiedAt: new Date() },
    });
    return count;
  }

  /**
   * Persist the Telegram-verified phone onto an open challenge when the user
   * must complete one more step (creating a password) before the ticket is consumed.
   */
  async saveVerifiedContactOnChallenge(
    challengeId: string,
    phoneNumber: string,
    currentExpiresAt: Date,
  ): Promise<Date> {
    const minExpiresAt = new Date(Date.now() + 5 * 60_000);
    const nextExpiresAt =
      currentExpiresAt.getTime() < minExpiresAt.getTime()
        ? minExpiresAt
        : currentExpiresAt;

    await this.prisma.telegramAuthChallenge.updateMany({
      where: { id: challengeId, consumedAt: null },
      data: {
        verifiedPhone: phoneNumber,
        phoneVerifiedAt: new Date(),
        expiresAt: nextExpiresAt,
      },
    });

    return nextExpiresAt;
  }

  buildFullName(firstName: string | null, lastName: string | null): string {
    const name = [firstName, lastName].filter(Boolean).join(' ').trim();
    if (name.length >= 3) {
      return name.slice(0, 120);
    }
    throw new BadRequestException(
      'Telegram profile must include a name to register',
    );
  }

  private hashTicket(ticket: string): string {
    return createHash('sha256').update(ticket).digest('hex');
  }
}
