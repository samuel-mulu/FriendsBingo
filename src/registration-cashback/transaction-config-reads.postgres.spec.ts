import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  CartelaPaymentSource,
  GameCategory,
  GameStatus,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { GameTimingConfigService } from '../game-timing-config/game-timing-config.service';
import { GAME_TIMING_CONFIG_ID } from '../game-timing-config/game-timing-config.defaults';
import { GameOperationRepairService } from '../games/game-operation-repair.service';
import { lockGameSessionRow } from '../games/game-row-lock';
import { RegistrationCashbackConfigService } from './registration-cashback-config.service';
import { REGISTRATION_CASHBACK_CONFIG_ID } from './registration-cashback.defaults';
import { RegistrationCashbackService } from './registration-cashback.service';

/**
 * OPT-IN, DISPOSABLE POSTGRES ONLY (same guard as the claim fencing suite).
 *
 * Reproduces R1 with a 2-connection pool: transaction A holds a GameSession
 * row lock, transaction B waits on that lock and holds the second connection.
 * A config read through the global client then needs a third connection and
 * stalls A until its timeout; the same read through A's client completes.
 */
const databaseUrl = process.env.BINGO_FENCING_TEST_DATABASE_URL;
const postgresDescribe = databaseUrl ? describe : describe.skip;
const APP = 'phase2-r1-app';
const A_TIMEOUT_MS = 2_000;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitFor(check: () => Promise<boolean> | boolean, label: string) {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

postgresDescribe(
  'R1: config reads inside lock-holding transactions (real Postgres)',
  () => {
    let pool: Pool;
    let observer: Pool;
    let seedPool: Pool;
    let db: PrismaClient;
    let seedDb: PrismaClient;
    let slotId: string;
    let sessionId: string;
    let userId: string;
    let previousCashback: Prisma.RegistrationCashbackConfigGetPayload<object> | null;
    let previousTiming: Prisma.GameTimingConfigGetPayload<object> | null;

    const tiers = (rewardEtb: string) => [
      { minCartelasInSession: 50, rewardEtb },
    ];

    async function setCashbackConfig(enabled: boolean, rewardEtb: string) {
      await seedDb.registrationCashbackConfig.upsert({
        where: { id: REGISTRATION_CASHBACK_CONFIG_ID },
        create: {
          id: REGISTRATION_CASHBACK_CONFIG_ID,
          enabled,
          tiers: tiers(rewardEtb),
        },
        update: { enabled, tiers: tiers(rewardEtb) },
      });
    }

    function services() {
      const auditLogService = { create: jest.fn(async () => undefined) };
      const cashbackConfig = new RegistrationCashbackConfigService(
        db as never,
        auditLogService as never,
      );
      const cashback = new RegistrationCashbackService(
        db as never,
        cashbackConfig,
        {} as never,
        {} as never,
        {} as never,
      );
      const timing = new GameTimingConfigService(db as never, {} as never);
      const repair = new GameOperationRepairService(
        db as never,
        {} as never,
        {} as never,
      );
      return { auditLogService, cashbackConfig, cashback, timing, repair };
    }

    async function appBackends() {
      const { rows } = await observer.query<{
        state: string;
        wait_event_type: string | null;
      }>(
        `SELECT state, wait_event_type FROM pg_stat_activity
       WHERE application_name = $1 AND datname = current_database()`,
        [APP],
      );
      return rows;
    }

    async function lockWaiters() {
      const { rows } = await observer.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
       FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE NOT l.granted AND a.application_name = $1`,
        [APP],
      );
      return Number(rows[0].count);
    }

    /**
     * Starts A (holds the session lock, then runs `work`) and B (blocks on the
     * same lock). `work` runs only after both connections are confirmed busy
     * and B is confirmed waiting on the row lock.
     */
    async function runWithPoolExhaustedByLockWaiter<T>(
      work: (tx: Prisma.TransactionClient) => Promise<T>,
    ) {
      const aLocked = deferred();
      const proceed = deferred();
      const startedAt: { work?: number } = {};
      const txA = db.$transaction(
        async (tx) => {
          await lockGameSessionRow(tx, sessionId);
          aLocked.resolve();
          await proceed.promise;
          startedAt.work = Date.now();
          return work(tx);
        },
        { maxWait: 5_000, timeout: A_TIMEOUT_MS },
      );
      const outcomeA = txA.then(
        (value) => ({ ok: true as const, value, at: Date.now() }),
        (error: unknown) => ({ ok: false as const, error, at: Date.now() }),
      );
      await aLocked.promise;

      const txB = db.$transaction(
        async (tx) => {
          await lockGameSessionRow(tx, sessionId);
        },
        { maxWait: 5_000, timeout: 20_000 },
      );
      await waitFor(
        async () => (await lockWaiters()) >= 1,
        'B to wait on lock',
      );
      const blocked = (await appBackends()).filter(
        (row) => row.wait_event_type === 'Lock',
      );
      expect(blocked).toHaveLength(1);
      expect(pool.totalCount).toBe(2);
      expect(pool.idleCount).toBe(0);
      expect(pool.waitingCount).toBe(0);

      proceed.resolve();
      const a = await outcomeA;
      await txB;
      return { a, elapsedMs: a.at - startedAt.work! };
    }

    async function expectAllConnectionsReleased() {
      await waitFor(
        () => pool.idleCount === pool.totalCount && pool.waitingCount === 0,
        'pool to go idle',
      );
      await waitFor(
        async () => (await appBackends()).every((row) => row.state === 'idle'),
        'backends to go idle',
      );
      expect(await lockWaiters()).toBe(0);
    }

    beforeAll(async () => {
      const url = new URL(databaseUrl!);
      if (
        url.protocol !== 'postgresql:' ||
        url.hostname !== '127.0.0.1' ||
        url.port !== '65439' ||
        url.pathname !== '/stage2a_claim_fencing'
      ) {
        throw new Error(
          'Refusing non-isolated database: use 127.0.0.1:65439/stage2a_claim_fencing',
        );
      }
      pool = new Pool({
        connectionString: databaseUrl,
        max: 2,
        connectionTimeoutMillis: 10_000,
        application_name: APP,
      });
      observer = new Pool({
        connectionString: databaseUrl,
        max: 1,
        application_name: 'phase2-r1-observer',
      });
      seedPool = new Pool({
        connectionString: databaseUrl,
        max: 2,
        application_name: 'phase2-r1-seed',
      });
      db = new PrismaClient({ adapter: new PrismaPg(pool) });
      seedDb = new PrismaClient({ adapter: new PrismaPg(seedPool) });
      await Promise.all([db.$connect(), seedDb.$connect()]);

      previousCashback = await seedDb.registrationCashbackConfig.findUnique({
        where: { id: REGISTRATION_CASHBACK_CONFIG_ID },
      });
      previousTiming = await seedDb.gameTimingConfig.findUnique({
        where: { id: GAME_TIMING_CONFIG_ID },
      });
      await seedDb.gameTimingConfig.upsert({
        where: { id: GAME_TIMING_CONFIG_ID },
        create: { id: GAME_TIMING_CONFIG_ID, autoCallIntervalSeconds: 6 },
        update: { autoCallIntervalSeconds: 6 },
      });

      const rule = await seedDb.gameRule.upsert({
        where: { key: 'ONE_LINE' },
        update: {},
        create: { key: 'ONE_LINE', name: 'ONE_LINE', sortOrder: 1 },
      });
      const id = randomUUID().slice(0, 8);
      const slot = await seedDb.gameSlot.create({
        data: {
          staticCode: `R1-${id}`,
          name: 'R1 regression',
          category: GameCategory.NORMAL,
          gameType: 'ONE_LINE',
          gameRuleId: rule.id,
          status: GameStatus.NEXT,
        },
      });
      slotId = slot.id;
      const session = await seedDb.gameSession.create({
        data: {
          gameSlotId: slot.id,
          gameRuleId: rule.id,
          playCode: `R1-${id}`,
          status: GameStatus.READY,
        },
      });
      sessionId = session.id;
      const user = await seedDb.user.create({
        data: {
          fullName: 'R1 player',
          phoneNumber: `+2519${randomUUID().replace(/\D/g, '').slice(0, 8)}`,
        },
      });
      userId = user.id;
    }, 30_000);

    afterAll(async () => {
      if (!seedDb) return;
      // Only objects created by this suite, in the hard-guarded isolated database.
      await seedDb.registrationCashbackAccrual.deleteMany({
        where: { gameSessionId: sessionId },
      });
      await seedDb.gameSession.deleteMany({ where: { gameSlotId: slotId } });
      await seedDb.gameSlot.deleteMany({ where: { id: slotId } });
      await seedDb.user.deleteMany({ where: { id: userId } });
      if (previousCashback) {
        await seedDb.registrationCashbackConfig.update({
          where: { id: REGISTRATION_CASHBACK_CONFIG_ID },
          data: {
            ...previousCashback,
            tiers: previousCashback.tiers ?? Prisma.JsonNull,
          },
        });
      } else {
        await seedDb.registrationCashbackConfig.deleteMany({
          where: { id: REGISTRATION_CASHBACK_CONFIG_ID },
        });
      }
      if (previousTiming) {
        await seedDb.gameTimingConfig.update({
          where: { id: GAME_TIMING_CONFIG_ID },
          data: previousTiming,
        });
      } else {
        await seedDb.gameTimingConfig.deleteMany({
          where: { id: GAME_TIMING_CONFIG_ID },
        });
      }
      await Promise.all([db.$disconnect(), seedDb.$disconnect()]);
      await Promise.all([pool.end(), observer.end(), seedPool.end()]);
    });

    it('before: a global config read inside the lock holder stalls it until its timeout', async () => {
      await setCashbackConfig(true, '10');
      const { cashbackConfig } = services();
      let waitedForThirdConnection = false;

      const { a, elapsedMs } = await runWithPoolExhaustedByLockWaiter(
        async () => {
          const read = cashbackConfig.getEffectiveConfig();
          await waitFor(() => pool.waitingCount === 1, 'global read to queue');
          waitedForThirdConnection = true;
          return read;
        },
      );

      expect(waitedForThirdConnection).toBe(true);
      expect(a.ok).toBe(false);
      expect(!a.ok && a.error).toMatchObject({ code: 'P2028' });
      expect(elapsedMs).toBeGreaterThanOrEqual(A_TIMEOUT_MS - 250);
      await expectAllConnectionsReleased();
    }, 30_000);

    it('after: transaction-scoped reads complete and release every connection', async () => {
      await setCashbackConfig(true, '10');
      const { cashbackConfig, cashback, timing, repair } = services();

      const { a, elapsedMs } = await runWithPoolExhaustedByLockWaiter(
        async (tx) => {
          const config = await cashbackConfig.getEffectiveConfig(tx);
          await cashback.recordQualifyingRegistration(tx, {
            userId,
            gameSessionId: sessionId,
            category: GameCategory.NORMAL,
            paymentSource: CartelaPaymentSource.MONEY_WALLET,
          });
          const timings = await Promise.all([
            timing.getFinishedResultDisplaySeconds(tx),
            timing.getRegistrationDurationSeconds(tx),
            timing.getAutoCallIntervalSeconds(tx),
            timing.getAutoCallIntervalMs(tx),
            timing.getWinnerWindowDurationMs(tx),
            timing.getWinnerWindowClaimGraceMs(tx),
          ]);
          const slotCheck = await repair.isSlotValidForReadySession(slotId, tx);
          expect(pool.waitingCount).toBe(0);
          return { config, timings, slotCheck };
        },
      );

      expect(a.ok).toBe(true);
      expect(elapsedMs).toBeLessThan(A_TIMEOUT_MS);
      const value = a.ok ? a.value : null;
      expect(value?.config).toEqual({ enabled: true, tiers: tiers('10') });
      expect(value?.timings[2]).toBe(6);
      expect(value?.slotCheck).toEqual({ valid: true });
      await expect(
        seedDb.registrationCashbackAccrual.findUnique({
          where: { gameSessionId_userId: { gameSessionId: sessionId, userId } },
        }),
      ).resolves.toMatchObject({ qualifyingCount: 1 });
      await expectAllConnectionsReleased();
    }, 30_000);

    it('two concurrent transactions with cache misses both complete on a 2-connection pool', async () => {
      await setCashbackConfig(false, '10');
      const { cashbackConfig, timing } = services();
      const bothOpen = { count: 0 };
      const barrier = deferred();
      const run = () =>
        db.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT 1`;
            bothOpen.count += 1;
            if (bothOpen.count === 2) barrier.resolve();
            await barrier.promise;
            expect(pool.totalCount).toBe(2);
            expect(pool.idleCount).toBe(0);
            return Promise.all([
              cashbackConfig.getEffectiveConfig(tx),
              timing.getAutoCallIntervalSeconds(tx),
            ]);
          },
          { maxWait: 5_000, timeout: A_TIMEOUT_MS },
        );

      const results = await Promise.all([run(), run()]);

      expect(results).toEqual([
        [{ enabled: false, tiers: tiers('10') }, 6],
        [{ enabled: false, tiers: tiers('10') }, 6],
      ]);
      await expectAllConnectionsReleased();
    }, 30_000);

    it('a rolled-back reader leaves only the committed config cached', async () => {
      await setCashbackConfig(true, '15');
      const { cashbackConfig } = services();

      await expect(
        db.$transaction(async (tx) => {
          await lockGameSessionRow(tx, sessionId);
          await cashbackConfig.getEffectiveConfig(tx);
          throw new Error('rollback after config read');
        }),
      ).rejects.toThrow('rollback after config read');

      const committed =
        await seedDb.registrationCashbackConfig.findUniqueOrThrow({
          where: { id: REGISTRATION_CASHBACK_CONFIG_ID },
        });
      await expect(cashbackConfig.getEffectiveConfig()).resolves.toEqual({
        enabled: committed.enabled,
        tiers: committed.tiers,
      });
      await expectAllConnectionsReleased();
    }, 30_000);

    it('an update held open mid-transaction is not visible to readers or leaked into the cache', async () => {
      await setCashbackConfig(false, '10');
      const { cashbackConfig, auditLogService } = services();
      const updateWritten = deferred();
      const releaseUpdate = deferred();
      auditLogService.create.mockImplementation(async () => {
        updateWritten.resolve();
        await releaseUpdate.promise;
      });

      const readerOpen = deferred();
      const readNow = deferred();
      const reader = db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1`;
          readerOpen.resolve();
          await readNow.promise;
          return cashbackConfig.getEffectiveConfig(tx);
        },
        { maxWait: 5_000, timeout: 10_000 },
      );
      await readerOpen.promise;
      const update = cashbackConfig.updateConfig(
        {
          enabled: true,
          tiers: [{ minCartelasInSession: 50, rewardEtb: '25' }],
        } as never,
        userId,
      );
      await updateWritten.promise;

      readNow.resolve();
      await expect(reader).resolves.toEqual({
        enabled: false,
        tiers: tiers('10'),
      });

      releaseUpdate.resolve();
      await update;
      await expect(
        db.$transaction((tx) => cashbackConfig.getEffectiveConfig(tx)),
      ).resolves.toEqual({ enabled: true, tiers: tiers('25') });
      await expectAllConnectionsReleased();
    }, 30_000);
  },
);
