/** Winning ball shown on the admin Game Reports winners table. */
export interface GamesReportWinningBall {
  letter: string;
  number: number;
  /** Position of this ball in the session's call sequence (1-based), if known. */
  callOrder: number | null;
}

const BINGO_LETTERS = ['B', 'I', 'N', 'G', 'O'] as const;

/** Standard 75-ball ranges: B 1-15, I 16-30, N 31-45, G 46-60, O 61-75. */
export function bingoLetterForNumber(number: number): string | null {
  if (!Number.isInteger(number) || number < 1 || number > 75) {
    return null;
  }
  return BINGO_LETTERS[Math.floor((number - 1) / 15)];
}

export function calledOrderKey(sessionId: string, number: number): string {
  return `${sessionId}:${number}`;
}

export function buildGamesReportWinningBall(
  sessionId: string,
  letter: string | null | undefined,
  number: number | null | undefined,
  callOrderByKey: ReadonlyMap<string, number>,
): GamesReportWinningBall | null {
  if (number == null) {
    return null;
  }

  const resolvedLetter = letter?.trim() || bingoLetterForNumber(number);
  if (!resolvedLetter) {
    return null;
  }

  return {
    letter: resolvedLetter,
    number,
    callOrder: callOrderByKey.get(calledOrderKey(sessionId, number)) ?? null,
  };
}
