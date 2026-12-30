import { americanToImpliedProbability } from './hedge-detection.js';

/**
 * WORK-2026122996: has the market moved far enough from a published pick's own number to say so?
 *
 * Pure. Sides and lines follow the stored offers: `over` is the over, or the home team, and a
 * stored spread is the home team's line. `position.line` is the pick's own number.
 */
export interface PublishedPickPosition {
  marketType: 'total' | 'spread' | 'moneyline' | 'player_prop';
  side: 'over' | 'under';
  /** Null for a moneyline. */
  line: number | null;
  odds: number;
}

/** One book's current price, as stored. */
export interface CurrentBookOffer {
  bookmakerKey: string | null;
  line: number | null;
  overOdds: number | null;
  underOdds: number | null;
  observedAt: string | null;
}

/** `better`: the pick holds a better number than the market now offers. */
export type PickLineUpdate =
  | { state: 'moved'; pickNumber: 'better' | 'worse'; marketNumber: string; postedNumber: string; books: number }
  | { state: 'none'; reason: string };

/** The existing line alerts' "notable" sizes, in points. */
const LINE_STEP = { spread: 2, total: 1.5, player_prop: 0.5 } as const;
/** A moneyline is judged by its chance of winning: ten cents means far more at -110 than at -425. */
const MONEYLINE_STEP = 0.03;
const MIN_BOOKS = 2;
/** The books the SGO collector stores, PRIORITY_BOOKMAKERS in its fetcher. A test compares the two. */
export const LINE_UPDATE_BOOKS = ['pinnacle', 'draftkings', 'fanduel', 'betmgm', 'fanatics', 'bet365', 'bovada'] as const;
/** The collector checks every five minutes. An older price is not called current. */
const MAX_AGE_MS = 15 * 60_000;
const MAX_CLOCK_SKEW_MS = 60_000;

const none = (reason: string): PickLineUpdate => ({ state: 'none', reason });
const signed = (value: number) => (value > 0 ? `+${value}` : `${value}`);

export function evaluatePickLine(
  position: PublishedPickPosition,
  offers: readonly CurrentBookOffer[],
  now: Date,
): PickLineUpdate {
  // The newest usable number from each book. A row with no book is an average nobody can bet.
  const byBook = new Map<string, { number: number; at: number }>();
  for (const offer of offers) {
    const at = Date.parse(offer.observedAt ?? '');
    const age = now.getTime() - at;
    if (!offer.bookmakerKey || !(age <= MAX_AGE_MS && age >= -MAX_CLOCK_SKEW_MS)) continue;
    const price = position.side === 'over' ? offer.overOdds : offer.underOdds;
    if (price === null || impliedChance(price) === null) continue;
    let number: number | null = position.marketType === 'moneyline' ? price : offer.line;
    if (number === null || !Number.isFinite(number)) continue;
    if (position.marketType === 'spread' && position.side === 'under') number = 0 - number;
    const seen = byBook.get(offer.bookmakerKey);
    if (!seen || at > seen.at) byBook.set(offer.bookmakerKey, { number, at });
  }
  if (byBook.size < MIN_BOOKS) return none('fewer than two books have a current price');
  const numbers = [...byBook.values()].map((entry) => entry.number);

  if (position.marketType === 'moneyline') {
    const posted = impliedChance(position.odds);
    if (posted === null) return none('the pick has no usable price');
    // Compared by chance: American prices do not sort through +100 and -100.
    const market = middleBook(numbers, position.odds, (price) => impliedChance(price)!);
    const change = impliedChance(market)! - posted;
    if (Math.abs(change) < MONEYLINE_STEP) return none('the price is close to the posted one');
    return {
      state: 'moved', pickNumber: change > 0 ? 'better' : 'worse',
      marketNumber: signed(market), postedNumber: signed(position.odds), books: byBook.size,
    };
  }

  if (position.line === null || !Number.isFinite(position.line)) return none('the pick has no line');
  const market = middleBook(numbers, position.line, (line) => line);
  const change = market - position.line;
  if (Math.abs(change) < LINE_STEP[position.marketType]) return none('the line is close to the posted one');
  // An over wants a low number. An under, and a spread seen from its own team, want a high one.
  const wantsLow = position.marketType !== 'spread' && position.side === 'over';
  const show = (line: number) =>
    position.marketType === 'spread' ? (line === 0 ? 'PK' : signed(line)) : `${position.side === 'over' ? 'Over' : 'Under'} ${line}`;
  return {
    state: 'moved', pickNumber: change > 0 === wantsLow ? 'better' : 'worse',
    marketNumber: show(market), postedNumber: show(position.line), books: byBook.size,
  };
}

/** What members read. It states two numbers and which is easier; it never says what to bet. */
export function pickLineUpdateText(selection: string, update: Extract<PickLineUpdate, { state: 'moved' }>): { title: string; text: string } {
  return {
    title: `Line moved · ${selection}`,
    text: `Now ${update.marketNumber}. Posted at ${update.postedNumber}.\n${
      update.pickNumber === 'better'
        ? 'The posted number is better than what most books offer now.'
        : 'The market has moved away from this pick.'}`,
  };
}

function impliedChance(price: number): number | null {
  return Number.isFinite(price) && Math.abs(price) >= 100 ? americanToImpliedProbability(price) : null;
}

/**
 * The middle book's number, so one odd book cannot start an update. Books often differ by half a
 * point. With two in the middle, the one closer to the pick counts: at least half have moved that far.
 */
function middleBook(numbers: number[], posted: number, measure: (value: number) => number): number {
  const sorted = [...numbers].sort((left, right) => measure(left) - measure(right));
  const low = sorted[Math.floor((sorted.length - 1) / 2)]!;
  const high = sorted[Math.floor(sorted.length / 2)]!;
  const distance = (value: number) => Math.abs(measure(value) - measure(posted));
  return distance(low) <= distance(high) ? low : high;
}
