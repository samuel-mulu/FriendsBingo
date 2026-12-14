import { GameTimingConfigService } from '../game-timing-config/game-timing-config.service';
import { PostGameRegistrationOpenerService } from './post-game-registration-opener.service';

/**
 * The opener runs inside finalize/cancel transactions that hold session locks.
 * A timing config cache miss there must read through that transaction.
 */
describe('PostGameRegistrationOpenerService timing reads', () => {
  it('reads expired timing config through the caller transaction only', async () => {
    const globalRead = jest.fn(() => {
      throw new Error('global prisma must not be used');
    });
    const timing = new GameTimingConfigService(
      { gameTimingConfig: { findUnique: globalRead } } as never,
      {} as never,
    );
    const getters = [
      jest.spyOn(timing, 'getFinishedResultDisplaySeconds'),
      jest.spyOn(timing, 'getRegistrationDurationSeconds'),
      jest.spyOn(timing, 'getAutoCallIntervalSeconds'),
    ];
    const opener = new PostGameRegistrationOpenerService(
      {} as never,
      timing,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const tx = {
      $queryRaw: jest.fn(async () => [{ locked: true }]),
      gameTimingConfig: { findUnique: jest.fn(async () => null) },
      gameSession: {
        findFirst: jest.fn(async () => null),
        findMany: jest.fn(async () => []),
      },
      gameSlot: { findMany: jest.fn(async () => []) },
    };

    await expect(
      opener.openNextAutoQueueRegistrationInTransaction(tx as never),
    ).resolves.toBeNull();

    for (const getter of getters) {
      expect(getter).toHaveBeenCalledWith(tx);
    }
    expect(tx.gameTimingConfig.findUnique).toHaveBeenCalledTimes(1);
    expect(globalRead).not.toHaveBeenCalled();
  });
});
