import {
  BadRequestException,
  ConflictException,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthService } from './auth.service';

/**
 * Mini App sign-up by sharing the Telegram contact: the phone is Telegram-verified,
 * so no OTP — but only Ethio Telecom numbers, only the user's own contact, and
 * every conflict is checked before the ticket is consumed.
 */
describe('AuthService.telegramCompleteWithContact', () => {
  const challenge = {
    id: 'challenge-1',
    telegramId: '42',
    telegramUsername: 'abe',
    firstName: 'Abebe',
    lastName: 'Kebede',
    verifiedPhone: null as string | null,
  };

  function buildService(
    overrides: {
      contactTelegramId?: string;
      contactPhone?: string;
      verifiedPhone?: string | null;
      existingByPhone?: {
        id: string;
        status: string;
        telegramId: string | null;
      } | null;
      otherOwner?: { id: string } | null;
    } = {},
  ) {
    const service = Object.create(AuthService.prototype) as AuthService;
    const linkOrCreate = jest.fn(() =>
      Promise.resolve({ status: 'authenticated' as const }),
    );
    Object.assign(service as unknown as Record<string, unknown>, {
      telegramAuthService: {
        getValidChallenge: jest.fn(() =>
          Promise.resolve({
            ...challenge,
            verifiedPhone: overrides.verifiedPhone ?? null,
          }),
        ),
        verifyTelegramContactResponse: jest.fn(() => ({
          telegramId: overrides.contactTelegramId ?? '42',
          phoneNumber: overrides.contactPhone ?? '+251912345678',
        })),
      },
      prisma: {
        user: {
          findFirst: jest
            .fn()
            // findUserByPhone
            .mockResolvedValueOnce(overrides.existingByPhone ?? null)
            // other owner of the Telegram id
            .mockResolvedValueOnce(overrides.otherOwner ?? null),
        },
      },
      linkOrCreateTelegramUser: linkOrCreate,
    });
    return { service, linkOrCreate };
  }

  it('links with the Telegram-verified phone, normalized, without any OTP', async () => {
    const { service, linkOrCreate } = buildService();
    await expect(
      service.telegramCompleteWithContact({
        ticket: 't',
        contactResponse: 'signed',
      }),
    ).resolves.toEqual({ status: 'authenticated' });
    expect(linkOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'challenge-1' }),
      '251912345678',
      null,
      expect.anything(),
    );
  });

  it('reports pending until the bot has received the shared contact', async () => {
    const { service, linkOrCreate } = buildService();
    await expect(
      service.telegramCompleteWithContact({ ticket: 't' }),
    ).resolves.toEqual({ status: 'pending' });
    expect(linkOrCreate).not.toHaveBeenCalled();
  });

  it('uses the phone the bot received when no signed response is sent', async () => {
    const { service, linkOrCreate } = buildService({
      verifiedPhone: '251911223344',
    });
    await service.telegramCompleteWithContact({ ticket: 't' });
    expect(linkOrCreate).toHaveBeenCalledWith(
      expect.anything(),
      '251911223344',
      null,
      expect.anything(),
    );
  });

  it("rejects someone else's contact", async () => {
    const { service, linkOrCreate } = buildService({ contactTelegramId: '99' });
    await expect(
      service.telegramCompleteWithContact({
        ticket: 't',
        contactResponse: 'signed',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(linkOrCreate).not.toHaveBeenCalled();
  });

  it.each(['+251712345678', '+15551234567'])(
    'rejects non Ethio Telecom number %s',
    async (phone) => {
      const { service, linkOrCreate } = buildService({ contactPhone: phone });
      const attempt = service.telegramCompleteWithContact({
        ticket: 't',
        contactResponse: 'signed',
      });
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      await expect(attempt).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'PHONE_NOT_SUPPORTED' }),
      });
      expect(linkOrCreate).not.toHaveBeenCalled();
    },
  );

  it('refuses a phone already linked to another Telegram account before consuming the ticket', async () => {
    const { service, linkOrCreate } = buildService({
      existingByPhone: { id: 'u1', status: 'ACTIVE', telegramId: '77' },
    });
    await expect(
      service.telegramCompleteWithContact({
        ticket: 't',
        contactResponse: 'signed',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(linkOrCreate).not.toHaveBeenCalled();
  });
});
