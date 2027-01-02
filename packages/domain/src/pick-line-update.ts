import { V1_REFERENCE_DATA } from '@unit-talk/contracts';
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
  | { state: 'moved'; pickNumber: 'better' | 'worse'; marketNumber: string; postedNumber: string; books: number; onlyBook?: string }
  | { state: 'none'; reason: string };

/** The existing line alerts' "notable" sizes, in points. A player line has no single size: see playerLineStep. */
const LINE_STEP = { spread: 2, total: 1.5 } as const;
/**
 * How far NBA players finish from their line, for a line of 1. It grows with the square root of
 * the line. Measured January 1, 2027 on 3,372 DraftKings lines and their results, December 26 to 30.
 */
const NBA_RESULT_SPREAD: Readonly<Record<string, number>> = {
  'points-all-game-ou': 1.78,
  'points+rebounds-all-game-ou': 1.72,
  'points+rebounds+assists-all-game-ou': 1.67,
  'points+assists-all-game-ou': 1.63,
  'rebounds-all-game-ou': 1.12,
  'rebounds+assists-all-game-ou': 1.14,
  'assists-all-game-ou': 1.11,
  'threePointersMade-all-game-ou': 1.19,
};
/** A player line counts as moved after a quarter of that distance: two points at 13.5, one rebound at 5.5. */
const PLAYER_STEP_SHARE = 0.25;
/** Other player lines are not measured. Five in a hundred keeps half a yard from counting. */
const UNMEASURED_PLAYER_STEP_SHARE = 0.05;
const MIN_PLAYER_STEP = 0.5;
/** One book is enough only when no other listed book has the market, and the line moved this much further. */
const ONE_BOOK_STEPS = 2;
/** A moneyline is judged by its chance of winning: ten cents means far more at -110 than at -425. */
const MONEYLINE_STEP = 0.03;
export const LINE_MIN_BOOKS = 2;
/** The books the SGO collector stores, PRIORITY_BOOKMAKERS in its fetcher. A test compares the two. */
export const LINE_UPDATE_BOOKS = ['pinnacle', 'draftkings', 'fanduel', 'betmgm', 'fanatics', 'bet365', 'bovada'] as const;
/** The collector checks every five minutes. An older price is not called current. */
const MAX_AGE_MS = 15 * 60_000;
const MAX_CLOCK_SKEW_MS = 60_000;

/** The feed's own names for the market. Only a player line needs them. */
export interface PickMarket {
  sport: string | null;
  providerMarketKey: string;
}

/** Games where one of the two teams wins, or a tie returns both bets. A soccer draw loses both. */
export const TWO_WAY_SPORTS: ReadonlySet<string> = new Set(['NBA', 'NCAAB', 'NFL', 'NCAAF', 'NHL', 'MLB']);
/** Of those, the ones where a game can end tied, overtime included. */
export const TIE_SPORTS: ReadonlySet<string> = new Set(['NFL']);

/** How far this player usually finishes from this line, or null when that has not been measured. */
export function playerResultSpread(market: PickMarket | undefined, line: number): number | null {
  const spread = market?.sport === 'NBA' && Object.hasOwn(NBA_RESULT_SPREAD, market.providerMarketKey)
    ? NBA_RESULT_SPREAD[market.providerMarketKey]! : null;
  return spread === null || !(line > 0) ? null : spread * Math.sqrt(line);
}

/**
 * How often a result lands between two lines this far apart, with the market's number in the middle.
 * The area under a normal curve, so it only grows with the gap. (Abramowitz and Stegun 7.1.26.)
 */
export function chanceBetween(gap: number, spread: number): number {
  const x = Math.abs(gap) / (2 * Math.SQRT2 * spread);
  const t = 1 / (1 + 0.3275911 * x);
  const series = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return 1 - series * Math.exp(-x * x);
}

function playerLineStep(market: PickMarket | undefined, line: number): number {
  const spread = playerResultSpread(market, line);
  return Math.max(MIN_PLAYER_STEP, spread === null ? UNMEASURED_PLAYER_STEP_SHARE * Math.abs(line) : PLAYER_STEP_SHARE * spread);
}

const none = (reason: string): PickLineUpdate => ({ state: 'none', reason });
const signed = (value: number) => (value > 0 ? `+${value}` : `${value}`);

export function evaluatePickLine(
  position: PublishedPickPosition,
  offers: readonly CurrentBookOffer[],
  now: Date,
  market?: PickMarket,
): PickLineUpdate {
  const current = currentQuotes(position, offers, now);
  // A book that stopped pricing the market still has its old row here, so it still counts as listed.
  const onlyBook = position.marketType === 'player_prop' && current.length === 1
    && new Set(offers.flatMap((offer) => offer.bookmakerKey ?? [])).size === 1;
  if (current.length < LINE_MIN_BOOKS && !onlyBook) return none('fewer than two books have a current price');
  const numbers = current.map((quote) => quote.line ?? quote.odds);

  if (position.marketType === 'moneyline') {
    const posted = impliedChance(position.odds);
    if (posted === null) return none('the pick has no usable price');
    // Compared by chance: American prices do not sort through +100 and -100.
    const market = middleBook(numbers, position.odds, (price) => impliedChance(price)!);
    const change = impliedChance(market)! - posted;
    if (Math.abs(change) < MONEYLINE_STEP) return none('the price is close to the posted one');
    return {
      state: 'moved', pickNumber: change > 0 ? 'better' : 'worse',
      marketNumber: signed(market), postedNumber: signed(position.odds), books: current.length,
    };
  }

  if (position.line === null || !Number.isFinite(position.line)) return none('the pick has no line');
  const middle = middleBook(numbers, position.line, (line) => line);
  const change = middle - position.line;
  const step = position.marketType === 'player_prop' ? playerLineStep(market, position.line) : LINE_STEP[position.marketType];
  if (Math.abs(change) < step * (onlyBook ? ONE_BOOK_STEPS : 1)) return none('the line is close to the posted one');
  // An over wants a low number. An under, and a spread seen from its own team, want a high one.
  const wantsLow = position.marketType !== 'spread' && position.side === 'over';
  return {
    state: 'moved', pickNumber: change > 0 === wantsLow ? 'better' : 'worse',
    marketNumber: showLine(position, middle), postedNumber: showLine(position, position.line), books: current.length,
    ...(onlyBook ? { onlyBook: bookName(current[0]!.bookmakerKey) } : {}),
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

export interface PickQuote {
  /** From the pick's own side. Null for a moneyline. */
  line: number | null;
  odds: number;
}
export type BookQuote = PickQuote & { bookmakerKey: string; observedAt: string };

/** The newest usable price from each book. A row with no book is an average nobody can bet. */
export function currentQuotes(position: PublishedPickPosition, offers: readonly CurrentBookOffer[], now: Date): BookQuote[] {
  const byBook = new Map<string, { quote: BookQuote; at: number }>();
  for (const offer of offers) {
    const at = Date.parse(offer.observedAt ?? '');
    const age = now.getTime() - at;
    if (!offer.bookmakerKey || !(age <= MAX_AGE_MS && age >= -MAX_CLOCK_SKEW_MS)) continue;
    const odds = position.side === 'over' ? offer.overOdds : offer.underOdds;
    if (odds === null || impliedChance(odds) === null) continue;
    let line = position.marketType === 'moneyline' ? null : offer.line;
    if (position.marketType !== 'moneyline' && (line === null || !Number.isFinite(line))) continue;
    if (line !== null && position.marketType === 'spread' && position.side === 'under') line = 0 - line;
    const seen = byBook.get(offer.bookmakerKey);
    if (!seen || at > seen.at) byBook.set(offer.bookmakerKey, { quote: { line, odds, bookmakerKey: offer.bookmakerKey, observedAt: offer.observedAt! }, at });
  }
  return [...byBook.values()].map((entry) => entry.quote);
}

export function bookName(key: string): string {
  return V1_REFERENCE_DATA.sportsbooks.find((book) => book.id === key)?.name ?? key;
}

function showLine(position: PublishedPickPosition, line: number): string {
  if (position.marketType === 'spread') return line === 0 ? 'PK' : signed(line);
  return `${position.side === 'over' ? 'Over' : 'Under'} ${line}`;
}

export function showQuote(position: PublishedPickPosition, quote: PickQuote): string {
  return quote.line === null ? signed(quote.odds) : `${showLine(position, quote.line)} at ${signed(quote.odds)}`;
}

/** Points between the pick's number and the other side's, seen from that side. Above zero, some results win both. */
export function easierGap(position: PublishedPickPosition, otherLine: number | null): number {
  if (position.marketType === 'moneyline' || position.line === null || otherLine === null) return 0;
  if (position.marketType === 'spread') return position.line + otherLine;
  return position.side === 'over' ? otherLine - position.line : position.line - otherLine;
}

/** Above zero when `left` is easier for the pick, first by line, then by price. */
function easier(position: PublishedPickPosition, left: PickQuote, right: PickQuote): { line: number; price: number } {
  const wantsLow = position.marketType !== 'spread' && position.side === 'over';
  const line = Math.sign((left.line ?? 0) - (right.line ?? 0));
  return { line: wantsLow ? 0 - line : line, price: Math.sign(impliedChance(right.odds)! - impliedChance(left.odds)!) };
}

/**
 * "Good down to": the worst number the capper said they would still take, saved with the pick by
 * Smart Form. Null when there is none, or when it can't be used. It is never worked out for the
 * capper, and the form's own rule holds: a limit easier than the pick is a typing mistake.
 */
export function readGoodDownTo(position: PublishedPickPosition, metadata: unknown): PickQuote | null {
  const saved = (metadata as { goodDownTo?: { line?: unknown; odds?: unknown } | null } | null)?.goodDownTo;
  const odds = saved?.odds;
  if (typeof odds !== 'number' || impliedChance(odds) === null || impliedChance(position.odds) === null) return null;
  if (position.marketType === 'moneyline') {
    const limit = { line: null, odds };
    return saved?.line === null && easier(position, limit, position).price <= 0 ? limit : null;
  }
  const line = saved?.line;
  if (typeof line !== 'number' || !Number.isFinite(line) || position.line === null || !Number.isFinite(position.line)) return null;
  const { line: byLine, price } = easier(position, { line, odds }, position);
  return byLine < 0 || (byLine === 0 && price <= 0) ? { line, odds } : null;
}

/**
 * The capper's own limit in words, such as `Over 28.5 at -120`, for a pick as it is delivered.
 * Null when the pick has none or it can't be used.
 */
export function goodDownToText(pick: { line: unknown; odds: unknown; metadata: unknown }): string | null {
  const { marketType, overUnder } = (pick.metadata ?? {}) as { marketType?: unknown; overUnder?: unknown };
  if (typeof marketType !== 'string' || typeof pick.odds !== 'number') return null;
  const family = /moneyline$/u.test(marketType) ? 'moneyline' : /spread$/u.test(marketType) ? 'spread' : 'total';
  if (family === 'total' && overUnder !== 'over' && overUnder !== 'under') return null;
  const position: PublishedPickPosition = {
    marketType: family,
    side: overUnder === 'under' ? 'under' : 'over',
    line: family === 'moneyline' || typeof pick.line !== 'number' ? null : pick.line,
    odds: pick.odds,
  };
  const limit = readGoodDownTo(position, pick.metadata);
  return limit ? showQuote(position, limit) : null;
}

/** `within`: a book still offers the limit, the posted number, or better. `past`: every book is worse than the limit. */
export type GoodDownToStatus =
  | { state: 'within' | 'past'; limit: string; best: string; book: string; books: number }
  | { state: 'unknown' };

/** Says nothing when a book's line and price moved in opposite ways: which is better is the capper's call. */
export function evaluateGoodDownTo(
  position: PublishedPickPosition,
  limit: PickQuote,
  offers: readonly CurrentBookOffer[],
  now: Date,
): GoodDownToStatus {
  const current = currentQuotes(position, offers, now);
  const asGood = (quote: PickQuote, than: PickQuote) => {
    const { line, price } = easier(position, quote, than);
    return line >= 0 && price >= 0;
  };
  const within = current.filter((quote) => asGood(quote, limit) || asGood(quote, position));
  const past = current.length >= LINE_MIN_BOOKS && current.every((quote) => !asGood(quote, limit) && asGood(limit, quote));
  if (within.length === 0 && !past) return { state: 'unknown' };
  const best = [...(past ? current : within)].sort((left, right) => {
    const { line, price } = easier(position, right, left);
    return line || price || left.bookmakerKey.localeCompare(right.bookmakerKey);
  })[0]!;
  return {
    state: past ? 'past' : 'within', limit: showQuote(position, limit), best: showQuote(position, best),
    book: bookName(best.bookmakerKey),
    books: current.length,
  };
}

export const SKIP_TEXT = 'Skip it. No book we checked still has the posted bet.';
/** True of a harder line at every book, and of a worse price at the same line. */
export const BETTER_NUMBER_TEXT = 'If you got the posted bet, your number is better than any we found now.';

/** What members read when every book has gone past the capper's own limit. */
export function pastGoodDownToText(
  selection: string,
  status: { limit: string; best: string; book: string; books: number },
  posted: string,
): { title: string; text: string } {
  return {
    title: `Too late to bet · ${selection}`,
    text: `Posted: ${posted}. Best of ${status.books} books now: ${status.best} (${status.book}).\n`
      + `Haven't bet it? ${SKIP_TEXT} The capper's limit was ${status.limit}.\n`
      + `Already bet it? ${BETTER_NUMBER_TEXT}`,
  };
}
