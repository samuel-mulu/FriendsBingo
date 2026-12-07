import { UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { createHmac } from 'crypto';
import type { PrismaService } from '../prisma/prisma.service';
import { TelegramAuthService } from './telegram-auth.service';

const BOT_TOKEN = '123456:test-bot-token';

/** Sign key=value pairs exactly like Telegram signs Mini App data. */
function signWebAppData(fields: Record<string, string>): string {
  const dataCheckString = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${fields[key]}`)
    .join('\n');
  const secretKey = createHmac('sha256', 'WebAppData')
    .update(BOT_TOKEN)
    .digest();
  const hash = createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}

function contactResponse(
  contact: Record<string, unknown>,
  authDate = Math.floor(Date.now() / 1000),
): string {
  return signWebAppData({
    contact: JSON.stringify(contact),
    auth_date: String(authDate),
  });
}

describe('TelegramAuthService', () => {
  const updateMany = jest.fn();
  const service = new TelegramAuthService(
    {
      telegramAuthChallenge: { updateMany },
    } as unknown as PrismaService,
    { get: () => BOT_TOKEN } as unknown as ConfigService,
  );

  beforeEach(() => updateMany.mockReset());

  describe('verifyTelegramContactResponse', () => {
    it('accepts a contact signed by Telegram for this bot', () => {
      const result = service.verifyTelegramContactResponse(
        contactResponse({ user_id: 42, phone_number: '251912345678' }),
      );
      expect(result).toEqual({
        telegramId: '42',
        phoneNumber: '251912345678',
      });
    });

    it('rejects a tampered phone number', () => {
      const signed = contactResponse({
        user_id: 42,
        phone_number: '251912345678',
      });
      const tampered = signed.replace('251912345678', '251900000000');
      expect(() => service.verifyTelegramContactResponse(tampered)).toThrow(
        UnauthorizedException,
      );
    });

    it('rejects a stale (replayed) response', () => {
      const old = Math.floor(Date.now() / 1000) - 3600;
      expect(() =>
        service.verifyTelegramContactResponse(
          contactResponse({ user_id: 42, phone_number: '251912345678' }, old),
        ),
      ).toThrow(UnauthorizedException);
    });

    it('rejects a response without a contact', () => {
      const raw = signWebAppData({
        auth_date: String(Math.floor(Date.now() / 1000)),
      });
      expect(() => service.verifyTelegramContactResponse(raw)).toThrow(
        'Missing contact in Telegram response',
      );
    });
  });

  describe('verifyTelegramInitData', () => {
    it('still verifies Mini App initData with the shared routine', () => {
      const initData = signWebAppData({
        user: JSON.stringify({ id: 7, first_name: 'Abebe', username: 'abe' }),
        auth_date: String(Math.floor(Date.now() / 1000)),
      });
      expect(service.verifyTelegramInitData(initData)).toMatchObject({
        telegramId: '7',
        firstName: 'Abebe',
        telegramUsername: 'abe',
      });
    });
  });

  describe('consumeChallenge', () => {
    it('consumes an unused ticket once', async () => {
      updateMany.mockResolvedValue({ count: 1 });
      await expect(service.consumeChallenge('c1')).resolves.toBeUndefined();
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'c1', consumedAt: null },
        data: { consumedAt: expect.any(Date) },
      });
    });

    it('refuses a ticket that a concurrent request already used', async () => {
      updateMany.mockResolvedValue({ count: 0 });
      await expect(service.consumeChallenge('c1')).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });
  });

  describe('saveVerifiedContactOnChallenge', () => {
    it('stores verifiedPhone and extends near-expiry challenges to at least 5 minutes', async () => {
      updateMany.mockResolvedValue({ count: 1 });
      const nearExpiry = new Date(Date.now() + 30_000);
      const next = await service.saveVerifiedContactOnChallenge(
        'c1',
        '251912345678',
        nearExpiry,
      );
      expect(next.getTime()).toBeGreaterThanOrEqual(Date.now() + 4 * 60_000);
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'c1', consumedAt: null },
        data: {
          verifiedPhone: '251912345678',
          phoneVerifiedAt: expect.any(Date),
          expiresAt: next,
        },
      });
    });
  });
});
