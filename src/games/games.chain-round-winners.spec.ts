import { BadRequestException } from '@nestjs/common';
import { GameCategory, GameStatus } from '@prisma/client';
import { GamesService } from './games.service';

/**
 * `GET /games/sessions/:id/round-winners` serves decided chain rounds only, so it is
 * readable mid-chain (players review earlier rounds' winners) but not before play.
 */
describe('GamesService chain round winners availability', () => {
  function buildService(status: GameStatus) {
    const service = new GamesService(
      ...(Array.from({ length: 29 }, () => ({})) as ConstructorParameters<
        typeof GamesService
      >),
    );
    const prisma = {
      gameSession: {
        findUnique: jest.fn(() =>
          Promise.resolve({
            id: 'session-1',
            status,
            gameSlot: { category: GameCategory.CHAIN_GAME, roundCount: 3 },
          }),
        ),
      },
      // No decided rounds yet: the builder returns early with an empty history.
      gameSessionRoundResult: { findMany: jest.fn(() => Promise.resolve([])) },
      calledNumber: { findMany: jest.fn(() => Promise.resolve([])) },
    };
    Object.assign(service as unknown as Record<string, unknown>, {
      prisma,
      appDisplayConfigService: {
        getWinnerPhoneDisplayMode: jest.fn(() => Promise.resolve('HIDDEN')),
      },
      gameRuleEvaluationService: {},
    });
    return service;
  }

  it.each([
    GameStatus.PLAYING,
    GameStatus.WINNER_WINDOW,
    GameStatus.CHECKING,
    GameStatus.FINISHED,
    GameStatus.NO_WINNER,
  ])('returns the decided rounds while the session is %s', async (status) => {
    const result =
      await buildService(status).getChainSessionRoundWinners('session-1');
    expect(result).toEqual({
      sessionId: 'session-1',
      roundCount: 3,
      rounds: [],
    });
  });

  it.each([GameStatus.READY, GameStatus.CANCELLED])(
    'rejects the history while the session is %s',
    async (status) => {
      await expect(
        buildService(status).getChainSessionRoundWinners('session-1'),
      ).rejects.toBeInstanceOf(BadRequestException);
    },
  );
});
