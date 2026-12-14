import { Injectable, Logger } from '@nestjs/common';
import { GameStatus } from '@prisma/client';
import type { Pool } from 'pg';
import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry,
} from 'prom-client';
import { Namespace, type Server } from 'socket.io';
import {
  type CacheName,
  type PerfHooksSink,
  type RowLockName,
  setPerfHooksSink,
} from './perf-hooks';
import { RequestContextService } from './request-context.service';

type SocketAuthType = 'authenticated' | 'guest';
type ReconnectScope = 'user' | 'device';
type PoolName = 'query' | 'transaction';
type RoomType =
  | 'admin'
  | 'other'
  | 'public_games'
  | 'session'
  | 'slot'
  | 'user';

interface SocketTrackingState {
  authType: SocketAuthType;
  deviceKey?: string;
  userKey?: string;
}

const ROOM_TYPES: readonly RoomType[] = [
  'public_games',
  'session',
  'slot',
  'user',
  'admin',
  'other',
];
const SOCKET_RECONNECT_WINDOW_MS = 60_000;
const UNSCOPED_RELATION_COUNT_LOG_INTERVAL_MS = 60_000;
const ACTIVE_GAME_STATUSES: GameStatus[] = [
  GameStatus.NEXT,
  GameStatus.READY,
  GameStatus.PLAYING,
  GameStatus.CHECKING,
  GameStatus.WINNER_WINDOW,
];

@Injectable()
export class ObservabilityService implements PerfHooksSink {
  readonly contentType: string;
  readonly prismaSlowQueryThresholdMs: number;

  private readonly logger = new Logger(ObservabilityService.name);
  private readonly registry = new Registry();
  private readonly activeSockets = new Map<string, SocketTrackingState>();
  private readonly lastDisconnectByDeviceKey = new Map<string, number>();
  private readonly lastDisconnectByUserKey = new Map<string, number>();
  private readonly pgPools = new Map<PoolName, Pool>();
  private readonly unscopedRelationCountLoggedAt = new Map<string, number>();
  private readonly slowQueryLogSampleRate = resolveSlowQueryLogSampleRate();
  private readonly slowQueryLogMaxPerMinute = resolveSlowQueryLogMaxPerMinute();
  private slowQueryLogWindowStartedAtMs = 0;
  private slowQueryLogsInWindow = 0;
  private slowQueryLogsSuppressed = 0;
  // A namespaced gateway (/realtime) binds its Namespace, not the root Server.
  private socketServer: Server | Namespace | null = null;

  private readonly httpRequestsTotal = new Counter({
    name: 'friends_bingo_http_requests_total',
    help: 'Total HTTP requests.',
    labelNames: ['method', 'route', 'status'] as const,
    registers: [this.registry],
  });

  private readonly httpRequestDuration = new Histogram({
    name: 'friends_bingo_http_request_duration_seconds',
    help: 'HTTP request duration in seconds.',
    labelNames: ['method', 'route', 'status'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  private readonly httpRequestsActive = new Gauge({
    name: 'friends_bingo_http_requests_active',
    help: 'Current in-flight HTTP requests.',
    registers: [this.registry],
  });

  private readonly operationsCurrentRequestsTotal = new Counter({
    name: 'friends_bingo_operations_current_requests_total',
    help: 'Total requests to GET /games/operations/current.',
    registers: [this.registry],
  });

  private readonly operationsCurrentRequestsActive = new Gauge({
    name: 'friends_bingo_operations_current_requests_active',
    help: 'Current in-flight requests to GET /games/operations/current.',
    registers: [this.registry],
  });

  private readonly registrationStateResponseSize = new Histogram({
    name: 'friends_bingo_registration_state_response_size_bytes',
    help: 'Registration-state response size in bytes.',
    labelNames: ['view'] as const,
    buckets: [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072],
    registers: [this.registry],
  });

  private readonly socketConnectionsActive = new Gauge({
    name: 'friends_bingo_socket_connections_active',
    help: 'Current active Socket.IO connections.',
    registers: [this.registry],
  });

  private readonly socketConnectionsByAuth = new Gauge({
    name: 'friends_bingo_socket_connections_by_auth',
    help: 'Current active Socket.IO connections by auth state.',
    labelNames: ['auth'] as const,
    registers: [this.registry],
  });

  private readonly socketConnectionsTotal = new Counter({
    name: 'friends_bingo_socket_connections_total',
    help: 'Total Socket.IO connections.',
    labelNames: ['auth'] as const,
    registers: [this.registry],
  });

  private readonly socketDisconnectionsTotal = new Counter({
    name: 'friends_bingo_socket_disconnections_total',
    help: 'Total Socket.IO disconnections by reason.',
    labelNames: ['auth', 'reason'] as const,
    registers: [this.registry],
  });

  private readonly socketReconnectsTotal = new Counter({
    name: 'friends_bingo_socket_reconnects_total',
    help: 'Detected Socket.IO reconnects.',
    labelNames: ['auth', 'detected_by'] as const,
    registers: [this.registry],
  });

  private readonly socketRoomsActive = new Gauge({
    name: 'friends_bingo_socket_rooms_active',
    help: 'Active Socket.IO rooms by normalized room type.',
    labelNames: ['room_type'] as const,
    registers: [this.registry],
  });

  private readonly socketRoomMembers = new Gauge({
    name: 'friends_bingo_socket_room_members',
    help: 'Socket.IO room members aggregated by normalized room type.',
    labelNames: ['room_type'] as const,
    registers: [this.registry],
  });

  private readonly prismaQueryDuration = new Histogram({
    name: 'friends_bingo_prisma_query_duration_seconds',
    help: 'Prisma query duration in seconds.',
    labelNames: ['model', 'action'] as const,
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  private readonly prismaSlowQueriesTotal = new Counter({
    name: 'friends_bingo_prisma_slow_queries_total',
    help: 'Total Prisma slow queries above the configured threshold.',
    labelNames: ['model', 'action'] as const,
    registers: [this.registry],
  });

  private readonly prismaUnscopedRelationCountTotal = new Counter({
    name: 'friends_bingo_prisma_unscoped_relation_count_total',
    help: 'Prisma queries whose relation _count aggregates a whole table (see relation-count-guard.ts).',
    labelNames: ['model', 'action', 'pattern'] as const,
    registers: [this.registry],
  });

  private readonly cacheEventsTotal = new Counter({
    name: 'friends_bingo_cache_events_total',
    help: 'In-process cache events (hit, miss_*, coalesced, store, skip_write, invalidate).',
    labelNames: ['cache', 'event'] as const,
    registers: [this.registry],
  });

  private readonly schedulerTickDuration = new Histogram({
    name: 'friends_bingo_scheduler_tick_duration_seconds',
    help: 'In-process scheduler tick duration in seconds.',
    labelNames: ['job'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [this.registry],
  });

  private readonly schedulerTickSkippedTotal = new Counter({
    name: 'friends_bingo_scheduler_tick_skipped_total',
    help: 'Scheduler ticks that fired while the previous tick was still running.',
    labelNames: ['job'] as const,
    registers: [this.registry],
  });

  private readonly rowLockWait = new Histogram({
    name: 'friends_bingo_row_lock_wait_seconds',
    help: 'Time to acquire a SELECT ... FOR UPDATE row lock, in seconds.',
    labelNames: ['lock'] as const,
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15],
    registers: [this.registry],
  });

  private readonly postgresBackends = new Gauge({
    name: 'friends_bingo_postgres_backends',
    help: 'PostgreSQL client backends of this database by state and wait event type (sampled on scrape).',
    labelNames: ['state', 'wait_event_type'] as const,
    registers: [this.registry],
  });

  private readonly postgresPoolClients = new Gauge({
    name: 'friends_bingo_postgres_pool_clients',
    help: 'PostgreSQL pool client counts by pool and state.',
    labelNames: ['pool', 'state'] as const,
    registers: [this.registry],
  });

  private readonly pushBatchDuration = new Histogram({
    name: 'friends_bingo_push_batch_duration_seconds',
    help: 'Push notification batch duration in seconds.',
    labelNames: ['operation'] as const,
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [this.registry],
  });

  private readonly pushDeliveriesTotal = new Counter({
    name: 'friends_bingo_push_deliveries_total',
    help: 'Push notification delivery attempts by result.',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  private readonly activeGameSlots = new Gauge({
    name: 'friends_bingo_game_slots_active',
    help: 'Current active game slot count.',
    registers: [this.registry],
  });

  private readonly activeGameSessions = new Gauge({
    name: 'friends_bingo_game_sessions_active',
    help: 'Current active game session count.',
    registers: [this.registry],
  });

  private readonly bingoClaimsTotal = new Counter({
    name: 'friends_bingo_bingo_claims_total',
    help: 'Bingo claim decisions by status and branch.',
    labelNames: ['status', 'branch'] as const,
    registers: [this.registry],
  });

  private readonly bingoClaimDuration = new Histogram({
    name: 'friends_bingo_bingo_claim_duration_seconds',
    help: 'Bingo claim HTTP processing duration in seconds.',
    labelNames: ['status', 'branch'] as const,
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  private readonly bingoClaimTransactionDuration = new Histogram({
    name: 'friends_bingo_bingo_claim_transaction_duration_seconds',
    help: 'Bingo claim database transaction duration in seconds.',
    labelNames: ['branch'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  private readonly bingoClaimFailuresTotal = new Counter({
    name: 'friends_bingo_bingo_claim_failures_total',
    help: 'Bingo claim failures by reason class.',
    labelNames: ['reason_class'] as const,
    registers: [this.registry],
  });

  private readonly socketRoomJoinFailuresTotal = new Counter({
    name: 'friends_bingo_socket_room_join_failures_total',
    help: 'Socket.IO game room join failures.',
    registers: [this.registry],
  });

  private readonly winnerWindowFinalizationDuration = new Histogram({
    name: 'friends_bingo_winner_window_finalization_duration_seconds',
    help: 'Winner-window finalization duration in seconds.',
    labelNames: ['result'] as const,
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [this.registry],
  });

  private readonly winnerWindowFinalizationFailuresTotal = new Counter({
    name: 'friends_bingo_winner_window_finalization_failures_total',
    help: 'Winner-window finalization failures.',
    registers: [this.registry],
  });

  private readonly winnerWindowDeadlineLag = new Histogram({
    name: 'friends_bingo_winner_window_deadline_lag_seconds',
    help: 'Lag between winner-window deadline and finalization start.',
    buckets: [0, 0.25, 0.5, 1, 2, 5, 10, 30, 60],
    registers: [this.registry],
  });

  constructor(private readonly requestContext: RequestContextService) {
    this.prismaSlowQueryThresholdMs = resolveSlowQueryThresholdMs();
    collectDefaultMetrics({
      register: this.registry,
      prefix: 'friends_bingo_',
      eventLoopMonitoringPrecision: 20,
    });
    this.contentType = this.registry.contentType;
    setPerfHooksSink(this);
  }

  recordCacheEvent(cache: CacheName, event: string): void {
    this.cacheEventsTotal.inc({ cache, event: sanitizeMetricLabel(event) });
  }

  observeSchedulerTick(job: string, durationSeconds: number): void {
    this.schedulerTickDuration.observe(
      { job: sanitizeMetricLabel(job) },
      Math.max(durationSeconds, 0),
    );
  }

  recordSchedulerTickSkipped(job: string): void {
    this.schedulerTickSkippedTotal.inc({ job: sanitizeMetricLabel(job) });
  }

  observeRowLockWait(lock: RowLockName, durationSeconds: number): void {
    this.rowLockWait.observe({ lock }, Math.max(durationSeconds, 0));
  }

  recordHttpRequest(params: {
    durationSeconds: number;
    method: string;
    route: string;
    statusCode: number;
  }): void {
    const method = normalizeMethod(params.method);
    const route = normalizeRouteLabel(params.route);
    const status = String(params.statusCode);

    this.httpRequestsTotal.inc({ method, route, status });
    this.httpRequestDuration.observe(
      { method, route, status },
      params.durationSeconds,
    );

    if (route === '/games/operations/current') {
      this.operationsCurrentRequestsTotal.inc();
    }
  }

  incrementActiveHttpRequests(): void {
    this.httpRequestsActive.inc();
  }

  decrementActiveHttpRequests(): void {
    this.httpRequestsActive.dec();
  }

  incrementOperationsCurrentActiveRequests(): void {
    this.operationsCurrentRequestsActive.inc();
  }

  decrementOperationsCurrentActiveRequests(): void {
    this.operationsCurrentRequestsActive.dec();
  }

  recordRegistrationStateResponseSize(bytes: number, view: string): void {
    this.registrationStateResponseSize.observe(
      { view: normalizeRegistrationView(view) },
      bytes,
    );
  }

  recordPrismaQuery(model: string, action: string, durationMs: number): void {
    const normalizedModel = sanitizeMetricLabel(model);
    const normalizedAction = sanitizeMetricLabel(action);

    this.prismaQueryDuration.observe(
      {
        model: normalizedModel,
        action: normalizedAction,
      },
      Math.max(durationMs, 0) / 1000,
    );

    if (durationMs >= this.prismaSlowQueryThresholdMs) {
      this.prismaSlowQueriesTotal.inc({
        model: normalizedModel,
        action: normalizedAction,
      });
      if (this.shouldLogSlowQuery()) {
        const suppressed = this.slowQueryLogsSuppressed;
        this.slowQueryLogsSuppressed = 0;
        this.logger.warn(
          `requestId=${this.requestContext.getRequestIdForLog()} Prisma slow query model=${normalizedModel} action=${normalizedAction} durationMs=${Math.round(durationMs)}${suppressed > 0 ? ` suppressedSinceLastLog=${suppressed}` : ''}`,
        );
      } else {
        this.slowQueryLogsSuppressed += 1;
      }
    }
  }

  /**
   * Slow-query log lines are sampled and capped per minute so a slowdown does
   * not also flood the logs. The slow-query counter above still counts every
   * occurrence; the next logged line reports how many were suppressed.
   */
  private shouldLogSlowQuery(): boolean {
    const now = Date.now();
    if (now - this.slowQueryLogWindowStartedAtMs >= 60_000) {
      this.slowQueryLogWindowStartedAtMs = now;
      this.slowQueryLogsInWindow = 0;
    }
    if (this.slowQueryLogsInWindow >= this.slowQueryLogMaxPerMinute) {
      return false;
    }
    if (
      this.slowQueryLogSampleRate < 1 &&
      Math.random() >= this.slowQueryLogSampleRate
    ) {
      return false;
    }
    this.slowQueryLogsInWindow += 1;
    return true;
  }

  /**
   * A Prisma query used a relation `_count` that PostgreSQL cannot scope to
   * one session (see relation-count-guard.ts). Counted every time; logged at
   * most once a minute per model/action/pattern.
   */
  recordUnscopedRelationCount(
    model: string,
    action: string,
    pattern: string,
  ): void {
    const labels = {
      model: sanitizeMetricLabel(model),
      action: sanitizeMetricLabel(action),
      pattern: sanitizeMetricLabel(pattern),
    };
    this.prismaUnscopedRelationCountTotal.inc(labels);

    const key = `${labels.model}.${labels.action}.${labels.pattern}`;
    const now = Date.now();
    const lastLoggedAt = this.unscopedRelationCountLoggedAt.get(key) ?? 0;
    if (now - lastLoggedAt < UNSCOPED_RELATION_COUNT_LOG_INTERVAL_MS) {
      return;
    }
    this.unscopedRelationCountLoggedAt.set(key, now);
    this.logger.warn(
      `Prisma unscoped relation _count model=${labels.model} action=${labels.action} pattern=${labels.pattern}`,
    );
  }

  bindPgPools(pools: { query: Pool; transaction: Pool }): void {
    this.pgPools.set('query', pools.query);
    this.pgPools.set('transaction', pools.transaction);
  }

  bindSocketServer(server: Server | Namespace): void {
    this.socketServer = server;
  }

  recordSocketConnected(params: {
    authType: SocketAuthType;
    deviceId?: string | null;
    socketId: string;
    userId?: string | null;
  }): void {
    const authType = params.authType;
    const userKey = params.userId ? `user:${params.userId}` : undefined;
    const deviceKey = params.deviceId ? `device:${params.deviceId}` : undefined;
    const now = Date.now();

    this.detectReconnect(authType, now, userKey, 'user');
    this.detectReconnect(authType, now, deviceKey, 'device');

    this.activeSockets.set(params.socketId, {
      authType,
      userKey,
      deviceKey,
    });
    this.socketConnectionsActive.inc();
    this.socketConnectionsByAuth.inc({ auth: authType });
    this.socketConnectionsTotal.inc({ auth: authType });
  }

  recordSocketDisconnected(socketId: string, reason: string): void {
    const tracking = this.activeSockets.get(socketId);
    const authType = tracking?.authType ?? 'guest';
    const now = Date.now();

    if (tracking) {
      this.activeSockets.delete(socketId);
      this.socketConnectionsActive.dec();
      this.socketConnectionsByAuth.dec({ auth: tracking.authType });

      if (tracking.userKey) {
        this.lastDisconnectByUserKey.set(tracking.userKey, now);
      }

      if (tracking.deviceKey) {
        this.lastDisconnectByDeviceKey.set(tracking.deviceKey, now);
      }
    }

    this.socketDisconnectionsTotal.inc({
      auth: authType,
      reason: sanitizeMetricLabel(reason || 'unknown'),
    });
  }

  startPushBatch(operation: string): () => void {
    const stopTimer = this.pushBatchDuration.startTimer({
      operation: sanitizeMetricLabel(operation),
    });
    return () => stopTimer();
  }

  recordPushDelivery(result: 'failure' | 'success', count = 1): void {
    if (count <= 0) {
      return;
    }

    this.pushDeliveriesTotal.inc({ result }, count);
  }

  recordBingoClaim(params: {
    status: string;
    branch: string;
    totalHttpMs: number;
    transactionMs: number;
    reasonCode?: string | null;
  }): void {
    const status = sanitizeMetricLabel(params.status);
    const branch = sanitizeMetricLabel(params.branch);
    this.bingoClaimsTotal.inc({ status, branch });
    this.bingoClaimDuration.observe(
      { status, branch },
      Math.max(params.totalHttpMs, 0) / 1000,
    );
    this.bingoClaimTransactionDuration.observe(
      { branch },
      Math.max(params.transactionMs, 0) / 1000,
    );
    if (status === 'failed' || status === 'invalid') {
      this.bingoClaimFailuresTotal.inc({
        reason_class: sanitizeMetricLabel(params.reasonCode ?? status),
      });
    }
  }

  recordSocketRoomJoinFailure(): void {
    this.socketRoomJoinFailuresTotal.inc();
  }

  recordWinnerWindowFinalization(params: {
    durationMs: number;
    deadlineLagMs?: number | null;
    result: 'success' | 'failure' | 'skipped';
  }): void {
    this.winnerWindowFinalizationDuration.observe(
      { result: params.result },
      Math.max(params.durationMs, 0) / 1000,
    );
    if (params.result === 'failure') {
      this.winnerWindowFinalizationFailuresTotal.inc();
    }
    if (
      params.deadlineLagMs != null &&
      Number.isFinite(params.deadlineLagMs) &&
      params.deadlineLagMs >= 0
    ) {
      this.winnerWindowDeadlineLag.observe(
        Math.max(params.deadlineLagMs, 0) / 1000,
      );
    }
  }

  async getMetrics(): Promise<string> {
    await this.collectSnapshotMetrics();
    return this.registry.metrics();
  }

  private async collectSnapshotMetrics(): Promise<void> {
    const collectors = {
      active_games: () => this.collectActiveGameMetrics(),
      pg_pool: () => this.collectPgPoolMetrics(),
      socket_rooms: () => this.collectSocketRoomMetrics(),
      postgres_backends: () => this.collectPostgresBackendMetrics(),
    };
    const results = await Promise.allSettled(
      Object.values(collectors).map((collect) => collect()),
    );
    Object.keys(collectors).forEach((name, index) => {
      const result = results[index];
      if (result.status === 'rejected') {
        this.logger.warn(
          `Failed to collect ${name} metrics: ${
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason)
          }`,
        );
      }
    });
  }

  /** One small pg_stat_activity aggregate per scrape (no query text read). */
  private async collectPostgresBackendMetrics(): Promise<void> {
    const pool = this.pgPools.get('query');
    if (!pool) {
      return;
    }

    try {
      const result = await pool.query<{
        state: string;
        wait_event_type: string;
        count: string;
      }>(
        `SELECT COALESCE(state, 'unknown') AS state,
                COALESCE(wait_event_type, 'none') AS wait_event_type,
                COUNT(*)::text AS count
           FROM pg_stat_activity
          WHERE datname = current_database()
            AND backend_type = 'client backend'
            AND pid <> pg_backend_pid()
          GROUP BY 1, 2`,
      );
      this.postgresBackends.reset();
      for (const row of result.rows) {
        this.postgresBackends.set(
          {
            state: sanitizeMetricLabel(row.state),
            wait_event_type: sanitizeMetricLabel(row.wait_event_type),
          },
          Number(row.count),
        );
      }
    } catch (error) {
      // No stale series: a failed scrape must not look like a healthy one.
      this.postgresBackends.reset();
      this.logger.warn(
        `Failed to collect postgres backend metrics: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async collectActiveGameMetrics(): Promise<void> {
    const pool = this.pgPools.get('query');
    if (!pool) {
      return;
    }

    try {
      const [slotResult, sessionResult] = await Promise.all([
        pool.query<{ count: string }>(
          'SELECT COUNT(*)::text AS count FROM "GameSlot" WHERE "status" = ANY($1::"GameStatus"[])',
          [ACTIVE_GAME_STATUSES],
        ),
        pool.query<{ count: string }>(
          'SELECT COUNT(*)::text AS count FROM "GameSession" WHERE "status" = ANY($1::"GameStatus"[])',
          [ACTIVE_GAME_STATUSES],
        ),
      ]);

      this.activeGameSlots.set(Number(slotResult.rows[0]?.count ?? 0));
      this.activeGameSessions.set(Number(sessionResult.rows[0]?.count ?? 0));
    } catch (error) {
      // NaN, not the last value or 0: the count is unknown.
      this.activeGameSlots.set(Number.NaN);
      this.activeGameSessions.set(Number.NaN);
      this.logger.warn(
        `Failed to collect active game metrics: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async collectPgPoolMetrics(): Promise<void> {
    this.postgresPoolClients.reset();

    for (const [poolName, pool] of this.pgPools.entries()) {
      this.postgresPoolClients.set(
        { pool: poolName, state: 'total' },
        pool.totalCount,
      );
      this.postgresPoolClients.set(
        { pool: poolName, state: 'idle' },
        pool.idleCount,
      );
      this.postgresPoolClients.set(
        { pool: poolName, state: 'waiting' },
        pool.waitingCount,
      );
    }
  }

  private async collectSocketRoomMetrics(): Promise<void> {
    // Reset first and set only after counting: a failure leaves no series.
    this.socketRoomsActive.reset();
    this.socketRoomMembers.reset();

    const server = this.socketServer;
    const namespace = server instanceof Namespace ? server : server?.sockets;
    const adapter = namespace?.adapter;

    const roomCounts = new Map<RoomType, number>();
    const memberCounts = new Map<RoomType, number>();
    for (const roomType of ROOM_TYPES) {
      roomCounts.set(roomType, 0);
      memberCounts.set(roomType, 0);
    }

    for (const [roomName, members] of adapter?.rooms.entries() ?? []) {
      if (adapter?.sids.has(roomName)) {
        continue;
      }

      const roomType = this.resolveRoomType(roomName);
      roomCounts.set(roomType, (roomCounts.get(roomType) ?? 0) + 1);
      memberCounts.set(
        roomType,
        (memberCounts.get(roomType) ?? 0) + members.size,
      );
    }

    for (const roomType of ROOM_TYPES) {
      this.socketRoomsActive.set(
        { room_type: roomType },
        roomCounts.get(roomType) ?? 0,
      );
      this.socketRoomMembers.set(
        { room_type: roomType },
        memberCounts.get(roomType) ?? 0,
      );
    }
  }

  private detectReconnect(
    authType: SocketAuthType,
    now: number,
    key: string | undefined,
    scope: ReconnectScope,
  ): void {
    if (!key) {
      return;
    }

    const sourceMap =
      scope === 'device'
        ? this.lastDisconnectByDeviceKey
        : this.lastDisconnectByUserKey;
    const lastDisconnectedAt = sourceMap.get(key);
    if (
      lastDisconnectedAt != null &&
      now - lastDisconnectedAt <= SOCKET_RECONNECT_WINDOW_MS
    ) {
      this.socketReconnectsTotal.inc({
        auth: authType,
        detected_by: scope,
      });
    }
  }

  private resolveRoomType(roomName: string): RoomType {
    if (roomName === 'games:public') {
      return 'public_games';
    }

    if (roomName === 'admin') {
      return 'admin';
    }

    if (roomName.startsWith('session:')) {
      return 'session';
    }

    if (roomName.startsWith('slot:')) {
      return 'slot';
    }

    if (roomName.startsWith('user:')) {
      return 'user';
    }

    return 'other';
  }
}

function normalizeMethod(method: string): string {
  return method.trim().toUpperCase() || 'UNKNOWN';
}

function normalizeRouteLabel(route: string): string {
  const normalized = route.trim();
  return normalized || 'unmatched';
}

function normalizeRegistrationView(view: string): string {
  if (view === 'slim' || view === 'full') {
    return view;
  }

  return 'unknown';
}

function sanitizeMetricLabel(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) {
    return 'unknown';
  }

  return trimmed.replace(/[^a-z0-9_:/.-]+/g, '_').slice(0, 64) || 'unknown';
}

function resolveSlowQueryLogSampleRate(): number {
  const raw = Number(process.env.PERF_SLOW_QUERY_LOG_SAMPLE_RATE ?? 1);
  return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 1;
}

function resolveSlowQueryLogMaxPerMinute(): number {
  const raw = Number(process.env.PERF_SLOW_QUERY_LOG_MAX_PER_MINUTE ?? 60);
  return Number.isInteger(raw) && raw >= 0 ? raw : 60;
}

function resolveSlowQueryThresholdMs(): number {
  const raw = Number(process.env.PRISMA_SLOW_QUERY_THRESHOLD_MS ?? 250);
  return Number.isFinite(raw) && raw > 0 ? raw : 250;
}
