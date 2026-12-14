import { Injectable } from '@nestjs/common';
import {
  GameCategory,
  GameOperationMode,
  GameStatus,
  Prisma,
} from '@prisma/client';
import { GameTimingConfigService } from '../game-timing-config/game-timing-config.service';
import { GamePushNotificationsService } from '../notifications/game-push-notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { serializeGameSession, toPlayerGameSession } from './games.mapper';
import {
  buildSessionMoneyConfig,
  compareSortOrder,
  isStandardQueueCategory,
} from './game-category.util';
import { buildChainRoundSeedData } from './chain-round.util';
import { gameSessionSelect } from './games.select';
import { attachSessionRelationCounts } from './session-relation-counts';
import { OperationsCacheService } from './operations-cache.service';
import { RegistrationStateCacheService } from './registration-state-cache.service';
import { GameLifecycleDebugLogger } from './game-lifecycle-debug-logger.service';
import { GameOperationInvariantsService } from './game-operation-invariants.service';
import { tryAcquireGameTransitionLock } from './game-transition-lock';

export type OpenNextRegistrationOptions = {
  ignoreReviewGrace?: boolean;
  allowBehindActiveLive?: boolean;
  countdownMode?: 'deferred';
};

export type OpenedRegistrationTransition = {
  session: Prisma.GameSessionGetPayload<{ select: typeof gameSessionSelect }>;
  slotId: string;
  category: GameCategory;
  operationMode: GameOperationMode;
  scheduledStartAt: Date | null;
  emitReason:
    | 'scheduler_tick'
    | 'deferred_behind_live'
    | 'existing_ready_activated';
  wasCreated: boolean;
  slotStatus: GameStatus;
};

@Injectable()
export class PostGameRegistrationOpenerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gameTimingConfigService: GameTimingConfigService,
    private readonly operationsCacheService: OperationsCacheService,
    private readonly registrationStateCache: RegistrationStateCacheService,
    private readonly realtimeService: RealtimeService,
    private readonly gamePushNotificationsService: GamePushNotificationsService,
    private readonly lifecycleLogger: GameLifecycleDebugLogger,
    private readonly invariantsService: GameOperationInvariantsService,
  ) {}

  async openNextAutoQueueRegistration(
    options: OpenNextRegistrationOptions = {},
  ): Promise<boolean> {
    const openedRegistration = await this.prisma.$transaction(
      (tx) => this.openNextAutoQueueRegistrationInTransaction(tx, options),
      {
        timeout: 20_000,
        maxWait: 20_000,
      },
    );

    if (!openedRegistration) {
      return false;
    }

    await this.finalizeOpenedRegistration(openedRegistration);
    return openedRegistration != null;
  }

  async openNextAutoQueueRegistrationInTransaction(
    tx: Prisma.TransactionClient,
    options: OpenNextRegistrationOptions = {},
  ): Promise<OpenedRegistrationTransition | null> {
    const hasTransitionLock = await tryAcquireGameTransitionLock(tx);
    if (!hasTransitionLock) {
      return null;
    }

    const deferredRequested =
      options.allowBehindActiveLive && options.countdownMode === 'deferred';

    const activeSession = await tx.gameSession.findFirst({
      where: {
        status: {
          in: [
            GameStatus.PLAYING,
            GameStatus.WINNER_WINDOW,
            GameStatus.CHECKING,
          ],
        },
      },
      select: { id: true },
    });

    if (activeSession && !deferredRequested) {
      return null;
    }

    if (!options.ignoreReviewGrace) {
      // Client-only finished-review hold; scheduler ticks may still defer
      // opening until finishedResultDisplaySeconds after FINISHED.
      const finishedResultDisplaySeconds =
        await this.gameTimingConfigService.getFinishedResultDisplaySeconds(tx);
      const graceCutoff = new Date(
        Date.now() - finishedResultDisplaySeconds * 1000,
      );

      const recentFinished = await tx.gameSession.findFirst({
        where: {
          status: {
            in: [GameStatus.FINISHED, GameStatus.NO_WINNER],
          },
          updatedAt: { gte: graceCutoff },
        },
        select: { id: true },
      });

      if (recentFinished) {
        return null;
      }
    }

    const dueBigGame = await tx.gameSession.findFirst({
      where: {
        status: GameStatus.READY,
        scheduledStartAt: { lte: new Date() },
        gameSlot: {
          category: GameCategory.BIG_GAME,
          status: { not: GameStatus.CANCELLED },
        },
      },
      select: { id: true },
    });

    if (dueBigGame) {
      return null;
    }

    const registrationDurationSeconds =
      await this.gameTimingConfigService.getRegistrationDurationSeconds(tx);
    const autoCallIntervalSeconds =
      await this.gameTimingConfigService.getAutoCallIntervalSeconds(tx);
    const scheduledStartAt =
      activeSession == null
        ? new Date(Date.now() + registrationDurationSeconds * 1000)
        : null;

    // Lean select only — gameSessionSelect pulls cartelas/reservations and was
    // blowing nested startGame transactions past the 5s Prisma timeout.
    const existingStandardReadySessions = await tx.gameSession.findMany({
      where: {
        status: GameStatus.READY,
        gameSlot: {
          status: { not: GameStatus.CANCELLED },
        },
      },
      select: {
        id: true,
        gameSlotId: true,
        scheduledStartAt: true,
        gameSlot: {
          select: {
            status: true,
            category: true,
            sortOrder: true,
            operationMode: true,
          },
        },
      },
    });

    const standardReadyOrdered = existingStandardReadySessions
      .filter((session) => isStandardQueueCategory(session.gameSlot.category))
      .sort((left, right) =>
        compareSortOrder(left.gameSlot.sortOrder, right.gameSlot.sortOrder),
      );

    if (standardReadyOrdered.length > 0) {
      const headReady = standardReadyOrdered[0];
      // Counted on tx right before the decision, for only the sessions it
      // checks (a list `_count` aggregated the whole GameCartela table).
      await this.softRetireEmptyNonHeadReadySessions(
        tx,
        await attachSessionRelationCounts(tx, standardReadyOrdered.slice(1), {
          gameCartelas: 'active',
          calledNumbers: false,
        }),
      );

      if (
        activeSession == null &&
        headReady.scheduledStartAt == null &&
        headReady.gameSlot.operationMode === GameOperationMode.AUTO
      ) {
        await tx.gameSlot.update({
          where: { id: headReady.gameSlotId },
          data: {
            registrationDurationSeconds,
            autoCallIntervalSeconds,
          },
        });
        const activatedSession = await tx.gameSession.update({
          where: { id: headReady.id },
          data: { scheduledStartAt },
          select: gameSessionSelect,
        });

        return {
          session: activatedSession,
          slotId: activatedSession.gameSlotId,
          category: activatedSession.gameSlot.category,
          operationMode: activatedSession.gameSlot.operationMode,
          scheduledStartAt,
          emitReason: 'existing_ready_activated',
          wasCreated: false,
          slotStatus: activatedSession.gameSlot.status,
        };
      }

      return null;
    }

    const queueSlots = await tx.gameSlot.findMany({
      where: { status: GameStatus.NEXT },
      select: {
        id: true,
        sortOrder: true,
        category: true,
        fixedPrizeAmount: true,
        operationMode: true,
        entryFee: true,
        prizePerCartela: true,
        registrationDurationSeconds: true,
        gameRuleId: true,
        roundPrizes: true,
        roundGameRuleIds: true,
      },
    });
    const queueHead = [...queueSlots].sort((left, right) =>
      compareSortOrder(left.sortOrder, right.sortOrder),
    )[0];

    if (!queueHead || queueHead.operationMode !== GameOperationMode.AUTO) {
      return null;
    }

    this.lifecycleLogger?.queueHeadSelected?.({
      slotId: queueHead.id,
      category: queueHead.category,
      sortOrder: queueHead.sortOrder ?? 0,
      operationMode: queueHead.operationMode,
      reason: 'registration_open',
    });

    const slotValidation = await this.isSlotValidForReadySession(
      tx,
      queueHead.id,
    );
    if (!slotValidation.valid) {
      this.lifecycleLogger.invalidSessionCreationBlocked({
        slotId: queueHead.id,
        reason: slotValidation.reason!,
        attemptedStatus: GameStatus.READY,
      });
      return null;
    }

    const existingReadySession = await tx.gameSession.findFirst({
      where: {
        gameSlotId: queueHead.id,
        status: GameStatus.READY,
      },
      select: { id: true },
    });

    if (existingReadySession) {
      return null;
    }

    await tx.gameSlot.update({
      where: { id: queueHead.id },
      data: {
        registrationDurationSeconds,
        autoCallIntervalSeconds,
      },
    });
    const sessionMoneyConfig = buildSessionMoneyConfig(queueHead);

    const newSession = await tx.gameSession.create({
      data: {
        gameSlotId: queueHead.id,
        playCode: this.generatePlayCode(),
        entryFee: sessionMoneyConfig.entryFee,
        prizePerCartela: sessionMoneyConfig.prizePerCartela,
        companyFeePerCartela: sessionMoneyConfig.companyFeePerCartela,
        prizeAmount: sessionMoneyConfig.prizeAmount,
        companyRevenue: sessionMoneyConfig.companyRevenue,
        status: GameStatus.READY,
        scheduledStartAt,
        // No-op for every category except CHAIN_GAME, which needs round 1's
        // rule and prize materialized on the session from the start.
        ...buildChainRoundSeedData(queueHead),
      },
      select: gameSessionSelect,
    });

    return {
      session: newSession,
      slotId: queueHead.id,
      category: queueHead.category,
      operationMode: queueHead.operationMode,
      scheduledStartAt,
      emitReason:
        activeSession != null && deferredRequested
          ? 'deferred_behind_live'
          : 'scheduler_tick',
      wasCreated: true,
      slotStatus: GameStatus.NEXT,
    };
  }

  async finalizeOpenedRegistration(
    openedRegistration: OpenedRegistrationTransition | null,
  ): Promise<boolean> {
    if (!openedRegistration) {
      return false;
    }

    if (openedRegistration.wasCreated) {
      this.lifecycleLogger?.sessionCreated?.({
        sessionId: openedRegistration.session.id,
        slotId: openedRegistration.slotId,
        slotStatus: openedRegistration.slotStatus,
        sessionStatus: GameStatus.READY,
        category: openedRegistration.category,
        operationMode: openedRegistration.operationMode,
        reason: 'post_game_opener',
        scheduledStartAt: openedRegistration.scheduledStartAt,
      });
    }

    this.lifecycleLogger?.registrationOpened?.({
      sessionId: openedRegistration.session.id,
      slotId: openedRegistration.slotId,
      category: openedRegistration.category,
      operationMode: openedRegistration.operationMode,
      scheduledStartAt: openedRegistration.scheduledStartAt,
      reason: openedRegistration.emitReason,
    });

    this.operationsCacheService.invalidate();
    this.registrationStateCache.invalidate(openedRegistration.session.id);
    this.emitRegistrationOpened(openedRegistration.session);
    void this.gamePushNotificationsService?.notifyRegistrationOpened?.(
      openedRegistration.session,
    );

    // Check invariants after session creation
    void this.invariantsService?.assertGameOperationInvariants?.();

    return true;
  }

  /**
   * Cancel empty non-head READY sessions without touching the slot / removeAfterFinish.
   * Keeps BONUS/BIG_GOTD in the queue when they were opened too early.
   */
  private async softRetireEmptyNonHeadReadySessions(
    tx: Prisma.TransactionClient,
    nonHeadSessions: Array<{
      id: string;
      gameSlotId: string;
      _count: { gameCartelas: number };
    }>,
  ): Promise<void> {
    for (const session of nonHeadSessions) {
      if (session._count.gameCartelas > 0) {
        continue;
      }

      await tx.gameSession.update({
        where: { id: session.id },
        data: {
          status: GameStatus.CANCELLED,
          cancelledReason: 'not_queue_head',
          scheduledStartAt: null,
        },
      });
    }
  }

  private emitRegistrationOpened(
    session: Prisma.GameSessionGetPayload<{ select: typeof gameSessionSelect }>,
  ) {
    const sessionPayload = serializeGameSession(session);
    const playerSessionPayload = toPlayerGameSession(sessionPayload);

    this.realtimeService.emitToSession(
      session.id,
      'game:status_changed',
      playerSessionPayload,
    );
    this.realtimeService.emitToAdmin('game:status_changed', sessionPayload);
    this.realtimeService.emitToPublicGames(
      'game:status_changed',
      playerSessionPayload,
    );
    this.realtimeService.emitGameOperationUpdate({
      slotId: session.gameSlotId,
      sessionId: session.id,
      adminPayload: sessionPayload,
      publicPayload: playerSessionPayload,
    });
  }

  private generatePlayCode(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return `BINGO-${code}`;
  }

  private async isSlotValidForReadySession(
    tx: Prisma.TransactionClient,
    slotId: string,
  ): Promise<{ valid: boolean; reason?: string }> {
    const slot = await tx.gameSlot.findUnique({
      where: { id: slotId },
      select: { id: true, status: true },
    });

    if (!slot) {
      return { valid: false, reason: 'slot_not_found' };
    }

    if (slot.status === GameStatus.CANCELLED) {
      return { valid: false, reason: 'slot_cancelled' };
    }

    if (slot.status !== GameStatus.NEXT && slot.status !== GameStatus.READY) {
      return {
        valid: false,
        reason: `slot_in_invalid_state_${slot.status}`,
      };
    }

    return { valid: true };
  }
}
