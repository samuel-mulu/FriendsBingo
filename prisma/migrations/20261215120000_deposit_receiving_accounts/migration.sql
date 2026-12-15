-- Deposit receiving accounts managed from the admin dashboard (previously .env only).
-- Additive only: a new table, no changes to existing tables or data.

-- CreateTable
CREATE TABLE "DepositReceivingAccount" (
    "id" TEXT NOT NULL,
    "provider" "PaymentProvider" NOT NULL,
    "label" TEXT,
    "accountNumber" TEXT NOT NULL,
    "receiverName" TEXT NOT NULL,
    "receiverPhoneLast4" TEXT,
    "accountSuffix" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "deactivatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedById" TEXT,

    CONSTRAINT "DepositReceivingAccount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DepositReceivingAccount_provider_isActive_sortOrder_idx" ON "DepositReceivingAccount"("provider", "isActive", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "DepositReceivingAccount_provider_accountNumber_key" ON "DepositReceivingAccount"("provider", "accountNumber");
