import { Prisma } from '@prisma/client';
import { findUnscopedRelationCount } from '../common/performance/relation-count-guard';
import { GamePushNotificationsService } from '../notifications/game-push-notifications.service';
import { GameOperationRepairService } from './game-operation-repair.service';
import { GamesService } from './games.service';
import { PostGameRegistrationOpenerService } from './post-game-registration-opener.service';

/**
 * Background jobs and history endpoints that used a list `_count` (F5, F6):
 * decisions and payloads must be the same with scoped counts.
 */
function expectNoUnscopedCount(model: string, operation: string) {
  return (args: unknown) =>
    expect(findUnscopedRelationCount(model, operation, args)).toBeNull();
}

function groupByResult(counts: Record<string, number>) {
  return (args: { where: { gameSessionId: { in: string[] } } }) =>
    Promise.resolve(
      args.where.gameSessionId.in
        .filter((id) => counts[id] != null)
        .map((id) => ({ gameSessionId: id, _count: { _all: counts[id] } })),
    );
}

describe('PostGameRegistrationOpenerService soft-retire of non-head READY sessions', () => {
  function readySession(id: string, sortOrder: number, scheduled: boolean) {
    return {
      id,
      gameSlotId: `slot-${id}`,
      scheduledStartAt: scheduled ? new Date('2026-12-10T10:00:00Z') : null,
      gameSlot: {
        status: 'READY',
        category: 'NORMAL',
        sortOrder,
        operationMode: 'AUTO',
      },
    };
  }

  it('cancels only empty non-head sessions, counting active cartelas on the transaction', async () => {
    const order: string[] = [];
    const tx = {
      $queryRaw: jest.fn(() => Promise.resolve([{ locked: true }])),
      gameSession: {
        findFirst: jest.fn(() => Promise.resolve(null)),
        findMany: jest.fn((args: unknown) => {
          expectNoUnscopedCount('GameSession', 'findMany')(args);
          order.push('readySessions');
          return Promise.resolve([
            readySession('busy', 3, true),
            readySession('head', 1, true),
            readySession('empty', 2, true),
          ]);
        }),
        update: jest.fn(() => {
          order.push('update');
          return Promise.resolve({});
        }),
      },
      gameCartela: {
        groupBy: jest.fn(
          (args: { where: { gameSessionId: { in: string[] } } }) => {
            order.push('counts');
            return groupByResult({ busy: 3 })(args);
          },
        ),
      },
    };
    const timing = {
      getRegistrationDurationSeconds: jest.fn(() => Promise.resolve(60)),
      getAutoCallIntervalSeconds: jest.fn(() => Promise.resolve(5)),
    };
    const service = new PostGameRegistrationOpenerService(
      {} as never,
      timing as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const opened = await service.openNextAutoQueueRegistrationInTransaction(
      tx as never,
      { ignoreReviewGrace: true },
    );

    // Head already has a schedule, so nothing is opened, as before.
    expect(opened).toBeNull();
    expect(tx.gameCartela.groupBy).toHaveBeenCalledWith({
      by: ['gameSessionId'],
      where: {
        gameSessionId: { in: ['empty', 'busy'] },
        status: { not: 'CANCELLED' },
      },
      _count: { _all: true },
    });
    expect(tx.gameSession.update).toHaveBeenCalledTimes(1);
    expect(tx.gameSession.update).toHaveBeenCalledWith({
      where: { id: 'empty' },
      data: {
        status: 'CANCELLED',
        cancelledReason: 'not_queue_head',
        scheduledStartAt: null,
      },
    });
    expect(order).toEqual(['readySessions', 'counts', 'update']);
  });
});

describe('GameOperationRepairService.findInvalidReadySessions', () => {
  it('keeps the unfiltered registration count and the same invalid set', async () => {
    const prisma = {
      gameSession: {
        findMany: jest.fn((args: unknown) => {
          expectNoUnscopedCount('GameSession', 'findMany')(args);
          return Promise.resolve([
            {
              id: 'ok',
              gameSlotId: 'slot-ok',
              playCode: 'A',
              createdAt: new Date(0),
              gameSlot: {
                id: 'slot-ok',
                status: 'READY',
                category: 'NORMAL',
                operationMode: 'AUTO',
              },
            },
            {
              id: 'bad',
              gameSlotId: 'slot-bad',
              playCode: 'B',
              createdAt: new Date(0),
              gameSlot: {
                id: 'slot-bad',
                status: 'CANCELLED',
                category: 'NORMAL',
                operationMode: 'AUTO',
              },
            },
          ]);
        }),
      },
      gameCartela: { groupBy: jest.fn(groupByResult({ bad: 2 })) },
    };
    const lifecycleLogger = { invalidReadySessionDetected: jest.fn() };
    const service = new GameOperationRepairService(
      prisma as never,
      lifecycleLogger as never,
      {} as never,
    );

    const invalid = await service.findInvalidReadySessions();

    expect(invalid.map((session) => session.id)).toEqual(['bad']);
    expect(invalid[0]._count).toEqual({ gameCartelas: 2 });
    expect(prisma.gameCartela.groupBy).toHaveBeenCalledWith({
      by: ['gameSessionId'],
      where: { gameSessionId: { in: ['ok', 'bad'] } },
      _count: { _all: true },
    });
    expect(lifecycleLogger.invalidReadySessionDetected).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'bad',
        reason: 'cancelled_slot',
        hasRegistrations: true,
      }),
    );
  });
});

describe('GamePushNotificationsService.runBigGameReminderTick', () => {
  it('reads only reminder fields and sends the same push payload', async () => {
    const now = new Date('2026-12-10T06:00:00Z');
    const findMany = jest.fn((args: { select: Record<string, unknown> }) => {
      expectNoUnscopedCount('GameSession', 'findMany')(args);
      expect(args.select.gameCartelas).toBeUndefined();
      expect(args.select.gameCartelaReservations).toBeUndefined();
      return Promise.resolve([
        {
          id: 'big-1',
          gameSlotId: 'slot-big',
          playCode: 'BIG1',
          prizeAmount: new Prisma.Decimal('900'),
          scheduledStartAt: new Date('2026-12-10T14:00:00Z'),
          registrationOpensAt: new Date('2026-12-09T14:00:00Z'),
          gameSlot: {
            category: 'BIG_GAME',
            fixedPrizeAmount: new Prisma.Decimal('5000'),
          },
        },
      ]);
    });
    const service = new GamePushNotificationsService(
      {} as never,
      { gameSession: { findMany } } as never,
    );
    const broadcastPush = jest
      .spyOn(
        service as unknown as { broadcastPush: () => Promise<void> },
        'broadcastPush',
      )
      .mockResolvedValue(undefined);

    await service.runBigGameReminderTick(now);

    expect(broadcastPush).toHaveBeenCalledTimes(1);
    expect(broadcastPush).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'BIG_GAME_TODAY',
        route: '/games/big-game',
        entityId: 'big-1',
        data: {
          sessionId: 'big-1',
          slotId: 'slot-big',
          playCode: 'BIG1',
          gameCategory: 'BIG_GAME',
          scheduledStartAt: '2026-12-10T14:00:00.000Z',
          registrationOpensAt: '2026-12-09T14:00:00.000Z',
        },
      }),
    );
    expect(
      (broadcastPush.mock.calls[0] as unknown as [{ body: string }])[0].body,
    ).toContain('5000');
  });
});

describe('GamesService history endpoints', () => {
  function buildService(prisma: unknown) {
    const deps = Array.from({ length: 29 }, () => ({})) as unknown[];
    deps[0] = prisma;
    deps[13] = {
      run: (_meta: unknown, fn: () => Promise<unknown>) => fn(),
    };
    return new GamesService(
      ...(deps as ConstructorParameters<typeof GamesService>),
    );
  }

  function historyPrisma() {
    return {
      gameSession: {
        findMany: jest.fn((args: unknown) => {
          expectNoUnscopedCount('GameSession', 'findMany')(args);
          return Promise.resolve([{ id: 'h1' }, { id: 'h2' }]);
        }),
        count: jest.fn(() => Promise.resolve(2)),
      },
      gameCartela: {
        groupBy: jest.fn(groupByResult({ h1: 30 })),
        findMany: jest.fn(() => Promise.resolve([])),
      },
      calledNumber: { groupBy: jest.fn(groupByResult({ h1: 52, h2: 75 })) },
    };
  }

  it('getSessionsHistory serializes each session with scoped counts', async () => {
    const prisma = historyPrisma();
    const service = buildService(prisma);
    const serialized: unknown[] = [];
    jest
      .spyOn(jest.requireActual('./games.mapper'), 'serializeGameSession')
      .mockImplementation((session) => {
        serialized.push(session);
        return session;
      });

    const result = await service.getSessionsHistory({ page: 1, pageSize: 2 });

    expect(serialized).toEqual([
      { id: 'h1', _count: { gameCartelas: 30, calledNumbers: 52 } },
      { id: 'h2', _count: { gameCartelas: 0, calledNumbers: 75 } },
    ]);
    expect(result.items).toHaveLength(2);
    jest.restoreAllMocks();
  });

  it('getMyAttendedSessionsHistory serializes each session with scoped counts', async () => {
    const prisma = historyPrisma();
    const service = buildService(prisma);
    const serialized: unknown[] = [];
    jest
      .spyOn(
        jest.requireActual('./games.mapper'),
        'serializeMyAttendedHistoryItem',
      )
      .mockImplementation((session) => {
        serialized.push(session);
        return session;
      });

    await service.getMyAttendedSessionsHistory('user-1', {
      page: 1,
      pageSize: 2,
    });

    expect(serialized).toEqual([
      { id: 'h1', _count: { gameCartelas: 30, calledNumbers: 52 } },
      { id: 'h2', _count: { gameCartelas: 0, calledNumbers: 75 } },
    ]);
    jest.restoreAllMocks();
  });
});
