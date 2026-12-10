-- ============================================================================
-- Cross-provider, case-insensitive duplicate checks for NEW deposit submissions.
--
-- This migration does NOT modify any existing row and keeps every existing
-- index (including the per-provider unique indexes). Legacy data, including
-- historical duplicates, is left exactly as it is.
--
-- It only adds lookup indexes so the application can check, on every new
-- submission and admin approval, whether a transaction number is already
-- PENDING/APPROVED under ANY provider in ANY letter case — as an indexed
-- lookup (no table scan), even with 100k+ deposits.
-- ============================================================================

-- Deposit lookups compare UPPER("transactionRef") because legacy rows may be
-- stored in small letters (new rows are stored uppercase).
CREATE INDEX IF NOT EXISTS "Deposit_transactionRef_upper_idx"
ON "Deposit" (UPPER("transactionRef"));

-- In-flight automatic verification lookups by reference, without provider.
CREATE INDEX IF NOT EXISTS "DepositVerificationAttempt_transactionRef_idx"
ON "DepositVerificationAttempt" ("transactionRef");
