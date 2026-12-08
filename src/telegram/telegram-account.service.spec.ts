import { Prisma, UserStatus } from '@prisma/client';
import { TelegramAccountService } from './telegram-account.service';

describe('TelegramAccountService', () => {
  function createMockPrisma() {
    const tx = {
      user: {
        create: jest.fn(),
        update: jest.fn(),
      },
      wallet: {
        create: jest.fn(),
        upsert: jest.fn(),
      },
    };
    const prisma = {
      user: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
      },
      telegramUserPreference: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        upsert: jest.fn(),
      },
      $transaction: jest.fn(
        async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx),
      ),
    };
    const bigGameTicketService = {
      getWalletTicketFields: jest.fn().mockResolvedValue({
        bigGameTicketBalance: 0,
        bigGameTicketSlotId: null,
        bigGameName: null,
      }),
    };
    return { prisma, tx, bigGameTicketService };
  }

  describe('getBalanceByTelegramId', () => {
    it('returns null when no user is linked to the Telegram ID', async () => {
      const { prisma, bigGameTicketService } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue(null);
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      await expect(service.getBalanceByTelegramId('1001')).resolves.toBeNull();
    });

    it('returns BLOCKED status when the user account is blocked', async () => {
      const { prisma, bigGameTicketService } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        fullName: 'Test User',
        phoneNumber: '251911223344',
        status: UserStatus.BLOCKED,
        blockReason: 'Violation',
        wallet: null,
      });
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      await expect(service.getBalanceByTelegramId('1001')).resolves.toEqual({
        status: 'BLOCKED',
        blockReason: 'Violation',
      });
    });

    it('returns formatted wallet, totalBalance, maskedPhone, and active Big Game tickets via BigGameTicketService', async () => {
      const { prisma, bigGameTicketService } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        fullName: 'Abebe',
        phoneNumber: '251911223344',
        status: UserStatus.ACTIVE,
        blockReason: null,
        wallet: {
          balance: new Prisma.Decimal('150.5'),
          lockedBalance: new Prisma.Decimal('25'),
          bonusCartelaBalance: 2,
        },
      });
      bigGameTicketService.getWalletTicketFields.mockResolvedValue({
        bigGameTicketBalance: 3,
        bigGameTicketSlotId: 'slot-1',
        bigGameName: 'Weekend Big Game',
      });
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      await expect(service.getBalanceByTelegramId('1001')).resolves.toEqual({
        status: 'ACTIVE',
        fullName: 'Abebe',
        maskedPhone: '0911******',
        balance: '150.50',
        lockedBalance: '25.00',
        totalBalance: '175.50',
        bonusCartelaBalance: 2,
        bigGameTickets: 3,
      });
      expect(bigGameTicketService.getWalletTicketFields).toHaveBeenCalledWith(
        'u1',
      );
    });

    it('falls back to 0.00 balances when wallet row is missing for an active user', async () => {
      const { prisma, bigGameTicketService } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue({
        id: 'u2',
        fullName: 'No Wallet',
        phoneNumber: '251922334455',
        status: UserStatus.ACTIVE,
        blockReason: null,
        wallet: null,
      });
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      await expect(service.getBalanceByTelegramId('1002')).resolves.toEqual({
        status: 'ACTIVE',
        fullName: 'No Wallet',
        maskedPhone: '0922******',
        balance: '0.00',
        lockedBalance: '0.00',
        totalBalance: '0.00',
        bonusCartelaBalance: 0,
        bigGameTickets: 0,
      });
    });
  });

  describe('registerOrLinkFromContact', () => {
    it('rejects non-Ethio-Telecom phone numbers', async () => {
      const { prisma, bigGameTicketService } = createMockPrisma();
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      const res = await service.registerOrLinkFromContact({
        telegramId: '1001',
        phoneNumber: '+14155551234',
        firstName: 'Abebe',
      });

      expect(res).toEqual({ outcome: 'invalid_phone' });
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('returns already_registered with current balance when telegramId exists', async () => {
      const { prisma, bigGameTicketService } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        status: UserStatus.ACTIVE,
        blockReason: null,
        wallet: {
          balance: '40',
          lockedBalance: '0',
          bonusCartelaBalance: 1,
        },
      });
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      const res = await service.registerOrLinkFromContact({
        telegramId: '1001',
        phoneNumber: '+251911223344',
        firstName: 'Abebe',
      });

      expect(res).toEqual({
        outcome: 'already_registered',
        balance: '40.00',
        lockedBalance: '0.00',
        bonusCartelaBalance: 1,
      });
    });

    it('links an existing phone account when telegramId is not set yet', async () => {
      const { prisma, tx, bigGameTicketService } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue({
        id: 'u-phone',
        status: UserStatus.ACTIVE,
        blockReason: null,
        telegramId: null,
        wallet: {
          balance: '75.25',
          lockedBalance: '0',
          bonusCartelaBalance: 0,
        },
      });
      tx.user.update.mockResolvedValue({});
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      const res = await service.registerOrLinkFromContact({
        telegramId: '1001',
        phoneNumber: '+251911223344',
        firstName: 'Abebe',
        username: 'abe',
      });

      expect(tx.user.update).toHaveBeenCalledWith({
        where: { id: 'u-phone' },
        data: {
          telegramId: '1001',
          telegramUsername: 'abe',
          telegramFirstName: 'Abebe',
        },
      });
      expect(res).toEqual({
        outcome: 'linked',
        balance: '75.25',
        lockedBalance: '0.00',
        bonusCartelaBalance: 0,
      });
    });

    it('returns phone_taken when phone belongs to another Telegram user', async () => {
      const { prisma, bigGameTicketService } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue({
        id: 'u-other',
        status: UserStatus.ACTIVE,
        blockReason: null,
        telegramId: '9999',
        wallet: null,
      });
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      const res = await service.registerOrLinkFromContact({
        telegramId: '1001',
        phoneNumber: '0911223344',
        firstName: 'Abebe',
      });

      expect(res).toEqual({ outcome: 'phone_taken' });
    });

    it('creates a new user and 0.00 ETB wallet when unregistered', async () => {
      const { prisma, tx, bigGameTicketService } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue(null);
      tx.user.create.mockResolvedValue({ id: 'u-new' });
      tx.wallet.create.mockResolvedValue({
        balance: '0',
        lockedBalance: '0',
        bonusCartelaBalance: 0,
      });
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      const res = await service.registerOrLinkFromContact({
        telegramId: '1001',
        phoneNumber: '+251911223344',
        firstName: 'Abebe',
        lastName: 'Kebede',
        username: 'abe',
      });

      expect(tx.user.create).toHaveBeenCalledWith({
        data: {
          fullName: 'Abebe Kebede',
          phoneNumber: '251911223344',
          password: null,
          telegramId: '1001',
          telegramUsername: 'abe',
          telegramFirstName: 'Abebe',
        },
        select: { id: true },
      });
      expect(tx.wallet.create).toHaveBeenCalled();
      expect(res).toEqual({
        outcome: 'registered',
        balance: '0.00',
        lockedBalance: '0.00',
        bonusCartelaBalance: 0,
      });
    });
  });

  describe('bot language preference', () => {
    it('falls back to Amharic when no preference row exists and caches the result', async () => {
      const { prisma, bigGameTicketService } = createMockPrisma();
      prisma.telegramUserPreference.findUnique.mockResolvedValue(null);
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      await expect(service.getBotLanguage('1001')).resolves.toBe('am');
      await expect(service.getBotLanguage('1001')).resolves.toBe('am');
      expect(prisma.telegramUserPreference.findUnique).toHaveBeenCalledTimes(1);
    });

    it('persists explicit language choice and refreshes the cache immediately', async () => {
      const { prisma, bigGameTicketService } = createMockPrisma();
      prisma.telegramUserPreference.upsert.mockResolvedValue({
        telegramId: '1001',
        lang: 'en',
      });
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      await expect(service.setBotLanguage('1001', 'en')).resolves.toBe('en');
      await expect(service.getBotLanguage('1001')).resolves.toBe('en');
      expect(prisma.telegramUserPreference.findUnique).not.toHaveBeenCalled();
    });

    it('batch-loads missing preferences with Amharic fallback', async () => {
      const { prisma, bigGameTicketService } = createMockPrisma();
      prisma.telegramUserPreference.findMany.mockResolvedValue([
        { telegramId: '1002', lang: 'en' },
      ]);
      const service = new TelegramAccountService(
        prisma as never,
        bigGameTicketService as never,
      );

      const langs = await service.getBotLanguageMap(['1001', '1002']);
      expect(langs.get('1001')).toBe('am');
      expect(langs.get('1002')).toBe('en');
    });
  });
});
