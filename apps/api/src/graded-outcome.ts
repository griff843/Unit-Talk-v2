import { resolveOutcome } from '@unit-talk/domain';

export type GradedOutcome = 'win' | 'loss' | 'push';

// The dedicated result key for a moneyline outcome. Deliberately NOT
// `points-all-game-ml`: production holds 280 rows under that key carrying a *score*
// with `participant_id = NULL`. A score read as a win flag would settle a pick wrongly
// and silently, so the win flag gets a key of its own and every pre-existing row stays
// uninterpretable by this path.
export const MONEYLINE_RESULT_MARKET_KEY = 'game_moneyline_win';

// The attested *signed margin* for the resolved participant, and nothing else.
// Deliberately distinct from the `-sp` game-line keys: those rows carry an
// unattributed raw score, so a spread graded off one would invent a side that was
// never attested. See the guard in the grading loop in `grading-service.ts`.
export const SPREAD_RESULT_MARKET_KEY = 'game_spread_margin';

// The attested win flag, and nothing else. A `Map` rather than a comparison chain so
// that an unlisted value (a score, a NaN, a 2) has no branch to fall into and is
// skipped by name instead of being coerced into a verdict.
const MONEYLINE_OUTCOME_BY_ACTUAL_VALUE = new Map<number, GradedOutcome>([
  [1, 'win'],
  [0, 'loss'],
  [0.5, 'push'],
]);

export function readMoneylineOutcome(actualValue: number): GradedOutcome | null {
  return MONEYLINE_OUTCOME_BY_ACTUAL_VALUE.get(actualValue) ?? null;
}

/**
 * The line is signed from the selected participant's perspective (-2.5 favourite, +3.5
 * dog), so the cover margin is the attested margin plus the line. Exactly zero is a push
 * rather than a win, which is why this is three branches and not two.
 */
export function readSpreadOutcome(actualValue: number, line: number): GradedOutcome {
  const coverMargin = actualValue + line;
  return coverMargin > 0 ? 'win' : coverMargin < 0 ? 'loss' : 'push';
}

/** Null when the selection names neither side. */
export function readTotalOutcome(
  actualValue: number,
  line: number,
  selection: string,
): GradedOutcome | null {
  const side = inferSelectionSide(selection);
  if (!side) return null;
  const over = resolveOutcome(actualValue, line);
  if (over === 'PUSH') return 'push';
  return (over === 'WIN') === (side === 'over') ? 'win' : 'loss';
}

/**
 * What a settled pick's result would be at another value of the result it was graded on
 * (WORK-2026122611). The market key decides how the value is read, as it does in grading.
 * Null when it cannot be worked out.
 */
export function readOutcomeAtValue(
  pick: { selection: string; line: number | null },
  marketKey: string,
  actualValue: number,
): GradedOutcome | null {
  if (!Number.isFinite(actualValue)) return null;
  // The same endings name the result of part of a game: `1h_moneyline_win`.
  if (marketKey.endsWith('_moneyline_win')) return readMoneylineOutcome(actualValue);
  if (YES_NO_RESULT_MARKET_KEYS.has(marketKey)) return readYesNoOutcome(actualValue, pick.line, pick.selection);
  if (pick.line === null || !Number.isFinite(pick.line)) return null;
  if (marketKey.endsWith('_spread_margin')) return readSpreadOutcome(actualValue, pick.line);
  return readTotalOutcome(actualValue, pick.line, pick.selection);
}

/** Did the player get one? SGO answers 1 or 0, so there is no number to beat. */
export const YES_NO_RESULT_MARKET_KEYS: ReadonlySet<string> = new Set([
  'doubleDouble-all-game-yn',
  'tripleDouble-all-game-yn',
]);

/**
 * A pick says Yes or No, or Over or Under 0.5, which is the same bet. Any other line, or a
 * selection that says neither, is null.
 */
export function readYesNoOutcome(
  actualValue: number,
  line: number | null,
  selection: string,
): GradedOutcome | null {
  if ((actualValue !== 0 && actualValue !== 1) || (line !== null && line !== 0.5)) return null;
  const yes = /\byes\b/i.test(selection);
  const no = /\bno\b/i.test(selection);
  const side = inferSelectionSide(selection);
  if (yes && no) return null;
  const pickedYes = yes || no ? yes : side === null ? null : side === 'over';
  if (pickedYes === null || ((yes || no) && side !== null)) return null;
  return pickedYes === (actualValue === 1) ? 'win' : 'loss';
}

function inferSelectionSide(selection: string) {
  const normalized = selection.toLowerCase();
  if (/\bover\b/.test(normalized)) {
    return 'over' as const;
  }
  if (/\bunder\b/.test(normalized)) {
    return 'under' as const;
  }
  // Smart-form serializes picks as "Player Name O X.5" / "O X.5" with abbreviated O/U.
  // Match standalone O/U token followed by a digit (e.g. "Brunson O 28.5", "O 8").
  if (/\bO\s+\d/.test(selection) || /^O\s+\d/.test(selection)) {
    return 'over' as const;
  }
  if (/\bU\s+\d/.test(selection) || /^U\s+\d/.test(selection)) {
    return 'under' as const;
  }
  return null;
}
