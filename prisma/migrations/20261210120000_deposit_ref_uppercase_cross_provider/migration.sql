-- ============================================================================
-- Deposit transaction references: uppercase for every provider, and globally
-- unique across providers (one transaction number can only be used once).
--
-- Before: refs were unique per (provider, transactionRef) and CBE MANUAL kept
-- the customer's letter case, so a Telebirr ref could be reused under CBE
-- (e.g. 'DFE8V9NO7E' vs 'dfe8v9no7e').
--
-- Safe on large tables (100k+ rows): one scan for the backfill, then plain
-- btree index builds. APPROVED rows are never modified except for the
-- uppercase backfill (their wallet credit already happened).
-- ============================================================================

-- 1. Resolve legacy active duplicates across providers / letter case.
--    Keep the APPROVED row (or else the oldest PENDING); reject the other PENDING rows.
WITH ranked_active_deposits AS (
  SELECT id,
         status,
         ROW_NUMBER() OVER (
           PARTITION BY UPPER("transactionRef")
           ORDER BY CASE WHEN status = 'APPROVED' THEN 1 ELSE 2 END, "createdAt" ASC
         ) AS rank
  FROM "Deposit"
  WHERE status IN ('PENDING', 'APPROVED')
)
UPDATE "Deposit"
SET status = 'REJECTED',
    "rejectionReason" = COALESCE(
      "rejectionReason",
      'Automated migration: transaction number already used (cross-provider)'
    )
WHERE id IN (
  SELECT id FROM ranked_active_deposits WHERE rank > 1 AND status = 'PENDING'
);

-- 2. Backfill uppercase. Keep what the customer typed in verifiedData so
--    case-sensitive CBE mobile receipt tokens stay recoverable for admins.
UPDATE "Deposit"
SET "verifiedData" = (
      CASE WHEN jsonb_typeof("verifiedData") = 'object'
           THEN "verifiedData"
           ELSE '{}'::jsonb
      END
    ) || jsonb_build_object('originalTransactionRef', "transactionRef"),
    "transactionRef" = UPPER("transactionRef")
WHERE "transactionRef" <> UPPER("transactionRef");

UPDATE "DepositVerificationAttempt"
SET "transactionRef" = UPPER("transactionRef")
WHERE "transactionRef" <> UPPER("transactionRef");

UPDATE "DepositCircuitBreakerFailure"
SET "transactionRef" = UPPER("transactionRef")
WHERE "transactionRef" IS NOT NULL
  AND "transactionRef" <> UPPER("transactionRef");

-- 3. Stop with a clear message if the same reference is APPROVED more than
--    once (a real double credit). Those rows must be reviewed by hand first.
DO $$
DECLARE
  duplicate_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO duplicate_count
  FROM (
    SELECT "transactionRef"
    FROM "Deposit"
    WHERE status IN ('PENDING', 'APPROVED')
    GROUP BY "transactionRef"
    HAVING COUNT(*) > 1
  ) duplicates;

  IF duplicate_count > 0 THEN
    RAISE EXCEPTION
      'deposit_ref_uppercase_cross_provider: % transaction reference(s) are APPROVED more than once across providers. Resolve them manually before applying this migration.',
      duplicate_count;
  END IF;
END $$;

-- 4. In-flight automatic verifications: one active attempt per reference
--    (any provider). Expire stale and duplicate active attempts.
WITH duplicate_attempts AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY "transactionRef"
           ORDER BY "createdAt" DESC
         ) AS rank
  FROM "DepositVerificationAttempt"
  WHERE status IN ('SUBMITTING', 'AWAITING_PROVIDER', 'AMBIGUOUS')
)
UPDATE "DepositVerificationAttempt"
SET status = 'EXPIRED'
WHERE id IN (
  SELECT id FROM duplicate_attempts WHERE rank > 1
) OR (status IN ('SUBMITTING', 'AWAITING_PROVIDER', 'AMBIGUOUS') AND "expiresAt" < CURRENT_TIMESTAMP);

-- 5. Swap indexes. New ones are created before the old ones are dropped so
--    duplicate protection never lapses.
CREATE UNIQUE INDEX "Deposit_transactionRef_active_key"
ON "Deposit" ("transactionRef")
WHERE "status" IN ('PENDING', 'APPROVED');

CREATE INDEX "Deposit_transactionRef_status_idx"
ON "Deposit" ("transactionRef", "status");

DROP INDEX IF EXISTS "Deposit_provider_transactionRef_active_key";
DROP INDEX IF EXISTS "Deposit_provider_transactionRef_status_idx";

CREATE UNIQUE INDEX "DepositVerificationAttempt_transactionRef_active_key"
ON "DepositVerificationAttempt" ("transactionRef")
WHERE "status" IN ('SUBMITTING', 'AWAITING_PROVIDER', 'AMBIGUOUS');

CREATE INDEX "DepositVerificationAttempt_transactionRef_status_idx"
ON "DepositVerificationAttempt" ("transactionRef", "status");

DROP INDEX IF EXISTS "DepositVerificationAttempt_provider_transactionRef_active_key";
DROP INDEX IF EXISTS "DepositVerificationAttempt_provider_transactionRef_status_idx";
