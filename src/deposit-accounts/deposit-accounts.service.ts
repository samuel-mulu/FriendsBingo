import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentProvider, Prisma } from '@prisma/client';
import { AuditLogService } from '../common/services/audit-log.service';
import { DepositManualApprovalPinService } from '../deposit-manual-approval-pin/deposit-manual-approval-pin.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  ACCOUNT_SUFFIX_LENGTH,
  SINGLE_ACTIVE_ACCOUNT_PROVIDERS,
  depositAccountProviderLockKey,
  isWithinRetireGrace,
  normalizeAccountNumber,
  resolveAccountSuffix,
  resolveTelebirrLast4,
  retireGraceEndsAt,
} from './deposit-account.util';
import {
  DEPOSIT_ACCOUNT_RETIRE_GRACE_MS,
  type AdminDepositAccountResponse,
  type AdminDepositAccountsResponse,
  type DepositAccountsReader,
  type ResolvedDepositAccount,
} from './deposit-accounts.types';
import {
  CreateDepositAccountDto,
  ReorderDepositAccountsDto,
  SetDepositAccountStatusDto,
  UpdateDepositAccountDto,
} from './dto/deposit-account.dto';
import { EnvDepositAccountsReader } from './env-deposit-accounts.reader';

const CACHE_TTL_MS = 30_000;
const ALL_PROVIDERS = Object.values(PaymentProvider);

const accountSelect = {
  id: true,
  provider: true,
  label: true,
  accountNumber: true,
  receiverName: true,
  receiverPhoneLast4: true,
  accountSuffix: true,
  sortOrder: true,
  isActive: true,
  deactivatedAt: true,
  createdAt: true,
  updatedAt: true,
  updatedById: true,
} satisfies Prisma.DepositReceivingAccountSelect;

type AccountRow = Prisma.DepositReceivingAccountGetPayload<{
  select: typeof accountSelect;
}>;

const bySortOrder = (left: AccountRow, right: AccountRow) =>
  left.sortOrder - right.sortOrder ||
  left.createdAt.getTime() - right.createdAt.getTime();

@Injectable()
export class DepositAccountsService implements DepositAccountsReader {
  private readonly envReader: EnvDepositAccountsReader;
  private cachedRows: AccountRow[] | null = null;
  private cacheExpiresAt = 0;
  // Bumped around every write: a read that overlaps a write is not cached.
  private cacheGeneration = 0;

  constructor(
    private readonly prisma: PrismaService,
    configService: ConfigService,
    private readonly auditLogService: AuditLogService,
    private readonly pinService: DepositManualApprovalPinService,
  ) {
    this.envReader = new EnvDepositAccountsReader(configService);
  }

  // ---- Read side ---------------------------------------------------------

  async getDisplayAccounts(
    provider: PaymentProvider,
  ): Promise<ResolvedDepositAccount[]> {
    const rows = await this.getProviderRows(provider);
    if (rows.length === 0) {
      return this.envReader.getProviderAccounts(provider);
    }
    return rows
      .filter((row) => row.isActive)
      .sort(bySortOrder)
      .map((row) => this.toResolved(row));
  }

  async getAcceptedAccounts(
    provider: PaymentProvider,
    now: Date = new Date(),
  ): Promise<ResolvedDepositAccount[]> {
    const rows = await this.getProviderRows(provider);
    if (rows.length === 0) {
      return this.envReader.getProviderAccounts(provider);
    }
    const active = rows.filter((row) => row.isActive).sort(bySortOrder);
    const retiring = rows
      .filter(
        (row) => !row.isActive && isWithinRetireGrace(row.deactivatedAt, now),
      )
      .sort(
        (left, right) =>
          (right.deactivatedAt?.getTime() ?? 0) -
          (left.deactivatedAt?.getTime() ?? 0),
      );
    return [...active, ...retiring].map((row) => this.toResolved(row));
  }

  async getReportAccounts(): Promise<ResolvedDepositAccount[]> {
    const rows = await this.getRows();
    const providersWithRows = new Set(rows.map((row) => row.provider));
    const envAccounts = (await this.envReader.getReportAccounts()).filter(
      (account) => !providersWithRows.has(account.provider),
    );
    const databaseAccounts = [...rows].sort(bySortOrder).map((row) => ({
      ...this.toResolved(row),
      label: row.label?.trim() || row.receiverName.trim() || row.provider,
    }));
    return [...envAccounts, ...databaseAccounts];
  }

  // ---- Admin -------------------------------------------------------------

  async listForAdmin(
    now: Date = new Date(),
  ): Promise<AdminDepositAccountsResponse> {
    const rows = await this.loadRows();
    const providersWithRows = new Set(rows.map((row) => row.provider));
    return {
      accounts: [...rows]
        .sort(
          (left, right) =>
            ALL_PROVIDERS.indexOf(left.provider) -
              ALL_PROVIDERS.indexOf(right.provider) || bySortOrder(left, right),
        )
        .map((row) => this.toAdminResponse(row, now)),
      envFallback: ALL_PROVIDERS.filter(
        (provider) => !providersWithRows.has(provider),
      ).map((provider) => ({
        provider,
        accounts: this.envReader
          .getProviderAccounts(provider)
          .filter((account) => account.accountNumber)
          .map((account) => ({
            label: account.label,
            accountNumber: account.accountNumber,
            receiverName: account.receiverName,
            receiverPhoneLast4: account.receiverPhoneLast4,
            accountSuffix: account.accountSuffix,
          })),
      })),
      retireGraceHours: DEPOSIT_ACCOUNT_RETIRE_GRACE_MS / 3_600_000,
    };
  }

  async create(
    dto: CreateDepositAccountDto,
    actorId: string,
  ): Promise<AdminDepositAccountResponse> {
    await this.pinService.assertValidApprovalPin(dto.approvalPin);

    const normalized = normalizeAccountNumber(dto.provider, dto.accountNumber);
    if (!normalized.ok) {
      throw this.invalid(normalized.message);
    }
    const accountNumber = normalized.value;
    const receiverPhoneLast4 = this.validateLast4(
      dto.provider,
      dto.receiverPhoneLast4,
    );
    const accountSuffix = this.validateSuffix(
      dto.provider,
      dto.accountSuffix,
      accountNumber,
    );
    const receiverName = dto.receiverName.trim();
    const isActive = dto.isActive ?? true;

    try {
      const created = await this.write(async (tx) => {
        await this.lockProvider(tx, dto.provider);
        const now = new Date();
        const last = await tx.depositReceivingAccount.aggregate({
          where: { provider: dto.provider },
          _max: { sortOrder: true },
        });
        const replacedIds =
          isActive && this.isSingleActiveProvider(dto.provider)
            ? await this.deactivateActive(tx, dto.provider, null, now)
            : [];
        const row = await tx.depositReceivingAccount.create({
          data: {
            provider: dto.provider,
            label: dto.label?.trim() || null,
            accountNumber,
            receiverName,
            receiverPhoneLast4,
            accountSuffix,
            sortOrder: (last._max.sortOrder ?? -1) + 1,
            isActive,
            deactivatedAt: isActive ? null : now,
            updatedById: actorId,
          },
          select: accountSelect,
        });
        await this.auditLogService.create(tx, {
          actorId,
          action: 'admin.deposit_account.create',
          entity: 'DepositReceivingAccount',
          entityId: row.id,
          metadata: { account: this.auditSnapshot(row), replacedIds },
        });
        return row;
      });
      return this.toAdminResponse(created, new Date());
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException({
          message:
            'This account already exists for this provider. Enable the existing account instead.',
          code: 'DEPOSIT_ACCOUNT_EXISTS',
        });
      }
      throw error;
    }
  }

  async update(
    id: string,
    dto: UpdateDepositAccountDto,
    actorId: string,
  ): Promise<AdminDepositAccountResponse> {
    await this.pinService.assertValidApprovalPin(dto.approvalPin);

    const updated = await this.write(async (tx) => {
      const before = await this.findOrThrow(tx, id);
      const data: Prisma.DepositReceivingAccountUpdateInput = {
        updatedById: actorId,
      };
      if (dto.label !== undefined) {
        data.label = dto.label?.trim() || null;
      }
      if (dto.receiverName !== undefined) {
        data.receiverName = dto.receiverName.trim();
      }
      if (dto.receiverPhoneLast4 !== undefined) {
        data.receiverPhoneLast4 = this.validateLast4(
          before.provider,
          dto.receiverPhoneLast4,
        );
      }
      if (dto.accountSuffix !== undefined) {
        data.accountSuffix = this.validateSuffix(
          before.provider,
          dto.accountSuffix,
          before.accountNumber,
        );
      }
      const row = await tx.depositReceivingAccount.update({
        where: { id },
        data,
        select: accountSelect,
      });
      await this.auditLogService.create(tx, {
        actorId,
        action: 'admin.deposit_account.update',
        entity: 'DepositReceivingAccount',
        entityId: id,
        metadata: {
          before: this.auditSnapshot(before),
          after: this.auditSnapshot(row),
        },
      });
      return row;
    });
    return this.toAdminResponse(updated, new Date());
  }

  async setStatus(
    id: string,
    dto: SetDepositAccountStatusDto,
    actorId: string,
  ): Promise<AdminDepositAccountResponse> {
    await this.pinService.assertValidApprovalPin(dto.approvalPin);

    const updated = await this.write(async (tx) => {
      const existing = await this.findOrThrow(tx, id);
      await this.lockProvider(tx, existing.provider);
      const before = await this.findOrThrow(tx, id);
      if (before.isActive === dto.isActive) {
        // No-op: re-disabling must not restart the 24 h grace.
        return before;
      }

      const now = new Date();
      const replacedIds =
        dto.isActive && this.isSingleActiveProvider(before.provider)
          ? await this.deactivateActive(tx, before.provider, id, now)
          : [];
      const row = await tx.depositReceivingAccount.update({
        where: { id },
        data: {
          isActive: dto.isActive,
          deactivatedAt: dto.isActive ? null : now,
          updatedById: actorId,
        },
        select: accountSelect,
      });
      await this.auditLogService.create(tx, {
        actorId,
        action: dto.isActive
          ? 'admin.deposit_account.enable'
          : 'admin.deposit_account.disable',
        entity: 'DepositReceivingAccount',
        entityId: id,
        metadata: { account: this.auditSnapshot(row), replacedIds },
      });
      return row;
    });
    return this.toAdminResponse(updated, new Date());
  }

  async reorder(
    dto: ReorderDepositAccountsDto,
    actorId: string,
  ): Promise<AdminDepositAccountsResponse> {
    await this.pinService.assertValidApprovalPin(dto.approvalPin);

    await this.write(async (tx) => {
      await this.lockProvider(tx, dto.provider);
      const rows = await tx.depositReceivingAccount.findMany({
        where: { provider: dto.provider },
        select: { id: true, sortOrder: true },
      });
      const ids = new Set(rows.map((row) => row.id));
      if (
        dto.orderedIds.length !== rows.length ||
        new Set(dto.orderedIds).size !== rows.length ||
        dto.orderedIds.some((id) => !ids.has(id))
      ) {
        throw this.invalid(
          'orderedIds must list every account of this provider exactly once.',
        );
      }

      const previous = [...rows]
        .sort((left, right) => left.sortOrder - right.sortOrder)
        .map((row) => row.id);
      for (const [index, id] of dto.orderedIds.entries()) {
        await tx.depositReceivingAccount.update({
          where: { id },
          data: { sortOrder: index, updatedById: actorId },
        });
      }
      await this.auditLogService.create(tx, {
        actorId,
        action: 'admin.deposit_account.reorder',
        entity: 'DepositReceivingAccount',
        entityId: null,
        metadata: {
          provider: dto.provider,
          before: previous,
          after: dto.orderedIds,
        },
      });
    });
    return this.listForAdmin();
  }

  // ---- Internals ---------------------------------------------------------

  private async getProviderRows(
    provider: PaymentProvider,
  ): Promise<AccountRow[]> {
    return (await this.getRows()).filter((row) => row.provider === provider);
  }

  private async getRows(): Promise<AccountRow[]> {
    const now = Date.now();
    if (this.cachedRows && now < this.cacheExpiresAt) {
      return this.cachedRows;
    }
    const generation = this.cacheGeneration;
    const rows = await this.loadRows();
    if (generation === this.cacheGeneration) {
      this.cachedRows = rows;
      this.cacheExpiresAt = now + CACHE_TTL_MS;
    }
    return rows;
  }

  private async loadRows(): Promise<AccountRow[]> {
    try {
      return await this.prisma.depositReceivingAccount.findMany({
        select: accountSelect,
      });
    } catch (error) {
      // Table not migrated yet: every provider falls back to .env.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2021'
      ) {
        return [];
      }
      throw error;
    }
  }

  private async write<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    this.cacheGeneration += 1;
    try {
      return await this.prisma.$transaction(fn);
    } finally {
      this.cacheGeneration += 1;
      this.cachedRows = null;
      this.cacheExpiresAt = 0;
    }
  }

  /** Serialises writes per provider (also when it has no rows yet). */
  private async lockProvider(
    tx: Prisma.TransactionClient,
    provider: PaymentProvider,
  ): Promise<void> {
    const key = depositAccountProviderLockKey(provider);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  }

  private async deactivateActive(
    tx: Prisma.TransactionClient,
    provider: PaymentProvider,
    exceptId: string | null,
    now: Date,
  ): Promise<string[]> {
    const active = await tx.depositReceivingAccount.findMany({
      where: {
        provider,
        isActive: true,
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    if (active.length === 0) {
      return [];
    }
    const ids = active.map((row) => row.id);
    await tx.depositReceivingAccount.updateMany({
      where: { id: { in: ids } },
      data: { isActive: false, deactivatedAt: now },
    });
    return ids;
  }

  private async findOrThrow(
    tx: Prisma.TransactionClient,
    id: string,
  ): Promise<AccountRow> {
    const row = await tx.depositReceivingAccount.findUnique({
      where: { id },
      select: accountSelect,
    });
    if (!row) {
      throw new NotFoundException('Deposit account not found');
    }
    return row;
  }

  private isSingleActiveProvider(provider: PaymentProvider): boolean {
    return SINGLE_ACTIVE_ACCOUNT_PROVIDERS.includes(provider);
  }

  private validateLast4(
    provider: PaymentProvider,
    value: string | undefined,
  ): string | null {
    const trimmed = value?.trim() ?? '';
    if (!trimmed) {
      return null;
    }
    if (provider !== PaymentProvider.TELEBIRR) {
      throw this.invalid('receiverPhoneLast4 applies to Telebirr only.');
    }
    return trimmed;
  }

  private validateSuffix(
    provider: PaymentProvider,
    value: string | undefined,
    accountNumber: string,
  ): string | null {
    const length = ACCOUNT_SUFFIX_LENGTH[provider];
    const trimmed = value?.trim() ?? '';
    if (!length) {
      if (trimmed) {
        throw this.invalid('accountSuffix applies to CBE and BOA only.');
      }
      return null;
    }
    if (trimmed && trimmed.length !== length) {
      throw this.invalid(`${provider} accountSuffix must be ${length} digits.`);
    }
    if (!resolveAccountSuffix(provider, trimmed, accountNumber)) {
      throw this.invalid(
        `${provider} account must resolve to a ${length}-digit suffix for Verify.ET.`,
      );
    }
    return trimmed || null;
  }

  private invalid(message: string): BadRequestException {
    return new BadRequestException({
      message,
      code: 'INVALID_DEPOSIT_ACCOUNT',
    });
  }

  private toResolved(row: AccountRow): ResolvedDepositAccount {
    return {
      id: row.id,
      key: row.id,
      provider: row.provider,
      label: row.label,
      accountNumber: row.accountNumber,
      receiverName: row.receiverName,
      receiverPhoneLast4:
        row.provider === PaymentProvider.TELEBIRR
          ? resolveTelebirrLast4(row.receiverPhoneLast4, row.accountNumber)
          : '',
      accountSuffix: resolveAccountSuffix(
        row.provider,
        row.accountSuffix,
        row.accountNumber,
      ),
      isActive: row.isActive,
      deactivatedAt: row.deactivatedAt,
      createdAt: row.createdAt,
      source: 'database',
    };
  }

  private toAdminResponse(
    row: AccountRow,
    now: Date,
  ): AdminDepositAccountResponse {
    const resolved = this.toResolved(row);
    const accepting =
      !row.isActive && isWithinRetireGrace(row.deactivatedAt, now);
    return {
      id: row.id,
      provider: row.provider,
      label: row.label,
      accountNumber: row.accountNumber,
      receiverName: row.receiverName,
      receiverPhoneLast4: row.receiverPhoneLast4,
      accountSuffix: row.accountSuffix,
      resolvedReceiverPhoneLast4: resolved.receiverPhoneLast4,
      resolvedAccountSuffix: resolved.accountSuffix,
      sortOrder: row.sortOrder,
      isActive: row.isActive,
      deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
      status: row.isActive ? 'ACTIVE' : accepting ? 'ACCEPTING' : 'RETIRED',
      acceptedUntil:
        accepting && row.deactivatedAt
          ? retireGraceEndsAt(row.deactivatedAt).toISOString()
          : null,
      updatedAt: row.updatedAt.toISOString(),
      updatedById: row.updatedById,
    };
  }

  private auditSnapshot(row: AccountRow) {
    return {
      provider: row.provider,
      label: row.label,
      accountNumber: row.accountNumber,
      receiverName: row.receiverName,
      receiverPhoneLast4: row.receiverPhoneLast4,
      accountSuffix: row.accountSuffix,
      sortOrder: row.sortOrder,
      isActive: row.isActive,
      deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
    };
  }
}
