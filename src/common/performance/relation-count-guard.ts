/**
 * Guards against a known-expensive Prisma pattern.
 *
 * Prisma compiles a relation `_count` into a GROUP BY over the whole related
 * table (GameCartela, CalledNumber, ...). PostgreSQL only narrows that to one
 * session when the outer query is a single-id lookup. A `_count` on any other
 * GameSession query, or on the nested `GameSlot.sessions` list, aggregates the
 * full history on every call. Use `attachSessionRelationCounts`
 * (src/games/session-relation-counts.ts) for those instead.
 *
 * Checks are shallow property reads, so the per-query cost is negligible.
 */
export type RelationCountGuardMode = 'off' | 'warn' | 'throw';

export const RELATION_COUNT_GUARD_MODES: readonly RelationCountGuardMode[] = [
  'off',
  'warn',
  'throw',
];

/** GameSession operations that are not a single-row lookup by unique key. */
const SESSION_LIST_OPERATIONS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'createManyAndReturn',
  'updateManyAndReturn',
]);

type Projection = { select?: unknown; include?: unknown } | null | undefined;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function projectionHasCount(projection: Projection): boolean {
  const select = asRecord(projection?.select);
  const include = asRecord(projection?.include);
  return Boolean(select?._count) || Boolean(include?._count);
}

function nestedSessionsHaveCount(projection: Projection): boolean {
  const sessions =
    asRecord(projection?.select)?.sessions ??
    asRecord(projection?.include)?.sessions;
  return projectionHasCount(asRecord(sessions));
}

/**
 * Returns a short label for the offending pattern, or null when the query is
 * fine. Never includes argument values.
 */
export function findUnscopedRelationCount(
  model: string | undefined,
  operation: string,
  args: unknown,
): string | null {
  const projection = asRecord(args) as Projection;
  if (!projection) return null;

  if (
    model === 'GameSession' &&
    SESSION_LIST_OPERATIONS.has(operation) &&
    projectionHasCount(projection)
  ) {
    return 'GameSession._count';
  }

  if (model === 'GameSlot' && nestedSessionsHaveCount(projection)) {
    return 'GameSlot.sessions._count';
  }

  return null;
}

export class UnscopedRelationCountError extends Error {
  constructor(model: string, operation: string, pattern: string) {
    super(
      `Unscoped relation _count (${pattern}) in ${model}.${operation}: ` +
        'use attachSessionRelationCounts instead (see relation-count-guard.ts).',
    );
    this.name = 'UnscopedRelationCountError';
  }
}
