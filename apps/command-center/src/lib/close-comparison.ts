/**
 * How a settled pick compares with its closing price, including when the line moved.
 *
 * A CLV percentage exists only at the pick's own line (WORK-2026121563 rule 4). When the line
 * moved, settlement keeps both lines and the close instead (rule 6). This reads that evidence.
 * It never turns two different lines into a percentage: a better line at a worse price, or the
 * reverse, is "mixed" and claims nothing.
 *
 * Staff only. It reads saved settlements and changes nothing.
 */
import { isAmericanPrice, isCountedClvPayload } from '../../../../packages/db/dist/closing-price.js';

export type CloseOutcome = 'beat' | 'behind' | 'matched' | 'mixed' | 'none';

export interface CloseComparison {
  outcome: CloseOutcome;
  text: string;
}

/** What the comparison needs from the pick itself when the line moved. */
export interface ComparedPick {
  selection: string | null;
  odds: number | null;
  metadata: unknown;
}

const LABELS: Record<Exclude<CloseOutcome, 'none'>, string> = {
  beat: 'Beat the close',
  behind: 'Did not beat the close',
  matched: 'Matched the close',
  mixed: 'Mixed',
};

export function compareWithClose(payload: unknown, pick: ComparedPick | null): CloseComparison {
  const saved = record(payload);
  if (isCountedClvPayload(payload)) return compareAtSameLine(saved);
  if (saved['clvStatus'] !== 'closing_line_moved') return none('no closing price');
  return compareMovedLine(saved, pick);
}

function compareAtSameLine(saved: Record<string, unknown>): CloseComparison {
  const clv = record(saved['clv']);
  const percent = saved['clvPercent'] as number;
  const outcome = percent > 0 ? 'beat' : percent < 0 ? 'behind' : 'matched';
  const pickOdds = price(clv['pickOdds']);
  const closingOdds = price(clv['closingOdds']);
  if (pickOdds === null || closingOdds === null) return { outcome, text: `${LABELS[outcome]}.` };
  return {
    outcome,
    text: `${LABELS[outcome]}. Picked at ${signed(pickOdds)}, closed at ${signed(closingOdds)}.`,
  };
}

function compareMovedLine(saved: Record<string, unknown>, pick: ComparedPick | null): CloseComparison {
  if (!pick) return none('the pick could not be read');
  const pickLine = finite(saved['clvPickLine']);
  const closingLine = finite(saved['clvClosingLine']);
  if (pickLine === null || closingLine === null) return none('a line is missing');

  const key = typeof saved['clvResolvedMarketKey'] === 'string' ? saved['clvResolvedMarketKey'] : '';
  const isSpread = key.endsWith('-sp');
  if (!isSpread && !key.endsWith('-ou')) return none('this market has no line to compare');

  // The first price column is the over, or the home team. The second is the under, or the away team.
  const side = isSpread ? teamSide(pick.metadata) : overUnder(pick.selection);
  if (!side) return none("the pick's side is unknown");

  const pickOdds = price(pick.odds);
  const closingOdds = price(saved[side === 'first' ? 'clvClosingOverOdds' : 'clvClosingUnderOdds']);
  if (pickOdds === null || closingOdds === null) return none('a price is missing');

  // More points are better for a spread and for an under. Fewer are better for an over. The saved
  // closing line of a spread is already the picked team's own.
  const higherLineIsBetter = isSpread || side === 'second';
  const line = Math.sign(higherLineIsBetter ? pickLine - closingLine : closingLine - pickLine);
  const odds = Math.sign(payout(pickOdds) - payout(closingOdds));

  const outcome =
    line === 0 && odds === 0 ? 'matched' : line >= 0 && odds >= 0 ? 'beat' : line <= 0 && odds <= 0 ? 'behind' : 'mixed';
  const show = (value: number) => (isSpread ? signed(value) : String(value));
  return {
    outcome,
    text:
      `${LABELS[outcome]}. Picked ${show(pickLine)} (${signed(pickOdds)}), ` +
      `closed ${show(closingLine)} (${signed(closingOdds)}): ${word(line)} line, ${word(odds)} price.`,
  };
}

export type CloseRecord = Record<CloseOutcome, number>;

export function countCloseOutcomes(outcomes: Iterable<CloseOutcome>): CloseRecord {
  const counts: CloseRecord = { beat: 0, behind: 0, matched: 0, mixed: 0, none: 0 };
  for (const outcome of outcomes) counts[outcome] += 1;
  return counts;
}

/** Mixed and missing are always stated, so the first number can never stand alone. */
export function renderCloseRecord(counts: CloseRecord): string {
  const compared = counts.beat + counts.behind + counts.matched;
  return (
    `Beat the close: ${counts.beat} of ${compared}. Matched: ${counts.matched}. ` +
    `Mixed: ${counts.mixed}. No comparison: ${counts.none}.`
  );
}

/** The picked team's side, from the teams saved with the pick. Unknown unless exactly one matches. */
function teamSide(metadata: unknown): 'first' | 'second' | null {
  const teams = record(record(metadata)['participantResolution']);
  const id = (role: string) => {
    const value = record(teams[role])['participantId'];
    return typeof value === 'string' && value !== '' ? value : null;
  };
  const [team, home, away] = [id('team'), id('home'), id('away')];
  if (!team || home === away) return null;
  return team === home ? 'first' : team === away ? 'second' : null;
}

/** Reads the side as grading does: the words, or a lone O or U before a number. */
function overUnder(selection: string | null): 'first' | 'second' | null {
  if (!selection) return null;
  if (/\bover\b/i.test(selection)) return 'first';
  if (/\bunder\b/i.test(selection)) return 'second';
  if (/\bO\s+\d/.test(selection)) return 'first';
  if (/\bU\s+\d/.test(selection)) return 'second';
  return null;
}

function none(reason: string): CloseComparison {
  return { outcome: 'none', text: `No comparison: ${reason}.` };
}

function word(sign: number): string {
  return sign > 0 ? 'better' : sign < 0 ? 'worse' : 'same';
}

/** Profit on one unit at an American price. */
function payout(odds: number): number {
  return odds > 0 ? odds / 100 : 100 / -odds;
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function price(value: unknown): number | null {
  const odds = finite(value);
  return isAmericanPrice(odds) ? odds : null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
