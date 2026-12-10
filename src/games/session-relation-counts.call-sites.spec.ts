import { findUnscopedRelationCount } from '../common/performance/relation-count-guard';
import { GameEngineService } from '../game-engine/game-engine.service';
import { BigGameRoundService } from './big-game-round.service';
import { GamesService } from './games.service';

/**
 * Call sites that used to put `_count` on a findFirst / findMany. Each must
 * now pass the relation-count guard and still return `_count` in the same
 * shape (active cartelas, called numbers, zeros when nothing matches).
 */
type Handler = (args: unknown) => unknown;

function recordingPrisma(handlers: Record<string, Handler>) {
  const calls: Array<{ key: string; args: unknown }> = [];
  const violations: string[] = [];
  const db = new Proxy(
    {},
    {
      get(_target, model: string) {
        return new Proxy(
          {},
          {
            get(_inner, operation: string) {
              return jest.fn((args: unknown) => {
                const key = `${model}.${operation}`;
                calls.push({ key, args });
                const modelName =
                  model.charAt(0).toUpperCase() + model.slice(1);
                const violation = findUnscopedRelationCount(
                  modelName,
                  operation,
                  args,
                );
                if (violation) violations.push(`${key}: ${violation}`);
                const handler = handlers[key];
                return Promise.resolve(handler ? handler(args) : null);
              });
            },
          },
        );
      },
    },
  );
  return { db, calls, violations };
}

function groupByIds(counts: Record<string, number>) {
  return (args: unknown) => {
    const ids = (args as { where: { gameSessionId: { in: string[] } } }).where
      .gameSessionId.in;
    return ids
      .filter((id) => counts[id] != null)
      .map((id) => ({ gameSessionId: id, _count: { _all: counts[id] } }));
  };
}

function buildGamesService(db: unknown) {
  const deps = Array.from({ length: 29 }, () => ({})) as unknown[];
  deps[0] = db;
  return new GamesService(
    ...(deps as ConstructorParameters<typeof GamesService>),
  );
}

type PrivateFinders = {
  findFirstOperationsSession(
    statuses: string[],
    isAdmin: boolean,
    excludeSlotIds?: string[],
  ): Promise<unknown>;
  findQueueReadySessions(
    excludeSlotIds: string[],
    isAdmin: boolean,
  ): Promise<unknown[]>;
  findRecentTerminalSession(after: Date, isAdmin: boolean): Promise<unknown>;
  findClaimedOperationalSlotSession(isAdmin: boolean): Promise<unknown>;
  findBlockingNonBigGameSession(isAdmin: boolean): Promise<unknown>;
  resolveBigGamePreviousRoundSummary(params: {
    gameSlotId: string;
    roundIndex: number;
    status: string;
  }): Promise<{ registeredCartelasCount: number } | null>;
};

describe('relation counts at former list _count call sites', () => {
  const cartelaCounts = { s1: 9, s3: 2 };
  const calledCounts = { s1: 40 };

  function baseHandlers(extra: Record<string, Handler> = {}) {
    return {
      'gameCartela.groupBy': groupByIds(cartelaCounts),
      'calledNumber.groupBy': groupByIds(calledCounts),
      ...extra,
    };
  }

  describe('GamesService operations finders', () => {
    it.each([
      [
        'findFirstOperationsSession',
        (f: PrivateFinders) => f.findFirstOperationsSession(['PLAYING'], true),
      ],
      [
        'findRecentTerminalSession',
        (f: PrivateFinders) => f.findRecentTerminalSession(new Date(), false),
      ],
      [
        'findClaimedOperationalSlotSession',
        (f: PrivateFinders) => f.findClaimedOperationalSlotSession(true),
      ],
      [
        'findBlockingNonBigGameSession',
        (f: PrivateFinders) => f.findBlockingNonBigGameSession(false),
      ],
    ])(
      '%s keeps the _count shape without a list _count',
      async (_name, run) => {
        const { db, calls, violations } = recordingPrisma(
          baseHandlers({
            'gameSession.findFirst': () => ({
              id: 's1',
              status: 'PLAYING',
              gameSlot: { id: 'slot-1' },
            }),
          }),
        );
        const finders = buildGamesService(db) as unknown as PrivateFinders;

        const session = await run(finders);

        expect(violations).toEqual([]);
        expect(session).toEqual({
          id: 's1',
          status: 'PLAYING',
          gameSlot: { id: 'slot-1' },
          _count: { gameCartelas: 9, calledNumbers: 40 },
        });
        expect(calls.map((call) => call.key)).toEqual([
          'gameSession.findFirst',
          'gameCartela.groupBy',
          'calledNumber.groupBy',
        ]);
      },
    );

    it('returns null and runs no count query when nothing matches', async () => {
      const { db, calls } = recordingPrisma(baseHandlers());
      const finders = buildGamesService(db) as unknown as PrivateFinders;

      expect(await finders.findFirstOperationsSession(['READY'], false)).toBe(
        null,
      );
      expect(calls.map((call) => call.key)).toEqual(['gameSession.findFirst']);
    });

    it('keeps admin-only fields in the admin projection', async () => {
      const { db, calls } = recordingPrisma(baseHandlers());
      const finders = buildGamesService(db) as unknown as PrivateFinders;

      await finders.findFirstOperationsSession(['READY'], true);
      await finders.findFirstOperationsSession(['READY'], false);

      const [adminArgs, playerArgs] = calls.map(
        (call) => call.args as { select: Record<string, unknown> },
      );
      expect(adminArgs.select.companyRevenue).toBe(true);
      expect(playerArgs.select.companyRevenue).toBeUndefined();
      expect(adminArgs.select.calledNumbers).toBeDefined();
    });

    it('findQueueReadySessions dedupes by slot first, then counts only kept sessions', async () => {
      const { db, calls, violations } = recordingPrisma(
        baseHandlers({
          'gameSession.findMany': () => [
            { id: 's1', gameSlot: { id: 'slot-1' } },
            { id: 's2', gameSlot: { id: 'slot-1' } },
            { id: 's3', gameSlot: { id: 'slot-2' } },
          ],
        }),
      );
      const finders = buildGamesService(db) as unknown as PrivateFinders;

      const sessions = await finders.findQueueReadySessions([], false);

      expect(violations).toEqual([]);
      expect(sessions).toEqual([
        {
          id: 's1',
          gameSlot: { id: 'slot-1' },
          _count: { gameCartelas: 9, calledNumbers: 40 },
        },
        {
          id: 's3',
          gameSlot: { id: 'slot-2' },
          _count: { gameCartelas: 2, calledNumbers: 0 },
        },
      ]);
      const countArgs = calls.find((call) => call.key === 'gameCartela.groupBy')
        ?.args as { where: { gameSessionId: { in: string[] } } };
      expect(countArgs.where.gameSessionId.in).toEqual(['s1', 's3']);
    });

    it('Big Game previous-round summary keeps registeredCartelasCount', async () => {
      const { db, violations } = recordingPrisma(
        baseHandlers({
          'gameSession.findFirst': () => ({
            id: 's3',
            roundIndex: 1,
            status: 'FINISHED',
            playCode: 'P1',
            finishedAt: null,
            prizeAmount: 0,
          }),
          'gameCartela.findMany': () => [],
          'bingoClaim.findMany': () => [],
          'gameSessionWinner.findMany': () => [],
        }),
      );
      const service = buildGamesService(db) as unknown as PrivateFinders & {
        resolveBigGameSessionWinners: () => Promise<unknown[]>;
      };
      service.resolveBigGameSessionWinners = () => Promise.resolve([]);

      const summary = await service.resolveBigGamePreviousRoundSummary({
        gameSlotId: 'slot-1',
        roundIndex: 2,
        status: 'READY',
      });

      expect(violations).toEqual([]);
      expect(summary?.registeredCartelasCount).toBe(2);
    });
  });

  describe('GameEngineService.startGame (already playing)', () => {
    it('emits the existing session with its counts and passes the guard', async () => {
      const { db, violations } = recordingPrisma(
        baseHandlers({
          'gameSession.findFirst': () => ({ id: 's1', status: 'PLAYING' }),
        }),
      );
      const realtime = {
        emitToSession: jest.fn(),
        emitToAdmin: jest.fn(),
        emitToPublicGames: jest.fn(),
        emitGameOperationUpdate: jest.fn(),
      };
      const deps = Array.from({ length: 18 }, () => ({})) as unknown[];
      deps[0] = db;
      deps[1] = realtime;
      const engine = new GameEngineService(
        ...(deps as ConstructorParameters<typeof GameEngineService>),
      );
      const serialize = jest
        .spyOn(jest.requireActual('./games.mapper'), 'serializeGameSession')
        .mockImplementation((session) => session);

      try {
        const payload = await engine.startGame('slot-1');
        expect(violations).toEqual([]);
        expect(payload).toMatchObject({
          id: 's1',
          _count: { gameCartelas: 9, calledNumbers: 40 },
        });
        expect(realtime.emitToAdmin).toHaveBeenCalled();
      } finally {
        serialize.mockRestore();
      }
    });
  });

  describe('BigGameRoundService', () => {
    function buildRoundService(db: unknown) {
      return new BigGameRoundService(
        db as never,
        {} as never,
        { emitGameOperationUpdate: jest.fn() } as never,
        {} as never,
        {} as never,
      );
    }

    it('startNextRoundNow reports clonedCount from active cartelas', async () => {
      const { db, violations } = recordingPrisma(
        baseHandlers({
          'gameSession.findFirst': () => ({
            id: 's3',
            roundIndex: 2,
            scheduledStartAt: null,
          }),
        }),
      );
      const service = buildRoundService(db) as unknown as Pick<
        BigGameRoundService,
        'startNextRoundNow'
      > & { emitSessionUpdated: () => Promise<void> };
      service.emitSessionUpdated = () => Promise.resolve();

      const result = await service.startNextRoundNow('slot-1', 'admin-1');

      expect(violations).toEqual([]);
      expect(result).toEqual({
        sessionId: 's3',
        roundIndex: 2,
        clonedCount: 2,
        actorId: 'admin-1',
      });
    });

    it('createNextRoundReadySession counts in the transaction before syncing carried cartelas', async () => {
      const {
        db: tx,
        calls,
        violations,
      } = recordingPrisma(
        baseHandlers({
          'gameSession.findFirst': () => ({ id: 's1' }),
        }),
      );
      const service = buildRoundService({}) as unknown as {
        syncCarriedCartelas: (txArg: unknown) => Promise<void>;
        createNextRoundReadySession: (
          txArg: unknown,
          params: Record<string, unknown>,
        ) => Promise<{ clonedCount: number; sessionId: string }>;
      };
      const order: string[] = [];
      service.syncCarriedCartelas = (txArg) => {
        expect(txArg).toBe(tx);
        order.push('sync');
        return Promise.resolve();
      };

      const result = await service.createNextRoundReadySession(tx, {
        slot: { id: 'slot-1' },
        previousSessionId: 's0',
        nextRoundIndex: 2,
      });
      order.unshift(...calls.map((call) => call.key));

      expect(violations).toEqual([]);
      expect(result).toEqual({
        sessionId: 's1',
        roundIndex: 2,
        clonedCount: 9,
      });
      expect(order).toEqual([
        'gameSession.findFirst',
        'gameCartela.groupBy',
        'sync',
      ]);
    });
  });
});
