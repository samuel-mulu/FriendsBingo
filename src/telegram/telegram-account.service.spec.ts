import { UserStatus } from '@prisma/client';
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
      bigGameTicketBalance: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { balance: 0 } }),
      },
      $transaction: jest.fn(
        async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx),
      ),
    };
    return { prisma, tx };
  }

  describe('getBalanceByTelegramId', () => {
    it('returns null when no user is linked to the Telegram ID', async () => {
      const { prisma } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue(null);
      const service = new TelegramAccountService(prisma as never);

      await expect(service.getBalanceByTelegramId('1001')).resolves.toBeNull();
    });

    it('returns BLOCKED status when the user account is blocked', async () => {
      const { prisma } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        fullName: 'Test User',
        status: UserStatus.BLOCKED,
        blockReason: 'Violation',
        wallet: null,
      });
      const service = new TelegramAccountService(prisma as never);

      await expect(service.getBalanceByTelegramId('1001')).resolves.toEqual({
        status: 'BLOCKED',
        blockReason: 'Violation',
      });
    });

    it('returns formatted wallet and Big Game ticket balances for active user', async () => {
      const { prisma } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        fullName: 'Abebe',
        status: UserStatus.ACTIVE,
        blockReason: null,
        wallet: {
          balance: '150.5',
          lockedBalance: '25',
          bonusCartelaBalance: 2,
        },
      });
      prisma.bigGameTicketBalance.aggregate.mockResolvedValue({
        _sum: { balance: 3 },
      });
      const service = new TelegramAccountService(prisma as never);

      await expect(service.getBalanceByTelegramId('1001')).resolves.toEqual({
        status: 'ACTIVE',
        fullName: 'Abebe',
        balance: '150.50',
        lockedBalance: '25.00',
        bonusCartelaBalance: 2,
        bigGameTickets: 3,
      });
    });
  });

  describe('registerOrLinkFromContact', () => {
    it('rejects non-Ethio-Telecom phone numbers', async () => {
      const { prisma } = createMockPrisma();
      const service = new TelegramAccountService(prisma as never);

      const res = await service.registerOrLinkFromContact({
        telegramId: '1001',
        phoneNumber: '+14155551234',
        firstName: 'Abebe',
      });

      expect(res).toEqual({ outcome: 'invalid_phone' });
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('returns already_registered with current balance when telegramId exists', async () => {
      const { prisma } = createMockPrisma();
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
      const service = new TelegramAccountService(prisma as never);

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
      const { prisma, tx } = createMockPrisma();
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
      const service = new TelegramAccountService(prisma as never);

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
      const { prisma } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue({
        id: 'u-other',
        status: UserStatus.ACTIVE,
        blockReason: null,
        telegramId: '9999',
        wallet: null,
      });
      const service = new TelegramAccountService(prisma as never);

      const res = await service.registerOrLinkFromContact({
        telegramId: '1001',
        phoneNumber: '0911223344',
        firstName: 'Abebe',
      });

      expect(res).toEqual({ outcome: 'phone_taken' });
    });

    it('creates a new user and 0.00 ETB wallet when unregistered', async () => {
      const { prisma, tx } = createMockPrisma();
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue(null);
      tx.user.create.mockResolvedValue({ id: 'u-new' });
      tx.wallet.create.mockResolvedValue({
        balance: '0',
        lockedBalance: '0',
        bonusCartelaBalance: 0,
      });
      const service = new TelegramAccountService(prisma as never);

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
});
