import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import {
  buildSessionCartelaChange,
  type SessionCartelaChange,
} from './games.mapper';
import {
  isLiveRegistrationLockSourceStatus,
  RegistrationStateCacheService,
} from './registration-state-cache.service';
import { attachSessionRelationCounts } from './session-relation-counts';
import { observeSchedulerTick } from '../observability/perf-hooks';

const TICK_MS = 2000;
const EXPIRE_BATCH_SIZE = 100;
/** When idle, don't re-scan more often than this. */
const IDLE_SCAN_MIN_MS = 5000;

@Injectable()
export class CartelaReservationExpirerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(CartelaReservationExpirerService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private shuttingDown = false;
  /** Skip findMany until this time when we know nothing is due. */
  private nextScanAtMs = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly registrationStateCache: RegistrationStateCacheService,
  ) {}

  onModuleInit() {
    void observeSchedulerTick('reservation_expirer', () => this.tick());
    this.timer = setInterval(() => {
      void observeSchedulerTick('reservation_expirer', () => this.tick());
    }, TICK_MS);
  }

  onModuleDestroy() {
    this.shuttingDown = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick() {
    if (this.shuttingDown || this.ticking) {
      return;
    }

    if (Date.now() < this.nextScanAtMs) {
      return;
    }

    this.ticking = true;

    try {
      await this.expireDueReservations();
    } catch (error) {
      this.logger.error(
        'Reservation expiry tick failed',
        error instanceof Error ? error.stack : undefined,
      );
    } finally {
      this.ticking = false;
    }
  }

  async expireDueReservations() {
    const now = new Date();
    const dueReservations = await this.prisma.gameCartelaReservation.findMany({
      where: {
        status: 'ACTIVE',
        expiresAt: { lte: now },
      },
      take: EXPIRE_BATCH_SIZE,
      select: {
        id: true,
        gameSessionId: true,
        cartelaId: true,
        cartela: { select: { number: true } },
      },
    });

    if (dueReservations.length === 0) {
      const next = await this.prisma.gameCartelaReservation.findFirst({
        where: { status: 'ACTIVE' },
        orderBy: { expiresAt: 'asc' },
        select: { expiresAt: true },
      });
      // Cap idle skip so newly created shorter holds are still noticed.
      this.nextScanAtMs = next
        ? Math.min(
            next.expiresAt.getTime(),
            now.getTime() + IDLE_SCAN_MIN_MS,
          )
        : now.getTime() + IDLE_SCAN_MIN_MS;
      return;
    }

    await this.prisma.gameCartelaReservation.updateMany({
      where: {
        id: { in: dueReservations.map((reservation) => reservation.id) },
      },
      data: { status: 'EXPIRED' },
    });

    const sessionIds = [
      ...new Set(
        dueReservations.map((reservation) => reservation.gameSessionId),
      ),
    ];

    // `id IN` + `_count` aggregated the whole GameCartela table; count only
    // these sessions. 'all' keeps the previous unfiltered count.
    const sessions = await attachSessionRelationCounts(
      this.prisma,
      await this.prisma.gameSession.findMany({
        where: { id: { in: sessionIds } },
        select: {
          id: true,
          status: true,
          gameSlotId: true,
          prizeAmount: true,
          gameSlot: { select: { category: true } },
        },
      }),
      { gameCartelas: 'all', calledNumbers: false },
    );

    const changesBySessionId = new Map<string, SessionCartelaChange[]>();
    for (const reservation of dueReservations) {
      const changes = changesBySessionId.get(reservation.gameSessionId) ?? [];
      changes.push(
        buildSessionCartelaChange({
          cartelaId: reservation.cartelaId,
          cartelaNumber: reservation.cartela.number,
          kind: 'AVAILABLE',
        }),
      );
      changesBySessionId.set(reservation.gameSessionId, changes);
    }

    for (const session of sessions) {
      this.registrationStateCache.invalidate(session.id);
      if (isLiveRegistrationLockSourceStatus(session.status)) {
        await this.registrationStateCache.invalidateReadySessionsInPool(
          this.prisma,
          session.gameSlot.category,
        );
      }

      this.realtimeService.emitSessionCartelasUpdated({
        sessionId: session.id,
        slotId: session.gameSlotId,
        prizeAmount: session.prizeAmount.toString(),
        registeredCartelasCount: session._count.gameCartelas,
        changes: changesBySessionId.get(session.id),
      });
    }

    // More may still be due; allow the next tick.
    this.nextScanAtMs = 0;
  }
}
