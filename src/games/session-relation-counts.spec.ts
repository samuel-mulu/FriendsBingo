import { createSqlCaptureClient } from '../../test/utils/prisma-sql-capture';
import { gameSessionListSelect, gameSessionSelect } from './games.select';
import {
  attachSessionRelationCounts,
  attachSessionRelationCountsToOne,
  loadSessionRelationCounts,
  withoutRelationCount,
} from './session-relation-counts';

function mockCountsDb(params: {
  cartelas?: Array<{ gameSessionId: string; count: number }>;
  called?: Array<{ gameSessionId: string; count: number }>;
}) {
  const toGroups = (rows: Array<{ gameSessionId: string; count: number }>) =>
    rows.map((row) => ({
      gameSessionId: row.gameSessionId,
      _count: { _all: row.count },
    }));
  const cartelaGroupBy = jest.fn(() =>
    Promise.resolve(toGroups(params.cartelas ?? [])),
  );
  const calledGroupBy = jest.fn(() =>
    Promise.resolve(toGroups(params.called ?? [])),
  );
  return {
    db: {
      gameCartela: { groupBy: cartelaGroupBy },
      calledNumber: { groupBy: calledGroupBy },
    },
    cartelaGroupBy,
    calledGroupBy,
  };
}

describe('session relation counts', () => {
  it('counts active cartelas and called numbers scoped to the given sessions', async () => {
    const { db, cartelaGroupBy, calledGroupBy } = mockCountsDb({
      cartelas: [{ gameSessionId: 's1', count: 7 }],
      called: [
        { gameSessionId: 's1', count: 12 },
        { gameSessionId: 's2', count: 3 },
      ],
    });

    const counts = await loadSessionRelationCounts(
      db as never,
      ['s1', 's2', 's1'],
      { gameCartelas: 'active', calledNumbers: true },
    );

    expect(Object.fromEntries(counts)).toEqual({
      s1: { gameCartelas: 7, calledNumbers: 12 },
      s2: { gameCartelas: 0, calledNumbers: 3 },
    });
    expect(cartelaGroupBy).toHaveBeenCalledWith({
      by: ['gameSessionId'],
      where: {
        gameSessionId: { in: ['s1', 's2'] },
        status: { not: 'CANCELLED' },
      },
      _count: { _all: true },
    });
    expect(calledGroupBy).toHaveBeenCalledWith({
      by: ['gameSessionId'],
      where: { gameSessionId: { in: ['s1', 's2'] } },
      _count: { _all: true },
    });
  });

  it("'all' keeps cancelled cartelas in the count (same as `gameCartelas: true`)", async () => {
    const { db, cartelaGroupBy, calledGroupBy } = mockCountsDb({});
    await loadSessionRelationCounts(db as never, ['s1'], {
      gameCartelas: 'all',
      calledNumbers: false,
    });

    expect(cartelaGroupBy).toHaveBeenCalledWith({
      by: ['gameSessionId'],
      where: { gameSessionId: { in: ['s1'] } },
      _count: { _all: true },
    });
    expect(calledGroupBy).not.toHaveBeenCalled();
  });

  it('runs no query for an empty id list or a null row', async () => {
    const { db, cartelaGroupBy, calledGroupBy } = mockCountsDb({});
    expect(
      await attachSessionRelationCounts(db as never, [], {
        gameCartelas: 'active',
        calledNumbers: true,
      }),
    ).toEqual([]);
    expect(
      await attachSessionRelationCountsToOne(db as never, null, {
        gameCartelas: 'active',
        calledNumbers: true,
      }),
    ).toBeNull();
    expect(cartelaGroupBy).not.toHaveBeenCalled();
    expect(calledGroupBy).not.toHaveBeenCalled();
  });

  it('attaches _count with exactly the requested keys, zero when missing', async () => {
    const { db } = mockCountsDb({
      cartelas: [{ gameSessionId: 'a', count: 4 }],
    });
    const rows = [
      { id: 'a', status: 'READY' },
      { id: 'b', status: 'READY' },
    ];

    const onlyCartelas = await attachSessionRelationCounts(db as never, rows, {
      gameCartelas: 'active',
      calledNumbers: false,
    });
    expect(onlyCartelas).toEqual([
      { id: 'a', status: 'READY', _count: { gameCartelas: 4 } },
      { id: 'b', status: 'READY', _count: { gameCartelas: 0 } },
    ]);

    const both = await attachSessionRelationCounts(db as never, rows, {
      gameCartelas: 'active',
      calledNumbers: true,
    });
    expect(both[1]._count).toEqual({ gameCartelas: 0, calledNumbers: 0 });
    // Input rows are not mutated.
    expect(rows[0]).toEqual({ id: 'a', status: 'READY' });
  });

  it('compiles to an indexed GROUP BY over only the given sessions', async () => {
    const { prisma, queries } = createSqlCaptureClient();
    await loadSessionRelationCounts(prisma, ['s1', 's2'], {
      gameCartelas: 'active',
      calledNumbers: true,
    });

    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(query.sql).toMatch(/"gameSessionId" IN \(\$1,\$2\)/);
      expect(query.sql).toContain('GROUP BY');
      expect(query.sql).not.toContain('LEFT JOIN');
    }
  });

  it('withoutRelationCount drops _count and keeps getter-based relations live', () => {
    const select = withoutRelationCount(gameSessionSelect);
    expect('_count' in select).toBe(false);
    const hasGetter = (target: object) =>
      typeof Object.getOwnPropertyDescriptor(target, 'gameCartelaReservations')
        ?.get === 'function';
    expect(hasGetter(select)).toBe(true);
    expect(hasGetter(gameSessionListSelect)).toBe(true);
    // Everything else is the same projection.
    expect(Object.keys(select).sort()).toEqual(
      Object.keys(gameSessionSelect)
        .filter((key) => key !== '_count')
        .sort(),
    );
  });
});
