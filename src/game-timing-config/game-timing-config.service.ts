import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditLogService } from '../common/services/audit-log.service';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateGameTimingConfigDto } from './dto/update-game-timing-config.dto';
import {
  computeNormalEconomicsFromStrings,
  parseMoneyDecimal,
} from '../games/normal-economics.util';
import {
  DEFAULT_ADMIN_FALLBACK_POLLING_SECONDS,
  DEFAULT_ADMIN_REFRESH_DEBOUNCE_MS,
  DEFAULT_AUTO_CALL_INTERVAL_SECONDS,
  DEFAULT_BULK_SELECTION_HOLD_SECONDS,
  DEFAULT_CARTELA_HOLD_SECONDS,
  DEFAULT_FINISHED_RESULT_DISPLAY_SECONDS,
  DEFAULT_FLUTTER_REFETCH_DEBOUNCE_MS,
  DEFAULT_MISSED_NUMBER_ANIMATION_MS,
  DEFAULT_MISSED_NUMBER_STAGGER_MAX_BALLS,
  DEFAULT_NO_WINNER_GRACE_SECONDS,
  DEFAULT_NORMAL_DEFAULT_COMPANY_FEE_PER_CARTELA,
  DEFAULT_NORMAL_DEFAULT_ENTRY_FEE,
  DEFAULT_REGISTRATION_DURATION_SECONDS,
  DEFAULT_WINNER_WINDOW_SECONDS,
  DEFAULT_WINNER_WINDOW_CLAIM_GRACE_MS,
  DEFAULT_WINNING_PATTERN_DISPLAY_SECONDS,
  GAME_TIMING_BOUNDS,
  GAME_TIMING_CONFIG_ID,
} from './game-timing-config.defaults';
import {
  AdminGameTimingConfigResponse,
  GameTimingConfigRecord,
  PlayerGameTimingConfigResponse,
} from './game-timing-config.types';

const CACHE_TTL_MS = 30_000;

type PrismaDbClient = Prisma.TransactionClient | PrismaService;

const gameTimingConfigSelect = {
  id: true,
  registrationDurationSeconds: true,
  autoCallIntervalSeconds: true,
  winnerWindowSeconds: true,
  winnerWindowClaimGraceMs: true,
  cartelaHoldSeconds: true,
  bulkSelectionHoldSeconds: true,
  finishedResultDisplaySeconds: true,
  winningPatternDisplaySeconds: true,
  preparingDisplayMaxSeconds: true,
  missedNumberAnimationMs: true,
  missedNumberStaggerMaxBalls: true,
  adminRefreshDebounceMs: true,
  adminFallbackPollingSeconds: true,
  flutterRefetchDebounceMs: true,
  normalDefaultEntryFee: true,
  normalDefaultCompanyFeePerCartela: true,
  updatedAt: true,
  updatedById: true,
} satisfies Prisma.GameTimingConfigSelect;

@Injectable()
export class GameTimingConfigService {
  private cachedConfig: GameTimingConfigRecord | null = null;
  private cacheExpiresAt = 0;
  // Bumped around updateConfig: a read that overlaps an update is not cached.
  private cacheGeneration = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
  ) {}

  async getAdminConfig(): Promise<AdminGameTimingConfigResponse> {
    return this.getConfig();
  }

  async getPlayerConfig(): Promise<PlayerGameTimingConfigResponse> {
    const config = await this.getConfig();
    return this.toPlayerSubset(config);
  }

  async getRegistrationDurationSeconds(db?: PrismaDbClient): Promise<number> {
    const config = await this.getConfig(db);
    return config.registrationDurationSeconds;
  }

  async getAutoCallIntervalSeconds(db?: PrismaDbClient): Promise<number> {
    const config = await this.getConfig(db);
    return config.autoCallIntervalSeconds;
  }

  async getAutoCallIntervalMs(db?: PrismaDbClient): Promise<number> {
    const seconds = await this.getAutoCallIntervalSeconds(db);
    return seconds * 1000;
  }

  async getWinnerWindowDurationMs(db?: PrismaDbClient): Promise<number> {
    const config = await this.getConfig(db);
    return config.winnerWindowSeconds * 1000;
  }

  async getWinnerWindowClaimGraceMs(db?: PrismaDbClient): Promise<number> {
    const config = await this.getConfig(db);
    return config.winnerWindowClaimGraceMs;
  }

  async getCartelaHoldMs(): Promise<number> {
    const config = await this.getConfig();
    return config.cartelaHoldSeconds * 1000;
  }

  async getBulkSelectionHoldMs(): Promise<number> {
    const config = await this.getConfig();
    return config.bulkSelectionHoldSeconds * 1000;
  }

  async getFinishedResultDisplaySeconds(db?: PrismaDbClient): Promise<number> {
    const config = await this.getConfig(db);
    return Math.max(
      config.finishedResultDisplaySeconds,
      DEFAULT_FINISHED_RESULT_DISPLAY_SECONDS,
    );
  }

  async getNormalDefaultEntryFee(): Promise<Prisma.Decimal> {
    const config = await this.getConfig();
    return new Prisma.Decimal(config.normalDefaultEntryFee);
  }

  async getNormalDefaultCompanyFeePerCartela(): Promise<Prisma.Decimal> {
    const config = await this.getConfig();
    return new Prisma.Decimal(config.normalDefaultCompanyFeePerCartela);
  }

  async getNormalDefaultEconomics() {
    const config = await this.getConfig();
    return computeNormalEconomicsFromStrings(
      config.normalDefaultEntryFee,
      config.normalDefaultCompanyFeePerCartela,
    );
  }

  getNoWinnerGraceSeconds(): number {
    const raw = process.env.NO_WINNER_GRACE_SECONDS;
    const parsed = raw ? Number.parseInt(raw, 10) : NaN;

    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }

    return DEFAULT_NO_WINNER_GRACE_SECONDS;
  }

  async updateConfig(
    dto: UpdateGameTimingConfigDto,
    actorId: string,
  ): Promise<AdminGameTimingConfigResponse> {
    if (!Object.values(dto).some((value) => value !== undefined)) {
      throw new BadRequestException(
        'At least one timing field must be provided',
      );
    }

    const current = await this.getConfig();
    this.validateNormalDefaultEconomicsUpdate(dto, current);

    this.cacheGeneration += 1;
    const write = this.prisma.$transaction(async (tx) => {
      const row = await tx.gameTimingConfig.upsert({
        where: { id: GAME_TIMING_CONFIG_ID },
        create: {
          id: GAME_TIMING_CONFIG_ID,
          ...this.buildCreateData(dto),
          updatedById: actorId,
        },
        update: {
          ...(this.buildUpdateData(
            dto,
          ) as Prisma.GameTimingConfigUncheckedUpdateInput),
          updatedById: actorId,
        },
        select: gameTimingConfigSelect,
      });

      await this.auditLogService.create(tx, {
        actorId,
        action: 'admin.time-config.update',
        entity: 'GameTimingConfig',
        entityId: row.id,
        metadata: { ...dto },
      });

      return row ? this.mapConfigRow(row) : this.getFallbackConfig();
    });
    const updated = await write.finally(() => {
      this.cacheGeneration += 1;
    });

    this.setCache(updated);
    return updated;
  }

  /**
   * Inside a transaction, pass its client: a cache miss must not ask the pool
   * for a second connection while the caller holds row locks. Caching that
   * read is safe because callers' transactions never write this row, so under
   * READ COMMITTED they can only read committed config.
   */
  private async getConfig(
    db: PrismaDbClient = this.prisma,
  ): Promise<GameTimingConfigRecord> {
    const now = Date.now();
    if (this.cachedConfig && now < this.cacheExpiresAt) {
      return this.cachedConfig;
    }

    const generation = this.cacheGeneration;
    const row = await db.gameTimingConfig.findUnique({
      where: { id: GAME_TIMING_CONFIG_ID },
      select: gameTimingConfigSelect,
    });

    const config = row ? this.mapConfigRow(row) : this.getFallbackConfig();
    if (generation === this.cacheGeneration) {
      this.setCache(config);
    }
    return config;
  }

  private setCache(config: GameTimingConfigRecord) {
    this.cachedConfig = config;
    this.cacheExpiresAt = Date.now() + CACHE_TTL_MS;
  }

  private getFallbackConfig(): GameTimingConfigRecord {
    return {
      id: GAME_TIMING_CONFIG_ID,
      registrationDurationSeconds: DEFAULT_REGISTRATION_DURATION_SECONDS,
      autoCallIntervalSeconds: DEFAULT_AUTO_CALL_INTERVAL_SECONDS,
      winnerWindowSeconds: DEFAULT_WINNER_WINDOW_SECONDS,
      winnerWindowClaimGraceMs: DEFAULT_WINNER_WINDOW_CLAIM_GRACE_MS,
      cartelaHoldSeconds: DEFAULT_CARTELA_HOLD_SECONDS,
      bulkSelectionHoldSeconds: DEFAULT_BULK_SELECTION_HOLD_SECONDS,
      finishedResultDisplaySeconds: DEFAULT_FINISHED_RESULT_DISPLAY_SECONDS,
      winningPatternDisplaySeconds: DEFAULT_WINNING_PATTERN_DISPLAY_SECONDS,
      preparingDisplayMaxSeconds: null,
      missedNumberAnimationMs: DEFAULT_MISSED_NUMBER_ANIMATION_MS,
      missedNumberStaggerMaxBalls: DEFAULT_MISSED_NUMBER_STAGGER_MAX_BALLS,
      adminRefreshDebounceMs: DEFAULT_ADMIN_REFRESH_DEBOUNCE_MS,
      adminFallbackPollingSeconds: DEFAULT_ADMIN_FALLBACK_POLLING_SECONDS,
      flutterRefetchDebounceMs: DEFAULT_FLUTTER_REFETCH_DEBOUNCE_MS,
      normalDefaultEntryFee: DEFAULT_NORMAL_DEFAULT_ENTRY_FEE,
      normalDefaultCompanyFeePerCartela:
        DEFAULT_NORMAL_DEFAULT_COMPANY_FEE_PER_CARTELA,
      updatedAt: new Date(0),
      updatedById: null,
    };
  }

  private validateNormalDefaultEconomicsUpdate(
    dto: UpdateGameTimingConfigDto,
    current: GameTimingConfigRecord,
  ) {
    if (
      dto.normalDefaultEntryFee === undefined &&
      dto.normalDefaultCompanyFeePerCartela === undefined
    ) {
      return;
    }

    const entryFee =
      dto.normalDefaultEntryFee ?? current.normalDefaultEntryFee;
    const companyFeePerCartela =
      dto.normalDefaultCompanyFeePerCartela ??
      current.normalDefaultCompanyFeePerCartela;

    const parsedEntry = parseMoneyDecimal(entryFee, 'normalDefaultEntryFee');
    const bounds = GAME_TIMING_BOUNDS.normalDefaultEntryFee;
    if (parsedEntry.lt(bounds.min) || parsedEntry.gt(bounds.max)) {
      throw new BadRequestException(
        `normalDefaultEntryFee must be between ${bounds.min} and ${bounds.max} ETB`,
      );
    }

    computeNormalEconomicsFromStrings(entryFee, companyFeePerCartela);
  }

  private serializeDecimalField(value: Prisma.Decimal): string {
    return value.toString();
  }

  private mapConfigRow(
    row: Prisma.GameTimingConfigGetPayload<{
      select: typeof gameTimingConfigSelect;
    }>,
  ): GameTimingConfigRecord {
    return {
      ...row,
      normalDefaultEntryFee: this.serializeDecimalField(row.normalDefaultEntryFee),
      normalDefaultCompanyFeePerCartela: this.serializeDecimalField(
        row.normalDefaultCompanyFeePerCartela,
      ),
    };
  }

  private toPlayerSubset(
    config: GameTimingConfigRecord,
  ): PlayerGameTimingConfigResponse {
    const serverNow = new Date().toISOString();
    return {
      registrationDurationSeconds: config.registrationDurationSeconds,
      autoCallIntervalSeconds: config.autoCallIntervalSeconds,
      winnerWindowSeconds: config.winnerWindowSeconds,
      cartelaHoldSeconds: config.cartelaHoldSeconds,
      bulkSelectionHoldSeconds: config.bulkSelectionHoldSeconds,
      finishedResultDisplaySeconds: config.finishedResultDisplaySeconds,
      winningPatternDisplaySeconds: config.winningPatternDisplaySeconds,
      preparingDisplayMaxSeconds: config.preparingDisplayMaxSeconds,
      missedNumberAnimationMs: config.missedNumberAnimationMs,
      missedNumberStaggerMaxBalls: config.missedNumberStaggerMaxBalls,
      flutterRefetchDebounceMs: config.flutterRefetchDebounceMs,
      serverNow,
    };
  }

  private buildCreateData(
    dto: UpdateGameTimingConfigDto,
  ): Omit<
    Prisma.GameTimingConfigCreateInput,
    'id' | 'updatedBy' | 'updatedById'
  > {
    return {
      registrationDurationSeconds:
        dto.registrationDurationSeconds ??
        DEFAULT_REGISTRATION_DURATION_SECONDS,
      autoCallIntervalSeconds:
        dto.autoCallIntervalSeconds ?? DEFAULT_AUTO_CALL_INTERVAL_SECONDS,
      winnerWindowSeconds:
        dto.winnerWindowSeconds ?? DEFAULT_WINNER_WINDOW_SECONDS,
      winnerWindowClaimGraceMs:
        dto.winnerWindowClaimGraceMs ?? DEFAULT_WINNER_WINDOW_CLAIM_GRACE_MS,
      cartelaHoldSeconds:
        dto.cartelaHoldSeconds ?? DEFAULT_CARTELA_HOLD_SECONDS,
      bulkSelectionHoldSeconds:
        dto.bulkSelectionHoldSeconds ?? DEFAULT_BULK_SELECTION_HOLD_SECONDS,
      finishedResultDisplaySeconds:
        dto.finishedResultDisplaySeconds ??
        DEFAULT_FINISHED_RESULT_DISPLAY_SECONDS,
      winningPatternDisplaySeconds:
        dto.winningPatternDisplaySeconds ??
        DEFAULT_WINNING_PATTERN_DISPLAY_SECONDS,
      preparingDisplayMaxSeconds: dto.preparingDisplayMaxSeconds ?? null,
      missedNumberAnimationMs:
        dto.missedNumberAnimationMs ?? DEFAULT_MISSED_NUMBER_ANIMATION_MS,
      missedNumberStaggerMaxBalls:
        dto.missedNumberStaggerMaxBalls ??
        DEFAULT_MISSED_NUMBER_STAGGER_MAX_BALLS,
      adminRefreshDebounceMs:
        dto.adminRefreshDebounceMs ?? DEFAULT_ADMIN_REFRESH_DEBOUNCE_MS,
      adminFallbackPollingSeconds:
        dto.adminFallbackPollingSeconds ??
        DEFAULT_ADMIN_FALLBACK_POLLING_SECONDS,
      flutterRefetchDebounceMs:
        dto.flutterRefetchDebounceMs ?? DEFAULT_FLUTTER_REFETCH_DEBOUNCE_MS,
      normalDefaultEntryFee:
        dto.normalDefaultEntryFee ?? DEFAULT_NORMAL_DEFAULT_ENTRY_FEE,
      normalDefaultCompanyFeePerCartela:
        dto.normalDefaultCompanyFeePerCartela ??
        DEFAULT_NORMAL_DEFAULT_COMPANY_FEE_PER_CARTELA,
    };
  }

  private buildUpdateData(
    dto: UpdateGameTimingConfigDto,
  ): Prisma.GameTimingConfigUpdateInput {
    const data: Prisma.GameTimingConfigUpdateInput = {};

    if (dto.registrationDurationSeconds !== undefined) {
      data.registrationDurationSeconds = dto.registrationDurationSeconds;
    }
    if (dto.autoCallIntervalSeconds !== undefined) {
      data.autoCallIntervalSeconds = dto.autoCallIntervalSeconds;
    }
    if (dto.winnerWindowSeconds !== undefined) {
      data.winnerWindowSeconds = dto.winnerWindowSeconds;
    }
    if (dto.winnerWindowClaimGraceMs !== undefined) {
      data.winnerWindowClaimGraceMs = dto.winnerWindowClaimGraceMs;
    }
    if (dto.cartelaHoldSeconds !== undefined) {
      data.cartelaHoldSeconds = dto.cartelaHoldSeconds;
    }
    if (dto.bulkSelectionHoldSeconds !== undefined) {
      data.bulkSelectionHoldSeconds = dto.bulkSelectionHoldSeconds;
    }
    if (dto.finishedResultDisplaySeconds !== undefined) {
      data.finishedResultDisplaySeconds = dto.finishedResultDisplaySeconds;
    }
    if (dto.winningPatternDisplaySeconds !== undefined) {
      data.winningPatternDisplaySeconds = dto.winningPatternDisplaySeconds;
    }
    if (dto.preparingDisplayMaxSeconds !== undefined) {
      data.preparingDisplayMaxSeconds = dto.preparingDisplayMaxSeconds;
    }
    if (dto.missedNumberAnimationMs !== undefined) {
      data.missedNumberAnimationMs = dto.missedNumberAnimationMs;
    }
    if (dto.missedNumberStaggerMaxBalls !== undefined) {
      data.missedNumberStaggerMaxBalls = dto.missedNumberStaggerMaxBalls;
    }
    if (dto.adminRefreshDebounceMs !== undefined) {
      data.adminRefreshDebounceMs = dto.adminRefreshDebounceMs;
    }
    if (dto.adminFallbackPollingSeconds !== undefined) {
      data.adminFallbackPollingSeconds = dto.adminFallbackPollingSeconds;
    }
    if (dto.flutterRefetchDebounceMs !== undefined) {
      data.flutterRefetchDebounceMs = dto.flutterRefetchDebounceMs;
    }
    if (dto.normalDefaultEntryFee !== undefined) {
      data.normalDefaultEntryFee = dto.normalDefaultEntryFee;
    }
    if (dto.normalDefaultCompanyFeePerCartela !== undefined) {
      data.normalDefaultCompanyFeePerCartela =
        dto.normalDefaultCompanyFeePerCartela;
    }

    return data;
  }
}
