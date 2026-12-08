-- CreateTable
CREATE TABLE "TelegramUserPreference" (
    "telegramId" TEXT NOT NULL,
    "lang" TEXT NOT NULL DEFAULT 'am',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TelegramUserPreference_pkey" PRIMARY KEY ("telegramId")
);
