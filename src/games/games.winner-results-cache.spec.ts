import { GameStatus } from '@prisma/client';
import { GamesService } from './games.service';
import * as winnerBuilder from './session-winner-results.builder';

describe('GamesService.getSessionWinnerResults cache keying', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function buildMockService(
    getCountState: () => { gameCartelas: number; bingoClaims: number },
  ) {
    const service = new GamesService(
      ...(Array.from({ length: 29 }, () => ({})) as ConstructorParameters<
        typeof GamesService
      >),
    );
    const fixedUpdatedAt = new Date('2026-12-02T08:00:00.000Z');
    const prisma = {
      gameSession: {
        findUnique: jest.fn(() => {
          const counts = getCountState();
          return Promise.resolve({
            status: GameStatus.WINNER_WINDOW,
            roundIndex: 2,
            roundPausedUntil: null,
            prizeFinalizedAt: null,
            updatedAt: fixedUpdatedAt,
            _count: {
              gameCartelas: counts.gameCartelas,
              bingoClaims: counts.bingoClaims,
              roundResults: 1,
            },
          });
        }),
      },
    };
    Object.assign(service as unknown as Record<string, unknown>, {
      prisma,
      appDisplayConfigService: {
        getWinnerPhoneDisplayMode: jest.fn(() => Promise.resolve('MASKED')),
      },
      gameRuleEvaluationService: {},
    });
    return service;
  }

  function makeWinnerResult(
    cartelaNumber: number,
  ): winnerBuilder.SessionWinnerResult {
    return {
      gameCartelaId: `gc-${cartelaNumber}`,
      cartelaId: `c-${cartelaNumber}`,
      cartelaNumber,
      winnerUserId: `user-${cartelaNumber}`,
      amount: 500,
      b: [1, 2, 3, 4, 5],
      i: [16, 17, 18, 19, 20],
      n: [31, 32, 0, 34, 35],
      g: [46, 47, 48, 49, 50],
      o: [61, 62, 63, 64, 65],
      winningCellIndices: [0, 1, 2, 3, 4],
      completedPatterns: [],
      winningBallCellIndex: 0,
      lastCalledNumber: { letter: 'B', number: 5 },
    };
  }

  it('rebuilds immediately when a co-winner joins WINNER_WINDOW without bumping GameSession.updatedAt', async () => {
    let counts = { gameCartelas: 1, bingoClaims: 1 };
    let currentRows = [makeWinnerResult(9669)];

    const spy = jest
      .spyOn(winnerBuilder, 'buildSessionWinnerResults')
      .mockImplementation(async () => currentRows);

    const service = buildMockService(() => counts);

    const first = await service.getSessionWinnerResults('sess-ww', 'viewer-1');
    expect(first.winnerResults.map((w) => w.cartelaNumber)).toEqual([9669]);
    expect(spy).toHaveBeenCalledTimes(1);

    // Same counts hit cache
    const cached = await service.getSessionWinnerResults('sess-ww', 'viewer-1');
    expect(cached.winnerResults.map((w) => w.cartelaNumber)).toEqual([9669]);
    expect(spy).toHaveBeenCalledTimes(1);

    // Second winner #4167 joins WINNER_WINDOW: updatedAt is unchanged, but counts increment
    counts = { gameCartelas: 2, bingoClaims: 2 };
    currentRows = [makeWinnerResult(9669), makeWinnerResult(4167)];

    const refreshed = await service.getSessionWinnerResults(
      'sess-ww',
      'viewer-1',
    );
    expect(refreshed.winnerResults.map((w) => w.cartelaNumber)).toEqual([
      9669, 4167,
    ]);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('invalidateWinnerResultsCache evicts cached entries for the session', async () => {
    const spy = jest
      .spyOn(winnerBuilder, 'buildSessionWinnerResults')
      .mockResolvedValue([makeWinnerResult(9669)]);

    const service = buildMockService(() => ({
      gameCartelas: 1,
      bingoClaims: 1,
    }));

    await service.getSessionWinnerResults('sess-inv');
    expect(spy).toHaveBeenCalledTimes(1);

    service.invalidateWinnerResultsCache('sess-inv');
    await service.getSessionWinnerResults('sess-inv');
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
