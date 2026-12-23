import { GameCategory, GameStatus, Prisma } from '@prisma/client';
import { AdminReportsService } from './admin-reports.service';
import {
  bingoLetterForNumber,
  buildGamesReportWinningBall,
} from './games-report-winning-ball.util';

describe('games report winning ball util', () => {
  it('maps numbers to B-I-N-G-O letters', () => {
    expect(bingoLetterForNumber(1)).toBe('B');
    expect(bingoLetterForNumber(15)).toBe('B');
    expect(bingoLetterForNumber(16)).toBe('I');
    expect(bingoLetterForNumber(45)).toBe('N');
    expect(bingoLetterForNumber(60)).toBe('G');
    expect(bingoLetterForNumber(66)).toBe('O');
    expect(bingoLetterForNumber(0)).toBeNull();
    expect(bingoLetterForNumber(76)).toBeNull();
  });

  it('builds a ball with call order, deriving a missing letter', () => {
    const orders = new Map([['s1:66', 23]]);
    expect(buildGamesReportWinningBall('s1', 'O', 66, orders)).toEqual({
      letter: 'O',
      number: 66,
      callOrder: 23,
    });
    expect(buildGamesReportWinningBall('s1', null, 66, orders)).toEqual({
      letter: 'O',
      number: 66,
      callOrder: 23,
    });
    expect(buildGamesReportWinningBall('s2', 'B', 5, orders)).toEqual({
      letter: 'B',
      number: 5,
      callOrder: null,
    });
  });

  it('returns null for games without a saved ball', () => {
    expect(buildGamesReportWinningBall('s1', null, null, new Map())).toBeNull();
  });
});

describe('AdminReportsService.getGamesReport winning ball', () => {
  const user = {
    id: 'u1',
    fullName: 'Getachew',
    phoneNumber: '251921039640',
    role: 'PLAYER',
    status: 'ACTIVE',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  function createService() {
    const prisma = {
      gameSession: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([]) // created sessions
          .mockResolvedValueOnce([
            {
              id: 'normal-1',
              playCode: 'BINGO-5R6L49',
              prizeAmount: new Prisma.Decimal(4896),
              finishedAt: new Date('2026-12-09T18:04:00Z'),
              winnerCartelaId: null,
              roundIndex: 1,
              gameSlot: {
                name: '3 Lines',
                gameType: 'THREE_LINES',
                category: GameCategory.NORMAL,
                roundCount: 1,
              },
              status: GameStatus.FINISHED,
            },
            {
              id: 'chain-1',
              playCode: 'BINGO-CHAIN1',
              prizeAmount: new Prisma.Decimal(300),
              finishedAt: new Date('2026-12-09T19:00:00Z'),
              winnerCartelaId: null,
              roundIndex: 2,
              gameSlot: {
                name: 'Chain',
                gameType: 'CHAIN',
                category: GameCategory.CHAIN_GAME,
                roundCount: 2,
              },
              status: GameStatus.FINISHED,
            },
          ]),
      },
      gameCartela: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([]) // registrations
          .mockResolvedValueOnce([
            {
              id: 'gc-881',
              gameSessionId: 'normal-1',
              createdAt: new Date(),
              user,
              cartela: { id: 'c-881', number: 881 },
            },
          ]),
      },
      walletTransaction: { findMany: jest.fn().mockResolvedValue([]) },
      registrationCashbackGrant: { count: jest.fn().mockResolvedValue(0) },
      gameSessionRoundResult: {
        findMany: jest.fn().mockResolvedValue([
          {
            gameSessionId: 'chain-1',
            roundIndex: 1,
            prizeAmount: new Prisma.Decimal(100),
            outcome: 'WON',
            finalizedAt: new Date(),
            winningBallLetter: 'B',
            winningBallNumber: 5,
            winners: [
              {
                gameCartelaId: 'gc-c1',
                cartelaNumber: 12,
                amount: new Prisma.Decimal(100),
                user,
              },
            ],
          },
          {
            gameSessionId: 'chain-1',
            roundIndex: 2,
            prizeAmount: new Prisma.Decimal(200),
            outcome: 'WON',
            finalizedAt: new Date(),
            winningBallLetter: 'G',
            winningBallNumber: 50,
            winners: [
              {
                gameCartelaId: 'gc-c2',
                cartelaNumber: 13,
                amount: new Prisma.Decimal(200),
                user,
              },
            ],
          },
        ]),
      },
      bingoClaim: {
        findMany: jest.fn().mockResolvedValue([
          {
            gameCartelaId: 'gc-881',
            winningBallLetter: 'O',
            winningBallNumber: 66,
          },
        ]),
      },
      calledNumber: {
        findMany: jest.fn().mockResolvedValue([
          { gameSessionId: 'normal-1', number: 66, order: 23 },
          { gameSessionId: 'chain-1', number: 5, order: 9 },
          { gameSessionId: 'chain-1', number: 50, order: 31 },
        ]),
      },
    };

    const service = new AdminReportsService(
      prisma as never,
      {} as never,
      { get: jest.fn() } as never,
    );
    return { service, prisma };
  }

  it('adds the winning ball and call order for normal games and each chain round', async () => {
    const { service, prisma } = createService();

    const report = await service.getGamesReport({});

    const normal = report.winners.find((w) => w.gameId === 'normal-1');
    expect(normal?.winningBall).toEqual({
      letter: 'O',
      number: 66,
      callOrder: 23,
    });

    const chain = report.winners.filter((w) => w.gameId === 'chain-1');
    expect(chain.map((w) => [w.roundIndex, w.winningBall])).toEqual([
      [1, { letter: 'B', number: 5, callOrder: 9 }],
      [2, { letter: 'G', number: 50, callOrder: 31 }],
    ]);

    // Claims are only looked up for normal-game winners, once per report.
    expect(prisma.bingoClaim.findMany).toHaveBeenCalledTimes(1);
    expect(
      prisma.bingoClaim.findMany.mock.calls[0][0].where.gameCartelaId,
    ).toEqual({ in: ['gc-881'] });
    // One call-order lookup with exact (session, number) pairs.
    expect(prisma.calledNumber.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.calledNumber.findMany.mock.calls[0][0].where.OR).toEqual(
      expect.arrayContaining([
        { gameSessionId: 'normal-1', number: 66 },
        { gameSessionId: 'chain-1', number: 5 },
        { gameSessionId: 'chain-1', number: 50 },
      ]),
    );
  });

  it("names each chain round by the rule it played, not the slot's round-1 name", async () => {
    const { service, prisma } = createService();
    const rounds = (await prisma.gameSessionRoundResult.findMany()) as Array<{
      gameRule?: { name: string } | null;
    }>;
    rounds[0].gameRule = { name: '4 Lines' };
    rounds[1].gameRule = { name: 'Full House' };
    prisma.gameSessionRoundResult.findMany.mockResolvedValue(rounds);

    const report = await service.getGamesReport({});

    const chain = report.winners.filter((w) => w.gameId === 'chain-1');
    expect(chain.map((w) => [w.roundIndex, w.gameName])).toEqual([
      [1, '4 Lines'],
      [2, 'Full House'],
    ]);
    expect(
      prisma.gameSessionRoundResult.findMany.mock.calls.at(-1)?.[0].select
        .gameRule,
    ).toEqual({ select: { name: true, key: true } });
    // Normal games keep the slot name.
    expect(report.winners.find((w) => w.gameId === 'normal-1')?.gameName).toBe(
      '3 Lines',
    );
  });

  it('falls back to the slot name when a chain round has no recorded rule', async () => {
    const { service } = createService();

    const report = await service.getGamesReport({});

    const chain = report.winners.filter((w) => w.gameId === 'chain-1');
    expect(chain.map((w) => w.gameName)).toEqual(['Chain', 'Chain']);
  });
});
