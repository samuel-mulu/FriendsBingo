import type { ConfigService } from '@nestjs/config';
import { PaymentProvider, Prisma, PrismaClient } from '@prisma/client';

import { depositAccountProviderLockKey } from '../deposit-accounts/deposit-account.util';
import { EnvDepositAccountsReader } from '../deposit-accounts/env-deposit-accounts.reader';
import { createSeedPrismaClient } from './create-seed-prisma-client';

export type DepositAccountSeedResult = {
  provider: PaymentProvider;
  inserted: number;
  skipped: 'has_rows' | 'no_env_accounts' | null;
};

/**
 * One-time import of the receiving accounts configured in .env.
 * Idempotent: a provider that already has any database row is left alone,
 * so rerunning it, or running it after an admin edit, changes nothing.
 * Values are copied exactly as the env reader resolves them, so player
 * display and Verify.ET requests are unchanged after the import.
 */
export async function seedDepositAccountsFromEnv(
  prisma: PrismaClient,
  env: Record<string, string | undefined> = process.env,
): Promise<DepositAccountSeedResult[]> {
  const config = {
    get: (key: string) => env[key],
  } as unknown as Pick<ConfigService, 'get'>;
  const reader = new EnvDepositAccountsReader(config);
  const results: DepositAccountSeedResult[] = [];

  for (const provider of Object.values(PaymentProvider)) {
    const envAccounts = reader
      .getProviderAccounts(provider)
      .filter((account) => account.accountNumber.trim());

    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${depositAccountProviderLockKey(provider)}))`;

      const existing = await tx.depositReceivingAccount.count({
        where: { provider },
      });
      if (existing > 0) {
        return { provider, inserted: 0, skipped: 'has_rows' as const };
      }
      if (envAccounts.length === 0) {
        return { provider, inserted: 0, skipped: 'no_env_accounts' as const };
      }

      const seen = new Set<string>();
      let inserted = 0;
      for (const [index, account] of envAccounts.entries()) {
        const accountNumber = account.accountNumber.trim();
        if (seen.has(accountNumber)) {
          continue;
        }
        seen.add(accountNumber);

        const receiverName = account.receiverName.trim();
        const row = await tx.depositReceivingAccount.create({
          data: {
            provider,
            // Keeps the old report label (receiver name, else "Telebirr N").
            label:
              receiverName || provider !== PaymentProvider.TELEBIRR
                ? null
                : `Telebirr ${index + 1}`,
            accountNumber,
            receiverName,
            receiverPhoneLast4: account.receiverPhoneLast4.trim() || null,
            accountSuffix: account.accountSuffix,
            sortOrder: index,
            isActive: true,
          },
          select: { id: true },
        });
        await tx.auditLog.create({
          data: {
            actorId: null,
            action: 'system.deposit_account.seed_from_env',
            entity: 'DepositReceivingAccount',
            entityId: row.id,
            metadata: {
              provider,
              envKey: account.key,
            } satisfies Prisma.InputJsonObject,
          },
        });
        inserted += 1;
      }
      return { provider, inserted, skipped: null };
    });

    results.push(result);
  }

  return results;
}

export async function runDepositAccountsSeed() {
  const prisma = createSeedPrismaClient();
  try {
    const results = await seedDepositAccountsFromEnv(prisma);
    for (const result of results) {
      console.log(
        result.skipped
          ? `${result.provider}: skipped (${result.skipped})`
          : `${result.provider}: imported ${result.inserted} account(s)`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}
