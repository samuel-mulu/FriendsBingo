import { RegistrationCashbackConfigService } from './registration-cashback-config.service';

type Row = {
  id: string;
  enabled: boolean;
  tiers: unknown;
  updatedAt: Date;
  updatedById: string | null;
};

const row = (enabled: boolean, rewardEtb = '10'): Row => ({
  id: 'default',
  enabled,
  tiers: [{ minCartelasInSession: 50, rewardEtb }],
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedById: null,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function txClient(findUnique: jest.Mock) {
  return { registrationCashbackConfig: { findUnique } };
}

function createHarness() {
  const globalFindUnique = jest.fn((): Promise<Row | null> => {
    throw new Error('global prisma must not be used');
  });
  const updateTx = {
    registrationCashbackConfig: {
      upsert: jest.fn(async () => row(true, '25')),
    },
  };
  const prisma = {
    registrationCashbackConfig: { findUnique: globalFindUnique },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(updateTx),
    ),
  };
  const auditLogService = { create: jest.fn(async () => undefined) };
  const service = new RegistrationCashbackConfigService(
    prisma as never,
    auditLogService as never,
  );
  return { service, prisma, globalFindUnique, updateTx, auditLogService };
}

describe('RegistrationCashbackConfigService transaction-scoped reads', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reads a cache miss through the supplied transaction client only', async () => {
    const { service, globalFindUnique } = createHarness();
    const findUnique = jest.fn(async () => row(true));

    const config = await service.getEffectiveConfig(
      txClient(findUnique) as never,
    );

    expect(config).toEqual({
      enabled: true,
      tiers: [{ minCartelasInSession: 50, rewardEtb: '10' }],
    });
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(globalFindUnique).not.toHaveBeenCalled();
  });

  it('serves a warm cache without any read', async () => {
    const { service } = createHarness();
    const first = jest.fn(async () => row(false));
    const second = jest.fn(async () => row(true));

    await service.getEffectiveConfig(txClient(first) as never);
    const config = await service.getEffectiveConfig(txClient(second) as never);

    expect(config.enabled).toBe(false);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  it('re-reads through the transaction client after the 30 s cache expires', async () => {
    const { service, globalFindUnique } = createHarness();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const first = jest.fn(async () => row(false));
    const second = jest.fn(async () => row(true));

    await service.getEffectiveConfig(txClient(first) as never);
    now.mockReturnValue(1_000_000 + 30_000);
    const config = await service.getEffectiveConfig(txClient(second) as never);

    expect(config.enabled).toBe(true);
    expect(second).toHaveBeenCalledTimes(1);
    expect(globalFindUnique).not.toHaveBeenCalled();
  });

  it('keeps using the global client when no client is supplied', async () => {
    const { service, globalFindUnique } = createHarness();
    globalFindUnique.mockImplementation(async () => row(true));

    const config = await service.getEffectiveConfig();

    expect(config.enabled).toBe(true);
    expect(globalFindUnique).toHaveBeenCalledTimes(1);
  });

  it('falls back to disabled defaults when the row is missing', async () => {
    const { service } = createHarness();
    const findUnique = jest.fn(async () => null);

    const config = await service.getEffectiveConfig(
      txClient(findUnique) as never,
    );

    expect(config.enabled).toBe(false);
  });

  it('does not cache a read that overlapped an update and refreshes on the next read', async () => {
    const { service, globalFindUnique } = createHarness();
    const pending = deferred<Row>();
    const staleRead = jest.fn(() => pending.promise);

    const inFlight = service.getEffectiveConfig(txClient(staleRead) as never);
    // updateConfig's own pre-read is a non-transactional global read.
    globalFindUnique.mockImplementationOnce(async () => row(false));
    await service.updateConfig({ enabled: true } as never, 'admin-1');

    pending.resolve(row(false));
    await expect(inFlight).resolves.toMatchObject({ enabled: false });

    const fresh = jest.fn(async () => row(true, '25'));
    const config = await service.getEffectiveConfig(txClient(fresh) as never);
    expect(fresh).toHaveBeenCalledTimes(1);
    expect(config).toEqual({
      enabled: true,
      tiers: [{ minCartelasInSession: 50, rewardEtb: '25' }],
    });
  });

  it('does not cache a read that ran while an update transaction was open', async () => {
    const { service, prisma, globalFindUnique } = createHarness();
    const commitGate = deferred<void>();
    const updateTx = {
      registrationCashbackConfig: {
        upsert: jest.fn(async () => row(true, '25')),
      },
    };
    prisma.$transaction.mockImplementationOnce(
      async (fn: (tx: unknown) => Promise<unknown>) => {
        const result = await fn(updateTx);
        await commitGate.promise;
        return result;
      },
    );
    // updateConfig's own pre-read is a non-transactional global read.
    globalFindUnique.mockImplementationOnce(async () => row(false));

    const update = service.updateConfig({ enabled: true } as never, 'admin-1');
    await new Promise((resolve) => setImmediate(resolve));
    const duringUpdate = jest.fn(async () => row(false));
    await service.getEffectiveConfig(txClient(duringUpdate) as never);
    commitGate.resolve();
    await update;

    const afterCommit = jest.fn(async () => row(true, '25'));
    const config = await service.getEffectiveConfig(
      txClient(afterCommit) as never,
    );
    expect(afterCommit).toHaveBeenCalledTimes(1);
    expect(config.enabled).toBe(true);
  });

  it('does not cache an overlapping read when the update rolls back', async () => {
    const { service, prisma, globalFindUnique } = createHarness();
    prisma.$transaction.mockImplementationOnce(async () => {
      throw new Error('rollback');
    });
    // updateConfig's own pre-read is a non-transactional global read.
    globalFindUnique.mockImplementationOnce(async () => row(false));
    const pending = deferred<Row>();

    const inFlight = service.getEffectiveConfig(
      txClient(jest.fn(() => pending.promise)) as never,
    );
    await expect(
      service.updateConfig({ enabled: true } as never, 'admin-1'),
    ).rejects.toThrow('rollback');
    pending.resolve(row(false));
    await inFlight;

    const next = jest.fn(async () => row(false));
    await service.getEffectiveConfig(txClient(next) as never);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('lets concurrent misses each read through their own client', async () => {
    const { service, globalFindUnique } = createHarness();
    const a = deferred<Row>();
    const b = deferred<Row>();
    const readA = jest.fn(() => a.promise);
    const readB = jest.fn(() => b.promise);

    const first = service.getEffectiveConfig(txClient(readA) as never);
    const second = service.getEffectiveConfig(txClient(readB) as never);
    b.resolve(row(true));
    a.resolve(row(true));

    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(readA).toHaveBeenCalledTimes(1);
    expect(readB).toHaveBeenCalledTimes(1);
    expect(globalFindUnique).not.toHaveBeenCalled();
  });
});
