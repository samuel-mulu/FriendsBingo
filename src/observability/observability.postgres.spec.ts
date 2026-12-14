import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { GameCategory, GameStatus, PrismaClient } from '@prisma/client';
import { ObservabilityService } from './observability.service';
import { RequestContextService } from './request-context.service';

/**
 * OPT-IN, DISPOSABLE POSTGRES ONLY (same guard as the claim fencing suite).
 * The active-game gauges must come from a query PostgreSQL accepts against the
 * "GameStatus" enum columns.
 */
const databaseUrl = process.env.BINGO_FENCING_TEST_DATABASE_URL;
const postgresDescribe = databaseUrl ? describe : describe.skip;

postgresDescribe('Observability active-game metrics (real Postgres)', () => {
  let pool: Pool;
  let db: PrismaClient;
  let slotId: string | undefined;

  const gauge = (metrics: string, name: string) => {
    const line = metrics.split('\n').find((l) => l.startsWith(`${name} `));
    return line ? Number(line.slice(name.length + 1)) : undefined;
  };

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
      application_name: 'phase2-r7-metrics',
    });
    db = new PrismaClient({ adapter: new PrismaPg(pool) });
    await db.$connect();
  });

  afterAll(async () => {
    if (!db) return;
    // Only objects created by this suite, in the hard-guarded isolated database.
    if (slotId) {
      await db.gameSession.deleteMany({ where: { gameSlotId: slotId } });
      await db.gameSlot.deleteMany({ where: { id: slotId } });
    }
    await db.$disconnect();
    await pool.end();
  });

  it('the previous text[] comparison is rejected by PostgreSQL', async () => {
    await expect(
      pool.query(
        'SELECT COUNT(*)::text AS count FROM "GameSlot" WHERE "status" = ANY($1::text[])',
        [['NEXT']],
      ),
    ).rejects.toThrow(/operator does not exist/);
  });

  it('publishes real active slot and session counts', async () => {
    const service = new ObservabilityService(new RequestContextService());
    const warn = jest
      .spyOn(
        (service as unknown as { logger: { warn: (m: string) => void } })
          .logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    service.bindPgPools({ query: pool, transaction: pool });

    const before = await service.getMetrics();
    const slotsBefore = gauge(before, 'friends_bingo_game_slots_active');
    const sessionsBefore = gauge(before, 'friends_bingo_game_sessions_active');

    const rule = await db.gameRule.upsert({
      where: { key: 'ONE_LINE' },
      update: {},
      create: { key: 'ONE_LINE', name: 'ONE_LINE', sortOrder: 1 },
    });
    const id = randomUUID().slice(0, 8);
    const slot = await db.gameSlot.create({
      data: {
        staticCode: `R7-${id}`,
        name: 'R7 metrics',
        category: GameCategory.NORMAL,
        gameType: 'ONE_LINE',
        gameRuleId: rule.id,
        status: GameStatus.READY,
      },
    });
    slotId = slot.id;
    await db.gameSession.create({
      data: {
        gameSlotId: slot.id,
        gameRuleId: rule.id,
        playCode: `R7-${id}`,
        status: GameStatus.WINNER_WINDOW,
      },
    });

    const after = await service.getMetrics();

    expect(Number.isInteger(slotsBefore)).toBe(true);
    expect(Number.isInteger(sessionsBefore)).toBe(true);
    expect(gauge(after, 'friends_bingo_game_slots_active')).toBe(
      slotsBefore! + 1,
    );
    expect(gauge(after, 'friends_bingo_game_sessions_active')).toBe(
      sessionsBefore! + 1,
    );
    expect(
      after
        .split('\n')
        .some((line) => line.startsWith('friends_bingo_postgres_backends{')),
    ).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});
