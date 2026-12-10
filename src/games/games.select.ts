import { Prisma } from '@prisma/client';
import { withoutRelationCount } from './session-relation-counts';

/**
 * Count filter for "cartelas in the game": excludes CANCELLED cartelas so
 * refunded/cancelled registrations never inflate registeredCartelasCount or
 * keep an empty AUTO session alive.
 */
const activeGameCartelasCountFilter = {
  where: { status: { not: 'CANCELLED' as const } },
};

const gameRuleSummarySelect = Prisma.validator<Prisma.GameRuleSelect>()({
  id: true,
  key: true,
  name: true,
  description: true,
  isActive: true,
  sortOrder: true,
});

export const gameSlotBaseSelect = Prisma.validator<Prisma.GameSlotSelect>()({
  id: true,
  staticCode: true,
  name: true,
  gameType: true,
  gameRuleId: true,
  status: true,
  entryFee: true,
  prizePerCartela: true,
  category: true,
  fixedPrizeAmount: true,
  maxCartelasPerPlayer: true,
  removeAfterFinish: true,
  roundCount: true,
  roundPrizes: true,
  roundGameRuleIds: true,
  interRoundDelaySeconds: true,
  currentRound: true,
  forceBigGameEnabled: true,
  forceBigGameCartelaCount: true,
  sortOrder: true,
  operationMode: true,
  registrationDurationSeconds: true,
  autoCallIntervalSeconds: true,
  createdAt: true,
  updatedAt: true,
  gameRule: {
    select: gameRuleSummarySelect,
  },
});

// Select for public cartela summary (no user PII exposed)
// userId is included only to determine ownership (ME vs OTHER) during serialization
export const registeredCartelaSummarySelect =
  Prisma.validator<Prisma.GameCartelaSelect>()({
    id: true,
    cartelaId: true,
    userId: true, // Used server-side only to determine ownership, never exposed to client
    status: true,
    isWinner: true,
    paymentSource: true,
    cartela: {
      select: {
        id: true,
        number: true,
      },
    },
  });

export type RegisteredCartelaSummaryRecord = Prisma.GameCartelaGetPayload<{
  select: typeof registeredCartelaSummarySelect;
}>;

export const activeCartelaReservationSummarySelect =
  Prisma.validator<Prisma.GameCartelaReservationSelect>()({
    cartelaId: true,
    userId: true,
    expiresAt: true,
    cartela: {
      select: {
        id: true,
        number: true,
      },
    },
  });

/**
 * Relation args for reservations that are still holding a cartela. Builds a
 * fresh `expiresAt` cutoff on every call.
 */
function activeCartelaReservationsRelation() {
  return {
    select: activeCartelaReservationSummarySelect,
    where: {
      status: 'ACTIVE' as const,
      expiresAt: {
        gt: new Date(),
      },
    },
  };
}

export type ActiveCartelaReservationSummaryRecord =
  Prisma.GameCartelaReservationGetPayload<{
    select: typeof activeCartelaReservationSummarySelect;
  }>;

/** CHAIN_GAME: one finished round with its winners. Empty for every other category. */
export const chainRoundResultSelect =
  Prisma.validator<Prisma.GameSessionRoundResultSelect>()({
    id: true,
    roundIndex: true,
    gameRuleId: true,
    prizeAmount: true,
    paidAmount: true,
    outcome: true,
    winningBallLetter: true,
    winningBallNumber: true,
    finalizedAt: true,
    gameRule: {
      select: {
        id: true,
        key: true,
        name: true,
      },
    },
    winners: {
      select: {
        id: true,
        gameCartelaId: true,
        userId: true,
        cartelaNumber: true,
        amount: true,
      },
      orderBy: { cartelaNumber: 'asc' as const },
    },
  });

export type ChainRoundResultRecord = Prisma.GameSessionRoundResultGetPayload<{
  select: typeof chainRoundResultSelect;
}>;

/**
 * The latest session of a slot as `serializeGameSlot` reads it: scalars only.
 * Counts are attached separately and nested cartela / reservation lists are
 * not loaded (no slot payload reads them). Loaded by game-slot-loader.ts.
 */
export const slotLatestSessionSelect =
  Prisma.validator<Prisma.GameSessionSelect>()({
    id: true,
    gameSlotId: true,
    playCode: true,
    entryFee: true,
    prizePerCartela: true,
    companyFeePerCartela: true,
    prizeAmount: true,
    companyRevenue: true,
    status: true,
    startedAt: true,
    finishedAt: true,
    winnerCartelaId: true,
    noWinnerGraceEndsAt: true,
    noWinnerReason: true,
    winnerWindowStartedAt: true,
    winnerWindowEndsAt: true,
    prizeFinalizedAt: true,
    registrationOpensAt: true,
    scheduledStartAt: true,
    nextRoundStartsAt: true,
    roundIndex: true,
    createdAt: true,
    updatedAt: true,
  });

export const gameSessionSelect = Prisma.validator<Prisma.GameSessionSelect>()({
  id: true,
  gameSlotId: true,
  playCode: true,
  entryFee: true,
  prizePerCartela: true,
  companyFeePerCartela: true,
  prizeAmount: true,
  companyRevenue: true,
  status: true,
  autoCallEnabled: true,
  autoCallIntervalMs: true,
  nextAutoCallAt: true,
  startedAt: true,
  finishedAt: true,
  cancelledReason: true,
  winnerCartelaId: true,
  noWinnerGraceEndsAt: true,
  noWinnerReason: true,
  winnerWindowStartedAt: true,
  winnerWindowEndsAt: true,
  prizeFinalizedAt: true,
  registrationOpensAt: true,
  scheduledStartAt: true,
  nextRoundStartsAt: true,
  roundIndex: true,
  roundPausedUntil: true,
  roundPrizeAmount: true,
  gameRuleId: true,
  createdAt: true,
  updatedAt: true,
  gameRule: {
    select: gameRuleSummarySelect,
  },
  gameSlot: {
    select: gameSlotBaseSelect,
  },
  roundResults: {
    select: chainRoundResultSelect,
    orderBy: { roundIndex: 'asc' as const },
  },
  gameCartelas: {
    select: registeredCartelaSummarySelect,
    where: {
      status: {
        not: 'CANCELLED',
      },
    },
  },
  // Getter: the expiry cutoff must be "now" when each query is built, not
  // when this module was loaded.
  get gameCartelaReservations() {
    return activeCartelaReservationsRelation();
  },
  _count: {
    select: {
      gameCartelas: activeGameCartelasCountFilter,
      calledNumbers: true,
    },
  },
});

/**
 * Count options matching the `_count` of the shared selects above
 * (active cartelas + called numbers). Use with
 * `attachSessionRelationCounts` when a query can return more than one
 * session: see session-relation-counts.ts.
 */
export const sessionDisplayCountOptions = {
  gameCartelas: 'active',
  calledNumbers: true,
} as const;

/** `gameSessionSelect` for findFirst / findMany: counts attached separately. */
export const gameSessionListSelect = withoutRelationCount(gameSessionSelect);

export type GameSlotBaseRecord = Prisma.GameSlotGetPayload<{
  select: typeof gameSlotBaseSelect;
}>;

export type SlotLatestSessionRecord = Prisma.GameSessionGetPayload<{
  select: typeof slotLatestSessionSelect;
}> & { _count: { gameCartelas: number; calledNumbers: number } };

/**
 * A slot with its most recent session (by createdAt, any status) or none,
 * as returned by `attachLatestSessions` (game-slot-loader.ts).
 */
export type GameSlotRecord = GameSlotBaseRecord & {
  sessions: SlotLatestSessionRecord[];
};

export type GameSessionRecord = Prisma.GameSessionGetPayload<{
  select: typeof gameSessionSelect;
}>;

/** Lean Big Game current card — no cartela rows / reservations. */
export const bigGameCurrentSessionSelect =
  Prisma.validator<Prisma.GameSessionSelect>()({
    id: true,
    gameSlotId: true,
    playCode: true,
    entryFee: true,
    prizePerCartela: true,
    companyFeePerCartela: true,
    prizeAmount: true,
    companyRevenue: true,
    status: true,
    autoCallEnabled: true,
    autoCallIntervalMs: true,
    nextAutoCallAt: true,
    startedAt: true,
    finishedAt: true,
    cancelledReason: true,
    winnerCartelaId: true,
    noWinnerGraceEndsAt: true,
    noWinnerReason: true,
    winnerWindowStartedAt: true,
    winnerWindowEndsAt: true,
    prizeFinalizedAt: true,
    registrationOpensAt: true,
    scheduledStartAt: true,
    nextRoundStartsAt: true,
    roundIndex: true,
    gameRuleId: true,
    createdAt: true,
    updatedAt: true,
    gameRule: {
      select: gameRuleSummarySelect,
    },
    gameSlot: {
      select: gameSlotBaseSelect,
    },
    _count: {
      select: {
        gameCartelas: activeGameCartelasCountFilter,
        calledNumbers: true,
      },
    },
  });

export type BigGameCurrentSessionRecord = Prisma.GameSessionGetPayload<{
  select: typeof bigGameCurrentSessionSelect;
}>;

export const registrationSessionMetricsSelect =
  Prisma.validator<Prisma.GameSessionSelect>()({
    id: true,
    gameSlotId: true,
    playCode: true,
    prizeAmount: true,
    status: true,
    _count: {
      select: {
        gameCartelas: activeGameCartelasCountFilter,
        calledNumbers: true,
      },
    },
  });

export type RegistrationSessionMetricsRecord = Prisma.GameSessionGetPayload<{
  select: typeof registrationSessionMetricsSelect;
}>;

export const operationsGameRuleSelect =
  Prisma.validator<Prisma.GameRuleSelect>()({
    id: true,
    name: true,
    key: true,
  });

export const operationsGameSlotSelect =
  Prisma.validator<Prisma.GameSlotSelect>()({
    id: true,
    staticCode: true,
    name: true,
    gameType: true,
    status: true,
    entryFee: true,
    prizePerCartela: true,
    category: true,
    fixedPrizeAmount: true,
    maxCartelasPerPlayer: true,
    roundCount: true,
    roundPrizes: true,
    roundGameRuleIds: true,
    interRoundDelaySeconds: true,
    currentRound: true,
    forceBigGameEnabled: true,
    forceBigGameCartelaCount: true,
    sortOrder: true,
    operationMode: true,
    registrationDurationSeconds: true,
    autoCallIntervalSeconds: true,
    gameRule: {
      select: operationsGameRuleSelect,
    },
  });

export const operationsSessionCoreSelect =
  Prisma.validator<Prisma.GameSessionSelect>()({
    id: true,
    gameSlotId: true,
    playCode: true,
    entryFee: true,
    prizePerCartela: true,
    prizeAmount: true,
    status: true,
    startedAt: true,
    finishedAt: true,
    winnerCartelaId: true,
    noWinnerGraceEndsAt: true,
    noWinnerReason: true,
    winnerWindowStartedAt: true,
    winnerWindowEndsAt: true,
    registrationOpensAt: true,
    scheduledStartAt: true,
    nextRoundStartsAt: true,
    roundIndex: true,
    gameRuleId: true,
    gameRule: {
      select: operationsGameRuleSelect,
    },
    _count: {
      select: {
        gameCartelas: activeGameCartelasCountFilter,
        calledNumbers: true,
      },
    },
  });

export const operationsSessionAdminExtraSelect =
  Prisma.validator<Prisma.GameSessionSelect>()({
    companyRevenue: true,
    autoCallEnabled: true,
    autoCallIntervalMs: true,
  });

export const operationsSnapshotSessionSelect =
  Prisma.validator<Prisma.GameSessionSelect>()({
    id: true,
    playCode: true,
    entryFee: true,
    prizePerCartela: true,
    companyFeePerCartela: true,
    prizeAmount: true,
    status: true,
    registrationOpensAt: true,
    scheduledStartAt: true,
    nextRoundStartsAt: true,
    roundIndex: true,
    roundPausedUntil: true,
    roundPrizeAmount: true,
    roundResults: {
      select: chainRoundResultSelect,
      orderBy: { roundIndex: 'asc' as const },
    },
    gameRuleId: true,
    gameRule: {
      select: operationsGameRuleSelect,
    },
    winnerWindowEndsAt: true,
    noWinnerGraceEndsAt: true,
    noWinnerReason: true,
    nextAutoCallAt: true,
    gameSlot: {
      select: operationsGameSlotSelect,
    },
    calledNumbers: {
      orderBy: { order: 'desc' },
      take: 1,
      select: { letter: true, number: true, order: true },
    },
    _count: {
      select: {
        gameCartelas: activeGameCartelasCountFilter,
        calledNumbers: true,
      },
    },
  });

/**
 * `operationsSnapshotSessionSelect` for findFirst / findMany: counts attached
 * separately with `sessionDisplayCountOptions`.
 */
export const operationsSnapshotSessionListSelect = withoutRelationCount(
  operationsSnapshotSessionSelect,
);

export type OperationsSnapshotSessionRecord = Prisma.GameSessionGetPayload<{
  select: typeof operationsSnapshotSessionSelect;
}>;

export const operationsQueueSlotSelect =
  Prisma.validator<Prisma.GameSlotSelect>()({
    id: true,
    staticCode: true,
    entryFee: true,
    prizePerCartela: true,
    category: true,
    fixedPrizeAmount: true,
    maxCartelasPerPlayer: true,
    sortOrder: true,
    operationMode: true,
    status: true,
    registrationDurationSeconds: true,
    autoCallIntervalSeconds: true,
    gameRule: {
      select: operationsGameRuleSelect,
    },
  });

/** @deprecated Use operationsSessionCoreSelect + role-specific extras */
export const operationsSessionBaseSelect =
  Prisma.validator<Prisma.GameSessionSelect>()({
    ...operationsSessionCoreSelect,
    ...operationsSessionAdminExtraSelect,
  });

export const sessionCartelaSummarySelect =
  Prisma.validator<Prisma.GameSessionSelect>()({
    id: true,
    gameCartelas: gameSessionSelect.gameCartelas,
    get gameCartelaReservations() {
      return activeCartelaReservationsRelation();
    },
  });

export type OperationsSessionBaseRecord = Prisma.GameSessionGetPayload<{
  select: typeof operationsSessionBaseSelect;
}>;

export const reservationConfirmSelect =
  Prisma.validator<Prisma.GameCartelaReservationSelect>()({
    id: true,
    userId: true,
    status: true,
    expiresAt: true,
    cartelaId: true,
    gameSessionId: true,
    gameSession: {
      select: {
        id: true,
        gameSlotId: true,
        playCode: true,
        entryFee: true,
        prizePerCartela: true,
        companyFeePerCartela: true,
        status: true,
        registrationOpensAt: true,
        scheduledStartAt: true,
        gameSlot: {
          select: {
            operationMode: true,
            category: true,
            maxCartelasPerPlayer: true,
          },
        },
      },
    },
  });

export type ReservationConfirmRecord = Prisma.GameCartelaReservationGetPayload<{
  select: typeof reservationConfirmSelect;
}>;

export const myGameCartelaSelect = Prisma.validator<Prisma.GameCartelaSelect>()(
  {
    id: true,
    gameSessionId: true,
    userId: true,
    cartelaId: true,
    status: true,
    isWinner: true,
    markedCells: true,
    blockedAt: true,
    paymentSource: true,
    entryFeeCents: true,
    prizeContributionCents: true,
    companyFeeCents: true,
    companyFeeSource: true,
    createdAt: true,
    updatedAt: true,
    cartela: {
      select: {
        id: true,
        number: true,
        b: true,
        i: true,
        n: true,
        g: true,
        o: true,
        createdAt: true,
      },
    },
    bingoClaims: {
      select: {
        id: true,
        status: true,
        reason: true,
        checkedPattern: true,
        checkedAt: true,
        winningBallLetter: true,
        winningBallNumber: true,
      },
      orderBy: { checkedAt: 'desc' as const },
    },
  },
);

export type MyGameCartelaRecord = Prisma.GameCartelaGetPayload<{
  select: typeof myGameCartelaSelect;
}>;
