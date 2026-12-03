import { BingoClaimStatus, Prisma } from '@prisma/client';

export const createdPlayerBingoClaimSelect =
  Prisma.validator<Prisma.BingoClaimSelect>()({
    id: true,
    claimAttemptId: true,
    gameSessionId: true,
    userId: true,
    gameCartelaId: true,
    status: true,
    attemptNumber: true,
    checkedPattern: true,
    reason: true,
    reasonCode: true,
    failureCode: true,
    failureMessage: true,
    winningBallLetter: true,
    winningBallNumber: true,
    receiptBallLetter: true,
    receiptBallNumber: true,
    receiptCalledOrder: true,
    calledNumbersCountAtReceipt: true,
    receivedAt: true,
    completedAt: true,
    durationMs: true,
    requestId: true,
    clientTapAt: true,
    createdAt: true,
    checkedAt: true,
  });

export type CreatedPlayerBingoClaimRecord = Prisma.BingoClaimGetPayload<{
  select: typeof createdPlayerBingoClaimSelect;
}>;

export const bingoClaimSelect = Prisma.validator<Prisma.BingoClaimSelect>()({
  id: true,
  claimAttemptId: true,
  gameSessionId: true,
  userId: true,
  gameCartelaId: true,
  status: true,
  attemptNumber: true,
  checkedPattern: true,
  reason: true,
  reasonCode: true,
  failureCode: true,
  failureMessage: true,
  winningBallLetter: true,
  winningBallNumber: true,
  receiptBallLetter: true,
  receiptBallNumber: true,
  receiptCalledOrder: true,
  calledNumbersCountAtReceipt: true,
  receivedAt: true,
  completedAt: true,
  durationMs: true,
  requestId: true,
  clientTapAt: true,
  createdAt: true,
  checkedAt: true,
  user: {
    select: {
      id: true,
      fullName: true,
      phoneNumber: true,
    },
  },
  gameSession: {
    select: {
      id: true,
      playCode: true,
      status: true,
      prizeAmount: true,
      roundIndex: true,
      gameSlotId: true,
      gameRuleId: true,
      roundPrizeAmount: true,
      roundResults: {
        select: {
          roundIndex: true,
          outcome: true,
          finalizedAt: true,
          winners: {
            select: {
              gameCartelaId: true,
            },
          },
        },
      },
      gameRule: {
        select: {
          id: true,
          key: true,
          name: true,
        },
      },
      gameSlot: {
        select: {
          id: true,
          gameType: true,
          name: true,
          category: true,
          roundCount: true,
          gameRuleId: true,
          fixedPrizeAmount: true,
          roundPrizes: true,
          roundGameRuleIds: true,
          interRoundDelaySeconds: true,
          gameRule: {
            select: {
              id: true,
              key: true,
              name: true,
            },
          },
        },
      },
    },
  },
  gameCartela: {
    select: {
      id: true,
      status: true,
      isWinner: true,
      blockedAt: true,
      cartela: {
        select: {
          id: true,
          number: true,
        },
      },
    },
  },
});

export type BingoClaimRecord = Prisma.BingoClaimGetPayload<{
  select: typeof bingoClaimSelect;
}>;

export const finalClaimStatuses: BingoClaimStatus[] = [
  BingoClaimStatus.VALID,
  BingoClaimStatus.INVALID,
  BingoClaimStatus.FAILED,
  BingoClaimStatus.ALREADY_RESOLVED,
];

export const adminPendingClaimStatuses: BingoClaimStatus[] = [
  BingoClaimStatus.PENDING,
];
