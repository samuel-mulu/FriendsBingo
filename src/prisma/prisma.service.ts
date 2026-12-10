import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { RequestPerformanceContext } from '../common/performance/request-performance.context';
import { createPrismaPerformanceExtension } from '../common/performance/prisma-performance.extension';
import type { RelationCountGuardMode } from '../common/performance/relation-count-guard';
import { ObservabilityService } from '../observability/observability.service';
import {
  createPgPoolConfig,
  resolveDirectDatabaseUrl,
} from './database-url.util';

type ExtendedPrismaClient = PrismaClient;

interface PrismaLifecycleState {
  queryClient: ExtendedPrismaClient;
  transactionClient: ExtendedPrismaClient;
  queryPool: Pool;
  transactionPool: Pool;
  ownsTransactionPool: boolean;
}

/** Merges Prisma model delegates onto the proxied service instance. */
export interface PrismaService extends PrismaClient {}

@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  constructor(
    configService: ConfigService,
    perfContext: RequestPerformanceContext,
    observability: ObservabilityService,
  ) {
    const databaseUrl = configService.getOrThrow<string>('DATABASE_URL');
    const directUrl = resolveDirectDatabaseUrl(
      databaseUrl,
      configService.get<string>('DIRECT_URL'),
    );
    const queryPoolMax = configService.get<number>('DATABASE_POOL_MAX') ?? 15;
    const transactionPoolMax =
      configService.get<number>('DATABASE_DIRECT_POOL_MAX') ?? 5;

    const connectionTimeoutMillis =
      configService.get<number>('DATABASE_CONNECTION_TIMEOUT_MS') ?? 30_000;
    const idleTimeoutMillis =
      configService.get<number>('DATABASE_IDLE_TIMEOUT_MS') ?? 300_000;

    const poolOptions = { connectionTimeoutMillis, idleTimeoutMillis };

    const queryPool = new Pool(
      createPgPoolConfig(databaseUrl, queryPoolMax, poolOptions),
    );
    const useSeparateTransactionPool = directUrl !== databaseUrl;
    const transactionPool = useSeparateTransactionPool
      ? new Pool(createPgPoolConfig(directUrl, transactionPoolMax, poolOptions))
      : queryPool;

    observability.bindPgPools({
      query: queryPool,
      transaction: transactionPool,
    });

    const extension = createPrismaPerformanceExtension(
      perfContext,
      observability,
      {
        relationCountGuard:
          configService.get<RelationCountGuardMode>(
            'PRISMA_RELATION_COUNT_GUARD',
          ) ?? 'warn',
      },
    );
    const queryClient = new PrismaClient({
      adapter: new PrismaPg(queryPool),
    }).$extends(extension) as unknown as ExtendedPrismaClient;
    const transactionClient = useSeparateTransactionPool
      ? (new PrismaClient({
          adapter: new PrismaPg(transactionPool),
        }).$extends(extension) as unknown as ExtendedPrismaClient)
      : queryClient;

    const lifecycle: PrismaLifecycleState = {
      queryClient,
      transactionClient,
      queryPool,
      transactionPool,
      ownsTransactionPool: useSeparateTransactionPool,
    };

    const lifecycleHandlers = {
      onModuleInit: async () => {
        await lifecycle.queryClient.$connect();
        if (lifecycle.transactionClient !== lifecycle.queryClient) {
          await lifecycle.transactionClient.$connect();
        }
      },
      onModuleDestroy: async () => {
        await lifecycle.queryClient.$disconnect();
        if (lifecycle.transactionClient !== lifecycle.queryClient) {
          await lifecycle.transactionClient.$disconnect();
        }
        await lifecycle.queryPool.end();
        if (lifecycle.ownsTransactionPool) {
          await lifecycle.transactionPool.end();
        }
      },
    };

    const client = new Proxy(queryClient, {
      get(target, prop, receiver) {
        if (prop === '$transaction') {
          return <T>(
            arg:
              | ((tx: Prisma.TransactionClient) => Promise<T>)
              | Prisma.PrismaPromise<unknown>[],
            options?: {
              maxWait?: number;
              timeout?: number;
              isolationLevel?: Prisma.TransactionIsolationLevel;
            },
          ) => {
            if (typeof arg === 'function') {
              const defaultOptions: {
                maxWait?: number;
                timeout?: number;
                isolationLevel?: Prisma.TransactionIsolationLevel;
              } = {
                maxWait: 15_000,
                timeout: 15_000,
                ...options,
              };
              return transactionClient.$transaction(arg, defaultOptions);
            }
            return transactionClient.$transaction(arg, options);
          };
        }

        if (prop === 'onModuleInit' || prop === 'onModuleDestroy') {
          return Reflect.get(lifecycleHandlers, prop, receiver) as unknown;
        }

        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === 'function'
          ? ((value as (...args: unknown[]) => unknown).bind(target) as unknown)
          : value;
      },
    });

    return client as unknown as PrismaService;
  }

  async onModuleInit(): Promise<void> {}

  async onModuleDestroy(): Promise<void> {}
}
