/**
 * Low-overhead diagnostic hooks for code that is not wired through Nest DI
 * (row-lock helpers, in-process schedulers, caches). ObservabilityService
 * registers itself as the sink; without a sink (unit tests, scripts) every
 * hook is a no-op. Hooks only record labels and durations, never ids or
 * arguments, and never change control flow.
 */
export type CacheName = 'operations' | 'registration_state';
export type RowLockName = 'game_session' | 'game_slot' | 'user';

export interface PerfHooksSink {
  recordCacheEvent(cache: CacheName, event: string): void;
  observeSchedulerTick(job: string, durationSeconds: number): void;
  recordSchedulerTickSkipped(job: string): void;
  observeRowLockWait(lock: RowLockName, durationSeconds: number): void;
}

let sink: PerfHooksSink | null = null;

export function setPerfHooksSink(next: PerfHooksSink | null): void {
  sink = next;
}

export function recordCacheEvent(cache: CacheName, event: string): void {
  sink?.recordCacheEvent(cache, event);
}

export function observeRowLockWait(
  lock: RowLockName,
  startedAtMs: number,
): void {
  sink?.observeRowLockWait(lock, (performance.now() - startedAtMs) / 1000);
}

const runningSchedulerJobs = new Set<string>();

/**
 * Wraps an in-process scheduler tick. The tick always runs (its own overlap
 * guard still decides what to do); this only times it and counts ticks that
 * fire while the previous one is still running.
 */
export function observeSchedulerTick(
  job: string,
  tick: () => Promise<unknown>,
): Promise<void> {
  if (runningSchedulerJobs.has(job)) {
    sink?.recordSchedulerTickSkipped(job);
    return tick().then(() => undefined);
  }

  runningSchedulerJobs.add(job);
  const startedAtMs = performance.now();
  return tick()
    .then(() => undefined)
    .finally(() => {
      runningSchedulerJobs.delete(job);
      sink?.observeSchedulerTick(job, (performance.now() - startedAtMs) / 1000);
    });
}
