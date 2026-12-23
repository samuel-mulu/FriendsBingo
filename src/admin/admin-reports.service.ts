import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BingoClaimStatus,
  CartelaPaymentSource,
  ChainRoundOutcome,
  DepositStatus,
  GameCartelaStatus,
  GameCategory,
  GameStatus,
  PaymentProvider,
  Prisma,
  UserRole,
  UserStatus,
  WalletTransactionType,
  WithdrawStatus,
} from '@prisma/client';
import { DepositAccountsService } from '../deposit-accounts/deposit-accounts.service';
import type { DepositAccountsReader } from '../deposit-accounts/deposit-accounts.types';
import { EnvDepositAccountsReader } from '../deposit-accounts/env-deposit-accounts.reader';
import { SINGLE_ACTIVE_ACCOUNT_PROVIDERS } from '../deposit-accounts/deposit-account.util';
import { AdminExpensesService } from './admin-expenses.service';
import { DateRangeQueryDto } from './dto/date-range-query.dto';
import { FinancialReportQueryDto } from './dto/financial-report-query.dto';
import { splitPrizeAmount } from '../bingo-claims/prize-split.util';
import { PrismaService } from '../prisma/prisma.service';
import { centsToDecimal } from '../games/registration-payment.util';
import {
  computeFinancialRevenue,
  computeProfitNet,
  serializeRevenueBreakdown,
  sumRegistrationPromotionalTotals,
  type PrizeFinancialRecord,
  type RegistrationFinancialRecord,
} from './financial-report-accounting.util';
import {
  buildGamesReportWinningBall,
  calledOrderKey,
} from './games-report-winning-ball.util';

type AmountRecord = {
  amount: Prisma.Decimal;
  occurredAt: Date;
};

type PrizeWinRecord = PrizeFinancialRecord;

type RegistrationAccountingRecord = RegistrationFinancialRecord;

type DailyFinancialTotals = {
  depositsTotal: Prisma.Decimal;
  withdrawalsTotal: Prisma.Decimal;
  gameEntryTotal: Prisma.Decimal;
  bonusEntryValueTotal: Prisma.Decimal;
  prizePaidTotal: Prisma.Decimal;
  bonusGamePrizePaidTotal: Prisma.Decimal;
  companyFeeTotal: Prisma.Decimal;
  expensesTotal: Prisma.Decimal;
};

type SettlementAccountDef = {
  key: string;
  label: string;
  account: string;
  provider: PaymentProvider;
  createdAt: Date | null;
  deactivatedAt: Date | null;
};

type DepositWithSettlement = AmountRecord & {
  provider: PaymentProvider;
  matchedSettlementAccount: string | null;
  settlementKey: string | null;
};

/**
 * A chain slot's name and gameType are frozen from round 1. Each finished round
 * stores the rule that was actually played; use that so later rounds are not
 * labeled as round 1. Missing rule data falls back to the slot.
 */
export function chainReportGameLabel(
  gameRule: { name: string; key: string } | null | undefined,
  slot: { name: string; gameType: string },
): { gameName: string; gameType: string } {
  const name = gameRule?.name?.trim() ?? '';
  const key = gameRule?.key?.trim() ?? '';
  return {
    gameName: name.length > 0 ? name : slot.name,
    gameType: key.length > 0 ? key : slot.gameType,
  };
}

@Injectable()
export class AdminReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly adminExpensesService: AdminExpensesService,
    private readonly configService: ConfigService,
    @Inject(DepositAccountsService)
    private readonly depositAccounts: DepositAccountsReader = new EnvDepositAccountsReader(
      configService,
    ),
  ) {}

  async getOverview() {
    const todayRange = this.createTodayRange();

    const [
      totalPlayers,
      activePlayers,
      blockedPlayers,
      totalSlots,
      activeSessions,
      finishedSessionsToday,
      pendingDeposits,
      pendingWithdrawals,
      depositsToday,
      withdrawalsToday,
      gameEntryToday,
      prizePaidToday,
      registrationsToday,
    ] = await Promise.all([
      this.prisma.user.count({
        where: { role: UserRole.PLAYER },
      }),
      this.prisma.user.count({
        where: {
          role: UserRole.PLAYER,
          status: UserStatus.ACTIVE,
        },
      }),
      this.prisma.user.count({
        where: {
          role: UserRole.PLAYER,
          status: UserStatus.BLOCKED,
        },
      }),
      this.prisma.gameSlot.count(),
      this.prisma.gameSession.count({
        where: {
          status: {
            in: [GameStatus.CHECKING, GameStatus.PLAYING],
          },
        },
      }),
      this.prisma.gameSession.count({
        where: {
          status: {
            in: [GameStatus.FINISHED, GameStatus.NO_WINNER],
          },
          finishedAt: todayRange,
        },
      }),
      this.prisma.deposit.count({
        where: {
          status: {
            in: [DepositStatus.PENDING, DepositStatus.PENDING],
          },
        },
      }),
      this.prisma.withdrawal.count({
        where: {
          status: WithdrawStatus.PENDING,
        },
      }),
      this.findApprovedDeposits(todayRange),
      this.findPaidWithdrawals(todayRange),
      this.findWalletTransactionsByType(
        WalletTransactionType.GAME_ENTRY,
        todayRange,
      ),
      this.findPrizeWinRecords(todayRange),
      this.findRegistrationFeeRecords(todayRange),
    ]);

    const depositsTodayTotal = this.sumAmountRecords(depositsToday);
    const withdrawalsTodayTotal = this.sumAmountRecords(withdrawalsToday);
    const gameEntryTodayTotal = this.sumAmountRecords(gameEntryToday);
    const prizeTotalsToday = this.sumPrizeWinRecords(prizePaidToday);
    const registrationTotalsToday =
      sumRegistrationPromotionalTotals(registrationsToday);
    const revenueToday = computeFinancialRevenue(
      registrationsToday,
      prizePaidToday,
    );
    const bonusCartelasUsedToday = registrationTotalsToday.bonusCartelasUsed;

    return {
      totalPlayers,
      activePlayers,
      blockedPlayers,
      totalSlots,
      activeSessions,
      finishedSessionsToday,
      pendingDeposits,
      pendingWithdrawals,
      depositsTodayTotal: depositsTodayTotal.toString(),
      withdrawalsTodayTotal: withdrawalsTodayTotal.toString(),
      gameEntryTodayTotal: gameEntryTodayTotal.toString(),
      prizePaidTodayTotal: prizeTotalsToday.prizePaidTotal.toString(),
      bonusGamePrizePaidTodayTotal:
        prizeTotalsToday.bonusGamePrizePaidTotal.toString(),
      netToday: revenueToday.netRevenue.toString(),
      bonusCartelasUsedToday,
    };
  }

  async getFinancialReport(dateRangeQuery: FinancialReportQueryDto) {
    const dateRange = this.buildDateRange(dateRangeQuery);
    const settlementAccounts = await this.getSettlementAccountCatalog();
    const requestedSettlement = dateRangeQuery.settlementAccount ?? 'all';
    // An unknown key (e.g. a legacy env key after accounts moved to the
    // database) falls back to all deposits instead of an empty report.
    const settlementFilter = settlementAccounts.some(
      (account) => account.key === requestedSettlement,
    )
      ? requestedSettlement
      : 'all';

    const [
      allDeposits,
      withdrawals,
      gameEntries,
      prizes,
      registrations,
      expenses,
      walletTotals,
      registrationCashbackEntries,
      registrationCashbackGrantCount,
    ] = await Promise.all([
      this.findApprovedDepositsWithSettlement(dateRange, settlementAccounts),
      this.findPaidWithdrawals(dateRange),
      this.findWalletTransactionsByType(
        WalletTransactionType.GAME_ENTRY,
        dateRange,
      ),
      this.findPrizeWinRecords(dateRange),
      this.findRegistrationFeeRecords(dateRange),
      this.adminExpensesService.findExpensesInRange(dateRangeQuery),
      this.prisma.wallet.aggregate({
        _sum: {
          balance: true,
          lockedBalance: true,
        },
      }),
      this.findWalletTransactionsByType(
        WalletTransactionType.REGISTRATION_CASHBACK,
        dateRange,
      ),
      this.prisma.registrationCashbackGrant.count({
        where: { createdAt: dateRange },
      }),
    ]);

    const deposits =
      settlementFilter === 'all'
        ? allDeposits
        : allDeposits.filter(
            (deposit) => deposit.settlementKey === settlementFilter,
          );

    const depositsTotal = this.sumAmountRecords(deposits);
    const withdrawalsTotal = this.sumAmountRecords(withdrawals);
    const gameEntryTotal = this.sumAmountRecords(gameEntries);
    const registrationCashbackPaidTotal = this.sumAmountRecords(
      registrationCashbackEntries,
    );
    const prizeTotals = this.sumPrizeWinRecords(prizes);
    const prizePaidTotal = prizeTotals.prizePaidTotal;
    const bonusGamePrizePaidTotal = prizeTotals.bonusGamePrizePaidTotal;
    const registrationTotals = sumRegistrationPromotionalTotals(registrations);
    const revenueBreakdown = computeFinancialRevenue(registrations, prizes);
    const companyFeeTotal = revenueBreakdown.companyFeeTotal;
    const bonusEntryValueTotal = registrationTotals.bonusEntryValueTotal;
    const bonusCompanyFeeTotal = registrationTotals.bonusCompanyFeeTotal;
    const bonusCartelasUsed = registrationTotals.bonusCartelasUsed;
    const expensesTotal = this.adminExpensesService.sumExpenses(
      expenses.map((expense) => ({
        amount: new Prisma.Decimal(expense.amount),
        expenseDate: new Date(expense.expenseDate),
      })),
    );
    const netRevenue = revenueBreakdown.netRevenue;
    const profitNet = computeProfitNet(netRevenue, expensesTotal);
    const groupedByDay = this.groupFinancialTotalsByDay(
      deposits,
      withdrawals,
      gameEntries,
      prizes,
      registrations,
      expenses.map((expense) => ({
        amount: new Prisma.Decimal(expense.amount),
        occurredAt: new Date(expense.expenseDate),
      })),
      dateRangeQuery,
    );

    const totalWalletsBalance =
      walletTotals._sum.balance ?? new Prisma.Decimal(0);
    const totalWalletsLocked =
      walletTotals._sum.lockedBalance ?? new Prisma.Decimal(0);

    return {
      depositsTotal: depositsTotal.toString(),
      withdrawalsTotal: withdrawalsTotal.toString(),
      gameEntryTotal: gameEntryTotal.toString(),
      prizePaidTotal: prizePaidTotal.toString(),
      bonusGamePrizePaidTotal: bonusGamePrizePaidTotal.toString(),
      netRevenue: netRevenue.toString(),
      registeredCartelasCount: registrations.length,
      registrationCashbackPaidTotal: registrationCashbackPaidTotal.toString(),
      registrationCashbackGrantCount,
      companyFeeTotal: companyFeeTotal.toString(),
      bonusEntryValueTotal: bonusEntryValueTotal.toString(),
      bonusCompanyFeeTotal: bonusCompanyFeeTotal.toString(),
      bonusCartelasUsed,
      expensesTotal: expensesTotal.toString(),
      profitNet: profitNet.toString(),
      revenueBreakdown: serializeRevenueBreakdown(revenueBreakdown),
      transactionCount:
        deposits.length +
        withdrawals.length +
        gameEntries.length +
        prizes.length,
      expenses,
      dailyTotals: groupedByDay,
      totalWalletsBalance: totalWalletsBalance.toString(),
      totalWalletsLocked: totalWalletsLocked.toString(),
      totalWalletsLiability: totalWalletsBalance
        .plus(totalWalletsLocked)
        .toString(),
      settlementAccount: settlementFilter,
      settlementAccounts: settlementAccounts.map(
        ({ key, label, account, provider }) => ({
          key,
          label,
          account,
          provider,
        }),
      ),
      settlementBreakdown: this.buildSettlementBreakdown(
        allDeposits,
        settlementAccounts,
      ),
    };
  }

  async getGamesReport(dateRangeQuery: DateRangeQueryDto) {
    const createdAtRange = this.buildDateRange(dateRangeQuery);
    const finishedAtRange = this.buildDateRange(dateRangeQuery);

    const [
      createdSessions,
      finishedSessions,
      registrations,
      registrationCashbackEntries,
      registrationCashbackGrantCount,
    ] = await Promise.all([
        this.prisma.gameSession.findMany({
          where: {
            createdAt: createdAtRange,
          },
          select: {
            id: true,
            prizeAmount: true,
          },
        }),
        this.prisma.gameSession.findMany({
          where: {
            status: {
              in: [GameStatus.FINISHED, GameStatus.NO_WINNER],
            },
            finishedAt: finishedAtRange,
          },
          orderBy: { finishedAt: 'desc' },
          select: {
            id: true,
            playCode: true,
            prizeAmount: true,
            finishedAt: true,
            winnerCartelaId: true,
            roundIndex: true,
            gameSlot: {
              select: {
                name: true,
                gameType: true,
                category: true,
                roundCount: true,
              },
            },
          },
        }),
        this.prisma.gameCartela.findMany({
          where: {
            createdAt: createdAtRange,
            status: { not: GameCartelaStatus.CANCELLED },
          },
          select: {
            id: true,
            gameSessionId: true,
            createdAt: true,
            paymentSource: true,
            entryFeeCents: true,
            companyFeeCents: true,
            companyFeeSource: true,
            gameSession: {
              select: {
                playCode: true,
                entryFee: true,
                gameSlot: {
                  select: {
                    category: true,
                  },
                },
              },
            },
          },
        }),
        this.findWalletTransactionsByType(
          WalletTransactionType.REGISTRATION_CASHBACK,
          createdAtRange,
        ),
        this.prisma.registrationCashbackGrant.count({
          where: { createdAt: createdAtRange },
        }),
      ]);

    const registrationCashbackPaidTotal = this.sumAmountRecords(
      registrationCashbackEntries,
    );

    const totalPrizeAmount = createdSessions.reduce(
      (total, session) => total.plus(session.prizeAmount),
      new Prisma.Decimal(0),
    );

    const registrationTotals = sumRegistrationPromotionalTotals(
      registrations.map((registration) => ({
        category: registration.gameSession.gameSlot.category,
        occurredAt: registration.createdAt,
        paymentSource: registration.paymentSource,
        companyFeeSource: registration.companyFeeSource,
        entryFeeCents: registration.entryFeeCents,
        companyFeeCents: registration.companyFeeCents,
      })),
    );
    const totalEntryFees = registrationTotals.realEntryFeeTotal;
    const bonusEntryValueTotal = registrationTotals.bonusEntryValueTotal;

    const finishedSessionIds = finishedSessions.map((session) => session.id);
    const winningCartelas = finishedSessionIds.length
      ? await this.prisma.gameCartela.findMany({
          where: {
            gameSessionId: { in: finishedSessionIds },
            isWinner: true,
            status: GameCartelaStatus.WINNER,
          },
          select: {
            id: true,
            gameSessionId: true,
            createdAt: true,
            user: {
              select: {
                id: true,
                fullName: true,
                phoneNumber: true,
                role: true,
                status: true,
                createdAt: true,
                updatedAt: true,
              },
            },
            cartela: {
              select: {
                id: true,
                number: true,
              },
            },
          },
          orderBy: [{ gameSessionId: 'asc' }, { createdAt: 'asc' }],
        })
      : [];

    const winnersBySessionId = new Map<string, typeof winningCartelas>();
    for (const winnerCartela of winningCartelas) {
      const existing = winnersBySessionId.get(winnerCartela.gameSessionId);
      if (existing) {
        existing.push(winnerCartela);
      } else {
        winnersBySessionId.set(winnerCartela.gameSessionId, [winnerCartela]);
      }
    }

    // Legacy fallback: sessions that only have the singular pointer set.
    const missingPrimaryIds = finishedSessions
      .map((session) => {
        if (
          !session.winnerCartelaId ||
          (winnersBySessionId.get(session.id)?.length ?? 0) > 0
        ) {
          return null;
        }
        return session.winnerCartelaId;
      })
      .filter((id): id is string => Boolean(id));

    if (missingPrimaryIds.length > 0) {
      const primaryFallbacks = await this.prisma.gameCartela.findMany({
        where: { id: { in: missingPrimaryIds } },
        select: {
          id: true,
          gameSessionId: true,
          createdAt: true,
          user: {
            select: {
              id: true,
              fullName: true,
              phoneNumber: true,
              role: true,
              status: true,
              createdAt: true,
              updatedAt: true,
            },
          },
          cartela: {
            select: {
              id: true,
              number: true,
            },
          },
        },
      });
      for (const winnerCartela of primaryFallbacks) {
        winnersBySessionId.set(winnerCartela.gameSessionId, [winnerCartela]);
      }
    }

    // Chain games pay several rounds inside one session and reset each round's
    // winners back to REGISTERED, so the cartela query above only ever sees the
    // final round. GameSessionRoundResult is the real record for those sessions.
    const chainSessionIds = finishedSessions
      .filter(
        (session) => session.gameSlot.category === GameCategory.CHAIN_GAME,
      )
      .map((session) => session.id);

    const chainRoundResults = chainSessionIds.length
      ? await this.prisma.gameSessionRoundResult.findMany({
          where: { gameSessionId: { in: chainSessionIds } },
          orderBy: [{ gameSessionId: 'asc' }, { roundIndex: 'asc' }],
          select: {
            gameSessionId: true,
            roundIndex: true,
            prizeAmount: true,
            outcome: true,
            finalizedAt: true,
            winningBallLetter: true,
            winningBallNumber: true,
            gameRule: {
              select: {
                name: true,
                key: true,
              },
            },
            winners: {
              select: {
                gameCartelaId: true,
                cartelaNumber: true,
                amount: true,
                user: {
                  select: {
                    id: true,
                    fullName: true,
                    phoneNumber: true,
                    role: true,
                    status: true,
                    createdAt: true,
                    updatedAt: true,
                  },
                },
              },
              orderBy: { cartelaNumber: 'asc' },
            },
          },
        })
      : [];

    const chainRoundsBySessionId = new Map<
      string,
      typeof chainRoundResults
    >();
    for (const round of chainRoundResults) {
      const existing = chainRoundsBySessionId.get(round.gameSessionId);
      if (existing) {
        existing.push(round);
      } else {
        chainRoundsBySessionId.set(round.gameSessionId, [round]);
      }
    }

    // Winning ball for normal games: the VALID claim on each winning cartela.
    // Chain rounds carry their own ball on GameSessionRoundResult.
    const normalWinnerCartelaIds = finishedSessions
      .filter((session) => !chainRoundsBySessionId.has(session.id))
      .flatMap((session) =>
        (winnersBySessionId.get(session.id) ?? []).map((winner) => winner.id),
      );

    const winningClaims = normalWinnerCartelaIds.length
      ? await this.prisma.bingoClaim.findMany({
          where: {
            gameCartelaId: { in: normalWinnerCartelaIds },
            status: BingoClaimStatus.VALID,
            winningBallNumber: { not: null },
          },
          orderBy: { receivedAt: 'asc' },
          select: {
            gameCartelaId: true,
            winningBallLetter: true,
            winningBallNumber: true,
          },
        })
      : [];

    const winningClaimByCartelaId = new Map<
      string,
      (typeof winningClaims)[number]
    >();
    for (const claim of winningClaims) {
      if (!winningClaimByCartelaId.has(claim.gameCartelaId)) {
        winningClaimByCartelaId.set(claim.gameCartelaId, claim);
      }
    }

    const callOrderByKey = await this.findWinningBallCallOrders([
      ...chainRoundResults.map((round) => ({
        sessionId: round.gameSessionId,
        number: round.winningBallNumber,
      })),
      ...finishedSessions.flatMap((session) =>
        (winnersBySessionId.get(session.id) ?? []).map((winner) => ({
          sessionId: session.id,
          number:
            winningClaimByCartelaId.get(winner.id)?.winningBallNumber ?? null,
        })),
      ),
    ]);

    const forfeitedPrizeTotal = chainRoundResults.reduce(
      (total, round) =>
        round.outcome === ChainRoundOutcome.FORFEITED
          ? total.plus(round.prizeAmount)
          : total,
      new Prisma.Decimal(0),
    );

    const winners = finishedSessions.flatMap((session) => {
      const chainRounds = chainRoundsBySessionId.get(session.id);
      if (chainRounds && chainRounds.length > 0) {
        return chainRounds.flatMap((round) => {
          const roundLabel = chainReportGameLabel(
            round.gameRule,
            session.gameSlot,
          );
          return round.winners.map((winner) => ({
            gameId: session.id,
            gameCode: session.playCode,
            gameName: roundLabel.gameName,
            gameType: roundLabel.gameType,
            category: session.gameSlot.category,
            roundIndex: round.roundIndex,
            roundCount: session.gameSlot.roundCount ?? 1,
            finishedAt: round.finalizedAt ?? session.finishedAt,
            prizeAmount: winner.amount.toString(),
            sessionPrizeAmount: round.prizeAmount.toString(),
            winnersInGame: round.winners.length,
            winnerCartelaId: winner.gameCartelaId,
            winnerUser: winner.user ?? null,
            cartelaNumber: winner.cartelaNumber ?? null,
            winningBall: buildGamesReportWinningBall(
              session.id,
              round.winningBallLetter,
              round.winningBallNumber,
              callOrderByKey,
            ),
          }));
        });
      }

      const sessionWinners = winnersBySessionId.get(session.id) ?? [];
      if (sessionWinners.length === 0) {
        return [];
      }

      const prizeShares = splitPrizeAmount(
        session.prizeAmount,
        sessionWinners.length,
      );

      return sessionWinners.map((winnerCartela, index) => ({
        gameId: session.id,
        gameCode: session.playCode,
        gameName: session.gameSlot.name,
        gameType: session.gameSlot.gameType,
        category: session.gameSlot.category,
        roundIndex: session.roundIndex ?? 1,
        roundCount: session.gameSlot.roundCount ?? 1,
        finishedAt: session.finishedAt,
        prizeAmount: prizeShares[index].toString(),
        sessionPrizeAmount: session.prizeAmount.toString(),
        winnersInGame: sessionWinners.length,
        winnerCartelaId: winnerCartela.id,
        winnerUser: winnerCartela.user ?? null,
        cartelaNumber: winnerCartela.cartela.number ?? null,
        winningBall: buildGamesReportWinningBall(
          session.id,
          winningClaimByCartelaId.get(winnerCartela.id)?.winningBallLetter,
          winningClaimByCartelaId.get(winnerCartela.id)?.winningBallNumber,
          callOrderByKey,
        ),
      }));
    });

    return {
      gamesCreated: createdSessions.length,
      gamesFinished: finishedSessions.length,
      totalRegistrations: registrations.length,
      registrationCashbackPaidTotal: registrationCashbackPaidTotal.toString(),
      registrationCashbackGrantCount,
      totalEntryFees: totalEntryFees.toString(),
      bonusEntryValueTotal: bonusEntryValueTotal.toString(),
      bonusCartelasUsed: registrationTotals.bonusCartelasUsed,
      totalPrizeAmount: totalPrizeAmount.toString(),
      /** Chain Game rounds that were configured but never playable (no winner mid-chain). */
      forfeitedPrizeTotal: forfeitedPrizeTotal.toString(),
      averagePlayersPerGame:
        createdSessions.length > 0
          ? Number((registrations.length / createdSessions.length).toFixed(2))
          : 0,
      winners,
    };
  }

  /**
   * Call order of each winning ball for the whole report.
   * Looks up exact (session, number) pairs, so every lookup uses the unique
   * index CalledNumber(gameSessionId, number) and never loads whole call
   * sequences. Chunked to keep the query size bounded on long date ranges.
   */
  private async findWinningBallCallOrders(
    pairs: Array<{ sessionId: string; number: number | null }>,
  ): Promise<Map<string, number>> {
    const unique = new Map<string, { sessionId: string; number: number }>();
    for (const pair of pairs) {
      if (pair.number != null) {
        unique.set(calledOrderKey(pair.sessionId, pair.number), {
          sessionId: pair.sessionId,
          number: pair.number,
        });
      }
    }

    const callOrderByKey = new Map<string, number>();
    if (unique.size === 0) {
      return callOrderByKey;
    }

    const allPairs = [...unique.values()];
    const chunkSize = 500;
    for (let start = 0; start < allPairs.length; start += chunkSize) {
      const chunk = allPairs.slice(start, start + chunkSize);
      const rows = await this.prisma.calledNumber.findMany({
        where: {
          OR: chunk.map((pair) => ({
            gameSessionId: pair.sessionId,
            number: pair.number,
          })),
        },
        select: { gameSessionId: true, number: true, order: true },
      });

      for (const row of rows) {
        callOrderByKey.set(
          calledOrderKey(row.gameSessionId, row.number),
          row.order,
        );
      }
    }
    return callOrderByKey;
  }

  private async findApprovedDeposits(dateRange: Prisma.DateTimeFilter) {
    const deposits = await this.findApprovedDepositsWithSettlement(
      dateRange,
      await this.getSettlementAccountCatalog(),
    );
    return deposits.map((deposit) => ({
      amount: deposit.amount,
      occurredAt: deposit.occurredAt,
    }));
  }

  private async findApprovedDepositsWithSettlement(
    dateRange: Prisma.DateTimeFilter,
    settlementAccounts: SettlementAccountDef[],
  ): Promise<DepositWithSettlement[]> {
    const deposits = await this.prisma.deposit.findMany({
      where: {
        status: DepositStatus.APPROVED,
        verifiedAt: dateRange,
      },
      select: {
        amount: true,
        verifiedAt: true,
        provider: true,
        verifiedData: true,
      },
    });

    return deposits
      .filter(
        (
          deposit,
        ): deposit is {
          amount: Prisma.Decimal;
          verifiedAt: Date;
          provider: PaymentProvider;
          verifiedData: Prisma.JsonValue;
        } => Boolean(deposit.verifiedAt),
      )
      .map((deposit) => {
        const matchedSettlementAccount = this.extractMatchedSettlementAccount(
          deposit.verifiedData,
        );
        return {
          amount: deposit.amount,
          occurredAt: deposit.verifiedAt,
          provider: deposit.provider,
          matchedSettlementAccount,
          settlementKey: this.resolveSettlementKey(
            deposit.provider,
            matchedSettlementAccount,
            settlementAccounts,
            deposit.verifiedAt,
          ),
        };
      });
  }

  /**
   * Every receiving account, retired ones included, so historical deposits
   * keep their attribution.
   */
  private async getSettlementAccountCatalog(): Promise<SettlementAccountDef[]> {
    const accounts = await this.depositAccounts.getReportAccounts();
    return accounts
      .filter((account) => account.accountNumber.trim())
      .map((account) => ({
        key: account.key,
        label:
          account.label?.trim() ||
          account.receiverName.trim() ||
          account.provider,
        account: account.accountNumber.trim(),
        provider: account.provider,
        createdAt: account.createdAt,
        deactivatedAt: account.deactivatedAt,
      }));
  }

  private buildSettlementBreakdown(
    deposits: DepositWithSettlement[],
    settlementAccounts: SettlementAccountDef[],
  ) {
    return settlementAccounts.map((account) => {
      const matched = deposits.filter(
        (deposit) => deposit.settlementKey === account.key,
      );
      const total = this.sumAmountRecords(matched);
      return {
        key: account.key,
        label: account.label,
        account: account.account,
        provider: account.provider,
        depositsTotal: total.toString(),
        depositCount: matched.length,
      };
    });
  }

  private extractMatchedSettlementAccount(
    verifiedData: Prisma.JsonValue,
  ): string | null {
    if (
      !verifiedData ||
      typeof verifiedData !== 'object' ||
      Array.isArray(verifiedData)
    ) {
      return null;
    }
    const matched = (verifiedData as Record<string, unknown>)
      .matchedSettlementAccount;
    return typeof matched === 'string' && matched.trim()
      ? matched.trim()
      : null;
  }

  private resolveSettlementKey(
    provider: PaymentProvider,
    matchedSettlementAccount: string | null,
    settlementAccounts: SettlementAccountDef[],
    occurredAt: Date,
  ): string | null {
    const providerAccounts = settlementAccounts.filter(
      (account) => account.provider === provider,
    );
    if (providerAccounts.length === 0) {
      return null;
    }

    if (matchedSettlementAccount) {
      const matchedDigits = this.normalizeAccountDigits(
        matchedSettlementAccount,
      );
      const found = providerAccounts.find(
        (account) =>
          this.normalizeAccountDigits(account.account) === matchedDigits ||
          this.accountsMatchLoose(account.account, matchedSettlementAccount),
      );
      if (found) {
        return found.key;
      }
    }

    // Rows without matchedSettlementAccount: attribute only when the account
    // is unambiguous.
    if (providerAccounts.length === 1) {
      return providerAccounts[0].key;
    }

    // Banks have one active account at a time, so the account that was still
    // active when the deposit was verified (the earliest-created one not yet
    // deactivated) received it. Telebirr accounts run side by side: unknown.
    if (SINGLE_ACTIVE_ACCOUNT_PROVIDERS.includes(provider)) {
      const activeThen = providerAccounts
        .filter(
          (account) =>
            !account.deactivatedAt || account.deactivatedAt > occurredAt,
        )
        .sort(
          (left, right) =>
            (left.createdAt?.getTime() ?? 0) -
            (right.createdAt?.getTime() ?? 0),
        );
      return activeThen[0]?.key ?? null;
    }

    return null;
  }

  private normalizeAccountDigits(value: string): string {
    return value.replace(/\D/g, '');
  }

  private accountsMatchLoose(left: string, right: string): boolean {
    const a = this.normalizeAccountDigits(left);
    const b = this.normalizeAccountDigits(right);
    if (!a || !b) {
      return false;
    }
    return a === b || a.endsWith(b) || b.endsWith(a);
  }

  private async findPaidWithdrawals(dateRange: Prisma.DateTimeFilter) {
    const withdrawals = await this.prisma.withdrawal.findMany({
      where: {
        status: WithdrawStatus.PAID,
        paidAt: dateRange,
      },
      select: {
        amount: true,
        paidAt: true,
      },
    });

    return withdrawals
      .filter(
        (withdrawal): withdrawal is { amount: Prisma.Decimal; paidAt: Date } =>
          Boolean(withdrawal.paidAt),
      )
      .map((withdrawal) => ({
        amount: withdrawal.amount,
        occurredAt: withdrawal.paidAt,
      }));
  }

  private async findWalletTransactionsByType(
    type: WalletTransactionType,
    dateRange: Prisma.DateTimeFilter,
  ) {
    const transactions = await this.prisma.walletTransaction.findMany({
      where: {
        type,
        createdAt: dateRange,
      },
      select: {
        amount: true,
        createdAt: true,
      },
    });

    return transactions.map((transaction) => ({
      amount: transaction.amount,
      occurredAt: transaction.createdAt,
    }));
  }

  private async findPrizeWinRecords(
    dateRange: Prisma.DateTimeFilter,
  ): Promise<PrizeWinRecord[]> {
    const transactions = await this.prisma.walletTransaction.findMany({
      where: {
        type: WalletTransactionType.PRIZE_WIN,
        createdAt: dateRange,
      },
      select: {
        amount: true,
        createdAt: true,
        referenceType: true,
        referenceId: true,
      },
    });

    const cartelaIds = [
      ...new Set(
        transactions
          .filter(
            (transaction) =>
              transaction.referenceType === 'GAME_CARTELA' &&
              transaction.referenceId != null,
          )
          .map((transaction) => transaction.referenceId!.split(':')[0]),
      ),
    ];

    const categoryByCartelaId = new Map<string, GameCategory>();
    if (cartelaIds.length > 0) {
      const cartelas = await this.prisma.gameCartela.findMany({
        where: { id: { in: cartelaIds } },
        select: {
          id: true,
          gameSession: {
            select: {
              gameSlot: {
                select: { category: true },
              },
            },
          },
        },
      });

      for (const cartela of cartelas) {
        categoryByCartelaId.set(
          cartela.id,
          cartela.gameSession.gameSlot.category,
        );
      }
    }

    return transactions.map((transaction) => {
      const cartelaId =
        transaction.referenceType === 'GAME_CARTELA' &&
        transaction.referenceId != null
          ? transaction.referenceId.split(':')[0]
          : null;

      return {
        amount: transaction.amount,
        occurredAt: transaction.createdAt,
        category:
          cartelaId != null
            ? (categoryByCartelaId.get(cartelaId) ?? GameCategory.NORMAL)
            : GameCategory.NORMAL,
      };
    });
  }

  private sumPrizeWinRecords(records: PrizeWinRecord[]) {
    return records.reduce(
      (totals, record) => {
        totals.prizePaidTotal = totals.prizePaidTotal.plus(record.amount);
        if (record.category === GameCategory.BONUS) {
          totals.bonusGamePrizePaidTotal =
            totals.bonusGamePrizePaidTotal.plus(record.amount);
        }
        return totals;
      },
      {
        prizePaidTotal: new Prisma.Decimal(0),
        bonusGamePrizePaidTotal: new Prisma.Decimal(0),
      },
    );
  }

  private async findRegistrationFeeRecords(
    dateRange: Prisma.DateTimeFilter,
  ): Promise<RegistrationAccountingRecord[]> {
    const registrations = await this.prisma.gameCartela.findMany({
      where: {
        createdAt: dateRange,
        status: { not: GameCartelaStatus.CANCELLED },
      },
      select: {
        createdAt: true,
        paymentSource: true,
        entryFeeCents: true,
        companyFeeCents: true,
        companyFeeSource: true,
        gameSession: {
          select: {
            gameSlot: {
              select: {
                category: true,
              },
            },
          },
        },
      },
    });

    return registrations.map((registration) => ({
      category: registration.gameSession.gameSlot.category,
      occurredAt: registration.createdAt,
      paymentSource: registration.paymentSource,
      companyFeeSource: registration.companyFeeSource,
      entryFeeCents: registration.entryFeeCents,
      companyFeeCents: registration.companyFeeCents,
    }));
  }

  private emptyDailyFinancialTotals(): DailyFinancialTotals {
    return {
      depositsTotal: new Prisma.Decimal(0),
      withdrawalsTotal: new Prisma.Decimal(0),
      gameEntryTotal: new Prisma.Decimal(0),
      bonusEntryValueTotal: new Prisma.Decimal(0),
      prizePaidTotal: new Prisma.Decimal(0),
      bonusGamePrizePaidTotal: new Prisma.Decimal(0),
      companyFeeTotal: new Prisma.Decimal(0),
      expensesTotal: new Prisma.Decimal(0),
    };
  }

  private groupFinancialTotalsByDay(
    deposits: AmountRecord[],
    withdrawals: AmountRecord[],
    gameEntries: AmountRecord[],
    prizes: PrizeWinRecord[],
    registrations: RegistrationAccountingRecord[],
    expenses: AmountRecord[],
    dateRangeQuery: DateRangeQueryDto,
  ) {
    const grouped = new Map<
      string,
      DailyFinancialTotals & {
        registrations: RegistrationAccountingRecord[];
        prizes: PrizeWinRecord[];
      }
    >();

    const ensureDay = (dayKey: string) => {
      const existing = grouped.get(dayKey);
      if (existing) {
        return existing;
      }

      const created = {
        ...this.emptyDailyFinancialTotals(),
        registrations: [] as RegistrationAccountingRecord[],
        prizes: [] as PrizeWinRecord[],
      };
      grouped.set(dayKey, created);
      return created;
    };

    const applyAmount = (
      records: AmountRecord[],
      key:
        | 'depositsTotal'
        | 'withdrawalsTotal'
        | 'gameEntryTotal'
        | 'expensesTotal',
    ) => {
      for (const record of records) {
        const day = ensureDay(this.formatDateKey(record.occurredAt));
        day[key] = day[key].plus(record.amount);
      }
    };

    applyAmount(deposits, 'depositsTotal');
    applyAmount(withdrawals, 'withdrawalsTotal');
    applyAmount(gameEntries, 'gameEntryTotal');
    applyAmount(expenses, 'expensesTotal');

    for (const record of prizes) {
      const day = ensureDay(this.formatDateKey(record.occurredAt));
      day.prizes.push(record);
      day.prizePaidTotal = day.prizePaidTotal.plus(record.amount);
      if (record.category === GameCategory.BONUS) {
        day.bonusGamePrizePaidTotal = day.bonusGamePrizePaidTotal.plus(
          record.amount,
        );
      }
    }

    for (const record of registrations) {
      const day = ensureDay(this.formatDateKey(record.occurredAt));
      day.registrations.push(record);

      if (record.paymentSource === CartelaPaymentSource.BONUS_CARTELA) {
        day.bonusEntryValueTotal = day.bonusEntryValueTotal.plus(
          centsToDecimal(record.entryFeeCents),
        );
      }
    }

    const requestedDays = this.buildRequestedDayKeys(dateRangeQuery);
    if (requestedDays.length > 0) {
      for (const dayKey of requestedDays) {
        ensureDay(dayKey);
      }
    }

    // Registrations use cartela createdAt; prizes use PRIZE_WIN createdAt.
    // Period totals stay correct even when a game spans multiple days.
    return [...grouped.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([date, totals]) => {
        const dayRevenue = computeFinancialRevenue(
          totals.registrations,
          totals.prizes,
        );
        const profitNet = computeProfitNet(
          dayRevenue.netRevenue,
          totals.expensesTotal,
        );

        return {
          date,
          depositsTotal: totals.depositsTotal.toString(),
          withdrawalsTotal: totals.withdrawalsTotal.toString(),
          gameEntryTotal: totals.gameEntryTotal.toString(),
          prizePaidTotal: totals.prizePaidTotal.toString(),
          bonusGamePrizePaidTotal: totals.bonusGamePrizePaidTotal.toString(),
          netRevenue: dayRevenue.netRevenue.toString(),
          companyFeeTotal: dayRevenue.companyFeeTotal.toString(),
          expensesTotal: totals.expensesTotal.toString(),
          profitNet: profitNet.toString(),
        };
      });
  }

  private buildDateRange(query: DateRangeQueryDto): Prisma.DateTimeFilter {
    const from = query.from
      ? this.parseDateBoundary(query.from, 'start')
      : undefined;
    const to = query.to ? this.parseDateBoundary(query.to, 'end') : undefined;

    if (from && to && from > to) {
      throw new BadRequestException('from must be earlier than or equal to to');
    }

    return {
      ...(from ? { gte: from } : {}),
      ...(to ? { lte: to } : {}),
    };
  }

  private createTodayRange(): Prisma.DateTimeFilter {
    const start = new Date();
    start.setHours(0, 0, 0, 0);

    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    end.setMilliseconds(end.getMilliseconds() - 1);

    return {
      gte: start,
      lte: end,
    };
  }

  private parseDateBoundary(rawValue: string, boundary: 'start' | 'end'): Date {
    const parsedDate = new Date(rawValue);

    if (Number.isNaN(parsedDate.getTime())) {
      throw new BadRequestException(`Invalid ${boundary} date`);
    }

    if (!rawValue.includes('T')) {
      parsedDate.setHours(
        boundary === 'start' ? 0 : 23,
        boundary === 'start' ? 0 : 59,
        boundary === 'start' ? 0 : 59,
        boundary === 'start' ? 0 : 999,
      );
    }

    return parsedDate;
  }

  private buildRequestedDayKeys(query: DateRangeQueryDto): string[] {
    if (!query.from || !query.to) {
      return [];
    }

    const start = this.parseDateBoundary(query.from, 'start');
    const end = this.parseDateBoundary(query.to, 'end');

    if (start > end) {
      throw new BadRequestException('from must be earlier than or equal to to');
    }

    const keys: string[] = [];
    const cursor = new Date(start);
    cursor.setHours(0, 0, 0, 0);

    const lastDay = new Date(end);
    lastDay.setHours(0, 0, 0, 0);

    while (cursor <= lastDay) {
      keys.push(this.formatDateKey(cursor));
      cursor.setDate(cursor.getDate() + 1);
    }

    return keys;
  }

  private formatDateKey(date: Date) {
    const year = date.getFullYear();
    const month = `${date.getMonth() + 1}`.padStart(2, '0');
    const day = `${date.getDate()}`.padStart(2, '0');

    return `${year}-${month}-${day}`;
  }

  private sumAmountRecords(records: AmountRecord[]) {
    return records.reduce(
      (total, record) => total.plus(record.amount),
      new Prisma.Decimal(0),
    );
  }
}
