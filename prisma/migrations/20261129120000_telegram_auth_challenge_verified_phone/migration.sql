-- AlterTable: Telegram-verified phone captured from a shared contact (Mini App linking)
ALTER TABLE "TelegramAuthChallenge" ADD COLUMN "verifiedPhone" TEXT,
ADD COLUMN "phoneVerifiedAt" TIMESTAMP(3);
