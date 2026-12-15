import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { PaymentProvider } from '@prisma/client';
import type { AuditLogService } from '../common/services/audit-log.service';
import type { DepositManualApprovalPinService } from '../deposit-manual-approval-pin/deposit-manual-approval-pin.service';
import type { PrismaService } from '../prisma/prisma.service';
import { DepositAccountsService } from './deposit-accounts.service';

const HOUR = 60 * 60 * 1000;
const VALID_PIN = '123456';

type Row = {
  id: string;
  provider: PaymentProvider;
  label: string | null;
  accountNumber: string;
  receiverName: string;
  receiverPhoneLast4: string | null;
  accountSuffix: string | null;
  sortOrder: number;
  isActive: boolean;
  deactivatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  updatedById: string | null;
};

let rowSeq = 0;
function row(overrides: Partial<Row> & Pick<Row, 'provider'>): Row {
  rowSeq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(rowSeq).padStart(12, '0')}`,
    label: null,
    accountNumber: `09${String(10000000 + rowSeq)}`,
    receiverName: `Receiver ${rowSeq}`,
    receiverPhoneLast4: null,
    accountSuffix: null,
    sortOrder: 0,
    isActive: true,
    deactivatedAt: null,
    createdAt: new Date(Date.UTC(2026, 0, 1) + rowSeq * 1000),
    updatedAt: new Date(Date.UTC(2026, 0, 1)),
    updatedById: null,
    ...overrides,
  };
}

/** In-memory stand-in for the prisma calls the service makes. */
function createHarness(
  initialRows: Row[] = [],
  env: Record<string, string> = {},
) {
  const rows = initialRows.map((entry) => ({ ...entry }));
  const matches = (entry: Row, where: Record<string, unknown> = {}) =>
    Object.entries(where).every(([key, value]) => {
      const field = entry[key as keyof Row];
      if (value && typeof value === 'object' && !(value instanceof Date)) {
        const condition = value as { in?: unknown[]; not?: unknown };
        if (condition.in) return condition.in.includes(field);
        if ('not' in condition) return field !== condition.not;
      }
      return field === value;
    });

  const model = {
    findMany: jest.fn(async (args: { where?: Record<string, unknown> } = {}) =>
      rows.filter((entry) => matches(entry, args.where)).map((e) => ({ ...e })),
    ),
    findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
      const found = rows.find((entry) => entry.id === where.id);
      return found ? { ...found } : null;
    }),
    count: jest.fn(
      async ({ where }: { where?: Record<string, unknown> } = {}) =>
        rows.filter((entry) => matches(entry, where)).length,
    ),
    aggregate: jest.fn(
      async ({ where }: { where: Record<string, unknown> }) => {
        const scoped = rows.filter((entry) => matches(entry, where));
        return {
          _max: {
            sortOrder: scoped.length
              ? Math.max(...scoped.map((entry) => entry.sortOrder))
              : null,
          },
        };
      },
    ),
    create: jest.fn(async ({ data }: { data: Partial<Row> }) => {
      const created = row({
        ...(data as Row),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      rows.push(created);
      return { ...created };
    }),
    update: jest.fn(
      async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<Row>;
      }) => {
        const target = rows.find((entry) => entry.id === where.id)!;
        Object.assign(target, data, { updatedAt: new Date() });
        return { ...target };
      },
    ),
    updateMany: jest.fn(
      async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Partial<Row>;
      }) => {
        const targets = rows.filter((entry) => matches(entry, where));
        targets.forEach((entry) => Object.assign(entry, data));
        return { count: targets.length };
      },
    ),
  };

  const executeRaw = jest.fn(async () => 0);
  const tx = { depositReceivingAccount: model, $executeRaw: executeRaw };
  const prisma = {
    depositReceivingAccount: model,
    $transaction: jest.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
  } as unknown as PrismaService;

  const auditCreate = jest.fn(async () => undefined);
  const pinService = {
    assertValidApprovalPin: jest.fn(async (pin: string) => {
      if (pin !== VALID_PIN) {
        throw new BadRequestException({ code: 'INVALID_APPROVAL_PIN' });
      }
    }),
  } as unknown as DepositManualApprovalPinService;

  const service = new DepositAccountsService(
    prisma,
    { get: (key: string) => env[key] } as unknown as ConfigService,
    { create: auditCreate } as unknown as AuditLogService,
    pinService,
  );

  return { service, rows, model, executeRaw, auditCreate };
}

describe('DepositAccountsService', () => {
  describe('read side', () => {
    it('serves .env accounts only while a provider has no database rows', async () => {
      const { service } = createHarness([], {
        TELEBIRR_SETTLEMENT_ACCOUNT: '0952723287',
        TELEBIRR_RECEIVER_PHONE: '0952723287',
        TELEBIRR_RECEIVER_NAME: 'Env Receiver',
      });

      const accounts = await service.getDisplayAccounts(
        PaymentProvider.TELEBIRR,
      );
      expect(accounts).toHaveLength(1);
      expect(accounts[0]).toMatchObject({
        source: 'env',
        key: 'telebirr_1',
        accountNumber: '0952723287',
        receiverPhoneLast4: '3287',
      });
    });

    it('does not fall back to .env when every database account is disabled', async () => {
      const { service } = createHarness(
        [
          row({
            provider: PaymentProvider.TELEBIRR,
            isActive: false,
            deactivatedAt: new Date(Date.now() - 48 * HOUR),
          }),
        ],
        { TELEBIRR_SETTLEMENT_ACCOUNT: '0952723287' },
      );

      expect(
        await service.getDisplayAccounts(PaymentProvider.TELEBIRR),
      ).toEqual([]);
      expect(
        await service.getAcceptedAccounts(PaymentProvider.TELEBIRR),
      ).toEqual([]);
    });

    it('shows active accounts in sort order and resolves last-4', async () => {
      const second = row({
        provider: PaymentProvider.TELEBIRR,
        accountNumber: '0911112222',
        sortOrder: 1,
      });
      const first = row({
        provider: PaymentProvider.TELEBIRR,
        accountNumber: '0933334444',
        receiverPhoneLast4: '9999',
        sortOrder: 0,
      });
      const { service } = createHarness([second, first]);

      const accounts = await service.getDisplayAccounts(
        PaymentProvider.TELEBIRR,
      );
      expect(accounts.map((account) => account.id)).toEqual([
        first.id,
        second.id,
      ]);
      expect(accounts.map((account) => account.receiverPhoneLast4)).toEqual([
        '9999',
        '2222',
      ]);
    });

    it('accepts a disabled account for 24 hours, active ones first', async () => {
      const now = new Date('2026-12-15T12:00:00.000Z');
      const active = row({ provider: PaymentProvider.TELEBIRR });
      const retired23h = row({
        provider: PaymentProvider.TELEBIRR,
        isActive: false,
        deactivatedAt: new Date(now.getTime() - 23 * HOUR),
      });
      const retired25h = row({
        provider: PaymentProvider.TELEBIRR,
        isActive: false,
        deactivatedAt: new Date(now.getTime() - 25 * HOUR),
      });
      const { service } = createHarness([retired25h, retired23h, active]);

      const display = await service.getDisplayAccounts(
        PaymentProvider.TELEBIRR,
      );
      const accepted = await service.getAcceptedAccounts(
        PaymentProvider.TELEBIRR,
        now,
      );
      expect(display.map((account) => account.id)).toEqual([active.id]);
      expect(accepted.map((account) => account.id)).toEqual([
        active.id,
        retired23h.id,
      ]);
    });

    it('report accounts include retired rows and env accounts of providers without rows', async () => {
      const retiredCbe = row({
        provider: PaymentProvider.CBE,
        accountNumber: '1000111122223',
        receiverName: 'Old CBE',
        isActive: false,
        deactivatedAt: new Date('2025-01-01T00:00:00.000Z'),
      });
      const { service } = createHarness([retiredCbe], {
        TELEBIRR_SETTLEMENT_ACCOUNT: '0952723287',
        CBE_SETTLEMENT_ACCOUNT: '1000999988887',
      });

      const accounts = await service.getReportAccounts();
      expect(accounts.map((account) => [account.key, account.label])).toEqual([
        ['telebirr_1', 'Telebirr 1'],
        [retiredCbe.id, 'Old CBE'],
      ]);
    });

    it('caches reads and reloads after a write', async () => {
      const telebirr = row({ provider: PaymentProvider.TELEBIRR });
      const { service, model } = createHarness([telebirr]);

      await service.getDisplayAccounts(PaymentProvider.TELEBIRR);
      await service.getAcceptedAccounts(PaymentProvider.TELEBIRR);
      expect(model.findMany).toHaveBeenCalledTimes(1);

      await service.setStatus(
        telebirr.id,
        { isActive: false, approvalPin: VALID_PIN },
        'admin-1',
      );
      expect(
        await service.getDisplayAccounts(PaymentProvider.TELEBIRR),
      ).toEqual([]);
      expect(model.findMany).toHaveBeenCalledTimes(2);
    });
  });

  describe('admin writes', () => {
    it('rejects a wrong PIN before touching the database', async () => {
      const { service, model, auditCreate } = createHarness();

      await expect(
        service.create(
          {
            provider: PaymentProvider.TELEBIRR,
            accountNumber: '0911223344',
            receiverName: 'New',
            approvalPin: '000000',
          },
          'admin-1',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(model.create).not.toHaveBeenCalled();
      expect(auditCreate).not.toHaveBeenCalled();
    });

    it('adding an active bank account retires the current one and audits it', async () => {
      const oldCbe = row({
        provider: PaymentProvider.CBE,
        accountNumber: '1000111122223',
      });
      const { service, rows, executeRaw, auditCreate } = createHarness([
        oldCbe,
      ]);

      const created = await service.create(
        {
          provider: PaymentProvider.CBE,
          accountNumber: '1000 4444 5555 6',
          receiverName: 'New CBE',
          approvalPin: VALID_PIN,
        },
        'admin-1',
      );

      expect(executeRaw).toHaveBeenCalledTimes(1);
      expect(created).toMatchObject({
        accountNumber: '1000444455556',
        status: 'ACTIVE',
        resolvedAccountSuffix: '44455556',
        sortOrder: 1,
      });
      const old = rows.find((entry) => entry.id === oldCbe.id)!;
      expect(old.isActive).toBe(false);
      expect(old.deactivatedAt).toBeInstanceOf(Date);
      expect(auditCreate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          actorId: 'admin-1',
          action: 'admin.deposit_account.create',
          metadata: expect.objectContaining({ replacedIds: [oldCbe.id] }),
        }),
      );

      const accepted = await service.getAcceptedAccounts(PaymentProvider.CBE);
      expect(accepted.map((account) => account.accountNumber)).toEqual([
        '1000444455556',
        '1000111122223',
      ]);
      const listed = await service.listForAdmin();
      expect(
        listed.accounts.find((account) => account.id === oldCbe.id)?.status,
      ).toBe('ACCEPTING');
    });

    it('adding a Telebirr account keeps the others active', async () => {
      const existing = row({ provider: PaymentProvider.TELEBIRR });
      const { service, rows } = createHarness([existing]);

      await service.create(
        {
          provider: PaymentProvider.TELEBIRR,
          accountNumber: '0911223344',
          receiverName: 'Second',
          approvalPin: VALID_PIN,
        },
        'admin-1',
      );

      expect(rows.filter((entry) => entry.isActive)).toHaveLength(2);
    });

    it('enabling a bank account disables the other active one', async () => {
      const active = row({
        provider: PaymentProvider.BOA,
        accountNumber: '12345678',
      });
      const inactive = row({
        provider: PaymentProvider.BOA,
        accountNumber: '87654321',
        isActive: false,
        deactivatedAt: new Date(Date.now() - 72 * HOUR),
      });
      const { service, rows } = createHarness([active, inactive]);

      await service.setStatus(
        inactive.id,
        { isActive: true, approvalPin: VALID_PIN },
        'admin-1',
      );

      expect(rows.find((entry) => entry.id === inactive.id)).toMatchObject({
        isActive: true,
        deactivatedAt: null,
      });
      expect(rows.find((entry) => entry.id === active.id)?.isActive).toBe(
        false,
      );
    });

    it('disabling an already disabled account does not restart the 24 h grace', async () => {
      const deactivatedAt = new Date(Date.now() - 20 * HOUR);
      const disabled = row({
        provider: PaymentProvider.TELEBIRR,
        isActive: false,
        deactivatedAt,
      });
      const { service, rows, auditCreate } = createHarness([disabled]);

      await service.setStatus(
        disabled.id,
        { isActive: false, approvalPin: VALID_PIN },
        'admin-1',
      );

      expect(rows[0].deactivatedAt).toEqual(deactivatedAt);
      expect(auditCreate).not.toHaveBeenCalled();
    });

    it('rejects a suffix of the wrong length and a last-4 on a bank', async () => {
      const { service } = createHarness();

      await expect(
        service.create(
          {
            provider: PaymentProvider.CBE,
            accountNumber: '1000111122223',
            receiverName: 'CBE',
            accountSuffix: '12345',
            approvalPin: VALID_PIN,
          },
          'admin-1',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.create(
          {
            provider: PaymentProvider.CBE,
            accountNumber: '1000111122223',
            receiverName: 'CBE',
            receiverPhoneLast4: '1234',
            approvalPin: VALID_PIN,
          },
          'admin-1',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('reorders, and requires every account of the provider exactly once', async () => {
      const a = row({ provider: PaymentProvider.TELEBIRR, sortOrder: 0 });
      const b = row({ provider: PaymentProvider.TELEBIRR, sortOrder: 1 });
      const { service, rows } = createHarness([a, b]);

      await expect(
        service.reorder(
          {
            provider: PaymentProvider.TELEBIRR,
            orderedIds: [b.id],
            approvalPin: VALID_PIN,
          },
          'admin-1',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      await service.reorder(
        {
          provider: PaymentProvider.TELEBIRR,
          orderedIds: [b.id, a.id],
          approvalPin: VALID_PIN,
        },
        'admin-1',
      );
      expect(rows.find((entry) => entry.id === b.id)?.sortOrder).toBe(0);
      expect(rows.find((entry) => entry.id === a.id)?.sortOrder).toBe(1);
      expect(
        (await service.getDisplayAccounts(PaymentProvider.TELEBIRR)).map(
          (account) => account.id,
        ),
      ).toEqual([b.id, a.id]);
    });
  });
});
