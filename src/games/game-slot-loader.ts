import { Prisma, PrismaClient } from '@prisma/client';
import {
  sessionDisplayCountOptions,
  slotLatestSessionSelect,
  type SlotLatestSessionRecord,
} from './games.select';
import { attachSessionRelationCounts } from './session-relation-counts';

/**
 * Loads "the latest session of each slot" for slot payloads.
 *
 * The previous nested `sessions: { orderBy: createdAt desc, take: 1 }` select
 * made Prisma fetch every session of the slot (the take was applied in
 * memory) plus a whole-table `_count`. NORMAL slots are requeued forever, so
 * that grew with history. This keeps the same meaning (most recent session by
 * createdAt, any status) with a fixed number of statements, whatever the
 * number of slots: one query for the latest ids, one findMany, then the
 * scoped counts.
 *
 * Query plan (checked with EXPLAIN ANALYZE on PostgreSQL): the MATERIALIZED
 * step drops slots with no session using the gameSlotId index, then each
 * remaining slot reads backwards on the createdAt index until its newest
 * session. Without the first step an empty slot (e.g. a freshly created NEXT
 * slot) would scan the whole createdAt index.
 *
 * Pass the transaction client when called inside `$transaction`.
 */
type SlotLoaderClient = Pick<
  PrismaClient | Prisma.TransactionClient,
  'gameSession' | 'gameCartela' | 'calledNumber' | '$queryRaw'
>;

export type WithLatestSession<T> = T & { sessions: SlotLatestSessionRecord[] };

async function findLatestSessions(db: SlotLoaderClient, slotIds: string[]) {
  const latestIds = await db.$queryRaw<Array<{ id: string }>>`
    WITH slots_with_sessions AS MATERIALIZED (
      SELECT slot.id
      FROM unnest(${slotIds}::text[]) AS slot(id)
      WHERE EXISTS (
        SELECT 1 FROM "GameSession" e WHERE e."gameSlotId" = slot.id
      )
    )
    SELECT latest.id
    FROM slots_with_sessions AS slot
    CROSS JOIN LATERAL (
      SELECT s.id
      FROM "GameSession" s
      WHERE s."gameSlotId" = slot.id
      ORDER BY s."createdAt" DESC
      LIMIT 1
    ) AS latest
  `;
  if (latestIds.length === 0) {
    return [];
  }

  return db.gameSession.findMany({
    where: { id: { in: latestIds.map((row) => row.id) } },
    select: slotLatestSessionSelect,
  });
}

export async function attachLatestSessions<T extends { id: string }>(
  db: SlotLoaderClient,
  slots: readonly T[],
): Promise<WithLatestSession<T>[]> {
  if (slots.length === 0) {
    return [];
  }

  const slotIds = [...new Set(slots.map((slot) => slot.id))];
  const sessions = await attachSessionRelationCounts(
    db,
    await findLatestSessions(db, slotIds),
    sessionDisplayCountOptions,
  );
  const latestBySlotId = new Map(
    sessions.map((session) => [session.gameSlotId, session]),
  );

  return slots.map((slot) => {
    const latest = latestBySlotId.get(slot.id);
    return { ...slot, sessions: latest ? [latest] : [] };
  });
}

export async function attachLatestSession<T extends { id: string }>(
  db: SlotLoaderClient,
  slot: T | null,
): Promise<WithLatestSession<T> | null> {
  if (!slot) {
    return null;
  }
  const [withLatest] = await attachLatestSessions(db, [slot]);
  return withLatest;
}
