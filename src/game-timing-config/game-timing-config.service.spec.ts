import { Prisma } from '@prisma/client';
import { GameTimingConfigService } from './game-timing-config.service';

const timingRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'default',
  registrationDurationSeconds: 40,
  autoCallIntervalSeconds: 4,
  winnerWindowSeconds: 10,
  winnerWindowClaimGraceMs: 1500,
  cartelaHoldSeconds: 60,
  bulkSelectionHoldSeconds: 60,
  finishedResultDisplaySeconds: 90,
  winningPatternDisplaySeconds: 5,
  preparingDisplayMaxSeconds: 10,
  missedNumberAnimationMs: 400,
  missedNumberStaggerMaxBalls: 5,
  adminRefreshDebounceMs: 500,
  adminFallbackPollingSeconds: 15,
  flutterRefetchDebounceMs: 500,
  normalDefaultEntryFee: new Prisma.Decimal('10'),
  normalDefaultCompanyFeePerCartela: new Prisma.Decimal('2'),
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedById: null,
  ...overrides,
});

type TimingRow = ReturnType<typeof timingRow>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function txClient(findUnique: jest.Mock) {
  return { gameTimingConfig: { findUnique } };
}

function createHarness() {
  const globalFindUnique = jest.fn((): Promise<TimingRow> => {
    throw new Error('global prisma must not be used');
  });
  const prisma = {
    gameTimingConfig: { findUnique: globalFindUnique },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        gameTimingConfig: {
          upsert: jest.fn(async () =>
            timingRow({ autoCallIntervalSeconds: 7 }),
          ),
        },
      }),
    ),
  };
  const auditLogService = { create: jest.fn(async () => undefined) };
  const service = new GameTimingConfigService(
    prisma as never,
    auditLogService as never,
  );
  return { service, prisma, globalFindUnique };
}

describe('GameTimingConfigService transaction-scoped reads', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reads every in-transaction getter through the supplied client', async () => {
    const getters = [
      ['getRegistrationDurationSeconds', 40],
      ['getAutoCallIntervalSeconds', 4],
      ['getAutoCallIntervalMs', 4000],
      ['getWinnerWindowDurationMs', 10_000],
      ['getWinnerWindowClaimGraceMs', 1500],
      ['getFinishedResultDisplaySeconds', 90],
    ] as const;

    for (const [getter, expected] of getters) {
      const { service, globalFindUnique } = createHarness();
      const findUnique = jest.fn(async () => timingRow());

      await expect(
        service[getter](txClient(findUnique) as never),
      ).resolves.toBe(expected);
      expect(findUnique).toHaveBeenCalledTimes(1);
      expect(globalFindUnique).not.toHaveBeenCalled();
    }
  });

  it('serves a warm cache without any read', async () => {
    const { service } = createHarness();
    const first = jest.fn(async () => timingRow());
    const second = jest.fn(async () => timingRow());

    await service.getAutoCallIntervalMs(txClient(first) as never);
    await service.getWinnerWindowDurationMs(txClient(second) as never);

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  it('re-reads through the transaction client after the 30 s cache expires', async () => {
    const { service, globalFindUnique } = createHarness();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const first = jest.fn(async () => timingRow());
    const second = jest.fn(async () =>
      timingRow({ autoCallIntervalSeconds: 6 }),
    );

    await service.getAutoCallIntervalSeconds(txClient(first) as never);
    now.mockReturnValue(1_000_000 + 30_000);

    await expect(
      service.getAutoCallIntervalSeconds(txClient(second) as never),
    ).resolves.toBe(6);
    expect(globalFindUnique).not.toHaveBeenCalled();
  });

  it('keeps using the global client when no client is supplied', async () => {
    const { service, globalFindUnique } = createHarness();
    globalFindUnique.mockImplementation(async () => timingRow());

    await expect(service.getRegistrationDurationSeconds()).resolves.toBe(40);
    expect(globalFindUnique).toHaveBeenCalledTimes(1);
  });

  it('does not let a read that overlapped an update overwrite the updated cache', async () => {
    const { service, globalFindUnique } = createHarness();
    const pending = deferred<TimingRow>();

    const inFlight = service.getAutoCallIntervalSeconds(
      txClient(jest.fn(() => pending.promise)) as never,
    );
    // updateConfig's own pre-read is a non-transactional global read.
    globalFindUnique.mockImplementationOnce(async () => timingRow());
    await service.updateConfig(
      { autoCallIntervalSeconds: 7 } as never,
      'admin-1',
    );
    pending.resolve(timingRow());
    await expect(inFlight).resolves.toBe(4);

    const next = jest.fn(async () => timingRow());
    await expect(
      service.getAutoCallIntervalSeconds(txClient(next) as never),
    ).resolves.toBe(7);
    expect(next).not.toHaveBeenCalled();
  });

  it('keeps the committed config cached when the update rolls back', async () => {
    const { service, prisma, globalFindUnique } = createHarness();
    prisma.$transaction.mockImplementationOnce(async () => {
      throw new Error('rollback');
    });
    const pending = deferred<TimingRow>();

    const inFlight = service.getAutoCallIntervalSeconds(
      txClient(jest.fn(() => pending.promise)) as never,
    );
    globalFindUnique.mockImplementationOnce(async () => timingRow());
    await expect(
      service.updateConfig({ autoCallIntervalSeconds: 7 } as never, 'admin-1'),
    ).rejects.toThrow('rollback');
    pending.resolve(timingRow());
    await inFlight;

    // Only updateConfig's pre-read (committed data) may be cached.
    const next = jest.fn(async () => timingRow());
    await expect(
      service.getAutoCallIntervalSeconds(txClient(next) as never),
    ).resolves.toBe(4);
  });

  it('lets concurrent misses each read through their own client', async () => {
    const { service, globalFindUnique } = createHarness();
    const a = deferred<TimingRow>();
    const b = deferred<TimingRow>();
    const readA = jest.fn(() => a.promise);
    const readB = jest.fn(() => b.promise);

    const first = service.getWinnerWindowDurationMs(txClient(readA) as never);
    const second = service.getWinnerWindowClaimGraceMs(
      txClient(readB) as never,
    );
    b.resolve(timingRow());
    a.resolve(timingRow());

    await expect(Promise.all([first, second])).resolves.toEqual([10_000, 1500]);
    expect(readA).toHaveBeenCalledTimes(1);
    expect(readB).toHaveBeenCalledTimes(1);
    expect(globalFindUnique).not.toHaveBeenCalled();
  });
});
