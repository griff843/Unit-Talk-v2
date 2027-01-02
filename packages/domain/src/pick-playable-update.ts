import { americanToImpliedProbability } from './hedge-detection.js';
import {
  BETTER_NUMBER_TEXT, bookName, chanceBetween, currentQuotes, easierGap, evaluateGoodDownTo, evaluatePickLine, LINE_MIN_BOOKS, playerResultSpread, showQuote, SKIP_TEXT, TWO_WAY_SPORTS,
  type BookQuote, type CurrentBookOffer, type PickMarket, type PublishedPickPosition,
} from './pick-line-update.js';

/**
 * Has the market moved so far that a published pick is no longer worth betting?
 *
 * Pure. Line and price are judged together, as chance of winning. Two different things can happen:
 * - `late`: the market moved towards the pick, and no book has a number worth taking any more.
 *   A bet already placed at the posted number is the better one.
 * - `turned`: the market moved against the pick, so the posted price asks for more wins than the
 *   market now expects.
 */
export type PickPlayableUpdate =
  | { state: 'late' | 'turned'; posted: string; now: string; book: string; books: number;
      /** How much harder (`late`) or easier (`turned`) the bet is now, as chance. Null when this line is not measured. */
      change: number | null;
      /** `turned`: the market's own chance for the posted bet, without the books' fees. */
      fair: number | null; needed: number;
      /** What the price now has to win to break even. Null when the line moved too, because then it isn't the same bet. */
      breakEven: number | null;
      /** `turned`: what is better for our side at that book than what was posted. */
      gain?: 'number' | 'price';
      /** The estimate also rests on how NBA players' past results spread around a line, not on prices alone. */
      pastResults: boolean;
      /** `turned`: what betting the other side would do for someone who has the posted bet. Null when no book we checked has a price on it. */
      otherSide?: OtherSide | null }
  | { state: 'none'; reason: string };

export interface OtherSide {
  /** The book that has it, when it isn't the one named for our side. */
  book: string | null;
  /** Over or Under. Null for spreads and moneylines. */
  side: 'Over' | 'Under' | null;
  /** Its line, from that side. Null for moneylines. */
  line: number | null;
  /** A draw can lose both bets: a moneyline in a sport that is not known to return a tie. */
  draw: boolean;
  /** At every price we have, both bets together cost at least what one of them pays back. */
  noSplitWins: boolean;
  /** First and last result on which both bets lose. Null when there is none. For a spread it is our side's margin. */
  bothLose: [first: number, last: number] | null;
}

/**
 * Chance lost before it is too late to bet, when the capper saved no "Good down to". A capper who
 * wins 54.5 in 100 at -110 has about two to spare, and winning bettors stop when that is gone.
 * PROVISIONAL, like TURNED_LIMIT: both wait for the silent test on real picks.
 */
export const LATE_LIMIT = 0.02;
/** A move against the pick needs more: on NBA player lines about half of such a move held up in the results. */
export const TURNED_LIMIT = 0.03;
/** One book is enough only when no other listed book has the player line, and it moved this much further. */
const ONE_BOOK_LIMITS = 2;

const none = (reason: string): PickPlayableUpdate => ({ state: 'none', reason });
const chanceOf = (odds: number) => americanToImpliedProbability(odds)!;

/** Points the line is harder than the posted one, from the pick's own side. */
function harderBy(position: PublishedPickPosition, line: number): number {
  if (position.marketType === 'spread') return position.line! - line;
  return position.side === 'over' ? line - position.line! : position.line! - line;
}

/**
 * The bet that gets off the pick, from a price a book really has: the same book's, or else the one
 * that is easiest to win. Results are whole numbers. Each bet loses only past its own line, and on
 * the line it is returned.
 */
function otherSideOf(
  position: PublishedPickPosition,
  named: BookQuote,
  offers: readonly CurrentBookOffer[],
  now: Date,
  market?: PickMarket,
): OtherSide | null {
  const { marketType } = position;
  const against: PublishedPickPosition = { ...position, side: position.side === 'over' ? 'under' : 'over' };
  const quotes = currentQuotes(against, offers, now);
  const found = quotes.find((quote) => quote.bookmakerKey === named.bookmakerKey) ?? [...quotes].sort((left, right) =>
    easierGap(position, right.line) - easierGap(position, left.line) || chanceOf(left.odds) - chanceOf(right.odds))[0];
  if (!found) return null;
  // The same line, seen from our side.
  const line = found.line !== null && marketType === 'spread' ? 0 - found.line : found.line;
  const shared = {
    book: found.bookmakerKey === named.bookmakerKey ? null : bookName(found.bookmakerKey),
    side: marketType === 'spread' || marketType === 'moneyline' ? null : position.side === 'over' ? 'Under' as const : 'Over' as const,
    line: found.line,
    draw: marketType === 'moneyline' && !TWO_WAY_SPORTS.has(market?.sport ?? ''),
    noSplitWins: quotes.every((quote) => easierGap(position, quote.line) <= 0 && chanceOf(quote.odds) + chanceOf(position.odds) >= 1),
  };
  const posted = position.line;
  if (line === null || posted === null || harderBy(position, line) >= 0) return { ...shared, bothLose: null };
  const [low, high] = marketType === 'spread' ? [0 - line, 0 - posted] : [Math.min(line, posted), Math.max(line, posted)];
  const [first, last] = [Math.floor(low) + 1, Math.ceil(high) - 1];
  return { ...shared, bothLose: first <= last ? [first, last] : null };
}

/** Chance of winning lost to the line alone. Null when nobody has measured what a point is worth here. */
function lineCost(position: PublishedPickPosition, line: number | null, market?: PickMarket): number | null {
  if (line === null || line === position.line) return 0;
  const spread = position.marketType === 'player_prop' ? playerResultSpread(market, position.line!) : null;
  if (spread === null) return null;
  const gap = harderBy(position, line);
  return Math.sign(gap) * chanceBetween(gap, spread);
}

export function evaluatePickPlayable(
  position: PublishedPickPosition,
  offers: readonly CurrentBookOffer[],
  now: Date,
  market?: PickMarket,
): PickPlayableUpdate {
  if (!Number.isFinite(position.odds) || Math.abs(position.odds) < 100) return none('the pick has no usable price');
  if (position.marketType !== 'moneyline' && (position.line === null || !Number.isFinite(position.line))) return none('the pick has no line');
  const current = currentQuotes(position, offers, now);
  const onlyBook = position.marketType === 'player_prop' && current.length === 1
    && new Set(offers.flatMap((offer) => offer.bookmakerKey ?? [])).size === 1;
  if (current.length < LINE_MIN_BOOKS && !onlyBook) return none('fewer than two books have a current price');

  const needed = chanceOf(position.odds);
  const said = (state: 'late' | 'turned', quote: BookQuote, change: number | null, fair: number | null = null): PickPlayableUpdate => ({
    state, posted: showQuote(position, position), now: showQuote(position, quote), book: bookName(quote.bookmakerKey),
    books: current.length, change, fair, needed,
    breakEven: quote.line === position.line ? chanceOf(quote.odds) : null,
    pastResults: change !== null && (state === 'late' ? [quote] : current).some((one) => one.line !== position.line),
    ...(state === 'turned' ? { gain: quote.line !== null && harderBy(position, quote.line) < 0 ? 'number' as const : 'price' as const, otherSide: otherSideOf(position, quote, offers, now, market) } : {}),
  });
  const measured = current.flatMap((quote) => {
    const line = lineCost(position, quote.line, market);
    return line === null ? [] : [{ quote, lost: line + chanceOf(quote.odds) - needed }];
  }).sort((left, right) => left.lost - right.lost);

  if (measured.length === current.length) {
    const times = onlyBook ? ONE_BOOK_LIMITS : 1;
    const best = measured[0]!;
    const toughest = measured[measured.length - 1]!;
    // Still worth betting while one book has the number, so the best book decides.
    if (best.lost >= LATE_LIMIT * times) return said('late', best.quote, best.lost);
    if (toughest.lost <= -TURNED_LIMIT * times) {
      const fair = fairChance(position, offers, now, market);
      // The capper may simply have taken a better number than the rest. Then nothing has turned.
      if (fair !== null && fair >= needed) return none('the posted price still pays for its chance');
      return said('turned', toughest.quote, 0 - toughest.lost, fair);
    }
    return none('the bet is about as good as when it was posted');
  }

  // A line nobody has measured: the size of the move decides, and every book must agree on the direction.
  // What a point is worth here is unknown, so nothing is said when a price moved the other way to pay for it.
  const moved = evaluatePickLine(position, offers, now, market);
  if (moved.state === 'none') return none(moved.reason);
  const byLine = [...current].sort((left, right) =>
    harderBy(position, left.line!) - harderBy(position, right.line!) || chanceOf(left.odds) - chanceOf(right.odds));
  if (moved.pickNumber === 'better') {
    const best = byLine[0]!;
    if (current.some((quote) => chanceOf(quote.odds) <= needed - LATE_LIMIT)) return none('a better price may pay for the line');
    const gone = onlyBook || evaluateGoodDownTo(position, { line: position.line, odds: position.odds }, offers, now).state === 'past';
    return gone && harderBy(position, best.line!) > 0 ? said('late', best, null) : none('a book still has the posted number');
  }
  if (current.some((quote) => chanceOf(quote.odds) >= needed + LATE_LIMIT)) return none('a worse price may pay for the line');
  const toughest = byLine[byLine.length - 1]!;
  return harderBy(position, toughest.line!) < 0 ? said('turned', toughest, null) : none('a book still has the posted number');
}

/** The middle book's chance for the posted bet, with the fees taken out. Null when it can't be worked out. */
function fairChance(position: PublishedPickPosition, offers: readonly CurrentBookOffer[], now: Date, market?: PickMarket): number | null {
  const other = currentQuotes({ ...position, side: position.side === 'over' ? 'under' : 'over' }, offers, now);
  const chances = currentQuotes(position, offers, now).flatMap((quote) => {
    const against = other.find((found) => found.bookmakerKey === quote.bookmakerKey);
    const line = lineCost(position, quote.line, market);
    if (!against || line === null) return [];
    const [mine, theirs] = [chanceOf(quote.odds), chanceOf(against.odds)];
    return [mine / (mine + theirs) + line];
  }).sort((left, right) => left - right);
  return chances.length === 0 ? null : chances[Math.floor(chances.length / 2)]!;
}

/** A book's own move counts from this size, and this many books must make it between two readings. */
const TOGETHER_STEP = 0.03;
const TOGETHER_BOOKS = 3;
/** Two readings further apart than this can't show that books moved together. */
export const TOGETHER_WITHIN_MS = 12 * 60_000;

/**
 * Did several books make the same move between two readings? On stored NBA prices the other books
 * followed a lone book about 19 times in 100 and three together about 36, whether or not Pinnacle
 * was one of them. It can mean respected money or news. Nothing here can tell which.
 */
export function booksMovedTogether(
  position: PublishedPickPosition,
  before: readonly BookQuote[],
  after: readonly BookQuote[],
  direction: 'late' | 'turned',
  market?: PickMarket,
): boolean {
  const sign = direction === 'late' ? 1 : -1;
  const moved = after.filter((quote) => {
    const was = before.find((found) => found.bookmakerKey === quote.bookmakerKey);
    if (!was) return false;
    const price = chanceOf(quote.odds) - chanceOf(was.odds);
    if (quote.line === was.line) return sign * price >= TOGETHER_STEP;
    const [from, to] = [lineCost(position, was.line, market), lineCost(position, quote.line, market)];
    // Not measured: the line's direction is all there is.
    if (from === null || to === null) return sign * (harderBy(position, quote.line!) - harderBy(position, was.line!)) > 0;
    return sign * (to - from + price) >= TOGETHER_STEP;
  });
  return moved.length >= TOGETHER_BOOKS;
}

/** The only reason a line update ever gives. It never says "sharp money": that is not measured. */
export const BOOKS_TOGETHER_TEXT = "Several books moved together. That can mean respected money or news. We can't tell which";

/** Chance as members read it. */
export const inHundred = (chance: number) => Math.max(1, Math.round(chance * 100));

/** "26", "26 or 27", "26 to 29". */
export const resultRange = ([first, last]: readonly [number, number]) =>
  first === last ? `${first}` : `${first} ${last === first + 1 ? 'or' : 'to'} ${last}`;

/** For someone who has the posted bet. Every sentence holds for any stake on either side. */
function alreadyHave(other: OtherSide | null | undefined): string {
  if (!other) return 'No book we checked has a price on the other side now.';
  const { line } = other;
  const side = other.side ? `${other.side} ${line}`
    : line === null ? 'the other side' : `the other side at ${line === 0 ? 'PK' : line > 0 ? `+${line}` : line}`;
  const lose = other.bothLose ? other.side ? ` If it lands on ${resultRange(other.bothLose)}, you lose both.`
    : ' If the margin lands between the two numbers, you lose both.'
    : other.draw ? ' A draw can lose both.' : '';
  return `Ride it out, or get off it by betting ${side}${other.book ? ` at ${other.book}` : ''} too. That makes a loss smaller if the other side wins, and takes away from a win if ours does.${lose}${
    other.noSplitWins ? " At the prices we found, no split comes out ahead whichever side wins." : ''}`;
}

/** What members read. It gives the numbers behind the warning and claims no result. */
export function pickPlayableText(
  selection: string,
  update: Exclude<PickPlayableUpdate, { state: 'none' }>,
  together = false,
): { title: string; text: string } {
  const only = update.books === 1 ? ` Only ${update.book} has this line, now ${update.now}.` : null;
  const source = update.pastResults ? "the books' odds and past NBA results" : "the books' odds";
  if (update.state === 'late') {
    // A price alone is exact math. A moved line needs an estimate, and some lines nobody has measured.
    const why = update.change === null ? ''
      : update.breakEven !== null ? ` It now has to win ${inHundred(update.breakEven)} in 100 to break even, up from ${inHundred(update.needed)}.`
        : ` From ${source}, we estimate betting it now costs ${inHundred(update.change)} wins in 100.`;
    return {
      title: `Too late to bet · ${selection}`,
      text: `Posted: ${update.posted}.${only ?? ` Best of ${update.books} books now: ${update.now} (${update.book}).`}\n`
        + `Haven't bet it? ${SKIP_TEXT}${why}\nAlready bet it? ${update.change === null || update.breakEven !== null ? BETTER_NUMBER_TEXT
          : 'If you got the posted bet, we estimate it is better than any we found now.'}${together ? `\n${BOOKS_TOGETHER_TEXT}.` : ''}`,
    };
  }
  const every = update.books === 2 ? 'Both books' : `All ${update.books} books`;
  return {
    title: `Market turned · ${selection}`,
    text: `Posted: ${update.posted}.${only ?? ` ${every} we checked are easier now, such as ${update.now} (${update.book}).`} ${
      update.fair === null ? 'No book we checked still has our number.'
        : `From ${source}, we estimate the posted bet wins ${inHundred(update.fair)} in 100. At the posted price it needs ${inHundred(update.needed)} to break even.`
    }\nHaven't bet it? ${update.now} is ${update.gain === 'number' ? 'an easier number' : 'a better price'} than ours, but that alone isn't a reason to bet. Check the news first. ${together ? BOOKS_TOGETHER_TEXT : "We don't know why it moved"}.\n`
      + `Already bet it? ${alreadyHave(update.otherSide)}`,
  };
}
