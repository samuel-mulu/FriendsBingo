import { GameCartelaStatus, Prisma, PrismaClient } from '@prisma/client';

/**
 * Relation counts for a known set of sessions.
 *
 * Why this exists: Prisma compiles `_count: { gameCartelas, calledNumbers }`
 * into `LEFT JOIN (SELECT "gameSessionId", COUNT(*) ... GROUP BY
 * "gameSessionId")` over the whole GameCartela / CalledNumber tables. When the
 * outer query is `WHERE id = $1` PostgreSQL pushes the id into that subquery,
 * but for `findMany` / `findFirst` filtered by status, slot or `id IN` it
 * aggregates the full history on every call. These helpers count only the
 * sessions already selected, using the `(gameSessionId, status)` and
 * `(gameSessionId)` indexes.
 *
 * Pass the transaction client when the caller is inside `$transaction`, so the
 * counts are read in the same transaction as the rows they decorate.
 */
type CountsClient = Pick<
  PrismaClient | Prisma.TransactionClient,
  'gameCartela' | 'calledNumber'
>;

export type SessionRelationCountOptions = {
  /**
   * `active`: excludes CANCELLED cartelas (same as
   * `activeGameCartelasCountFilter`). `all`: every cartela row (same as
   * `gameCartelas: true`). `false`: not counted.
   */
  gameCartelas: 'active' | 'all' | false;
  calledNumbers: boolean;
};

export type SessionRelationCounts = {
  gameCartelas: number;
  calledNumbers: number;
};

export async function loadSessionRelationCounts(
  db: CountsClient,
  sessionIds: readonly string[],
  options: SessionRelationCountOptions,
): Promise<Map<string, SessionRelationCounts>> {
  const ids = [...new Set(sessionIds)];
  const counts = new Map<string, SessionRelationCounts>(
    ids.map((id) => [id, { gameCartelas: 0, calledNumbers: 0 }]),
  );
  if (ids.length === 0) {
    return counts;
  }

  const [cartelaGroups, calledNumberGroups] = await Promise.all([
    options.gameCartelas
      ? db.gameCartela.groupBy({
          by: ['gameSessionId'],
          where: {
            gameSessionId: { in: ids },
            ...(options.gameCartelas === 'active'
              ? { status: { not: GameCartelaStatus.CANCELLED } }
              : {}),
          },
          _count: { _all: true },
        })
      : Promise.resolve([]),
    options.calledNumbers
      ? db.calledNumber.groupBy({
          by: ['gameSessionId'],
          where: { gameSessionId: { in: ids } },
          _count: { _all: true },
        })
      : Promise.resolve([]),
  ]);

  for (const group of cartelaGroups) {
    const entry = counts.get(group.gameSessionId);
    if (entry) entry.gameCartelas = group._count._all;
  }
  for (const group of calledNumberGroups) {
    const entry = counts.get(group.gameSessionId);
    if (entry) entry.calledNumbers = group._count._all;
  }

  return counts;
}

type CountKeys<O extends SessionRelationCountOptions> =
  | (O['gameCartelas'] extends false ? never : 'gameCartelas')
  | (O['calledNumbers'] extends true ? 'calledNumbers' : never);

export type WithSessionRelationCounts<
  T,
  O extends SessionRelationCountOptions,
> = T & { _count: Pick<SessionRelationCounts, CountKeys<O>> };

/**
 * Adds `_count` to each row in the exact shape Prisma would have returned for
 * the same `_count.select` keys. Missing sessions count as 0, matching the
 * `COALESCE(..., 0)` Prisma uses.
 */
export async function attachSessionRelationCounts<
  T extends { id: string },
  const O extends SessionRelationCountOptions,
>(
  db: CountsClient,
  rows: readonly T[],
  options: O,
): Promise<WithSessionRelationCounts<T, O>[]> {
  const counts = await loadSessionRelationCounts(
    db,
    rows.map((row) => row.id),
    options,
  );

  return rows.map((row) => {
    const sessionCounts = counts.get(row.id) ?? {
      gameCartelas: 0,
      calledNumbers: 0,
    };
    const _count: Partial<SessionRelationCounts> = {};
    if (options.gameCartelas) _count.gameCartelas = sessionCounts.gameCartelas;
    if (options.calledNumbers) {
      _count.calledNumbers = sessionCounts.calledNumbers;
    }
    return { ...row, _count } as WithSessionRelationCounts<T, O>;
  });
}

/** Single-row convenience for `findFirst` call sites. */
export async function attachSessionRelationCountsToOne<
  T extends { id: string },
  const O extends SessionRelationCountOptions,
>(
  db: CountsClient,
  row: T | null,
  options: O,
): Promise<WithSessionRelationCounts<T, O> | null> {
  if (!row) return null;
  const [withCounts] = await attachSessionRelationCounts(db, [row], options);
  return withCounts;
}

/**
 * Returns a copy of a Prisma select without its `_count` key. Copies property
 * descriptors (not values) so getter-based relations, such as the fresh
 * reservation cutoff, keep being evaluated per query.
 */
export function withoutRelationCount<S extends { _count?: unknown }>(
  select: S,
): Omit<S, '_count'> {
  const descriptors = Object.getOwnPropertyDescriptors(select);
  delete (descriptors as Partial<typeof descriptors>)._count;
  return Object.defineProperties({}, descriptors) as Omit<S, '_count'>;
}
