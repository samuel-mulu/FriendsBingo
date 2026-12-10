import {
  ChainRoundOutcome,
  GameCategory,
  GameOperationMode,
  GameStatus,
  Prisma,
} from '@prisma/client';
import { GameEngineService } from '../game-engine/game-engine.service';
import { GameRuleEvaluationService } from '../game-rules/game-rule-evaluation.service';
import { ChainRoundService } from './chain-round.service';
import {
  withTerminalSessionContextForAdminSlot,
  withTerminalSessionContextForPlayerSlot,
} from './games.mapper';
import { GamesService } from './games.service';
import { buildSessionWinnerResults } from './session-winner-results.builder';

describe('Chain Game round parity & snapshot completeness', () => {
  it('freezes buildChainRoundPauseWinnerResults at latestWonRound winningBall even when same cartela also won an earlier round', async () => {
    const prisma = {
      gameSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'sess-chain-pause',
          status: GameStatus.PLAYING,
          prizeAmount: new Prisma.Decimal(1500),
          roundPrizeAmount: new Prisma.Decimal(500),
          roundPausedUntil: new Date('2026-12-03T10:05:00.000Z'),
          gameRule: { key: 'TWO_LINES', patterns: null },
          gameSlot: {
            category: GameCategory.CHAIN_GAME,
            gameType: 'TWO_LINES',
            gameRule: { key: 'TWO_LINES', patterns: null },
          },
        }),
      },
      gameSessionRoundResult: {
        findFirst: jest.fn().mockResolvedValue({
          roundIndex: 2,
          gameRule: { key: 'TWO_LINES', patterns: null },
          winningBallLetter: 'N',
          winningBallNumber: 35,
          winners: [{ gameCartelaId: 'gc-1', amount: new Prisma.Decimal(500) }],
        }),
      },
      gameCartela: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'gc-1',
            cartelaId: 'c-1',
            userId: 'u-1',
            isWinner: false,
            user: { phoneNumber: '0911000000' },
            cartela: {
              id: 'c-1',
              number: 7,
              b: [1, 2, 3, 4, 5],
              i: [16, 17, 18, 19, 20],
              n: [31, 32, 0, 34, 35],
              g: [46, 47, 48, 49, 50],
              o: [61, 62, 63, 64, 65],
            },
          },
        ]),
      },
      calledNumber: {
        findMany: jest.fn().mockResolvedValue([
          { letter: 'B', number: 1, order: 1, createdAt: new Date('2026-12-03T10:00:01.000Z') },
          { letter: 'N', number: 35, order: 2, createdAt: new Date('2026-12-03T10:00:05.000Z') },
          // Extra ball that might exist after pause resume race
          { letter: 'O', number: 65, order: 3, createdAt: new Date('2026-12-03T10:01:00.000Z') },
        ]),
      },
      bingoClaim: {
        // Round 1 VALID claim for the same cartela with an earlier ball
        findMany: jest.fn().mockResolvedValue([
          {
            gameCartelaId: 'gc-1',
            checkedAt: new Date('2026-12-03T10:00:01.000Z'),
            winningBallLetter: 'B',
            winningBallNumber: 1,
          },
        ]),
      },
    };

    const evaluationService = {
      evaluate: jest.fn().mockReturnValue({
        isWinner: true,
        matchedPattern: 'TWO_LINES',
        completedPatterns: [],
      }),
    } as unknown as GameRuleEvaluationService;

    const results = await buildSessionWinnerResults(
      prisma as any,
      'sess-chain-pause',
      evaluationService,
    );

    expect(results).toHaveLength(1);
    expect(results[0].lastCalledNumber).toEqual({ letter: 'N', number: 35 });
    expect(evaluationService.evaluate).toHaveBeenCalledWith(
      expect.anything(),
      [
        { letter: 'B', number: 1, order: 1 },
        { letter: 'N', number: 35, order: 2 },
      ],
      'TWO_LINES',
      null,
    );
  });

  it('includes winningBallLetter and winningBallNumber in ChainRoundService.getRoundPlan', async () => {
    const prisma = {
      gameSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'sess-chain',
          roundIndex: 3,
          roundPausedUntil: null,
          prizeAmount: new Prisma.Decimal(1500),
          roundPrizeAmount: new Prisma.Decimal(700),
          gameSlot: {
            category: GameCategory.CHAIN_GAME,
            roundCount: 3,
            roundPrizes: ['300', '500', '700'],
            roundGameRuleIds: ['r1', 'r2', 'r3'],
            gameRuleId: 'r1',
          },
          roundResults: [
            {
              roundIndex: 1,
              prizeAmount: new Prisma.Decimal(300),
              paidAmount: new Prisma.Decimal(300),
              outcome: ChainRoundOutcome.WON,
              winningBallLetter: 'B',
              winningBallNumber: 5,
              finalizedAt: new Date('2026-12-03T10:01:00.000Z'),
              gameRule: { key: 'ONE_LINE', name: 'One Line' },
              winners: [{ gameCartelaId: 'gc-1', cartelaNumber: 10, amount: new Prisma.Decimal(300) }],
            },
          ],
        }),
      },
      gameRule: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'r1', key: 'ONE_LINE', name: 'One Line' },
          { id: 'r2', key: 'TWO_LINES', name: 'Two Lines' },
          { id: 'r3', key: 'FULL_HOUSE', name: 'Full House' },
        ]),
      },
    };

    const service = new ChainRoundService(prisma as any, {} as any);
    const plan = await service.getRoundPlan('sess-chain');

    expect(plan.rounds[0]).toMatchObject({
      roundIndex: 1,
      winningBallLetter: 'B',
      winningBallNumber: 5,
    });
    expect(plan.rounds[2]).toMatchObject({
      roundIndex: 3,
      winningBallLetter: null,
      winningBallNumber: null,
    });
  });

  it('propagates chain round fields in terminal slot contexts for both player and admin', () => {
    const baseSlot = {
      id: 'slot-1',
      name: 'Chain',
      gameType: 'ONE_LINE',
      status: GameStatus.NEXT,
    } as any;
    const context = {
      sessionId: 'sess-chain',
      playCode: 'CH-1',
      entryFee: '50',
      prizePerCartela: '40',
      prizeAmount: '1500',
      companyFeePerCartela: '10',
      companyRevenue: '300',
      status: GameStatus.FINISHED,
      startedAt: new Date('2026-12-03T10:00:00.000Z'),
      finishedAt: new Date('2026-12-03T10:10:00.000Z'),
      winnerCartelaId: 'gc-3',
      noWinnerGraceEndsAt: null,
      noWinnerReason: null,
      registeredCartelasCount: 20,
      calledNumbersCount: 40,
      isChainGame: true,
      roundCount: 3,
      roundPrizes: ['300', '500', '700'],
      roundGameRuleIds: ['r1', 'r2', 'r3'],
      roundIndex: 3,
      roundPrizeAmount: '700',
      roundPausedUntil: null,
      roundResults: [{ id: 'rr-1', roundIndex: 1 }] as any,
      winnerPayoutsSummary: [{ cartelaId: 'gc-3', cartelaNumber: 9, amount: '700' }],
    };

    const playerPayload = withTerminalSessionContextForPlayerSlot(baseSlot, context);
    const adminPayload = withTerminalSessionContextForAdminSlot(baseSlot, context);

    for (const payload of [playerPayload, adminPayload]) {
      expect(payload.isChainGame).toBe(true);
      expect(payload.roundCount).toBe(3);
      expect(payload.roundIndex).toBe(3);
      expect(payload.roundPrizeAmount).toBe('700');
      expect(payload.roundPrizes).toEqual(['300', '500', '700']);
      expect(payload.roundGameRuleIds).toEqual(['r1', 'r2', 'r3']);
      expect(payload.roundPausedUntil).toBeNull();
      expect(payload.roundResults).toEqual([{ id: 'rr-1', roundIndex: 1 }]);
    }
  });

  it('includes chain metadata and active round prize in GamesService.buildFastSessionSnapshot', () => {
    const service = new GamesService(
      ...(Array.from({ length: 29 }, () => ({})) as ConstructorParameters<typeof GamesService>),
    );

    const snapshot = (service as any).buildFastSessionSnapshot(
      {
        id: 'sess-chain',
        playCode: 'CH-1',
        entryFee: new Prisma.Decimal(50),
        prizePerCartela: new Prisma.Decimal(40),
        prizeAmount: new Prisma.Decimal(1500),
        status: GameStatus.PLAYING,
        registrationOpensAt: null,
        scheduledStartAt: null,
        winnerWindowEndsAt: null,
        noWinnerGraceEndsAt: null,
        noWinnerReason: null,
        nextAutoCallAt: null,
        roundIndex: 2,
        roundPrizeAmount: new Prisma.Decimal(500),
        roundPausedUntil: new Date('2026-12-03T10:02:00.000Z'),
        roundResults: [
          {
            id: 'rr-1',
            roundIndex: 1,
            gameRuleId: 'r1',
            prizeAmount: new Prisma.Decimal(300),
            paidAmount: new Prisma.Decimal(300),
            outcome: ChainRoundOutcome.WON,
            winningBallLetter: 'B',
            winningBallNumber: 5,
            finalizedAt: new Date('2026-12-03T10:01:00.000Z'),
            gameRule: { id: 'r1', key: 'ONE_LINE', name: 'One Line' },
            winners: [
              {
                id: 'w-1',
                gameCartelaId: 'gc-1',
                userId: 'u-1',
                cartelaNumber: 12,
                amount: new Prisma.Decimal(300),
              },
            ],
          },
        ],
        gameRule: { id: 'r2', key: 'TWO_LINES', name: 'Two Lines' },
        gameSlot: {
          id: 'slot-1',
          staticCode: 'chain',
          sortOrder: 1,
          category: GameCategory.CHAIN_GAME,
          fixedPrizeAmount: new Prisma.Decimal(1500),
          maxCartelasPerPlayer: 4,
          roundCount: 3,
          roundPrizes: ['300', '500', '700'],
          roundGameRuleIds: ['r1', 'r2', 'r3'],
          currentRound: 2,
          operationMode: GameOperationMode.AUTO,
          status: GameStatus.PLAYING,
          gameRule: { id: 'r1', key: 'ONE_LINE', name: 'One Line' },
        },
        calledNumbers: [],
        _count: { gameCartelas: 10, calledNumbers: 15 },
      },
      'live',
      { isAdmin: false },
    );

    expect(snapshot.isChainGame).toBe(true);
    expect(snapshot.roundIndex).toBe(2);
    expect(snapshot.roundPrizeAmount).toBe('500');
    expect(snapshot.roundPausedUntil).toEqual(new Date('2026-12-03T10:02:00.000Z'));
    expect(snapshot.roundResults).toHaveLength(1);
  });

  it('uses active round prize instead of whole-chain prizeAmount in GameEngineService.emitSessionFinished', async () => {
    const realtimeService = {
      emitToSession: jest.fn(),
      emitToAdmin: jest.fn(),
      emitToPublicGames: jest.fn(),
      emitGameFinished: jest.fn(),
      emitGameOperationUpdate: jest.fn(),
    };
    const prisma = {
      gameSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'sess-chain',
          gameSlotId: 'slot-1',
          playCode: 'CH-1',
          entryFee: new Prisma.Decimal(50),
          prizePerCartela: new Prisma.Decimal(40),
          companyFeePerCartela: new Prisma.Decimal(10),
          prizeAmount: new Prisma.Decimal(1500),
          companyRevenue: new Prisma.Decimal(300),
          status: GameStatus.FINISHED,
          startedAt: new Date('2026-12-03T10:00:00.000Z'),
          finishedAt: new Date('2026-12-03T10:10:00.000Z'),
          winnerCartelaId: 'gc-3',
          noWinnerGraceEndsAt: null,
          noWinnerReason: null,
          winnerWindowStartedAt: null,
          winnerWindowEndsAt: null,
          prizeFinalizedAt: new Date('2026-12-03T10:10:00.000Z'),
          registrationOpensAt: null,
          scheduledStartAt: null,
          nextRoundStartsAt: null,
          roundIndex: 3,
          roundPausedUntil: null,
          roundPrizeAmount: new Prisma.Decimal(700),
          roundResults: [],
          gameRuleId: 'r3',
          autoCallEnabled: false,
          autoCallIntervalMs: 7000,
          nextAutoCallAt: null,
          createdAt: new Date('2026-12-03T09:50:00.000Z'),
          updatedAt: new Date('2026-12-03T10:10:00.000Z'),
          gameRule: { id: 'r3', key: 'FULL_HOUSE', name: 'Full House', description: null, isActive: true, sortOrder: 3 },
          gameSlot: {
            id: 'slot-1',
            staticCode: 'chain',
            name: 'Chain',
            gameType: 'ONE_LINE',
            gameRuleId: 'r1',
            status: GameStatus.NEXT,
            entryFee: new Prisma.Decimal(50),
            prizePerCartela: new Prisma.Decimal(40),
            category: GameCategory.CHAIN_GAME,
            fixedPrizeAmount: new Prisma.Decimal(1500),
            maxCartelasPerPlayer: 4,
            removeAfterFinish: false,
            roundCount: 3,
            roundPrizes: ['300', '500', '700'],
            roundGameRuleIds: ['r1', 'r2', 'r3'],
            interRoundDelaySeconds: 20,
            currentRound: 3,
            forceBigGameEnabled: false,
            forceBigGameCartelaCount: 0,
            sortOrder: 1,
            operationMode: GameOperationMode.AUTO,
            registrationDurationSeconds: 60,
            autoCallIntervalSeconds: 7,
            createdAt: new Date('2026-12-03T09:00:00.000Z'),
            updatedAt: new Date('2026-12-03T10:10:00.000Z'),
            gameRule: { id: 'r1', key: 'ONE_LINE', name: 'One Line', description: null, isActive: true, sortOrder: 1 },
          },
          gameCartelas: [
            {
              id: 'gc-3',
              cartelaId: 'c-3',
              userId: 'u-1',
              status: 'WINNER',
              isWinner: true,
              paymentSource: null,
              cartela: { id: 'c-3', number: 25 },
            },
          ],
          gameCartelaReservations: [],
          calledNumbers: [],
          _count: { gameCartelas: 20, calledNumbers: 40 },
        }),
      },
      gameSlot: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      // Slot loader: latest-session lookup (the emitted slot has none).
      $queryRaw: jest.fn().mockResolvedValue([]),
      gameSessionRoundResult: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      gameCartela: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      calledNumber: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      bingoClaim: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const chainRoundService = new ChainRoundService(prisma as any, realtimeService as any);
    const operationsCacheService = { invalidate: jest.fn() };
    const leaderboardCacheService = { invalidate: jest.fn() };
    const registrationStateCache = {
      evict: jest.fn(),
      invalidateReadySessionsInPool: jest.fn().mockResolvedValue(undefined),
    };
    const appDisplayConfigService = {
      getWinnerPhoneDisplayMode: jest.fn().mockResolvedValue('HIDDEN'),
    };

    const gamePushNotificationsService = {
      notifyGameFinished: jest.fn().mockResolvedValue({
        userCount: 0,
        sentCount: 0,
        failedCount: 0,
      }),
      notifyWinnerAnnouncement: jest.fn().mockResolvedValue({
        userCount: 0,
        sentCount: 0,
        failedCount: 0,
      }),
    };

    const engine = new GameEngineService(
      prisma as any,
      realtimeService as any,
      {} as any,
      {} as any,
      operationsCacheService as any,
      registrationStateCache as any,
      leaderboardCacheService as any,
      {} as any,
      {} as any,
      {} as any,
      appDisplayConfigService as any,
      {} as any,
      gamePushNotificationsService as any,
      { log: jest.fn() } as any,
      {} as any,
      {} as any,
      chainRoundService,
      {} as any,
    );

    const emittedSlot = {
      id: 'slot-1',
      staticCode: 'chain',
      name: 'Chain',
      gameType: 'ONE_LINE',
      gameRuleId: 'r1',
      status: GameStatus.NEXT,
      entryFee: new Prisma.Decimal(50),
      prizePerCartela: new Prisma.Decimal(40),
      category: GameCategory.CHAIN_GAME,
      fixedPrizeAmount: new Prisma.Decimal(1500),
      maxCartelasPerPlayer: 4,
      removeAfterFinish: false,
      roundCount: 3,
      roundPrizes: ['300', '500', '700'],
      roundGameRuleIds: ['r1', 'r2', 'r3'],
      interRoundDelaySeconds: 20,
      currentRound: 3,
      forceBigGameEnabled: false,
      forceBigGameCartelaCount: 0,
      sortOrder: 1,
      operationMode: GameOperationMode.AUTO,
      registrationDurationSeconds: 60,
      autoCallIntervalSeconds: 7,
      createdAt: new Date('2026-12-03T09:00:00.000Z'),
      updatedAt: new Date('2026-12-03T10:10:00.000Z'),
      gameRule: { id: 'r1', key: 'ONE_LINE', name: 'One Line', description: null, isActive: true, sortOrder: 1 },
      sessions: [],
    };
    prisma.gameSlot.findUnique.mockResolvedValue(emittedSlot);

    await engine.emitSessionFinished('sess-chain');

    expect(realtimeService.emitGameFinished).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-chain',
        publicPayload: expect.objectContaining({
          isChainGame: true,
          roundIndex: 3,
          roundPrizeAmount: '700',
          winnerPayoutsSummary: [
            expect.objectContaining({
              cartelaId: 'c-3',
              cartelaNumber: 25,
              amount: '700.00',
            }),
          ],
        }),
      }),
    );
  });
});
