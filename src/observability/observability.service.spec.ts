import { GameStatus } from '@prisma/client';
import { Namespace, Server } from 'socket.io';
import { ObservabilityService } from './observability.service';
import { RequestContextService } from './request-context.service';

type QueryHandler = (sql: string, params?: unknown[]) => Promise<unknown>;

function createService() {
  const service = new ObservabilityService(new RequestContextService());
  const warn = jest
    .spyOn(
      (service as unknown as { logger: { warn: (m: string) => void } }).logger,
      'warn',
    )
    .mockImplementation(() => undefined);
  return { service, warn };
}

function bindPool(service: ObservabilityService, handler: QueryHandler) {
  const query = jest.fn(handler);
  const pool = { query, totalCount: 3, idleCount: 1, waitingCount: 2 };
  service.bindPgPools({ query: pool, transaction: pool } as never);
  return query;
}

const series = (metrics: string, name: string) =>
  metrics.split('\n').filter((line) => line.startsWith(`${name}{`));

describe('ObservabilityService snapshot metrics', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Never attached to an HTTP server: in-memory adapter only, no open handles.
  const newServer = () => new Server();

  it('counts rooms of a namespaced gateway (the Namespace Nest binds)', async () => {
    const { service, warn } = createService();
    const namespace = newServer().of('/realtime');
    await namespace.adapter.addAll(
      's1',
      new Set(['s1', 'session:a', 'games:public']),
    );
    await namespace.adapter.addAll(
      's2',
      new Set(['s2', 'session:a', 'user:u2']),
    );
    // The original collector read `.sockets.adapter`, which a Namespace lacks.
    expect(
      (namespace.sockets as unknown as { adapter?: unknown }).adapter,
    ).toBeUndefined();

    service.bindSocketServer(namespace);
    const metrics = await service.getMetrics();

    expect(metrics).toContain(
      'friends_bingo_socket_rooms_active{room_type="session"} 1',
    );
    expect(metrics).toContain(
      'friends_bingo_socket_room_members{room_type="session"} 2',
    );
    expect(metrics).toContain(
      'friends_bingo_socket_rooms_active{room_type="public_games"} 1',
    );
    expect(metrics).toContain(
      'friends_bingo_socket_room_members{room_type="user"} 1',
    );
    expect(metrics).toContain(
      'friends_bingo_socket_rooms_active{room_type="other"} 0',
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('still counts rooms when a root Server is bound', async () => {
    const { service } = createService();
    const io = newServer();
    await io.sockets.adapter.addAll('s1', new Set(['s1', 'slot:x']));

    service.bindSocketServer(io);
    const metrics = await service.getMetrics();

    expect(metrics).toContain(
      'friends_bingo_socket_rooms_active{room_type="slot"} 1',
    );
    expect(metrics).toContain(
      'friends_bingo_socket_room_members{room_type="slot"} 1',
    );
  });

  it('reports zero rooms when no socket server is bound yet', async () => {
    const { service } = createService();

    const metrics = await service.getMetrics();

    expect(series(metrics, 'friends_bingo_socket_rooms_active')).toHaveLength(
      6,
    );
    expect(metrics).toContain(
      'friends_bingo_socket_rooms_active{room_type="session"} 0',
    );
  });

  it('a failing socket collector drops its series, logs, and keeps /metrics up', async () => {
    const { service, warn } = createService();
    const namespace = newServer().of('/realtime');
    await namespace.adapter.addAll('s1', new Set(['s1', 'session:a']));
    service.bindSocketServer(namespace);
    await service.getMetrics();

    const broken = Object.create(Namespace.prototype) as Namespace;
    Object.defineProperty(broken, 'adapter', {
      get() {
        throw new Error('adapter unavailable');
      },
    });
    service.bindSocketServer(broken);
    const metrics = await service.getMetrics();

    expect(series(metrics, 'friends_bingo_socket_rooms_active')).toEqual([]);
    expect(series(metrics, 'friends_bingo_socket_room_members')).toEqual([]);
    expect(metrics).toContain('friends_bingo_postgres_pool_clients');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('socket_rooms metrics: adapter unavailable'),
    );
  });

  it('counts active games with an enum-typed parameter', async () => {
    const { service, warn } = createService();
    const query = bindPool(service, async (sql) => {
      if (sql.includes('"GameSlot"')) return { rows: [{ count: '3' }] };
      if (sql.includes('"GameSession"')) return { rows: [{ count: '2' }] };
      return { rows: [] };
    });

    const metrics = await service.getMetrics();

    const activeCalls = query.mock.calls.filter(([sql]) =>
      sql.includes('COUNT(*)::text AS count FROM "Game'),
    );
    expect(activeCalls).toHaveLength(2);
    for (const [sql, params] of activeCalls) {
      expect(sql).toContain('"status" = ANY($1::"GameStatus"[])');
      expect(params).toEqual([
        [
          GameStatus.NEXT,
          GameStatus.READY,
          GameStatus.PLAYING,
          GameStatus.CHECKING,
          GameStatus.WINNER_WINDOW,
        ],
      ]);
    }
    expect(metrics).toContain('friends_bingo_game_slots_active 3');
    expect(metrics).toContain('friends_bingo_game_sessions_active 2');
    expect(warn).not.toHaveBeenCalled();
  });

  it('failed database collectors publish no healthy-looking values', async () => {
    const { service, warn } = createService();
    let healthy = true;
    bindPool(service, async (sql) => {
      if (!healthy) throw new Error('db unavailable');
      if (sql.includes('pg_stat_activity')) {
        return {
          rows: [{ state: 'active', wait_event_type: 'Lock', count: '14' }],
        };
      }
      return { rows: [{ count: '4' }] };
    });
    const first = await service.getMetrics();
    expect(first).toContain('friends_bingo_game_slots_active 4');
    expect(series(first, 'friends_bingo_postgres_backends')).toHaveLength(1);

    healthy = false;
    const metrics = await service.getMetrics();

    expect(metrics).toMatch(/^friends_bingo_game_slots_active Nan$/m);
    expect(metrics).toMatch(/^friends_bingo_game_sessions_active Nan$/m);
    expect(series(metrics, 'friends_bingo_postgres_backends')).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('active game metrics: db unavailable'),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('postgres backend metrics: db unavailable'),
    );
  });

  it('keeps existing metric names and labels', async () => {
    const { service } = createService();
    bindPool(service, async () => ({ rows: [{ count: '0' }] }));

    const metrics = await service.getMetrics();

    expect(metrics).toContain(
      'friends_bingo_postgres_pool_clients{pool="query",state="waiting"} 2',
    );
    expect(metrics).toContain('friends_bingo_nodejs_eventloop_lag_p99_seconds');
    expect(metrics).toContain('friends_bingo_game_slots_active');
    expect(metrics).toContain('friends_bingo_socket_rooms_active');
  });
});
