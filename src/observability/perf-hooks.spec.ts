import { lockGameSessionRow } from '../games/game-row-lock';
import { ObservabilityService } from './observability.service';
import {
  observeSchedulerTick,
  recordCacheEvent,
  setPerfHooksSink,
} from './perf-hooks';

function spySink() {
  return {
    recordCacheEvent: jest.fn(),
    observeSchedulerTick: jest.fn(),
    recordSchedulerTickSkipped: jest.fn(),
    observeRowLockWait: jest.fn(),
  };
}

describe('perf-hooks', () => {
  afterEach(() => setPerfHooksSink(null));

  it('are no-ops without a sink', async () => {
    setPerfHooksSink(null);
    const tick = jest.fn(() => Promise.resolve());
    expect(() => recordCacheEvent('operations', 'hit')).not.toThrow();
    await observeSchedulerTick('job-a', tick);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it('times each tick and counts ticks fired while one is still running', async () => {
    const sink = spySink();
    setPerfHooksSink(sink);
    let release!: () => void;
    const slowTick = jest.fn(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const overlapTick = jest.fn(() => Promise.resolve());

    const first = observeSchedulerTick('job-b', slowTick);
    // The service's own guard still runs: the overlapping tick is called.
    await observeSchedulerTick('job-b', overlapTick);
    expect(overlapTick).toHaveBeenCalledTimes(1);
    expect(sink.recordSchedulerTickSkipped).toHaveBeenCalledWith('job-b');
    expect(sink.observeSchedulerTick).not.toHaveBeenCalled();

    release();
    await first;
    expect(sink.observeSchedulerTick).toHaveBeenCalledWith(
      'job-b',
      expect.any(Number),
    );

    // Running flag is cleared, so the next tick is timed again.
    await observeSchedulerTick('job-b', overlapTick);
    expect(sink.observeSchedulerTick).toHaveBeenCalledTimes(2);
  });

  it('propagates tick errors unchanged and still clears the running flag', async () => {
    const sink = spySink();
    setPerfHooksSink(sink);
    await expect(
      observeSchedulerTick('job-c', () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
    await observeSchedulerTick('job-c', () => Promise.resolve());
    expect(sink.recordSchedulerTickSkipped).not.toHaveBeenCalled();
    expect(sink.observeSchedulerTick).toHaveBeenCalledTimes(2);
  });

  it('records row-lock waits on success and on failure', async () => {
    const sink = spySink();
    setPerfHooksSink(sink);

    await expect(
      lockGameSessionRow(
        { $queryRaw: jest.fn(() => Promise.resolve([{ id: 's1' }])) } as never,
        's1',
      ),
    ).resolves.toBe(true);
    await expect(
      lockGameSessionRow(
        {
          $queryRaw: jest.fn(() => Promise.reject(new Error('lock timeout'))),
        } as never,
        's1',
      ),
    ).rejects.toThrow('lock timeout');

    expect(sink.observeRowLockWait).toHaveBeenCalledTimes(2);
    expect(sink.observeRowLockWait).toHaveBeenCalledWith(
      'game_session',
      expect.any(Number),
    );
  });
});

describe('ObservabilityService diagnostics', () => {
  const requestContext = { getRequestIdForLog: () => 'req-1' };
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
    setPerfHooksSink(null);
  });

  it('registers itself as the sink and exposes the new metrics', async () => {
    const service = new ObservabilityService(requestContext as never);

    recordCacheEvent('operations', 'hit');
    recordCacheEvent('registration_state', 'miss_generation');
    await observeSchedulerTick('auto_start', () => Promise.resolve());
    service.recordUnscopedRelationCount('GameSession', 'findMany', 'x');

    const metrics = await service.getMetrics();
    expect(metrics).toContain(
      'friends_bingo_cache_events_total{cache="operations",event="hit"} 1',
    );
    expect(metrics).toContain(
      'friends_bingo_cache_events_total{cache="registration_state",event="miss_generation"} 1',
    );
    expect(metrics).toContain(
      'friends_bingo_scheduler_tick_duration_seconds_count{job="auto_start"} 1',
    );
    expect(metrics).toContain(
      'friends_bingo_prisma_unscoped_relation_count_total{model="gamesession",action="findmany",pattern="x"} 1',
    );
  });

  it('caps slow-query log lines per minute but counts every slow query', async () => {
    process.env.PRISMA_SLOW_QUERY_THRESHOLD_MS = '100';
    process.env.PERF_SLOW_QUERY_LOG_MAX_PER_MINUTE = '2';
    const service = new ObservabilityService(requestContext as never);
    const warn = jest
      .spyOn(
        (service as unknown as { logger: { warn: () => void } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);

    for (let i = 0; i < 5; i += 1) {
      service.recordPrismaQuery('GameSession', 'findMany', 500);
    }

    expect(warn).toHaveBeenCalledTimes(2);
    expect(await service.getMetrics()).toContain(
      'friends_bingo_prisma_slow_queries_total{model="gamesession",action="findmany"} 5',
    );
  });

  it('samples pg_stat_activity on scrape and tolerates failures', async () => {
    const service = new ObservabilityService(requestContext as never);
    const query = jest.fn((sql: string) =>
      Promise.resolve(
        sql.includes('pg_stat_activity')
          ? {
              rows: [
                { state: 'active', wait_event_type: 'Lock', count: '3' },
                { state: 'idle', wait_event_type: 'Client', count: '9' },
              ],
            }
          : { rows: [{ count: '0' }] },
      ),
    );
    const pool = { query, totalCount: 10, idleCount: 5, waitingCount: 0 };
    service.bindPgPools({ query: pool, transaction: pool } as never);

    const metrics = await service.getMetrics();
    expect(metrics).toContain(
      'friends_bingo_postgres_backends{state="active",wait_event_type="lock"} 3',
    );
    expect(metrics).toContain(
      'friends_bingo_postgres_backends{state="idle",wait_event_type="client"} 9',
    );

    query.mockImplementation(() => Promise.reject(new Error('down')));
    jest
      .spyOn(
        (service as unknown as { logger: { warn: () => void } }).logger,
        'warn',
      )
      .mockImplementation(() => undefined);
    await expect(service.getMetrics()).resolves.toEqual(expect.any(String));
  });
});
