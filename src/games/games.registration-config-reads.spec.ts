import { BadRequestException } from '@nestjs/common';
import {
  CartelaPaymentSource,
  CompanyFeeSource,
  GameCategory,
  Prisma,
} from '@prisma/client';
import { RegistrationCashbackConfigService } from '../registration-cashback/registration-cashback-config.service';
import { RegistrationCashbackService } from '../registration-cashback/registration-cashback.service';
import { GamesService } from './games.service';

/**
 * Registration transactions hold the GameSession row lock. A cashback config
 * cache miss inside them must read through the transaction client, never the
 * global client (which needs a second pool connection while the lock is held).
 */
describe('GamesService registration config reads stay on the transaction', () => {
  const ENTRY_FEE_CENTS = 1000;
  const configRow = (enabled: boolean) => ({
    id: 'default',
    enabled,
    tiers: [{ minCartelasInSession: 50, rewardEtb: '10' }],
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedById: null,
  });
  const session = {
    id: 'session-1',
    status: 'READY',
    entryFee: new Prisma.Decimal('10'),
    prizePerCartela: new Prisma.Decimal('8'),
    companyFeePerCartela: new Prisma.Decimal('2'),
    gameSlot: {
      category: GameCategory.CHAIN_GAME,
      maxCartelasPerPlayer: 100,
    },
  };
  const paymentPlan = {
    isFreeEntry: false,
    paymentSource: CartelaPaymentSource.MONEY_WALLET,
    entryFeeCents: ENTRY_FEE_CENTS,
    prizeContributionCents: 800,
    companyFeeCents: 200,
    companyFeeSource: CompanyFeeSource.MONEY,
  };

  type Write = { op: string; data: unknown };
  type Tx = ReturnType<typeof createHarness>['transactions'][number];

  function createHarness(options: { enabled?: boolean } = {}) {
    const committed: Write[] = [];
    const transactions: Array<ReturnType<typeof buildTx>> = [];
    let failNextSessionUpdate = false;
    const globalConfigRead = jest.fn(() => {
      throw new Error('global prisma must not be used inside the transaction');
    });

    function buildTx() {
      const staged: Write[] = [];
      const write = (op: string) =>
        jest.fn(async (args: { data?: unknown; create?: unknown }) => {
          staged.push({ op, data: args.data ?? args });
          return { id: `${op}-${staged.length}` };
        });
      return {
        staged,
        registrationCashbackConfig: {
          findUnique: jest.fn(async () => configRow(options.enabled ?? true)),
        },
        registrationCashbackAccrual: { upsert: write('accrual') },
        user: { update: write('lifetimeCount') },
        cartela: {
          findUnique: jest.fn(async (args: { where: { id: string } }) => ({
            id: args.where.id,
          })),
          findMany: jest.fn(async (args: { where: { id: { in: string[] } } }) =>
            args.where.id.in.map((id) => ({ id })),
          ),
        },
        gameCartela: {
          create: jest.fn(async (args: { data: { cartelaId: string } }) => {
            staged.push({ op: 'gameCartela', data: args.data });
            return {
              id: `gc-${args.data.cartelaId}`,
              cartelaId: args.data.cartelaId,
              bingoClaims: [],
            };
          }),
          findMany: jest.fn(async () => []),
          count: jest.fn(async () => 0),
          findFirst: jest.fn(async () => null),
          delete: write('gameCartelaDelete'),
        },
        gameCartelaReservation: {
          findFirst: jest.fn(async () => null),
          findMany: jest.fn(async () => []),
          findUnique: jest.fn(async () => ({
            id: 'reservation-1',
            userId: 'user-1',
            status: 'ACTIVE',
            expiresAt: new Date(Date.now() + 60_000),
            gameSessionId: session.id,
            cartelaId: 'cartela-r',
          })),
          update: write('reservation'),
          updateMany: write('reservations'),
        },
        gameSession: {
          update: jest.fn(async () => {
            if (failNextSessionUpdate) {
              failNextSessionUpdate = false;
              throw new Error('session update failed');
            }
            staged.push({ op: 'sessionTotals', data: null });
            return { id: session.id };
          }),
          findUnique: jest.fn(async () => ({ id: session.id })),
        },
      };
    }

    const prisma = {
      registrationCashbackConfig: { findUnique: globalConfigRead },
      gameCartela: {
        findFirst: jest.fn(async () => null),
        findMany: jest.fn(async () => []),
      },
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx = buildTx();
        transactions.push(tx);
        const result = await fn(tx);
        // Commit only when the callback resolves; a throw discards staged writes.
        committed.push(...tx.staged);
        return result;
      }),
    };

    const configService = new RegistrationCashbackConfigService(
      prisma as never,
      { create: jest.fn() } as never,
    );
    // An expired cache entry: the next read is a miss.
    Object.assign(configService, {
      cachedConfig: { enabled: false, tiers: [] },
      cacheExpiresAt: Date.now() - 1,
    });
    const cashbackService = new RegistrationCashbackService(
      prisma as never,
      configService,
      {} as never,
      {} as never,
      {} as never,
    );

    const service = new GamesService(
      ...(Array.from({ length: 29 }, () => ({})) as ConstructorParameters<
        typeof GamesService
      >),
    );
    const applyRegistrationPayment = jest.fn(
      async (
        tx: { staged: Write[] },
        _userId: string,
        _session: unknown,
        gameCartelaId: string,
        plan: typeof paymentPlan,
      ) => {
        tx.staged.push({
          op: 'debit',
          data: { gameCartelaId, cents: plan.entryFeeCents },
        });
        return undefined;
      },
    );
    Object.assign(service, {
      prisma,
      registrationCashbackService: cashbackService,
      userActionRateLimitService: { assertWithinLimit: jest.fn() },
      requestPerformance: {
        run: (_context: unknown, fn: () => unknown) => fn(),
      },
      getSessionForRegistrationWrite: jest.fn(async () => session),
      assertSessionRegistrationAllowed: jest.fn(async () => undefined),
      assertCartelaNotLockedByLiveRound: jest.fn(async () => undefined),
      assertCategoryCartelaLimit: jest.fn(async () => undefined),
      findLiveLockedCartelaIds: jest.fn(async () => new Set<string>()),
      resolveRegistrationPaymentPlan: jest.fn(async () => paymentPlan),
      applyRegistrationPayment,
      emitRegistrationSideEffects: jest.fn(),
      emitBulkRegistrationSideEffects: jest.fn(),
    });

    return {
      service,
      configService,
      prisma,
      transactions,
      committed,
      globalConfigRead,
      failSessionUpdateOnce: () => {
        failNextSessionUpdate = true;
      },
    };
  }

  const ops = (writes: Write[], op: string) =>
    writes.filter((write) => write.op === op).map((write) => write.data);
  const configReads = (tx: Tx) =>
    tx.registrationCashbackConfig.findUnique.mock.calls.length;

  type Internals = {
    registerCartelasBulkInternal: (
      sessionId: string,
      userId: string,
      dto: unknown,
    ) => Promise<{ successes: unknown[]; failures: unknown[] }>;
    resolveRegistrationSessionForSlot: (slotId: string) => Promise<unknown>;
  };

  it('single registration reads the expired config through its transaction', async () => {
    const h = createHarness();

    await h.service.registerCartela('session-1', 'user-1', {
      cartelaId: 'cartela-1',
    } as never);

    expect(h.transactions).toHaveLength(1);
    expect(configReads(h.transactions[0])).toBe(1);
    expect(h.globalConfigRead).not.toHaveBeenCalled();
    expect(ops(h.committed, 'debit')).toEqual([
      { gameCartelaId: 'gc-cartela-1', cents: ENTRY_FEE_CENTS },
    ]);
    expect(ops(h.committed, 'accrual')).toHaveLength(1);
    expect(ops(h.committed, 'lifetimeCount')).toHaveLength(1);
  });

  it('records no accrual when cashback is disabled', async () => {
    const h = createHarness({ enabled: false });

    await h.service.registerCartela('session-1', 'user-1', {
      cartelaId: 'cartela-1',
    } as never);

    expect(configReads(h.transactions[0])).toBe(1);
    expect(h.globalConfigRead).not.toHaveBeenCalled();
    expect(ops(h.committed, 'debit')).toHaveLength(1);
    expect(ops(h.committed, 'accrual')).toHaveLength(0);
    expect(ops(h.committed, 'lifetimeCount')).toHaveLength(0);
  });

  it('bulk registration keeps 20-cartela chunks and reads config on the chunk transaction', async () => {
    const h = createHarness();
    const cartelas = Array.from({ length: 25 }, (_, index) => ({
      cartelaId: `cartela-${index + 1}`,
      cartelaNumber: index + 1,
    }));

    const result = await (
      h.service as unknown as Internals
    ).registerCartelasBulkInternal('session-1', 'user-1', {
      cartelas,
      paymentSource: CartelaPaymentSource.MONEY_WALLET,
    });

    expect(result.successes).toHaveLength(25);
    expect(result.failures).toHaveLength(0);
    expect(h.transactions).toHaveLength(2);
    // The first chunk's miss refreshes the cache; the second chunk is warm.
    expect(configReads(h.transactions[0])).toBe(1);
    expect(configReads(h.transactions[1])).toBe(0);
    expect(h.globalConfigRead).not.toHaveBeenCalled();
    expect(ops(h.committed, 'debit')).toEqual(
      cartelas.map((cartela) => ({
        gameCartelaId: `gc-${cartela.cartelaId}`,
        cents: ENTRY_FEE_CENTS,
      })),
    );
    expect(
      ops(h.committed, 'accrual').map(
        (data) =>
          (data as { create: { qualifyingCount: number } }).create
            .qualifyingCount,
      ),
    ).toEqual([20, 5]);
  });

  it('confirming a reservation reads the expired config through its transaction', async () => {
    const h = createHarness();

    await h.service.confirmReservation('reservation-1', 'user-1');

    expect(h.transactions).toHaveLength(1);
    expect(configReads(h.transactions[0])).toBe(1);
    expect(h.globalConfigRead).not.toHaveBeenCalled();
    expect(ops(h.committed, 'debit')).toEqual([
      { gameCartelaId: 'gc-cartela-r', cents: ENTRY_FEE_CENTS },
    ]);
    expect(ops(h.committed, 'accrual')).toHaveLength(1);
    expect(ops(h.committed, 'reservation')).toHaveLength(1);
  });

  it('a rolled-back registration commits nothing and leaves only committed config cached', async () => {
    const h = createHarness();
    h.failSessionUpdateOnce();

    await expect(
      h.service.registerCartela('session-1', 'user-1', {
        cartelaId: 'cartela-1',
      } as never),
    ).rejects.toThrow('session update failed');
    expect(h.committed).toEqual([]);
    await expect(h.configService.getEffectiveConfig()).resolves.toEqual({
      enabled: true,
      tiers: [{ minCartelasInSession: 50, rewardEtb: '10' }],
    });

    await h.service.registerCartela('session-1', 'user-1', {
      cartelaId: 'cartela-2',
    } as never);
    expect(configReads(h.transactions[1])).toBe(0);
    expect(h.globalConfigRead).not.toHaveBeenCalled();
    expect(ops(h.committed, 'debit')).toHaveLength(1);
    expect(ops(h.committed, 'accrual')).toHaveLength(1);
  });

  it('checks slot validity through the slot-lock transaction', async () => {
    const service = new GamesService(
      ...(Array.from({ length: 29 }, () => ({})) as ConstructorParameters<
        typeof GamesService
      >),
    );
    const tx = {
      $queryRaw: jest.fn(async () => [{ id: 'slot-1' }]),
      gameSlot: {
        findUnique: jest.fn(async () => ({
          id: 'slot-1',
          status: 'NEXT',
          category: GameCategory.NORMAL,
        })),
      },
      gameSession: { findFirst: jest.fn(async () => null) },
    };
    const isSlotValidForReadySession = jest.fn(async () => ({
      valid: false,
      reason: 'slot_cancelled',
    }));
    Object.assign(service, {
      prisma: {
        $transaction: jest.fn(async (fn: (client: unknown) => unknown) =>
          fn(tx),
        ),
      },
      repairService: { isSlotValidForReadySession },
    });

    await expect(
      (service as unknown as Internals).resolveRegistrationSessionForSlot(
        'slot-1',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(isSlotValidForReadySession).toHaveBeenCalledWith('slot-1', tx);
  });
});
