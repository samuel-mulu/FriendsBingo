import {
  gameSessionListSelect,
  gameSessionSelect,
  gameSlotBaseSelect,
  slotLatestSessionSelect,
  operationsSnapshotSessionListSelect,
  operationsSnapshotSessionSelect,
  registrationSessionMetricsSelect,
} from '../../games/games.select';
import { findUnscopedRelationCount } from './relation-count-guard';

describe('findUnscopedRelationCount', () => {
  it.each(['findMany', 'findFirst', 'findFirstOrThrow'])(
    'flags GameSession._count on %s',
    (operation) => {
      expect(
        findUnscopedRelationCount('GameSession', operation, {
          where: { status: 'READY' },
          select: operationsSnapshotSessionSelect,
        }),
      ).toBe('GameSession._count');
      expect(
        findUnscopedRelationCount('GameSession', operation, {
          include: { _count: true },
        }),
      ).toBe('GameSession._count');
    },
  );

  it.each(['findUnique', 'findUniqueOrThrow', 'update', 'create', 'upsert'])(
    'allows GameSession._count on single-row %s (id is pushed into the count)',
    (operation) => {
      expect(
        findUnscopedRelationCount('GameSession', operation, {
          where: { id: 'session-1' },
          select: registrationSessionMetricsSelect,
        }),
      ).toBeNull();
    },
  );

  it('allows list queries that use the count-free list selects', () => {
    expect(
      findUnscopedRelationCount('GameSession', 'findMany', {
        select: operationsSnapshotSessionListSelect,
      }),
    ).toBeNull();
    expect(
      findUnscopedRelationCount('GameSession', 'findFirst', {
        select: gameSessionListSelect,
      }),
    ).toBeNull();
  });

  it('flags a nested GameSlot.sessions _count on any operation', () => {
    // The pre-F4 slot select: latest session nested with a relation _count.
    const legacyGameSlotSelect = {
      ...gameSlotBaseSelect,
      sessions: {
        orderBy: { createdAt: 'desc' as const },
        take: 1,
        select: {
          ...slotLatestSessionSelect,
          _count: { select: { gameCartelas: true, calledNumbers: true } },
        },
      },
    };
    for (const operation of ['findUnique', 'findMany', 'update', 'create']) {
      expect(
        findUnscopedRelationCount('GameSlot', operation, {
          select: legacyGameSlotSelect,
        }),
      ).toBe('GameSlot.sessions._count');
    }
    expect(
      findUnscopedRelationCount('GameSlot', 'findMany', {
        select: gameSlotBaseSelect,
      }),
    ).toBeNull();
  });

  it('ignores other models, missing args and selects without _count', () => {
    expect(
      findUnscopedRelationCount('User', 'findMany', {
        select: { _count: true },
      }),
    ).toBeNull();
    expect(
      findUnscopedRelationCount('GameSession', 'findMany', undefined),
    ).toBe(null);
    expect(
      findUnscopedRelationCount('GameSession', 'findMany', {
        select: { id: true },
      }),
    ).toBeNull();
    expect(
      findUnscopedRelationCount('GameSlot', 'findMany', {
        select: { id: true, sessions: { select: { id: true } } },
      }),
    ).toBeNull();
  });

  it('confirms the shared full selects still carry _count for single-id reads', () => {
    expect(gameSessionSelect._count).toBeDefined();
    expect(operationsSnapshotSessionSelect._count).toBeDefined();
    expect('_count' in gameSessionListSelect).toBe(false);
    expect('_count' in operationsSnapshotSessionListSelect).toBe(false);
  });
});
