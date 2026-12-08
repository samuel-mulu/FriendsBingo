import {
  BingoClaimStatus,
  ChainRoundOutcome,
  GameCartelaStatus,
  GameCategory,
  GameStatus,
  Prisma,
} from '@prisma/client';
import { CalledNumberEvaluationRecord } from '../called-numbers/called-numbers.select';
import { serializeCompletedPatterns } from '../bingo-claims/completed-patterns.mapper';
import { splitPrizeAmount } from '../bingo-claims/prize-split.util';
import {
  resolveAcceptedEvaluation,
  resolveWinningBallFromCalledNumbersSnapshot,
  resolveWinningBallFromEvaluation,
  WinningBallRecord,
} from '../bingo-claims/winning-ball.util';
import {
  normalizeEthiopianPhone,
  maskWinnerPhoneLocalMiddleTwo,
  toLocalEthiopianPhone,
} from '../common/utils/phone.util';
import { WinnerPhoneDisplayMode } from '@prisma/client';
import { GameRuleEvaluationService } from '../game-rules/game-rule-evaluation.service';
import { myGameCartelaSelect } from './games.select';

export type SessionWinnerLastCalledNumber = {
  letter: string;
  number: number;
};

export type SessionWinnerResult = {
  gameCartelaId: string;
  cartelaId: string;
  cartelaNumber: number;
  owner?: 'ME' | 'OTHER';
  winnerUserId?: string;
  phoneNumber?: string | null;
  amount: string;
  b: unknown;
  i: unknown;
  n: unknown;
  g: unknown;
  o: unknown;
  completedPatterns: ReturnType<typeof serializeCompletedPatterns>;
  winningBallCellIndex?: number | null;
  lastCalledNumber?: SessionWinnerLastCalledNumber | null;
};

export type BuildSessionWinnerResultsOptions = {
  winnerPhoneDisplayMode?: WinnerPhoneDisplayMode;
};

/** Local phone for winner UI; omit when admin mode is HIDDEN. */
export function resolveWinnerDisplayPhoneNumber(
  rawPhone: string | null | undefined,
  displayMode: WinnerPhoneDisplayMode,
): string | null | undefined {
  if (displayMode === WinnerPhoneDisplayMode.HIDDEN) {
    return undefined;
  }

  if (!rawPhone?.trim()) {
    return null;
  }

  const local = toLocalEthiopianPhone(normalizeEthiopianPhone(rawPhone));

  if (displayMode === WinnerPhoneDisplayMode.MASKED) {
    return maskWinnerPhoneLocalMiddleTwo(local);
  }

  return local;
}

type EvaluatorCartelaColumns = {
  b: unknown;
  i: unknown;
  n: unknown;
  g: unknown;
  o: unknown;
};

export function cellIndexForCalledNumber(
  cartela: EvaluatorCartelaColumns,
  calledNumber: number,
): number | null {
  const columns = [cartela.b, cartela.i, cartela.n, cartela.g, cartela.o];

  for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
    const column = columns[columnIndex];
    if (!Array.isArray(column)) {
      continue;
    }

    for (let rowIndex = 0; rowIndex < column.length; rowIndex += 1) {
      const raw = column[rowIndex];
      if (raw === 'FREE') {
        continue;
      }

      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed === calledNumber) {
        return rowIndex * 5 + columnIndex;
      }
    }
  }

  return null;
}

export function resolveWinningBallCellIndex(
  cartela: EvaluatorCartelaColumns,
  calledNumber: SessionWinnerLastCalledNumber | null | undefined,
  completedPatterns: ReturnType<typeof serializeCompletedPatterns>,
): number | null {
  if (!calledNumber) {
    return null;
  }

  const candidate = cellIndexForCalledNumber(cartela, calledNumber.number);
  if (candidate == null) {
    return null;
  }

  return candidate;
}

const calledNumberSnapshotSelect =
  Prisma.validator<Prisma.CalledNumberSelect>()({
    letter: true,
    number: true,
    order: true,
    createdAt: true,
  });

type CalledNumberSnapshot = Prisma.CalledNumberGetPayload<{
  select: typeof calledNumberSnapshotSelect;
}>;

export function filterCalledNumbersAtClaimTime(
  calledNumbers: CalledNumberSnapshot[],
  claimCheckedAt: Date,
): CalledNumberEvaluationRecord[] {
  const cutoffMs = claimCheckedAt.getTime();

  return calledNumbers
    .filter((entry) => entry.createdAt.getTime() <= cutoffMs)
    .map(({ letter, number, order }) => ({ letter, number, order }));
}

/** Truncate the session call list through the ball that closed a Chain round. */
export function filterCalledNumbersThroughWinningBall(
  calledNumbers: CalledNumberSnapshot[],
  winningBall: SessionWinnerLastCalledNumber | null | undefined,
): CalledNumberEvaluationRecord[] {
  const mapped = calledNumbers.map(({ letter, number, order }) => ({
    letter,
    number,
    order,
  }));

  if (!winningBall) {
    return mapped;
  }

  const cutoffIndex = calledNumbers.findIndex(
    (entry) => entry.number === winningBall.number,
  );
  if (cutoffIndex < 0) {
    return mapped;
  }

  return mapped.slice(0, cutoffIndex + 1);
}

export type RoundWinnerHistoryItem = {
  roundIndex: number;
  sessionId: string;
  status: 'FINISHED' | 'NO_WINNER' | 'FORFEITED';
  prizeAmount: string;
  winnerResults: SessionWinnerResult[];
};

type PrismaClientLike = {
  gameSession: {
    findUnique: Prisma.GameSessionDelegate['findUnique'];
  };
  gameCartela: {
    findMany: Prisma.GameCartelaDelegate['findMany'];
  };
  calledNumber: {
    findMany: Prisma.CalledNumberDelegate['findMany'];
  };
  bingoClaim: {
    findMany: Prisma.BingoClaimDelegate['findMany'];
  };
  gameSessionRoundResult: {
    findFirst: Prisma.GameSessionRoundResultDelegate['findFirst'];
    findMany: Prisma.GameSessionRoundResultDelegate['findMany'];
  };
};

export async function buildSessionWinnerResults(
  prisma: PrismaClientLike,
  sessionId: string,
  evaluationService: GameRuleEvaluationService,
  requestingUserId?: string,
  options?: BuildSessionWinnerResultsOptions,
): Promise<SessionWinnerResult[]> {
  const winnerPhoneDisplayMode =
    options?.winnerPhoneDisplayMode ?? WinnerPhoneDisplayMode.HIDDEN;
  const includeWinnerPhoneNumber =
    winnerPhoneDisplayMode !== WinnerPhoneDisplayMode.HIDDEN;
  const session = await prisma.gameSession.findUnique({
    where: { id: sessionId },
    select: {
      id: true,
      status: true,
      prizeAmount: true,
      roundPrizeAmount: true,
      roundPausedUntil: true,
      gameRule: {
        select: {
          key: true,
          patterns: true,
        },
      },
      gameSlot: {
        select: {
          category: true,
          gameType: true,
          gameRule: {
            select: {
              key: true,
              patterns: true,
            },
          },
        },
      },
    },
  });

  const isChainGame =
    session?.gameSlot.category === GameCategory.CHAIN_GAME;
  const isChainRoundPause =
    session?.status === GameStatus.PLAYING &&
    isChainGame &&
    session.roundPausedUntil != null;
  // Last-round FINISHED: GameCartela may still be WINNER, but a cartela can have
  // VALID claims from earlier rounds. The standard path takes the first claim and
  // evaluates with the wrong pattern — green lines / active ball break. Reuse the
  // latest-round builder (same as mid-chain pause).
  const isChainFinishedSummary =
    isChainGame && session?.status === GameStatus.FINISHED;

  if (
    !session ||
    (session.status !== GameStatus.FINISHED &&
      session.status !== GameStatus.NO_WINNER &&
      session.status !== GameStatus.WINNER_WINDOW &&
      !isChainRoundPause)
  ) {
    return [];
  }

  // Mid-chain pause or last-round finished summary: winners for the latest
  // decided round live on GameSessionRoundResult (with that round's rule and
  // winning ball). Do not use the first historical claim on the cartela.
  if (isChainRoundPause || isChainFinishedSummary) {
    return buildChainRoundPauseWinnerResults(
      prisma,
      sessionId,
      evaluationService,
      requestingUserId,
      {
        winnerPhoneDisplayMode,
        includeWinnerPhoneNumber,
      },
    );
  }

  const winnerSelect = {
    ...myGameCartelaSelect,
    ...(includeWinnerPhoneNumber
      ? {
          user: {
            select: {
              phoneNumber: true,
            },
          },
        }
      : {}),
  } satisfies Prisma.GameCartelaSelect;

  const [winners, calledNumbers, claims] = await Promise.all([
    prisma.gameCartela.findMany({
      where: {
        gameSessionId: sessionId,
        isWinner: true,
        status: GameCartelaStatus.WINNER,
      },
      select: winnerSelect,
      orderBy: { createdAt: 'asc' },
    }),
    prisma.calledNumber.findMany({
      where: { gameSessionId: sessionId },
      orderBy: { order: 'asc' },
      select: calledNumberSnapshotSelect,
    }),
    prisma.bingoClaim.findMany({
      where: {
        gameSessionId: sessionId,
        status: BingoClaimStatus.VALID,
      },
      select: {
        gameCartelaId: true,
        checkedAt: true,
        winningBallLetter: true,
        winningBallNumber: true,
      },
      // Latest first: in a chain game a cartela can hold VALID claims from earlier
      // rounds; the current winner window belongs to its most recent claim.
      orderBy: { checkedAt: 'desc' },
    }),
  ]);

  if (winners.length === 0) {
    return [];
  }

  const winnerCartelaIds = new Set(winners.map((winner) => winner.id));
  const claimCheckedAtByCartelaId = new Map<string, Date>();
  const winningBallByCartelaId = new Map<string, WinningBallRecord>();
  for (const claim of claims) {
    if (!claim.checkedAt || !winnerCartelaIds.has(claim.gameCartelaId)) {
      continue;
    }

    if (!claimCheckedAtByCartelaId.has(claim.gameCartelaId)) {
      claimCheckedAtByCartelaId.set(claim.gameCartelaId, claim.checkedAt);
      if (claim.winningBallLetter != null && claim.winningBallNumber != null) {
        winningBallByCartelaId.set(claim.gameCartelaId, {
          letter: claim.winningBallLetter,
          number: claim.winningBallNumber,
        });
      }
    }
  }

  const ruleKey =
    session.gameRule?.key ??
    session.gameSlot.gameRule?.key ??
    session.gameSlot.gameType;
  const rulePatterns =
    session.gameRule?.patterns ?? session.gameSlot.gameRule?.patterns;
  // Chain games: `prizeAmount` is the whole-chain pool; winners split this round's prize.
  const shares = splitPrizeAmount(
    isChainGame
      ? (session.roundPrizeAmount ?? session.prizeAmount)
      : session.prizeAmount,
    winners.length,
  );
  const sessionLastCalledNumber = resolveWinningBallFromCalledNumbersSnapshot(
    calledNumbers.map(({ letter, number, order }) => ({
      letter,
      number,
      order,
    })),
  );

  return winners.map((winner, index) => {
    const cartela = winner.cartela;
    const evaluatorCartela = {
      id: cartela.id,
      number: cartela.number,
      b: cartela.b,
      i: cartela.i,
      n: cartela.n,
      g: cartela.g,
      o: cartela.o,
    };
    const claimCheckedAt = claimCheckedAtByCartelaId.get(winner.id);
    const winnerCalledNumbers = claimCheckedAt
      ? filterCalledNumbersAtClaimTime(calledNumbers, claimCheckedAt)
      : calledNumbers.map(({ letter, number, order }) => ({
          letter,
          number,
          order,
        }));

    const evaluation = resolveAcceptedEvaluation(
      evaluationService,
      evaluatorCartela,
      winnerCalledNumbers,
      ruleKey,
      rulePatterns,
    );
    const completedPatterns =
      evaluation.isWinner && evaluation.completedPatterns.length > 0
        ? serializeCompletedPatterns(
            evaluation.completedPatterns,
            evaluatorCartela,
          )
        : [];

    const storedWinningBall = winningBallByCartelaId.get(winner.id);
    const lastCalledNumber =
      sessionLastCalledNumber ??
      storedWinningBall ??
      resolveWinningBallFromEvaluation(winnerCalledNumbers, evaluation);

    const winningBallCellIndex = resolveWinningBallCellIndex(
      evaluatorCartela,
      lastCalledNumber,
      completedPatterns,
    );

    const rawPhone =
      includeWinnerPhoneNumber &&
      'user' in winner &&
      winner.user &&
      typeof winner.user.phoneNumber === 'string'
        ? winner.user.phoneNumber
        : null;
    const phoneNumber = resolveWinnerDisplayPhoneNumber(
      rawPhone,
      winnerPhoneDisplayMode,
    );

    return {
      gameCartelaId: winner.id,
      cartelaId: winner.cartelaId,
      cartelaNumber: cartela.number,
      winnerUserId: winner.userId,
      ...(requestingUserId
        ? {
            owner:
              winner.userId === requestingUserId
                ? ('ME' as const)
                : ('OTHER' as const),
          }
        : {}),
      ...(includeWinnerPhoneNumber ? { phoneNumber: phoneNumber ?? null } : {}),
      amount: shares[index].toFixed(2),
      b: cartela.b,
      i: cartela.i,
      n: cartela.n,
      g: cartela.g,
      o: cartela.o,
      completedPatterns,
      winningBallCellIndex,
      lastCalledNumber,
    };
  });
}

async function buildChainRoundPauseWinnerResults(
  prisma: PrismaClientLike,
  sessionId: string,
  evaluationService: GameRuleEvaluationService,
  requestingUserId: string | undefined,
  options: {
    winnerPhoneDisplayMode: WinnerPhoneDisplayMode;
    includeWinnerPhoneNumber: boolean;
  },
): Promise<SessionWinnerResult[]> {
  const latestWonRound = await prisma.gameSessionRoundResult.findFirst({
    where: {
      gameSessionId: sessionId,
      outcome: ChainRoundOutcome.WON,
    },
    orderBy: { roundIndex: 'desc' },
    select: {
      roundIndex: true,
      gameRule: {
        select: {
          key: true,
          patterns: true,
        },
      },
      winners: {
        orderBy: { cartelaNumber: 'asc' },
        select: {
          gameCartelaId: true,
          amount: true,
        },
      },
      winningBallLetter: true,
      winningBallNumber: true,
    },
  });

  if (!latestWonRound || latestWonRound.winners.length === 0) {
    return [];
  }

  const winnerSelect = {
    ...myGameCartelaSelect,
    ...(options.includeWinnerPhoneNumber
      ? {
          user: {
            select: {
              phoneNumber: true,
            },
          },
        }
      : {}),
  } satisfies Prisma.GameCartelaSelect;

  const winnerIds = latestWonRound.winners.map((winner) => winner.gameCartelaId);
  const amountByCartelaId = new Map(
    latestWonRound.winners.map((winner) => [
      winner.gameCartelaId,
      winner.amount,
    ]),
  );

  const [winners, calledNumbers, claims] = await Promise.all([
    prisma.gameCartela.findMany({
      where: { id: { in: winnerIds } },
      select: winnerSelect,
    }),
    prisma.calledNumber.findMany({
      where: { gameSessionId: sessionId },
      orderBy: { order: 'asc' },
      select: calledNumberSnapshotSelect,
    }),
    prisma.bingoClaim.findMany({
      where: {
        gameSessionId: sessionId,
        status: BingoClaimStatus.VALID,
        gameCartelaId: { in: winnerIds },
      },
      select: {
        gameCartelaId: true,
        checkedAt: true,
        winningBallLetter: true,
        winningBallNumber: true,
      },
      orderBy: { checkedAt: 'desc' },
    }),
  ]);

  const winnersById = new Map(winners.map((winner) => [winner.id, winner]));
  const orderedWinners = winnerIds
    .map((id) => winnersById.get(id))
    .filter((winner): winner is NonNullable<typeof winner> => winner != null);

  if (orderedWinners.length === 0) {
    return [];
  }

  const claimCheckedAtByCartelaId = new Map<string, Date>();
  const winningBallByCartelaId = new Map<string, WinningBallRecord>();
  for (const claim of claims) {
    if (!claim.checkedAt) {
      continue;
    }
    // `claims` is ordered newest-first; keep only each winner's latest claim so
    // an older round's VALID claim on the same chain cartela never overwrites it.
    if (!claimCheckedAtByCartelaId.has(claim.gameCartelaId)) {
      claimCheckedAtByCartelaId.set(claim.gameCartelaId, claim.checkedAt);
      if (claim.winningBallLetter != null && claim.winningBallNumber != null) {
        winningBallByCartelaId.set(claim.gameCartelaId, {
          letter: claim.winningBallLetter,
          number: claim.winningBallNumber,
        });
      }
    }
  }

  const roundWinningBall =
    latestWonRound.winningBallLetter != null &&
    latestWonRound.winningBallNumber != null
      ? {
          letter: latestWonRound.winningBallLetter,
          number: latestWonRound.winningBallNumber,
        }
      : null;

  const ruleKey = latestWonRound.gameRule?.key ?? '';
  const rulePatterns = latestWonRound.gameRule?.patterns;
  const sessionLastCalledNumber = resolveWinningBallFromCalledNumbersSnapshot(
    calledNumbers.map(({ letter, number, order }) => ({
      letter,
      number,
      order,
    })),
  );

  return orderedWinners.map((winner) => {
    const cartela = winner.cartela;
    const evaluatorCartela = {
      id: cartela.id,
      number: cartela.number,
      b: cartela.b,
      i: cartela.i,
      n: cartela.n,
      g: cartela.g,
      o: cartela.o,
    };
    const claimCheckedAt = claimCheckedAtByCartelaId.get(winner.id);
    const winnerCalledNumbers = roundWinningBall
      ? filterCalledNumbersThroughWinningBall(calledNumbers, roundWinningBall)
      : claimCheckedAt
        ? filterCalledNumbersAtClaimTime(calledNumbers, claimCheckedAt)
        : calledNumbers.map(({ letter, number, order }) => ({
            letter,
            number,
            order,
          }));

    const evaluation = resolveAcceptedEvaluation(
      evaluationService,
      evaluatorCartela,
      winnerCalledNumbers,
      ruleKey || 'FULL_HOUSE',
      rulePatterns,
    );
    const completedPatterns =
      evaluation.isWinner && evaluation.completedPatterns.length > 0
        ? serializeCompletedPatterns(
            evaluation.completedPatterns,
            evaluatorCartela,
          )
        : [];

    const storedWinningBall = winningBallByCartelaId.get(winner.id);
    const lastCalledNumber =
      roundWinningBall ??
      storedWinningBall ??
      sessionLastCalledNumber ??
      resolveWinningBallFromEvaluation(winnerCalledNumbers, evaluation);

    const winningBallCellIndex = resolveWinningBallCellIndex(
      evaluatorCartela,
      lastCalledNumber,
      completedPatterns,
    );

    const rawPhone =
      options.includeWinnerPhoneNumber &&
      'user' in winner &&
      winner.user &&
      typeof winner.user.phoneNumber === 'string'
        ? winner.user.phoneNumber
        : null;
    const phoneNumber = resolveWinnerDisplayPhoneNumber(
      rawPhone,
      options.winnerPhoneDisplayMode,
    );
    const amount = amountByCartelaId.get(winner.id);

    return {
      gameCartelaId: winner.id,
      cartelaId: winner.cartelaId,
      cartelaNumber: cartela.number,
      winnerUserId: winner.userId,
      ...(requestingUserId
        ? {
            owner:
              winner.userId === requestingUserId
                ? ('ME' as const)
                : ('OTHER' as const),
          }
        : {}),
      ...(options.includeWinnerPhoneNumber
        ? { phoneNumber: phoneNumber ?? null }
        : {}),
      amount: (amount ?? new Prisma.Decimal(0)).toFixed(2),
      b: cartela.b,
      i: cartela.i,
      n: cartela.n,
      g: cartela.g,
      o: cartela.o,
      completedPatterns,
      winningBallCellIndex,
      lastCalledNumber,
    };
  });
}

/**
 * Read-only Chain Game history: every decided round with dialog-ready
 * winnerResults. Patterns are re-evaluated from each round's rule + called
 * numbers truncated through that round's winning ball — no recalculation of
 * who won, and no schema writes.
 */
export async function buildChainSessionAllRoundWinnerResults(
  prisma: PrismaClientLike,
  sessionId: string,
  evaluationService: GameRuleEvaluationService,
  requestingUserId?: string,
  options?: BuildSessionWinnerResultsOptions,
): Promise<RoundWinnerHistoryItem[]> {
  const winnerPhoneDisplayMode =
    options?.winnerPhoneDisplayMode ?? WinnerPhoneDisplayMode.HIDDEN;
  const includeWinnerPhoneNumber =
    winnerPhoneDisplayMode !== WinnerPhoneDisplayMode.HIDDEN;

  const [roundResults, calledNumbers] = await Promise.all([
    prisma.gameSessionRoundResult.findMany({
      where: { gameSessionId: sessionId },
      orderBy: { roundIndex: 'asc' },
      select: {
        roundIndex: true,
        outcome: true,
        prizeAmount: true,
        winningBallLetter: true,
        winningBallNumber: true,
        gameRule: {
          select: {
            key: true,
            patterns: true,
          },
        },
        winners: {
          orderBy: { cartelaNumber: 'asc' },
          select: {
            gameCartelaId: true,
            amount: true,
          },
        },
      },
    }),
    prisma.calledNumber.findMany({
      where: { gameSessionId: sessionId },
      orderBy: { order: 'asc' },
      select: calledNumberSnapshotSelect,
    }),
  ]);

  if (roundResults.length === 0) {
    return [];
  }

  const winnerIds = [
    ...new Set(
      roundResults.flatMap((round) =>
        round.winners.map((winner) => winner.gameCartelaId),
      ),
    ),
  ];

  const winnerSelect = {
    ...myGameCartelaSelect,
    ...(includeWinnerPhoneNumber
      ? {
          user: {
            select: {
              phoneNumber: true,
            },
          },
        }
      : {}),
  } satisfies Prisma.GameCartelaSelect;

  const winners =
    winnerIds.length === 0
      ? []
      : await prisma.gameCartela.findMany({
          where: { id: { in: winnerIds } },
          select: winnerSelect,
        });
  const winnersById = new Map(winners.map((winner) => [winner.id, winner]));

  return roundResults.map((round) => {
    const roundWinningBall =
      round.winningBallLetter != null && round.winningBallNumber != null
        ? {
            letter: round.winningBallLetter,
            number: round.winningBallNumber,
          }
        : null;

    if (
      round.outcome === ChainRoundOutcome.FORFEITED ||
      round.winners.length === 0
    ) {
      return {
        roundIndex: round.roundIndex,
        sessionId,
        status:
          round.outcome === ChainRoundOutcome.FORFEITED
            ? ('FORFEITED' as const)
            : ('NO_WINNER' as const),
        prizeAmount: round.prizeAmount.toFixed(2),
        winnerResults: [],
      };
    }

    const amountByCartelaId = new Map(
      round.winners.map((winner) => [winner.gameCartelaId, winner.amount]),
    );
    const orderedWinners = round.winners
      .map((entry) => winnersById.get(entry.gameCartelaId))
      .filter((winner): winner is NonNullable<typeof winner> => winner != null);

    const winnerCalledNumbers = filterCalledNumbersThroughWinningBall(
      calledNumbers,
      roundWinningBall,
    );
    const ruleKey = round.gameRule?.key ?? '';
    const rulePatterns = round.gameRule?.patterns;

    const winnerResults: SessionWinnerResult[] = orderedWinners.map(
      (winner) => {
        const cartela = winner.cartela;
        const evaluatorCartela = {
          id: cartela.id,
          number: cartela.number,
          b: cartela.b,
          i: cartela.i,
          n: cartela.n,
          g: cartela.g,
          o: cartela.o,
        };

        const evaluation = resolveAcceptedEvaluation(
          evaluationService,
          evaluatorCartela,
          winnerCalledNumbers,
          ruleKey || 'FULL_HOUSE',
          rulePatterns,
        );
        const completedPatterns =
          evaluation.isWinner && evaluation.completedPatterns.length > 0
            ? serializeCompletedPatterns(
                evaluation.completedPatterns,
                evaluatorCartela,
              )
            : [];

        const lastCalledNumber =
          roundWinningBall ??
          resolveWinningBallFromEvaluation(winnerCalledNumbers, evaluation);
        const winningBallCellIndex = resolveWinningBallCellIndex(
          evaluatorCartela,
          lastCalledNumber,
          completedPatterns,
        );

        const rawPhone =
          includeWinnerPhoneNumber &&
          'user' in winner &&
          winner.user &&
          typeof winner.user.phoneNumber === 'string'
            ? winner.user.phoneNumber
            : null;
        const phoneNumber = resolveWinnerDisplayPhoneNumber(
          rawPhone,
          winnerPhoneDisplayMode,
        );
        const amount = amountByCartelaId.get(winner.id);

        return {
          gameCartelaId: winner.id,
          cartelaId: winner.cartelaId,
          cartelaNumber: cartela.number,
          winnerUserId: winner.userId,
          ...(requestingUserId
            ? {
                owner:
                  winner.userId === requestingUserId
                    ? ('ME' as const)
                    : ('OTHER' as const),
              }
            : {}),
          ...(includeWinnerPhoneNumber
            ? { phoneNumber: phoneNumber ?? null }
            : {}),
          amount: (amount ?? new Prisma.Decimal(0)).toFixed(2),
          b: cartela.b,
          i: cartela.i,
          n: cartela.n,
          g: cartela.g,
          o: cartela.o,
          completedPatterns,
          winningBallCellIndex,
          lastCalledNumber,
        };
      },
    );

    return {
      roundIndex: round.roundIndex,
      sessionId,
      status: 'FINISHED' as const,
      prizeAmount: round.prizeAmount.toFixed(2),
      winnerResults,
    };
  });
}
