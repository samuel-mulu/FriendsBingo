import {
  CaptureColumnType,
  createSqlCaptureClient,
} from '../../test/utils/prisma-sql-capture';
import {
  gameSessionSelect,
  gameSlotSelect,
  sessionCartelaSummarySelect,
} from './games.select';

/**
 * The active-reservation filter used to bind `new Date()` once at module load,
 * so after hours of uptime every reservation looked "not expired". The cutoff
 * must now be the clock at the moment each query is built.
 */
describe('games.select active reservation cutoff', () => {
  const T1 = new Date('2026-12-10T10:00:00.000Z');
  const T2 = new Date('2026-12-10T16:30:00.000Z');

  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'queueMicrotask',
        'hrtime',
        'performance',
      ],
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function reservationCutoff(select: {
    gameCartelaReservations: { where: { expiresAt: { gt: Date } } };
  }) {
    return select.gameCartelaReservations.where.expiresAt.gt;
  }

  it('builds a fresh cutoff on every read for every shared select', () => {
    const latestSessionSelect = gameSlotSelect.sessions.select;

    for (const select of [
      gameSessionSelect,
      latestSessionSelect,
      sessionCartelaSummarySelect,
    ]) {
      jest.setSystemTime(T1);
      expect(reservationCutoff(select)).toEqual(T1);
      jest.setSystemTime(T2);
      expect(reservationCutoff(select)).toEqual(T2);
    }
  });

  it('keeps the same filter shape (ACTIVE and not yet expired)', () => {
    jest.setSystemTime(T1);
    expect(gameSessionSelect.gameCartelaReservations.where).toEqual({
      status: 'ACTIVE',
      expiresAt: { gt: T1 },
    });
  });

  it('sends the current time to PostgreSQL when Prisma builds the query', async () => {
    const { prisma, queries } = createSqlCaptureClient((query) =>
      /FROM "public"\."GameSession"/.test(query.sql)
        ? {
            columnNames: ['id'],
            columnTypes: [CaptureColumnType.Text],
            rows: [['session-1']],
          }
        : undefined,
    );

    const reservationArgsAt = async (now: Date) => {
      jest.setSystemTime(now);
      queries.length = 0;
      await prisma.gameSession.findUnique({
        where: { id: 'session-1' },
        select: sessionCartelaSummarySelect,
      });
      const reservationQuery = queries.find((query) =>
        query.sql.includes('FROM "public"."GameCartelaReservation"'),
      );
      expect(reservationQuery).toBeDefined();
      return reservationQuery!.args;
    };

    expect(await reservationArgsAt(T1)).toContainEqual(T1);
    expect(await reservationArgsAt(T2)).toContainEqual(T2);
  });
});
