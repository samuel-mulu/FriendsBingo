import { Prisma } from '@prisma/client';
import { createSqlCaptureClient } from '../../test/utils/prisma-sql-capture';
import { findUnscopedRelationCount } from '../common/performance/relation-count-guard';
import { attachLatestSession, attachLatestSessions } from './game-slot-loader';
import {
  serializeGameSlot,
  serializeGameSlotForPlayer,
  toPlayerGameSlot,
} from './games.mapper';
import type { GameSlotRecord } from './games.select';

const D = (value: string) => new Prisma.Decimal(value);

function slotRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    staticCode: `CODE-${id}`,
    name: `Slot ${id}`,
    gameType: 'FULL_HOUSE',
    gameRuleId: 'rule-1',
    status: 'NEXT',
    entryFee: D('10'),
    prizePerCartela: D('8'),
    category: 'NORMAL',
    fixedPrizeAmount: null,
    maxCartelasPerPlayer: 4,
    removeAfterFinish: false,
    roundCount: 1,
    roundPrizes: null,
    roundGameRuleIds: null,
    interRoundDelaySeconds: null,
    currentRound: 1,
    forceBigGameEnabled: false,
    forceBigGameCartelaCount: null,
    sortOrder: 3,
    operationMode: 'AUTO',
    registrationDurationSeconds: 60,
    autoCallIntervalSeconds: 5,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    gameRule: {
      id: 'rule-1',
      key: 'FULL_HOUSE',
      name: 'Full house',
      description: null,
      isActive: true,
      sortOrder: 1,
    },
    ...overrides,
  };
}

function latestSessionRow(id: string, slotId: string, status: string) {
  return {
    id,
    gameSlotId: slotId,
    playCode: `PLAY-${id}`,
    entryFee: D('10'),
    prizePerCartela: D('8'),
    companyFeePerCartela: D('2'),
    prizeAmount: D('96'),
    companyRevenue: D('24'),
    status,
    startedAt: new Date('2026-12-10T10:00:00Z'),
    finishedAt: null,
    winnerCartelaId: null,
    noWinnerGraceEndsAt: null,
    noWinnerReason: null,
    winnerWindowStartedAt: null,
    winnerWindowEndsAt: null,
    prizeFinalizedAt: null,
    registrationOpensAt: new Date('2026-12-10T09:58:00Z'),
    scheduledStartAt: new Date('2026-12-10T10:00:00Z'),
    nextRoundStartsAt: null,
    roundIndex: 1,
    createdAt: new Date('2026-12-10T09:58:00Z'),
    updatedAt: new Date('2026-12-10T10:00:00Z'),
  };
}

function mockLoaderDb(params: {
  latestBySlot: Record<string, ReturnType<typeof latestSessionRow>>;
  cartelaCounts?: Record<string, number>;
  calledCounts?: Record<string, number>;
}) {
  const statements: string[] = [];
  const groups = (counts: Record<string, number>) => (args: unknown) => {
    const ids = (args as { where: { gameSessionId: { in: string[] } } }).where
      .gameSessionId.in;
    return Promise.resolve(
      ids
        .filter((id) => counts[id] != null)
        .map((id) => ({ gameSessionId: id, _count: { _all: counts[id] } })),
    );
  };
  const db = {
    $queryRaw: jest.fn((_strings: TemplateStringsArray, slotIds: string[]) => {
      statements.push('latestIds');
      return Promise.resolve(
        slotIds
          .filter((slotId) => params.latestBySlot[slotId])
          .map((slotId) => ({ id: params.latestBySlot[slotId].id })),
      );
    }),
    gameSession: {
      findMany: jest.fn((args: { where: { id: { in: string[] } } }) => {
        statements.push('sessions');
        expect(findUnscopedRelationCount('GameSession', 'findMany', args)).toBe(
          null,
        );
        return Promise.resolve(
          Object.values(params.latestBySlot).filter((session) =>
            args.where.id.in.includes(session.id),
          ),
        );
      }),
    },
    gameCartela: {
      groupBy: jest.fn((args: unknown) => {
        statements.push('cartelaCounts');
        return groups(params.cartelaCounts ?? {})(args);
      }),
    },
    calledNumber: {
      groupBy: jest.fn((args: unknown) => {
        statements.push('calledCounts');
        return groups(params.calledCounts ?? {})(args);
      }),
    },
  };
  return { db, statements };
}

describe('game-slot-loader', () => {
  it('attaches the latest session with counts, or [] for slots without one', async () => {
    const { db } = mockLoaderDb({
      latestBySlot: { a: latestSessionRow('s-a', 'a', 'PLAYING') },
      cartelaCounts: { 's-a': 12 },
      calledCounts: { 's-a': 30 },
    });

    const slots = await attachLatestSessions(db as never, [
      slotRow('a'),
      slotRow('b'),
    ]);

    expect(slots[0].sessions).toEqual([
      {
        ...latestSessionRow('s-a', 'a', 'PLAYING'),
        _count: { gameCartelas: 12, calledNumbers: 30 },
      },
    ]);
    expect(slots[1].sessions).toEqual([]);
    expect(slots.map((slot) => slot.id)).toEqual(['a', 'b']);
  });

  it('uses a fixed number of statements however many slots are loaded (no N+1)', async () => {
    const latestBySlot: Record<
      string,
      ReturnType<typeof latestSessionRow>
    > = {};
    const slots = Array.from({ length: 25 }, (_, index) => {
      latestBySlot[`slot-${index}`] = latestSessionRow(
        `session-${index}`,
        `slot-${index}`,
        'FINISHED',
      );
      return slotRow(`slot-${index}`);
    });
    const { db, statements } = mockLoaderDb({ latestBySlot });

    const loaded = await attachLatestSessions(db as never, slots);

    expect(loaded).toHaveLength(25);
    expect(statements.sort()).toEqual(
      ['calledCounts', 'cartelaCounts', 'latestIds', 'sessions'].sort(),
    );
  });

  it('runs nothing for an empty list or a null slot, and stops early when no slot has sessions', async () => {
    const { db, statements } = mockLoaderDb({ latestBySlot: {} });
    expect(await attachLatestSessions(db as never, [])).toEqual([]);
    expect(await attachLatestSession(db as never, null)).toBeNull();
    expect(statements).toEqual([]);

    const single = await attachLatestSession(db as never, slotRow('new'));
    expect(single?.sessions).toEqual([]);
    expect(statements).toEqual(['latestIds']);
  });

  it('sends one parameterised statement that skips empty slots before the newest-session search', async () => {
    const { prisma, queries } = createSqlCaptureClient();
    await attachLatestSessions(prisma, [slotRow('a'), slotRow('b')]);

    expect(queries).toHaveLength(1);
    const [query] = queries;
    expect(query.args).toEqual([['a', 'b']]);
    expect(query.sql).toContain('MATERIALIZED');
    expect(query.sql).toContain('EXISTS');
    expect(query.sql).toContain('CROSS JOIN LATERAL');
    expect(query.sql).toMatch(/ORDER BY s\."createdAt" DESC\s+LIMIT 1/);
  });

  describe('slot payload equivalence with the previous nested select', () => {
    /**
     * The record the old `gameSlotSelect` produced: same latest session plus
     * `_count`, and nested cartela / reservation lists nothing read.
     */
    function legacyRecord(
      slot: ReturnType<typeof slotRow>,
      latest: ReturnType<typeof latestSessionRow> | null,
      counts: { gameCartelas: number; calledNumbers: number },
    ) {
      return {
        ...slot,
        sessions: latest
          ? [
              {
                ...latest,
                _count: counts,
                gameCartelas: [
                  {
                    id: 'gc-1',
                    cartelaId: 'c-1',
                    userId: 'u-1',
                    status: 'REGISTERED',
                    isWinner: false,
                    paymentSource: 'WALLET',
                    cartela: { id: 'c-1', number: 7 },
                  },
                ],
                gameCartelaReservations: [],
              },
            ]
          : [],
      } as unknown as GameSlotRecord;
    }

    const statuses = [
      'READY',
      'PLAYING',
      'CHECKING',
      'WINNER_WINDOW',
      'FINISHED',
      'NO_WINNER',
      'CANCELLED',
    ];

    it.each([...statuses, 'none'])(
      'admin and player slot payloads are identical (latest session: %s)',
      async (status) => {
        const slot = slotRow('slot-1');
        const latest =
          status === 'none'
            ? null
            : latestSessionRow('session-9', 'slot-1', status);
        const counts = { gameCartelas: 17, calledNumbers: 41 };
        const { db } = mockLoaderDb({
          latestBySlot: latest ? { 'slot-1': latest } : {},
          cartelaCounts: latest ? { 'session-9': 17 } : {},
          calledCounts: latest ? { 'session-9': 41 } : {},
        });

        const loaded = (await attachLatestSession(
          db as never,
          slot,
        )) as unknown as GameSlotRecord;
        const legacy = legacyRecord(slot, latest, counts);

        expect(serializeGameSlot(loaded)).toEqual(serializeGameSlot(legacy));
        expect(toPlayerGameSlot(serializeGameSlot(loaded))).toEqual(
          toPlayerGameSlot(serializeGameSlot(legacy)),
        );
        expect(serializeGameSlotForPlayer(loaded)).toEqual(
          serializeGameSlotForPlayer(legacy),
        );
      },
    );

    it('is identical for a Big Game slot on a later round', async () => {
      const slot = slotRow('big', {
        category: 'BIG_GAME',
        roundCount: 3,
        currentRound: 2,
        roundPrizes: ['1000', '2000', '5000'],
        fixedPrizeAmount: D('5000'),
      });
      const latest = {
        ...latestSessionRow('round-2', 'big', 'READY'),
        roundIndex: 2,
      };
      const { db } = mockLoaderDb({
        latestBySlot: { big: latest },
        cartelaCounts: { 'round-2': 250 },
      });

      const loaded = (await attachLatestSession(
        db as never,
        slot,
      )) as unknown as GameSlotRecord;
      const legacy = legacyRecord(slot, latest, {
        gameCartelas: 250,
        calledNumbers: 0,
      });

      expect(serializeGameSlot(loaded)).toEqual(serializeGameSlot(legacy));
    });
  });
});
