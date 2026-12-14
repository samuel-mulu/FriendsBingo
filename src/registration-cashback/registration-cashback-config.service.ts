import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditLogService } from '../common/services/audit-log.service';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateRegistrationCashbackConfigDto } from './dto/update-registration-cashback-config.dto';
import {
  DEFAULT_REGISTRATION_CASHBACK_TIERS,
  REGISTRATION_CASHBACK_CONFIG_ID,
} from './registration-cashback.defaults';
import {
  parseTiersFromJson,
  tiersToJson,
  validateTierOrdering,
} from './registration-cashback.tiers.util';
import { RegistrationCashbackTier } from './registration-cashback.types';

const CACHE_TTL_MS = 30_000;

type PrismaDbClient = Prisma.TransactionClient | PrismaService;

const configSelect = {
  id: true,
  enabled: true,
  tiers: true,
  updatedAt: true,
  updatedById: true,
} satisfies Prisma.RegistrationCashbackConfigSelect;

type ConfigRecord = Prisma.RegistrationCashbackConfigGetPayload<{
  select: typeof configSelect;
}>;

export type AdminRegistrationCashbackConfigResponse = {
  id: string;
  enabled: boolean;
  tiers: RegistrationCashbackTier[];
  updatedAt: string;
  updatedById: string | null;
};

export type PlayerRegistrationCashbackConfigResponse = {
  enabled: boolean;
  tiers: RegistrationCashbackTier[];
};

@Injectable()
export class RegistrationCashbackConfigService {
  private cachedConfig: {
    enabled: boolean;
    tiers: RegistrationCashbackTier[];
  } | null = null;
  private cacheExpiresAt = 0;
  // Bumped around updateConfig: a read that overlaps an update is not cached.
  private cacheGeneration = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
  ) {}

  async getAdminConfig(): Promise<AdminRegistrationCashbackConfigResponse> {
    const row = await this.loadConfigRow();
    return this.toAdminResponse(row);
  }

  async getPlayerConfig(): Promise<PlayerRegistrationCashbackConfigResponse> {
    const { enabled, tiers } = await this.getEffectiveConfig();
    return { enabled, tiers };
  }

  /**
   * Inside a transaction, pass its client: a cache miss must not ask the pool
   * for a second connection while the caller holds row locks. Caching that
   * read is safe because callers' transactions never write this row, so under
   * READ COMMITTED they can only read committed config.
   */
  async getEffectiveConfig(db: PrismaDbClient = this.prisma): Promise<{
    enabled: boolean;
    tiers: RegistrationCashbackTier[];
  }> {
    const now = Date.now();
    if (this.cachedConfig && now < this.cacheExpiresAt) {
      return this.cachedConfig;
    }

    const generation = this.cacheGeneration;
    const row = await this.loadConfigRow(db);
    const tiers = parseTiersFromJson(row.tiers);
    const effective = { enabled: row.enabled, tiers };
    if (generation === this.cacheGeneration) {
      this.cachedConfig = effective;
      this.cacheExpiresAt = now + CACHE_TTL_MS;
    }
    return effective;
  }

  async updateConfig(
    dto: UpdateRegistrationCashbackConfigDto,
    actorId: string,
  ): Promise<AdminRegistrationCashbackConfigResponse> {
    const current = await this.loadConfigRow();
    const nextTiers =
      dto.tiers !== undefined
        ? dto.tiers.map((tier) => ({
            minCartelasInSession: tier.minCartelasInSession,
            rewardEtb: tier.rewardEtb.trim(),
          }))
        : parseTiersFromJson(current.tiers);
    validateTierOrdering(nextTiers);

    this.cacheGeneration += 1;
    const write = this.prisma.$transaction(async (tx) => {
      const row = await tx.registrationCashbackConfig.upsert({
        where: { id: REGISTRATION_CASHBACK_CONFIG_ID },
        create: {
          id: REGISTRATION_CASHBACK_CONFIG_ID,
          enabled: dto.enabled ?? false,
          tiers: tiersToJson(nextTiers),
          updatedById: actorId,
        },
        update: {
          ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
          tiers: tiersToJson(nextTiers),
          updatedById: actorId,
        },
        select: configSelect,
      });

      await this.auditLogService.create(tx, {
        actorId,
        action: 'admin.registration_cashback_config.update',
        entity: 'RegistrationCashbackConfig',
        entityId: row.id,
        metadata: {
          enabled: row.enabled,
          tierCount: nextTiers.length,
        },
      });

      return row;
    });
    const updated = await write.finally(() => {
      this.cacheGeneration += 1;
    });

    this.cachedConfig = null;
    return this.toAdminResponse(updated);
  }

  private async loadConfigRow(
    db: PrismaDbClient = this.prisma,
  ): Promise<ConfigRecord> {
    try {
      const row = await db.registrationCashbackConfig.findUnique({
        where: { id: REGISTRATION_CASHBACK_CONFIG_ID },
        select: configSelect,
      });
      if (row) {
        return row;
      }
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2021'
      ) {
        return this.fallbackRow();
      }
      throw error;
    }

    return this.fallbackRow();
  }

  private fallbackRow(): ConfigRecord {
    return {
      id: REGISTRATION_CASHBACK_CONFIG_ID,
      enabled: false,
      tiers: tiersToJson([...DEFAULT_REGISTRATION_CASHBACK_TIERS]) as Prisma.JsonValue,
      updatedAt: new Date(0),
      updatedById: null,
    };
  }

  private toAdminResponse(
    row: ConfigRecord,
  ): AdminRegistrationCashbackConfigResponse {
    return {
      id: row.id,
      enabled: row.enabled,
      tiers: parseTiersFromJson(row.tiers),
      updatedAt: row.updatedAt.toISOString(),
      updatedById: row.updatedById,
    };
  }
}
