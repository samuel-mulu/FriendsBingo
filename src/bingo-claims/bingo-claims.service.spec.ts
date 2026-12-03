import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { GameCartelaStatus, GameStatus, Prisma } from '@prisma/client';
import { BingoClaimsService } from './bingo-claims.service';
import { PrismaService } from '../prisma/prisma.service';
import { GameEngineService } from '../game-engine/game-engine.service';
import { GameRuleEvaluationService } from '../game-rules/game-rule-evaluation.service';
import { RealtimeService } from '../realtime/realtime.service';
import { AuditLogService } from '../common/services/audit-log.service';
import { WalletService } from '../wallet/wallet.service';
import { GameQueueService } from '../games/game-queue.service';
import { RequestPerformanceContext } from '../common/performance/request-performance.context';
import { GameTimingConfigService } from '../game-timing-config/game-timing-config.service';
import { OperationsCacheService } from '../games/operations-cache.service';
import { PostGameRegistrationOpenerService } from '../games/post-game-registration-opener.service';
import { GamePushNotificationsService } from '../notifications/game-push-notifications.service';
import { BigGameTicketService } from '../games/big-game-ticket.service';
import { BigGameRoundService } from '../games/big-game-round.service';
import { ChainRoundService } from '../games/chain-round.service';
import { RequestContextService } from '../observability/request-context.service';

describe('BingoClaimsService Unit Tests', () => {
  let service: BingoClaimsService;
  let prismaMock: any;
  let gameEngineServiceMock: any;
  let gameRuleEvaluationServiceMock: any;
  let realtimeServiceMock: any;
  let auditLogServiceMock: any;
  let walletServiceMock: any;
  let gameQueueServiceMock: any;
  let requestPerformanceMock: any;
  let gameTimingConfigServiceMock: any;
  let operationsCacheServiceMock: any;
  let postGameRegistrationOpenerServiceMock: any;
  let gamePushNotificationsServiceMock: any;
  let bigGameTicketServiceMock: any;
  let bigGameRoundServiceMock: any;
  let chainRoundServiceMock: any;
  let requestContextMock: any;

  beforeEach(() => {
    prismaMock = {
      $transaction: jest.fn((cb: (tx: any) => Promise<any>) => cb(prismaMock)),
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'session-1' }]),
      gameCartela: {
        findUnique: jest.fn(),
        update: jest.fn(),
        findFirst: jest.fn(),
      },
      gameSession: {
        findUnique: jest.fn(),
        updateMany: jest.fn(),
      },
      bingoClaim: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'claim-1', attemptNumber: 1 }),
      },
    };

    gameEngineServiceMock = {
      emitSessionFinished: jest.fn().mockResolvedValue(undefined),
    };
    gameRuleEvaluationServiceMock = {
      isManualRule: jest.fn().mockReturnValue(false),
      evaluate: jest.fn(),
    };
    realtimeServiceMock = {
      emitToGame: jest.fn(),
      emitToUser: jest.fn(),
      emitToAdmin: jest.fn(),
    };
    auditLogServiceMock = {
      create: jest.fn().mockResolvedValue(undefined),
    };
    walletServiceMock = {
      creditWallet: jest.fn().mockResolvedValue(undefined),
      getSerializedWallet: jest.fn().mockResolvedValue({ balance: 100 }),
    };
    gameQueueServiceMock = {
      restoreSlotAfterSession: jest.fn().mockResolvedValue(undefined),
    };
    requestPerformanceMock = {
      run: jest.fn((_meta: unknown, fn: () => any) => fn()),
    };
    gameTimingConfigServiceMock = {
      getWinnerWindowClaimGraceMs: jest.fn().mockResolvedValue(1000),
    };
    operationsCacheServiceMock = {
      get: jest.fn(),
      set: jest.fn(),
      del: jest.fn(),
      invalidate: jest.fn(),
    };
    postGameRegistrationOpenerServiceMock = {
      openNextAutoQueueRegistrationInTransaction: jest
        .fn()
        .mockResolvedValue(null),
      finalizeOpenedRegistration: jest.fn().mockResolvedValue(undefined),
    };
    gamePushNotificationsServiceMock = {
      sendBingoWinNotification: jest.fn(),
    };
    bigGameTicketServiceMock = {
      findActiveBigGameSlot: jest.fn().mockResolvedValue(null),
      grantTickets: jest.fn().mockResolvedValue(undefined),
    };
    bigGameRoundServiceMock = {};
    chainRoundServiceMock = {
      isChainSlot: jest.fn().mockReturnValue(false),
      resolveActiveRoundPrize: jest
        .fn()
        .mockReturnValue(new Prisma.Decimal(100)),
    };
    requestContextMock = {
      getRequestIdForLog: jest.fn().mockReturnValue('req-test-123'),
    };

    service = new BingoClaimsService(
      prismaMock as unknown as PrismaService,
      gameEngineServiceMock as unknown as GameEngineService,
      gameRuleEvaluationServiceMock as unknown as GameRuleEvaluationService,
      realtimeServiceMock as unknown as RealtimeService,
      auditLogServiceMock as unknown as AuditLogService,
      walletServiceMock as unknown as WalletService,
      gameQueueServiceMock as unknown as GameQueueService,
      requestPerformanceMock as unknown as RequestPerformanceContext,
      gameTimingConfigServiceMock as unknown as GameTimingConfigService,
      operationsCacheServiceMock as unknown as OperationsCacheService,
      postGameRegistrationOpenerServiceMock as unknown as PostGameRegistrationOpenerService,
      gamePushNotificationsServiceMock as unknown as GamePushNotificationsService,
      bigGameTicketServiceMock as unknown as BigGameTicketService,
      bigGameRoundServiceMock as unknown as BigGameRoundService,
      chainRoundServiceMock as unknown as ChainRoundService,
      requestContextMock as unknown as RequestContextService,
    );
  });

  describe('Relational Integrity in loadClaimCartela', () => {
    it('throws NotFoundException if cartela does not exist', async () => {
      prismaMock.gameCartela.findUnique.mockResolvedValue(null);

      await expect(
        service.claimBingo('session-1', 'user-1', 'cartela-999'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException if cartela belongs to a different session', async () => {
      prismaMock.gameCartela.findUnique.mockResolvedValue({
        id: 'cartela-1',
        gameSessionId: 'different-session',
        userId: 'user-1',
        status: GameCartelaStatus.REGISTERED,
        isWinner: false,
        cartela: { id: 'c1', number: 12 },
        gameSession: { id: 'different-session', status: GameStatus.PLAYING },
      });

      await expect(
        service.claimBingo('session-1', 'user-1', 'cartela-1'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws ForbiddenException if cartela belongs to a different user', async () => {
      prismaMock.gameCartela.findUnique.mockResolvedValue({
        id: 'cartela-1',
        gameSessionId: 'session-1',
        userId: 'different-user',
        status: GameCartelaStatus.REGISTERED,
        isWinner: false,
        cartela: { id: 'c1', number: 12 },
        gameSession: { id: 'session-1', status: GameStatus.PLAYING },
      });

      await expect(
        service.claimBingo('session-1', 'user-1', 'cartela-1'),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('finalizeWinnerWindow fail-safe', () => {
    it('successfully finalizes session even if opening next auto registration throws', async () => {
      prismaMock.gameSession.updateMany
        .mockResolvedValueOnce({ count: 1 }) // lock update
        .mockResolvedValueOnce({ count: 1 }); // finish update

      prismaMock.gameSession.findUnique.mockResolvedValue({
        id: 'session-1',
        playCode: 'PLAY-101',
        prizeAmount: new Prisma.Decimal(100),
        gameSlotId: 'slot-1',
        gameSlot: {
          id: 'slot-1',
          category: 'STANDARD',
          forceBigGameEnabled: false,
        },
        gameCartelas: [
          { id: 'cartela-1', userId: 'user-1', cartela: { number: 1 } },
          { id: 'cartela-2', userId: 'user-2', cartela: { number: 2 } },
        ],
      });

      postGameRegistrationOpenerServiceMock.openNextAutoQueueRegistrationInTransaction.mockRejectedValueOnce(
        new Error('Auto queue registration busy'),
      );

      const result = await service.finalizeWinnerWindow('session-1');

      expect(result).toBeDefined();
      expect(result?.sessionId).toBe('session-1');
      expect(result?.winnerUserIds).toEqual(['user-1', 'user-2']);
      expect(walletServiceMock.creditWallet).toHaveBeenCalledTimes(2);
      expect(gameEngineServiceMock.emitSessionFinished).toHaveBeenCalledWith(
        'session-1',
        { openedNextRegistration: false },
      );
    });
  });

  describe('approveClaim on CHAIN_GAME', () => {
    it('pays active round prize, records round result, advances round, and skips emitSessionFinished on non-final round', async () => {
      gameRuleEvaluationServiceMock.isManualRule.mockReturnValue(true);
      chainRoundServiceMock.isChainSlot.mockReturnValue(true);
      chainRoundServiceMock.resolveActiveRoundPrize.mockReturnValue(
        new Prisma.Decimal(300),
      );
      chainRoundServiceMock.shouldContinueAfterRound = jest
        .fn()
        .mockReturnValue(true);
      chainRoundServiceMock.recordRoundResult = jest
        .fn()
        .mockResolvedValue(undefined);
      chainRoundServiceMock.invalidateStalePendingClaims = jest
        .fn()
        .mockResolvedValue(undefined);
      chainRoundServiceMock.advanceToNextRound = jest.fn().mockResolvedValue({
        finishedRoundIndex: 1,
        nextRoundIndex: 2,
        pausedUntil: new Date('2026-12-03T10:00:20.000Z'),
        nextGameRuleId: 'rule-2',
        nextRoundPrizeAmount: new Prisma.Decimal(500),
      });
      chainRoundServiceMock.emitRoundFinished = jest.fn();

      const claimRecord = {
        id: 'claim-manual-1',
        gameSessionId: 'session-chain',
        gameCartelaId: 'cartela-1',
        userId: 'user-1',
        status: 'PENDING',
        checkedPattern: 'ROW',
        winningBallLetter: 'I',
        winningBallNumber: 20,
        createdAt: new Date('2026-12-03T10:00:00.000Z'),
        checkedAt: null,
        user: {
          id: 'user-1',
          fullName: 'Test Player',
          phoneNumber: '0911000000',
        },
        gameSession: {
          id: 'session-chain',
          gameSlotId: 'slot-chain',
          playCode: 'CHAIN-01',
          status: GameStatus.PLAYING,
          prizeAmount: new Prisma.Decimal(1500),
          roundIndex: 1,
          gameRuleId: 'rule-1',
          roundPrizeAmount: new Prisma.Decimal(300),
          roundResults: [],
          gameRule: { id: 'rule-1', key: 'ONE_LINE', name: 'One Line' },
          gameSlot: {
            id: 'slot-chain',
            gameType: 'ONE_LINE',
            name: 'Chain Room',
            category: 'CHAIN_GAME',
            roundCount: 3,
            gameRuleId: 'rule-1',
            fixedPrizeAmount: new Prisma.Decimal(1500),
            roundPrizes: ['300', '500', '700'],
            roundGameRuleIds: ['rule-1', 'rule-2', 'rule-3'],
            interRoundDelaySeconds: 20,
            gameRule: { id: 'rule-1', key: 'ONE_LINE', name: 'One Line' },
          },
        },
        gameCartela: {
          id: 'cartela-1',
          status: GameCartelaStatus.REGISTERED,
          isWinner: false,
          blockedAt: null,
          cartela: { id: 'c1', number: 12 },
        },
      };

      prismaMock.bingoClaim.findUnique.mockResolvedValue(claimRecord);
      prismaMock.gameCartela.updateMany = jest
        .fn()
        .mockResolvedValue({ count: 1 });
      prismaMock.bingoClaim.update = jest.fn().mockResolvedValue({
        ...claimRecord,
        status: 'VALID',
        checkedAt: new Date('2026-12-03T10:00:01.000Z'),
      });
      prismaMock.gameSession.findUnique.mockResolvedValue(null);
      gameEngineServiceMock.finishGameWithWinner = jest.fn();

      await service.approveClaim('claim-manual-1', 'admin-1');

      expect(walletServiceMock.creditWallet).toHaveBeenCalledWith(
        expect.anything(),
        'user-1',
        new Prisma.Decimal(300),
        expect.objectContaining({
          referenceId: 'cartela-1:round:1',
        }),
      );
      expect(chainRoundServiceMock.recordRoundResult).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          roundIndex: 1,
          prizeAmount: new Prisma.Decimal(300),
          winningBall: { letter: 'I', number: 20 },
        }),
      );
      expect(chainRoundServiceMock.advanceToNextRound).toHaveBeenCalled();
      expect(chainRoundServiceMock.emitRoundFinished).toHaveBeenCalledWith(
        expect.objectContaining({
          finishedRoundIndex: 1,
          nextRoundIndex: 2,
          roundPrizeAmount: '300',
        }),
      );
      expect(gameEngineServiceMock.finishGameWithWinner).not.toHaveBeenCalled();
      expect(gameEngineServiceMock.emitSessionFinished).not.toHaveBeenCalled();
    });
  });
});
