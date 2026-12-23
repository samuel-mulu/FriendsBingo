import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Logger } from '@nestjs/common';
import { GameStatus, UserRole, UserStatus } from '@prisma/client';
import { isUUID } from 'class-validator';
import type { Server, Socket } from 'socket.io';
import { JwtPayload } from '../common/types/jwt-payload.type';
import {
  createLazyCorsOriginChecker,
  isOriginAllowedByCorsConfig,
} from '../config/cors.config';
import { ObservabilityService } from '../observability/observability.service';
import { RequestContextService } from '../observability/request-context.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  type ClaimReplayKind,
  loadClaimDecisionReplay,
} from './claim-decision-replay';
import { RealtimeService } from './realtime.service';
import { RealtimeUser } from './types/realtime-user.type';

interface GameRoomPayload {
  sessionId: string;
}

type AuthenticatedSocket = Socket & {
  data: {
    user?: RealtimeUser;
    disconnectLoggerRegistered?: boolean;
    disconnectReason?: string;
    joinedSessionId?: string | null;
    requestedSessionId?: string | null;
    roomRequestVersion?: number;
  };
};

@WebSocketGateway({
  namespace: '/realtime',
  path: '/socket.io',
  cors: {
    origin: createLazyCorsOriginChecker(),
    credentials: true,
  },
  // Faster dead-connection detection (mobile webviews drop TCP silently).
  // Default 25s + 20s left clients on zombie sockets for up to ~45s.
  pingInterval: 10_000,
  pingTimeout: 8_000,
})
export class RealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(RealtimeGateway.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly observability: ObservabilityService,
    private readonly requestContext: RequestContextService,
    private readonly realtimeService: RealtimeService,
  ) {}

  afterInit(server: Server): void {
    this.observability.bindSocketServer(server);
    this.realtimeService.setServer(server);
    // Socket.IO announces connect only after namespace middleware completes.
    // handleConnection alone cannot fence asynchronous authentication.
    server.use((client, next) => {
      void this.prepareConnection(client as AuthenticatedSocket).then(
        () => next(),
        () => next(new Error('Unauthorized')),
      );
    });
  }

  handleConnection(client: AuthenticatedSocket): void {
    this.registerDisconnectLogger(client);
    this.observability.recordSocketConnected({
      socketId: client.id,
      authType: client.data.user ? 'authenticated' : 'guest',
      ...(client.data.user ? { userId: client.data.user.userId } : {}),
      deviceId: this.extractDeviceId(client),
    });
  }

  private async prepareConnection(client: AuthenticatedSocket): Promise<void> {
    this.logger.log(
      `${this.logPrefix()} Socket connection attempt socketId=${client.id} origin=${this.getOrigin(client)} namespace=${client.nsp.name} tokenExists=${this.hasToken(client)}`,
    );

    if (!this.isOriginAllowed(client)) {
      this.logger.warn(
        `${this.logPrefix()} Socket connection rejected socketId=${client.id} origin=${this.getOrigin(client)} namespace=${client.nsp.name} reason=origin_not_allowed`,
      );
      throw new Error('Unauthorized');
    }

    const token = this.extractToken(client);

    if (!token) {
      await client.join(this.realtimeService.getPublicGamesRoom());
      this.logger.log(
        `${this.logPrefix()} Socket connection guest socketId=${client.id} origin=${this.getOrigin(client)} namespace=${client.nsp.name} room=${this.realtimeService.getPublicGamesRoom()}`,
      );
      return;
    }

    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(token);
      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: {
          id: true,
          role: true,
          phoneNumber: true,
          status: true,
        },
      });

      if (!user || user.status !== UserStatus.ACTIVE) {
        this.logger.warn(
          `Socket connection rejected origin=${this.getOrigin(client)} namespace=${client.nsp.name} tokenExists=true reason=inactive_or_missing_user`,
        );
        throw new Error('Unauthorized');
      }

      client.data.user = {
        userId: user.id,
        role: user.role,
        phoneNumber: user.phoneNumber,
      };

      await client.join(this.realtimeService.getUserRoom(user.id));
      await client.join(this.realtimeService.getPublicGamesRoom());

      if (user.role === UserRole.ADMIN) {
        await client.join('admin');
      }

      this.logger.log(
        `${this.logPrefix()} Socket connection authenticated socketId=${client.id} origin=${this.getOrigin(client)} namespace=${client.nsp.name} tokenExists=true userId=${user.id}`,
      );
    } catch (error) {
      this.logger.warn(
        `${this.logPrefix()} Socket authentication failed socketId=${client.id} origin=${this.getOrigin(client)} namespace=${client.nsp.name} tokenExists=true error=${this.toSafeError(error)}`,
      );
      throw new Error('Unauthorized');
    }
  }

  handleDisconnect(client: AuthenticatedSocket): void {
    this.observability.recordSocketDisconnected(
      client.id,
      client.data.disconnectReason ?? 'unknown',
    );
    this.logger.log(
      `${this.logPrefix()} Socket disconnected socketId=${client.id} namespace=${client.nsp.name} userId=${client.data.user?.userId ?? 'anonymous'} reason=${client.data.disconnectReason ?? 'unknown'}`,
    );
  }

  /** Cheap liveness probe for clients resuming from background; also a clock sample. */
  @SubscribeMessage('realtime:ping')
  handlePing(): { ok: true; serverNow: string } {
    return { ok: true, serverNow: new Date().toISOString() };
  }

  @SubscribeMessage('game:join')
  async handleGameJoin(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: GameRoomPayload,
  ) {
    const user = this.requireUser(client);

    if (!payload?.sessionId || !isUUID(payload.sessionId)) {
      throw new WsException('sessionId is required');
    }

    const version = (client.data.roomRequestVersion ?? 0) + 1;
    client.data.roomRequestVersion = version;
    client.data.requestedSessionId = payload.sessionId;
    const canJoin = await this.canJoinGameRoom(user, payload.sessionId);
    if (
      client.data.roomRequestVersion !== version ||
      (client.connected as boolean) === false
    ) {
      this.observability.recordSocketRoomJoinFailure();
      return { joined: false };
    }
    if (!canJoin) {
      this.observability.recordSocketRoomJoinFailure();
      throw new WsException('Not allowed to join this session room');
    }

    if (user.role !== UserRole.ADMIN) {
      await client.leave(this.realtimeService.getPublicGamesRoom());
    }

    await client.join(this.realtimeService.getSessionRoom(payload.sessionId));
    if (
      client.data.roomRequestVersion !== version ||
      (client.connected as boolean) === false
    ) {
      if (client.data.requestedSessionId !== payload.sessionId) {
        await client.leave(
          this.realtimeService.getSessionRoom(payload.sessionId),
        );
      }
      this.observability.recordSocketRoomJoinFailure();
      return { joined: false };
    }
    client.data.joinedSessionId = payload.sessionId;
    // Fire-and-forget: never delays or changes this ACK.
    this.scheduleClaimDecisionReplay(
      client,
      payload.sessionId,
      version as number,
    );
    return {
      joined: true,
      room: this.realtimeService.getSessionRoom(payload.sessionId),
    };
  }

  /**
   * Re-sends this round's claim decisions to the joining socket only, so a phone
   * that missed `game:bingo_invalid` / `game:bingo_claim_failed` while
   * disconnected releases its called-numbers pause. Read-only; never throws.
   * Kill switch: CLAIM_DECISION_REPLAY_ENABLED=false.
   */
  private scheduleClaimDecisionReplay(
    client: AuthenticatedSocket,
    sessionId: string,
    version: number,
  ): void {
    if (process.env.CLAIM_DECISION_REPLAY_ENABLED === 'false') {
      return;
    }

    // Socket.IO types `data` as `any`; read the fields this method needs typed.
    const data = client.data as {
      user?: RealtimeUser;
      joinedSessionId?: string | null;
      roomRequestVersion?: number;
    };
    const startedAt = Date.now();
    void loadClaimDecisionReplay(this.prisma, sessionId)
      .then((events) => {
        // Same fencing as the join: drop the replay if the socket moved on.
        if (
          events.length === 0 ||
          client.connected === false ||
          data.roomRequestVersion !== version ||
          data.joinedSessionId !== sessionId
        ) {
          return;
        }

        const debug = process.env.CLAIM_DECISION_REPLAY_DEBUG === 'true';
        const counts: Record<ClaimReplayKind, Set<string>> = {
          invalid: new Set(),
          failed: new Set(),
          checking: new Set(),
        };
        for (const item of events) {
          client.emit(item.event, item.payload);
          counts[item.kind].add(item.claimId);
          if (debug) {
            this.logger.log(
              `[ClaimReplay] event=claim_replay_item sessionId=${sessionId} socketId=${client.id} kind=${item.kind} socketEvent=${item.event} claimId=${item.claimId}`,
            );
          }
        }

        this.logger.log(
          `[ClaimReplay] event=claim_replay_sent sessionId=${sessionId} socketId=${client.id} userId=${data.user?.userId ?? 'unknown'} invalid=${counts.invalid.size} failed=${counts.failed.size} checking=${counts.checking.size} ms=${Date.now() - startedAt}`,
        );
      })
      .catch((error: unknown) => {
        this.logger.warn(
          `[ClaimReplay] event=claim_replay_failed sessionId=${sessionId} socketId=${client.id} error=${this.toSafeError(error)}`,
        );
      });
  }

  /** O(1) RTT probe ACK. No I/O, logging, or broadcasts. */
  @SubscribeMessage('realtime:ping')
  handleRealtimePing() {
    return { ok: true as const };
  }

  @SubscribeMessage('game:leave')
  async handleGameLeave(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() payload: GameRoomPayload,
  ) {
    const user = this.requireUser(client);

    if (!payload?.sessionId || !isUUID(payload.sessionId)) {
      throw new WsException('sessionId is required');
    }

    if (client.data.requestedSessionId === payload.sessionId) {
      client.data.requestedSessionId = null;
      client.data.roomRequestVersion =
        (client.data.roomRequestVersion ?? 0) + 1;
    }
    await client.leave(this.realtimeService.getSessionRoom(payload.sessionId));
    if (client.data.joinedSessionId == payload.sessionId) {
      client.data.joinedSessionId = null;
    }
    if (user.role !== UserRole.ADMIN) {
      await client.join(this.realtimeService.getPublicGamesRoom());
    }
    return {
      left: true,
      room: this.realtimeService.getSessionRoom(payload.sessionId),
    };
  }

  private requireUser(client: AuthenticatedSocket): RealtimeUser {
    const user = client.data.user;
    if (!user) {
      throw new WsException('Unauthorized');
    }

    return user;
  }

  private extractToken(client: AuthenticatedSocket): string | null {
    const authToken = client.handshake.auth?.token;
    if (typeof authToken === 'string' && authToken.trim()) {
      return authToken.replace(/^Bearer\s+/i, '').trim();
    }

    const headerAuth = client.handshake.headers.authorization;
    if (typeof headerAuth === 'string' && headerAuth.trim()) {
      return headerAuth.replace(/^Bearer\s+/i, '').trim();
    }

    return null;
  }

  private hasToken(client: AuthenticatedSocket): boolean {
    return this.extractToken(client) !== null;
  }

  private extractDeviceId(client: AuthenticatedSocket): string | null {
    const authDeviceId = client.handshake.auth?.deviceId;
    if (typeof authDeviceId === 'string' && authDeviceId.trim()) {
      return authDeviceId.trim();
    }

    const headerDeviceId = client.handshake.headers['x-device-id'];
    if (typeof headerDeviceId === 'string' && headerDeviceId.trim()) {
      return headerDeviceId.trim();
    }

    return null;
  }

  private async canJoinGameRoom(
    user: RealtimeUser,
    sessionId: string,
  ): Promise<boolean> {
    if (user.role === UserRole.ADMIN) {
      const session = await this.prisma.gameSession.findUnique({
        where: { id: sessionId },
        select: { id: true },
      });

      return Boolean(session);
    }

    const registeredCartela = await this.prisma.gameCartela.findFirst({
      where: {
        gameSessionId: sessionId,
        userId: user.userId,
      },
      select: { id: true },
    });

    if (registeredCartela) {
      return true;
    }

    const publicSession = await this.prisma.gameSession.findUnique({
      where: { id: sessionId },
      select: { id: true, status: true },
    });

    const viewableStatuses: GameStatus[] = [
      GameStatus.READY,
      GameStatus.NEXT,
      GameStatus.CHECKING,
      GameStatus.PLAYING,
      GameStatus.WINNER_WINDOW,
      GameStatus.FINISHED,
      GameStatus.NO_WINNER,
    ];

    return Boolean(
      publicSession && viewableStatuses.includes(publicSession.status),
    );
  }

  private isOriginAllowed(client: AuthenticatedSocket): boolean {
    const origin = client.handshake.headers.origin;
    const corsOrigins = this.configService.getOrThrow<string>('CORS_ORIGINS');

    return isOriginAllowedByCorsConfig(
      typeof origin === 'string' ? origin : undefined,
      corsOrigins,
    );
  }

  private getOrigin(client: AuthenticatedSocket): string {
    const origin = client.handshake.headers.origin;
    return typeof origin === 'string' && origin.trim()
      ? origin.trim()
      : 'unknown';
  }

  private registerDisconnectLogger(client: AuthenticatedSocket): void {
    if (client.data.disconnectLoggerRegistered) {
      return;
    }

    client.data.disconnectLoggerRegistered = true;
    client.on('disconnect', (reason) => {
      client.data.disconnectReason = reason;
    });
  }

  private toSafeError(error: unknown): string {
    if (error instanceof Error && error.message) {
      return error.message;
    }

    return String(error);
  }

  private logPrefix(): string {
    return `requestId=${this.requestContext.getRequestIdForLog()}`;
  }
}
