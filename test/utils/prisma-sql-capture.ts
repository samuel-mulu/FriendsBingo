import { PrismaClient } from '@prisma/client';

/**
 * Test-only Prisma client that never touches a database: a fake driver
 * adapter records every SQL statement Prisma compiles and answers with an
 * empty result set. Prisma 7 compiles queries in-process, so the recorded
 * SQL is what production would send for the same arguments.
 */
export type CapturedQuery = { sql: string; args: unknown[] };

export type CapturedResultSet = {
  columnNames: string[];
  /** Prisma ColumnTypeEnum values: Int32 0, Int64 1, Text 7, DateTime 10. */
  columnTypes: number[];
  rows: unknown[][];
};

/** Column type ids used by the fake adapter (subset of ColumnTypeEnum). */
export const CaptureColumnType = {
  Int32: 0,
  Int64: 1,
  Boolean: 5,
  Text: 7,
  DateTime: 10,
} as const;

export function createSqlCaptureClient(
  respond?: (query: CapturedQuery) => CapturedResultSet | undefined,
): {
  prisma: PrismaClient;
  queries: CapturedQuery[];
} {
  const queries: CapturedQuery[] = [];
  const emptyResult: CapturedResultSet = {
    columnNames: [],
    columnTypes: [],
    rows: [],
  };

  const queryable = {
    provider: 'postgres' as const,
    adapterName: 'sql-capture',
    queryRaw: (query: { sql: string; args: unknown[] }) => {
      const captured = { sql: query.sql, args: query.args };
      queries.push(captured);
      return Promise.resolve(respond?.(captured) ?? emptyResult);
    },
    executeRaw: (query: { sql: string; args: unknown[] }) => {
      queries.push({ sql: query.sql, args: query.args });
      return Promise.resolve(0);
    },
  };

  const adapter = {
    ...queryable,
    executeScript: () => Promise.resolve(),
    startTransaction: () =>
      Promise.resolve({
        ...queryable,
        options: { usePhantomQuery: false },
        commit: () => Promise.resolve(),
        rollback: () => Promise.resolve(),
      }),
    dispose: () => Promise.resolve(),
  };

  const factory = {
    provider: 'postgres' as const,
    adapterName: 'sql-capture',
    connect: () => Promise.resolve(adapter),
  };

  const prisma = new PrismaClient({
    adapter: factory,
  });

  return { prisma, queries };
}
