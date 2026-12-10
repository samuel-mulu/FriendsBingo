import { Prisma } from '@prisma/client';
import { observeRowLockWait } from '../observability/perf-hooks';

type RowLockTx = Pick<Prisma.TransactionClient, '$queryRaw'>;

export async function lockGameSessionRow(
  tx: RowLockTx,
  sessionId: string,
): Promise<boolean> {
  const startedAtMs = performance.now();
  try {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM "GameSession"
      WHERE id = ${sessionId}
      FOR UPDATE
    `;
    return rows.length === 1;
  } finally {
    // Includes lock timeouts / errors: those are the waits worth seeing.
    observeRowLockWait('game_session', startedAtMs);
  }
}

export async function lockGameSlotRow(
  tx: RowLockTx,
  slotId: string,
): Promise<boolean> {
  const startedAtMs = performance.now();
  try {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM "GameSlot"
      WHERE id = ${slotId}
      FOR UPDATE
    `;
    return rows.length === 1;
  } finally {
    // Includes lock timeouts / errors: those are the waits worth seeing.
    observeRowLockWait('game_slot', startedAtMs);
  }
}

/**
 * Lock order for AUTO bingo authorization inside claim accept:
 * GameSession FOR UPDATE → User FOR UPDATE.
 * Feature grant/preference updates only lock User, so this order cannot
 * deadlock against A2/A3 user feature settings transactions.
 */
export async function lockUserRow(
  tx: RowLockTx,
  userId: string,
): Promise<boolean> {
  const startedAtMs = performance.now();
  try {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM "User"
      WHERE id = ${userId}
      FOR UPDATE
    `;
    return rows.length === 1;
  } finally {
    // Includes lock timeouts / errors: those are the waits worth seeing.
    observeRowLockWait('user', startedAtMs);
  }
}
