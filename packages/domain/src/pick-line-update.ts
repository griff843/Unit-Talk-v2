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
  const current = currentQuotes(position, offers, now);
  if (current.length < MIN_BOOKS) return none('fewer than two books have a current price');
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
  const market = middleBook(numbers, position.line, (line) => line);
  const change = market - position.line;
  if (Math.abs(change) < LINE_STEP[position.marketType]) return none('the line is close to the posted one');
  // An over wants a low number. An under, and a spread seen from its own team, want a high one.
  const wantsLow = position.marketType !== 'spread' && position.side === 'over';
  return {
    state: 'moved', pickNumber: change > 0 === wantsLow ? 'better' : 'worse',
    marketNumber: showLine(position, market), postedNumber: showLine(position, position.line), books: current.length,
  };
}

/** What members read. It states two numbers and which is easier; it never says what to bet. */
export function pickLineUpdateText(
  selection: string,
  update: Extract<PickLineUpdate, { state: 'moved' }>,
  goodDownTo: GoodDownToStatus = { state: 'unknown' },
): { title: string; text: string } {
  return {
    title: `Line moved · ${selection}`,
    text: `Now ${update.marketNumber}. Posted at ${update.postedNumber}.\n${
      update.pickNumber === 'better'
        ? 'The posted number is better than what most books offer now.'
        : 'The market has moved away from this pick.'}${
      goodDownTo.state === 'within'
        ? `\nGood down to ${goodDownTo.limit}: ${goodDownTo.book} has ${goodDownTo.best}.`
        : ''}`,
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

interface PickQuote {
  /** From the pick's own side. Null for a moneyline. */
  line: number | null;
  odds: number;
}
type BookQuote = PickQuote & { bookmakerKey: string };

/** The newest usable price from each book. A row with no book is an average nobody can bet. */
function currentQuotes(position: PublishedPickPosition, offers: readonly CurrentBookOffer[], now: Date): BookQuote[] {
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
    if (!seen || at > seen.at) byBook.set(offer.bookmakerKey, { quote: { line, odds, bookmakerKey: offer.bookmakerKey }, at });
  }
  return [...byBook.values()].map((entry) => entry.quote);
}

function showLine(position: PublishedPickPosition, line: number): string {
  if (position.marketType === 'spread') return line === 0 ? 'PK' : signed(line);
  return `${position.side === 'over' ? 'Over' : 'Under'} ${line}`;
}

function showQuote(position: PublishedPickPosition, quote: PickQuote): string {
  return quote.line === null ? signed(quote.odds) : `${showLine(position, quote.line)} at ${signed(quote.odds)}`;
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
  const past = current.length >= MIN_BOOKS && current.every((quote) => !asGood(quote, limit) && asGood(limit, quote));
  if (within.length === 0 && !past) return { state: 'unknown' };
  const best = [...(past ? current : within)].sort((left, right) => {
    const { line, price } = easier(position, right, left);
    return line || price || left.bookmakerKey.localeCompare(right.bookmakerKey);
  })[0]!;
  return {
    state: past ? 'past' : 'within', limit: showQuote(position, limit), best: showQuote(position, best),
    book: V1_REFERENCE_DATA.sportsbooks.find((book) => book.id === best.bookmakerKey)?.name ?? best.bookmakerKey,
    books: current.length,
  };
}

/** What members read when every book has gone past the capper's own limit. It never says what to bet. */
export function pastGoodDownToText(
  selection: string,
  status: { limit: string; best: string; book: string; books: number },
): { title: string; text: string } {
  return {
    title: `Past the capper's limit · ${selection}`,
    text: `Good down to ${status.limit}. The best of ${status.books} books we checked is now ${status.best} (${status.book}).`,
  };
}
