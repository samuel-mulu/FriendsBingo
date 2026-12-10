import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  forwardRef,
} from '@nestjs/common';
import {
  CartelaPaymentSource,
  GameCartelaStatus,
  GameCategory,
  GameStatus,
  Prisma,
  WalletTransactionType,
} from '@prisma/client';
import { AuditLogService } from '../common/services/audit-log.service';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { WalletService } from '../wallet/wallet.service';
import { BigGameRoundService } from './big-game-round.service';
import { GameQueueService } from './game-queue.service';
import {
  serializeGameSession,
  serializeGameSlot,
  toPlayerGameSession,
  toPlayerGameSlot,
  withTerminalSessionContextForAdminSlot,
  withTerminalSessionContextForPlayerSlot,
} from './games.mapper';
import {
  gameSessionSelect,
  gameSlotBaseSelect,
  type GameSlotRecord,
} from './games.select';
import { attachLatestSession } from './game-slot-loader';
import { OperationsCacheService } from './operations-cache.service';
import {
  isLiveRegistrationLockSourceStatus,
  RegistrationStateCacheService,
} from './registration-state-cache.service';
import { AutoCallService } from './auto-call.service';
import {
  OpenedRegistrationTransition,
  PostGameRegistrationOpenerService,
} from './post-game-registration-opener.service';

export type GameCancelReason =
  | 'no_players'
  | 'admin_cancelled'
  | 'queue_cleared';

export interface CancelSessionOptions {
  actorId?: string;
  /**
   * Move the slot to the back of the queue (default). Set to false when the
   * slot itself is being cancelled/removed by the caller.
   */
  requeueSlot?: boolean;
  /**
   * Abort (rollback) instead of cancelling when paid cartelas exist.
   * Used by the AUTO scheduler so a registration that races the empty-session
   * cancel results in the game starting instead of stranding paid cartelas.
   */
  abortIfPlayersRegistered?: boolean;
}

export type CancelSessionResult =
  | { aborted: true }
  | {
      aborted: false;
      sessionId: string;
      slotId: string;
      reason: GameCancelReason;
      refundedCount: number;
      alreadyCancelled?: boolean;
    };

/** Internal control-flow signal: rolls back the cancel transaction. */
class CancelAbortedError extends Error {
  constructor() {
    super('Cancel aborted: players registered during cancellation');
  }
}

class CancelAlreadyCompletedError extends Error {
  constructor(
    readonly sessionId: string,
    readonly slotId: string,
    readonly storedReason: string | null,
  ) {
    super('Cancel skipped: session already cancelled');
  }
}

const CANCELLABLE_SESSION_STATUSES: GameStatus[] = [
  GameStatus.READY,
  GameStatus.PLAYING,
  GameStatus.CHECKING,
];

/** Cancel with many refunds can exceed Prisma's default 5s interactive tx limit. */
const CANCEL_SESSION_TX_OPTIONS = {
  maxWait: 15_000,
  timeout: 60_000,
} as const;

function isCancelTransactionContention(error: unknown): boolean {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === 'P2034' || error.code === 'P2028')
  ) {
    return true;
  }

  if (!(error instanceof Error)) {
    return false;
  }

  const message = error.message.toLowerCase();
  return (
    message.includes('transaction already closed') ||
    message.includes('expired transaction') ||
    message.includes('timed out')
  );
}

/**
 * Single owner of the session-cancel transition.
 *
 * All cancel paths (admin force-cancel, admin slot cancel, AUTO empty-session
 * skip) MUST go through cancelSession so that:
 * - status transitions are guarded with an optimistic updateMany claim
 * - every paid (non-cancelled) cartela is refunded inside the same transaction
 * - cartelas are marked CANCELLED so they never count for a future round
 * - the slot is rotated back to the queue exactly once
 * - one consistent set of socket events (game:cancelled + game:status_changed
 *   + game:operation_updated) is emitted and the operations cache is invalidated
 */
@Injectable()
export class GameLifecycleService {
  private readonly logger = new Logger(GameLifecycleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly walletService: WalletService,
    private readonly gameQueueService: GameQueueService,
    private readonly realtimeService: RealtimeService,
    private readonly auditLogService: AuditLogService,
    private readonly operationsCacheService: OperationsCacheService,
    private readonly registrationStateCache: RegistrationStateCacheService,
    private readonly autoCallService: AutoCallService,
    private readonly bigGameRoundService: BigGameRoundService,
    @Inject(forwardRef(() => PostGameRegistrationOpenerService))
    private readonly postGameRegistrationOpenerService: PostGameRegistrationOpenerService,
  ) {}

  async cancelSession(
    sessionId: string,
    reason: GameCancelReason,
    options: CancelSessionOptions = {},
  ): Promise<CancelSessionResult> {
    const requeueSlot = options.requeueSlot ?? true;

    const existing = await this.prisma.gameSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        status: true,
        gameSlotId: true,
        cancelledReason: true,
      },
    });

    if (!existing) {
      throw new NotFoundException('Session not found');
    }

    if (existing.status === GameStatus.WINNER_WINDOW) {
      throw new BadRequestException(
        'Winner window sessions cannot be cancelled. Finalize the winner window early to pay winners and finish the game.',
      );
    }

    if (existing.status === GameStatus.CANCELLED) {
      return this.buildAlreadyCancelledResult(existing, reason);
    }

    this.logger.log(
      `[game_transition_start] gameId=${sessionId} previousStatus=${existing.status} nextStatus=CANCELLED`,
    );

    if (!CANCELLABLE_SESSION_STATUSES.includes(existing.status)) {
      throw new BadRequestException(
        `Session is already ${existing.status} and cannot be cancelled`,
      );
    }

    await this.autoCallService.disableAutoCall(sessionId);

    let txResult: {
      previousStatus: GameStatus;
      cancelledSession: Prisma.GameSessionGetPayload<{
        select: typeof gameSessionSelect;
      }>;
      updatedSlot: GameSlotRecord | null;
      openedRegistration: OpenedRegistrationTransition | null;
      refundedUserIds: string[];
      refundedCount: number;
    };

    try {
      txResult = await this.prisma.$transaction(async (tx) => {
        const session = await tx.gameSession.findUnique({
          where: { id: sessionId },
          select: {
            id: true,
            status: true,
            gameSlotId: true,
            playCode: true,
            entryFee: true,
            gameSlot: {
              select: { category: true },
            },
          },
        });

        if (!session) {
          throw new NotFoundException('Session not found');
        }

        if (session.status === GameStatus.WINNER_WINDOW) {
          throw new BadRequestException(
            'Winner window sessions cannot be cancelled. Finalize the winner window early to pay winners and finish the game.',
          );
        }

        if (session.status === GameStatus.CANCELLED) {
          throw new CancelAlreadyCompletedError(
            sessionId,
            session.gameSlotId,
            null,
          );
        }

        if (!CANCELLABLE_SESSION_STATUSES.includes(session.status)) {
          throw new BadRequestException(
            `Session is already ${session.status} and cannot be cancelled`,
          );
        }

        const isBigGame = session.gameSlot.category === GameCategory.BIG_GAME;

        // Optimistic claim: only one caller wins the transition.
        const claim = await tx.gameSession.updateMany({
          where: {
            id: sessionId,
            status: { in: CANCELLABLE_SESSION_STATUSES },
          },
          data: {
            status: GameStatus.CANCELLED,
            cancelledReason: reason,
            autoCallEnabled: false,
            nextAutoCallAt: null,
            scheduledStartAt: null,
          },
        });

        if (claim.count !== 1) {
          const current = await tx.gameSession.findUnique({
            where: { id: sessionId },
            select: {
              status: true,
              gameSlotId: true,
              cancelledReason: true,
            },
          });

          if (current?.status === GameStatus.CANCELLED) {
            throw new CancelAlreadyCompletedError(
              sessionId,
              current.gameSlotId,
              current.cancelledReason,
            );
          }

          throw new ConflictException(
            'Session was already finished or cancelled',
          );
        }

        // Read cartelas AFTER claiming the status so a registration that
        // committed just before this transaction is still visible here.
        const paidCartelas = await tx.gameCartela.findMany({
          where: {
            gameSessionId: sessionId,
            status: { not: GameCartelaStatus.CANCELLED },
          },
          select: { id: true, userId: true, paymentSource: true },
        });

        if (options.abortIfPlayersRegistered && paidCartelas.length > 0) {
          // Rolls back the status claim; the caller should start the game.
          throw new CancelAbortedError();
        }

        let refundedCount = await this.refundAndCancelCartelasInTx(tx, {
          sessionId,
          playCode: session.playCode,
          entryFee: session.entryFee,
          paidCartelas,
        });
        const refundedUserIds = new Set(
          paidCartelas.map((cartela) => cartela.userId),
        );

        // Big Game cancel removes the whole event: sibling READY rounds,
        // ticket balances, and inter-round markers.
        if (isBigGame) {
          const siblings = await tx.gameSession.findMany({
            where: {
              gameSlotId: session.gameSlotId,
              id: { not: sessionId },
              status: { in: CANCELLABLE_SESSION_STATUSES },
            },
            select: {
              id: true,
              playCode: true,
              entryFee: true,
            },
          });

          for (const sibling of siblings) {
            await tx.gameSession.updateMany({
              where: {
                id: sibling.id,
                status: { in: CANCELLABLE_SESSION_STATUSES },
              },
              data: {
                status: GameStatus.CANCELLED,
                cancelledReason: reason,
                autoCallEnabled: false,
                nextAutoCallAt: null,
                scheduledStartAt: null,
              },
            });

            const siblingCartelas = await tx.gameCartela.findMany({
              where: {
                gameSessionId: sibling.id,
                status: { not: GameCartelaStatus.CANCELLED },
              },
              select: { id: true, userId: true, paymentSource: true },
            });

            refundedCount += await this.refundAndCancelCartelasInTx(tx, {
              sessionId: sibling.id,
              playCode: sibling.playCode,
              entryFee: sibling.entryFee,
              paidCartelas: siblingCartelas,
            });
            for (const cartela of siblingCartelas) {
              refundedUserIds.add(cartela.userId);
            }
          }

          await this.bigGameRoundService.tearDownEventArtifacts(
            tx,
            session.gameSlotId,
          );
        }

        if (requeueSlot) {
          await this.gameQueueService.restoreSlotAfterSession(
            tx,
            session.gameSlotId,
          );
        } else if (isBigGame) {
          // Slot cancel path: ensure the Big Game slot is removed even when
          // the caller also writes CANCELLED (idempotent).
          await tx.gameSlot.update({
            where: { id: session.gameSlotId },
            data: { status: GameStatus.CANCELLED },
          });
        }

        const openedRegistration =
          requeueSlot && reason !== 'queue_cleared'
            ? await this.postGameRegistrationOpenerService.openNextAutoQueueRegistrationInTransaction(
                tx,
                {
                  ignoreReviewGrace: true,
                  allowBehindActiveLive: true,
                  countdownMode: 'deferred',
                },
              )
            : null;

        await this.auditLogService.create(tx, {
          actorId: options.actorId ?? null,
          action: options.actorId
            ? 'admin.session.force_cancel'
            : 'system.session.cancel',
          entity: 'GameSession',
          entityId: sessionId,
          metadata: {
            previousStatus: session.status,
            reason,
            refundedCount,
            bigGameRemoved: isBigGame,
          },
        });

        const cancelledSession = await tx.gameSession.findUnique({
          where: { id: sessionId },
          select: gameSessionSelect,
        });

        if (!cancelledSession) {
          throw new NotFoundException('Session not found after cancel');
        }

        const updatedSlot = await attachLatestSession(
          tx,
          await tx.gameSlot.findUnique({
            where: { id: session.gameSlotId },
            select: gameSlotBaseSelect,
          }),
        );

        return {
          previousStatus: session.status,
          cancelledSession,
          updatedSlot,
          openedRegistration,
          refundedUserIds: [...refundedUserIds],
          refundedCount,
        };
      }, CANCEL_SESSION_TX_OPTIONS);
    } catch (error) {
      if (error instanceof CancelAbortedError) {
        return { aborted: true };
      }

      if (error instanceof CancelAlreadyCompletedError) {
        return this.buildAlreadyCancelledResult(
          {
            id: error.sessionId,
            gameSlotId: error.slotId,
            cancelledReason: error.storedReason,
          },
          reason,
        );
      }

      if (isCancelTransactionContention(error)) {
        const raced = await this.prisma.gameSession.findUnique({
          where: { id: sessionId },
          select: {
            id: true,
            status: true,
            gameSlotId: true,
            cancelledReason: true,
          },
        });

        if (raced?.status === GameStatus.CANCELLED) {
          return this.buildAlreadyCancelledResult(raced, reason);
        }

        throw new ServiceUnavailableException(
          'Game cancel timed out due to load. Please try again in a few seconds.',
        );
      }

      throw error;
    }

    let openedNextRegistration = false;
    try {
      openedNextRegistration =
        await this.postGameRegistrationOpenerService.finalizeOpenedRegistration(
          txResult.openedRegistration,
        );
    } catch (error) {
      this.logger.warn(
        `Next READY finalize failed after cancel commit for session ${sessionId}: ${
          error instanceof Error ? error.message : 'Unknown error'
        }`,
      );
    }

    this.operationsCacheService.invalidate();
    this.registrationStateCache.evict(sessionId);
    if (
      isLiveRegistrationLockSourceStatus(txResult.previousStatus) &&
      txResult.cancelledSession.gameSlot?.category
    ) {
      await this.registrationStateCache.invalidateReadySessionsInPool(
        this.prisma,
        txResult.cancelledSession.gameSlot.category,
      );
    }
    try {
      this.emitSessionCancelled(txResult, reason);
    } catch (error) {
      this.logger.error(
        `Session ${sessionId} cancelled but realtime emit failed: ${
          error instanceof Error ? error.message : 'Unknown error'
        }`,
      );
    }

    for (const userId of txResult.refundedUserIds) {
      void this.emitWalletUpdated(userId);
    }

    this.logger.log(
      `[game_transition_end] gameId=${sessionId} previousStatus=${txResult.previousStatus} nextStatus=CANCELLED committed=true openedNextRegistration=${openedNextRegistration} emittedEvent=game:operation_updated reason=${reason} refunded=${txResult.refundedCount}`,
    );

    return {
      aborted: false,
      sessionId,
      slotId: txResult.cancelledSession.gameSlotId,
      reason,
      refundedCount: txResult.refundedCount,
    };
  }

  private async refundAndCancelCartelasInTx(
    tx: Prisma.TransactionClient,
    params: {
      sessionId: string;
      playCode: string;
      entryFee: Prisma.Decimal;
      paidCartelas: Array<{
        id: string;
        userId: string;
        paymentSource: CartelaPaymentSource | null;
      }>;
    },
  ): Promise<number> {
    const { sessionId, playCode, entryFee, paidCartelas } = params;
    if (paidCartelas.length === 0) {
      return 0;
    }

    const refundTotalsByUser = new Map<
      string,
      { moneyCount: number; bonusCount: number }
    >();
    for (const cartela of paidCartelas) {
      const totals = refundTotalsByUser.get(cartela.userId) ?? {
        moneyCount: 0,
        bonusCount: 0,
      };

      if (cartela.paymentSource === CartelaPaymentSource.BONUS_CARTELA) {
        totals.bonusCount += 1;
      } else if (cartela.paymentSource === CartelaPaymentSource.MONEY_WALLET) {
        totals.moneyCount += 1;
      }

      refundTotalsByUser.set(cartela.userId, totals);
    }

    if (entryFee.gt(0)) {
      for (const [userId, totals] of refundTotalsByUser) {
        if (totals.moneyCount > 0) {
          await this.walletService.creditWallet(
            tx,
            userId,
            entryFee.mul(totals.moneyCount),
            {
              type: WalletTransactionType.REFUND,
              referenceType: 'GAME_SESSION_CANCEL',
              referenceId: `${sessionId}:${userId}`,
              description: `Entry fee refund for ${totals.moneyCount} cartela(s) in cancelled game ${playCode}`,
            },
          );
        }

        if (totals.bonusCount > 0) {
          await this.walletService.creditBonusCartelas(
            tx,
            userId,
            totals.bonusCount,
          );
        }
      }
    }

    await tx.gameCartela.updateMany({
      where: {
        gameSessionId: sessionId,
        status: { not: GameCartelaStatus.CANCELLED },
      },
      data: { status: GameCartelaStatus.CANCELLED },
    });

    return paidCartelas.length;
  }

  private buildAlreadyCancelledResult(
    session: {
      id: string;
      gameSlotId: string;
      cancelledReason: string | null;
    },
    fallbackReason: GameCancelReason,
  ): CancelSessionResult {
    const storedReason = session.cancelledReason;
    const resolvedReason: GameCancelReason =
      storedReason === 'no_players' ||
      storedReason === 'admin_cancelled' ||
      storedReason === 'queue_cleared'
        ? storedReason
        : fallbackReason;

    return {
      aborted: false,
      sessionId: session.id,
      slotId: session.gameSlotId,
      reason: resolvedReason,
      refundedCount: 0,
      alreadyCancelled: true,
    };
  }

  private emitSessionCancelled(
    result: {
      cancelledSession: Prisma.GameSessionGetPayload<{
        select: typeof gameSessionSelect;
      }>;
      updatedSlot: GameSlotRecord | null;
      refundedCount: number;
    },
    reason: GameCancelReason,
  ): void {
    const session = result.cancelledSession;
    if (!session?.gameSlot) {
      this.logger.error(
        `Skipping cancel realtime emit for ${session?.id ?? 'unknown'}: missing session payload`,
      );
      return;
    }

    const sessionPayload = serializeGameSession(session);
    const playerSessionPayload = toPlayerGameSession(sessionPayload);

    const cancelledPayload = {
      sessionId: session.id,
      slotId: session.gameSlotId,
      status: GameStatus.CANCELLED,
      reason,
      refundedCount: result.refundedCount,
    };

    this.realtimeService.emitGameCancelled({
      sessionId: session.id,
      payload: cancelledPayload,
    });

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

    if (result.updatedSlot) {
      const adminSlotPayload = withTerminalSessionContextForAdminSlot(
        serializeGameSlot(result.updatedSlot),
        sessionPayload,
      );
      const publicSlotPayload = withTerminalSessionContextForPlayerSlot(
        toPlayerGameSlot(adminSlotPayload),
        playerSessionPayload,
      );

      this.realtimeService.emitGameOperationUpdate({
        slotId: session.gameSlotId,
        sessionId: session.id,
        adminPayload: adminSlotPayload,
        publicPayload: publicSlotPayload,
      });
    }
  }

  private async emitWalletUpdated(userId: string): Promise<void> {
    try {
      const wallet = await this.walletService.getSerializedWallet(userId);
      this.realtimeService.emitToUser(userId, 'wallet:updated', wallet);
      this.realtimeService.emitToAdmin('wallet:updated', wallet);
    } catch (error) {
      this.logger.warn(
        `Failed to emit wallet update for user ${userId}: ${
          error instanceof Error ? error.message : 'Unknown error'
        }`,
      );
    }
  }
}
