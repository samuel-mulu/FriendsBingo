import { Prisma } from '@prisma/client';
import { ObservabilityService } from '../../observability/observability.service';
import {
  findUnscopedRelationCount,
  RelationCountGuardMode,
  UnscopedRelationCountError,
} from './relation-count-guard';
import { RequestPerformanceContext } from './request-performance.context';

export function createPrismaPerformanceExtension(
  perfContext: RequestPerformanceContext,
  observability: ObservabilityService,
  options: { relationCountGuard?: RelationCountGuardMode } = {},
) {
  const relationCountGuard = options.relationCountGuard ?? 'warn';

  return Prisma.defineExtension({
    name: 'request-performance',
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (relationCountGuard !== 'off') {
            const pattern = findUnscopedRelationCount(model, operation, args);
            if (pattern) {
              observability.recordUnscopedRelationCount(
                model ?? 'raw',
                operation,
                pattern,
              );
              if (relationCountGuard === 'throw') {
                throw new UnscopedRelationCountError(
                  model ?? 'raw',
                  operation,
                  pattern,
                );
              }
            }
          }

          const startedAt = performance.now();
          try {
            return await query(args);
          } finally {
            const durationMs = performance.now() - startedAt;
            observability.recordPrismaQuery(
              model ?? 'raw',
              operation,
              durationMs,
            );
            perfContext.recordQuery({
              model: model ?? 'raw',
              operation,
              durationMs,
            });
          }
        },
      },
    },
  });
}
