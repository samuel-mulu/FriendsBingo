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
    expiresAt: new Date('2026-12-07T12:00:00.000Z'),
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
        password?: string | null;
      } | null;
      otherOwner?: { id: string } | null;
    } = {},
  ) {
    const service = Object.create(AuthService.prototype) as AuthService;
    const linkOrCreate = jest.fn(() =>
      Promise.resolve({ status: 'authenticated' as const }),
    );
    const saveVerifiedContactOnChallenge = jest.fn(() =>
      Promise.resolve(challenge.expiresAt),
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
        saveVerifiedContactOnChallenge,
      },
      otpService: {
        verifyTelegramLinkOtp: jest.fn(() => Promise.resolve()),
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
    return { service, linkOrCreate, saveVerifiedContactOnChallenge };
  }

  it('asks a new user to set a password after verifying their Telegram contact', async () => {
    const { service, linkOrCreate, saveVerifiedContactOnChallenge } =
      buildService();
    await expect(
      service.telegramCompleteWithContact({
        ticket: 't',
        contactResponse: 'signed',
      }),
    ).resolves.toEqual({
      status: 'needs_password',
      ticket: 't',
      expiresAt: challenge.expiresAt,
    });
    expect(saveVerifiedContactOnChallenge).toHaveBeenCalledWith(
      'challenge-1',
      '251912345678',
      challenge.expiresAt,
    );
    expect(linkOrCreate).not.toHaveBeenCalled();
  });

  it('completes registration when the new user submits their chosen password', async () => {
    const { service, linkOrCreate } = buildService({
      verifiedPhone: '251912345678',
    });
    await expect(
      service.telegramCompleteWithContact({
        ticket: 't',
        password: 'myPassword1',
      }),
    ).resolves.toEqual({ status: 'authenticated' });
    expect(linkOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'challenge-1' }),
      '251912345678',
      null,
      expect.objectContaining({ ticket: 't', password: 'myPassword1' }),
      'myPassword1',
    );
  });

  it('links an existing account with a password immediately without overwriting it', async () => {
    const existing = {
      id: 'u1',
      status: 'ACTIVE',
      telegramId: null,
      password: 'hashed-password',
    };
    const { service, linkOrCreate, saveVerifiedContactOnChallenge } =
      buildService({ existingByPhone: existing });
    await expect(
      service.telegramCompleteWithContact({
        ticket: 't',
        contactResponse: 'signed',
        password: 'attemptedOverride',
      }),
    ).resolves.toEqual({ status: 'authenticated' });
    expect(saveVerifiedContactOnChallenge).not.toHaveBeenCalled();
    expect(linkOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'challenge-1' }),
      '251912345678',
      existing,
      expect.anything(),
      undefined,
    );
  });

  it('asks an existing password-less account to set a password after contact share', async () => {
    const existing = {
      id: 'u2',
      status: 'ACTIVE',
      telegramId: null,
      password: null,
    };
    const { service, linkOrCreate, saveVerifiedContactOnChallenge } =
      buildService({ existingByPhone: existing });
    await expect(
      service.telegramCompleteWithContact({
        ticket: 't',
        contactResponse: 'signed',
      }),
    ).resolves.toEqual({
      status: 'needs_password',
      ticket: 't',
      expiresAt: challenge.expiresAt,
    });
    expect(saveVerifiedContactOnChallenge).toHaveBeenCalledWith(
      'challenge-1',
      '251912345678',
      challenge.expiresAt,
    );
    expect(linkOrCreate).not.toHaveBeenCalled();
  });

  it('reports pending until the bot has received the shared contact', async () => {
    const { service, linkOrCreate } = buildService();
    await expect(
      service.telegramCompleteWithContact({ ticket: 't' }),
    ).resolves.toEqual({ status: 'pending' });
    expect(linkOrCreate).not.toHaveBeenCalled();
  });

  it('uses the phone the bot received when no signed response is sent and password is given', async () => {
    const { service, linkOrCreate } = buildService({
      verifiedPhone: '251911223344',
    });
    await service.telegramCompleteWithContact({
      ticket: 't',
      password: 'botPassword1',
    });
    expect(linkOrCreate).toHaveBeenCalledWith(
      expect.anything(),
      '251911223344',
      null,
      expect.anything(),
      'botPassword1',
    );
  });

  it('keeps the mobile telegramComplete OTP path unchanged without requiring password', async () => {
    const { service, linkOrCreate } = buildService();
    await expect(
      service.telegramComplete({
        ticket: 't',
        phoneNumber: '0912345678',
        otp: '1234',
      }),
    ).resolves.toEqual({ status: 'authenticated' });
    expect(linkOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'challenge-1' }),
      '251912345678',
      null,
      expect.objectContaining({ ticket: 't', otp: '1234' }),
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
