import { americanToImpliedProbability } from './hedge-detection.js';
import {
  bookName, currentQuotes, easierGap, playerResultSpread, showQuote,
  type CurrentBookOffer, type PickMarket, type PublishedPickPosition,
} from './pick-line-update.js';

/**
 * Is there a price on the other side of a published pick that is worth knowing about?
 *
 * Pure. A moved line alone is not enough. Betting both sides costs the books' fees whenever only
 * one side wins, so most gaps lose money. Two cases are worth a message:
 * - `both`: a range of results wins both bets, and it is likely enough to pay for the fees.
 * - `covered`: the two prices together cost less than they pay, whatever happens.
 */
export type PickHedgeUpdate =
  | { state: 'both'; other: string; book: string; posted: string; wins: number[]; chance: number; cost: number }
  | { state: 'covered'; other: string; book: string; posted: string; cost: number }
  | { state: 'none'; reason: string };

/** One book's price can be a mistake or already gone. */
const MIN_BOOKS = 2;
/** At least this likely that both win, and at least this much more likely than the fees cost. */
const MIN_BOTH_CHANCE = 0.1;
const MIN_MARGIN = 0.03;
/** Both sides together pay at least this much more than they cost. */
const MIN_COVERED = 0.02;
/** The height of a normal curve at its middle. */
const PEAK = 1 / Math.sqrt(2 * Math.PI);

/** Games where one of the two teams wins, or a tie returns both bets. A soccer draw loses both. */
const TWO_WAY_SPORTS = new Set(['NBA', 'NCAAB', 'NFL', 'NCAAF', 'NHL', 'MLB']);

const none = (reason: string): PickHedgeUpdate => ({ state: 'none', reason });
const isHalf = (value: number) => Number.isInteger(value * 2) && !Number.isInteger(value);

export function evaluatePickHedge(
  position: PublishedPickPosition,
  offers: readonly CurrentBookOffer[],
  now: Date,
  market: PickMarket,
): PickHedgeUpdate {
  const posted = Math.abs(position.odds) >= 100 ? americanToImpliedProbability(position.odds) : null;
  if (posted === null) return none('the pick has no usable price');
  if (position.marketType !== 'moneyline' && (position.line === null || !Number.isFinite(position.line))) return none('the pick has no line');

  if (position.marketType === 'moneyline' && !TWO_WAY_SPORTS.has(market.sport ?? '')) return none('a draw can lose both sides');

  const otherSide: PublishedPickPosition = { ...position, side: position.side === 'over' ? 'under' : 'over' };
  const spread = position.marketType === 'player_prop' ? playerResultSpread(market, position.line!) : null;
  const quotes = currentQuotes(otherSide, offers, now).flatMap((quote) => {
    const gap = easierGap(position, quote.line);
    // Below zero, some results lose both bets.
    if (gap < 0) return [];
    const cost = posted + americanToImpliedProbability(quote.odds)! - 1;
    // Whole numbers can push, so only half-point lines are counted as ones both can win.
    const chance = spread !== null && gap > 0 && isHalf(position.line!) && isHalf(quote.line!)
      ? gap * PEAK / spread * Math.exp(-(gap * gap) / (8 * spread * spread)) : 0;
    return [{ quote, gap, cost, chance }];
  });
  const said = (found: (typeof quotes)[number]) => ({
    other: showQuote(otherSide, found.quote), book: bookName(found.quote.bookmakerKey),
    posted: showQuote(position, position), cost: found.cost,
  });

  const covered = quotes.filter((found) => found.cost <= -MIN_COVERED).sort((left, right) => left.cost - right.cost);
  if (covered.length >= MIN_BOOKS) return { state: 'covered', ...said(covered[0]!) };

  const both = quotes.filter((found) => found.chance >= MIN_BOTH_CHANCE && found.chance - found.cost >= MIN_MARGIN)
    .sort((left, right) => (right.chance - right.cost) - (left.chance - left.cost));
  if (both.length < MIN_BOOKS) return none('no two books offer a hedge worth its fees');
  const best = both[0]!;
  const lowest = Math.ceil(Math.min(position.line!, best.quote.line!));
  return {
    state: 'both', ...said(best), chance: best.chance,
    wins: Array.from({ length: best.gap }, (_, index) => lowest + index),
  };
}

/** What members read. It states the other price and what each result does; it never says what to bet. */
export function pickHedgeText(
  selection: string,
  hedge: Exclude<PickHedgeUpdate, { state: 'none' }>,
): { title: string; text: string } {
  const price = `From our posted ${hedge.posted}: ${hedge.book} now has the other side, ${hedge.other}.`;
  if (hedge.state === 'covered') {
    return {
      title: `Both sides covered · ${selection}`,
      text: `${price}\nAt these two prices, splitting the money right comes out slightly ahead whoever wins.`,
    };
  }
  const first = hedge.wins[0]!;
  const last = hedge.wins[hedge.wins.length - 1]!;
  return {
    title: `Both can win · ${selection}`,
    text: `${price}\n${first === last ? `Exactly ${first}` : `Anything from ${first} to ${last}`} wins both, about ${
      Math.round(hedge.chance * 100)} times in 100. Any other result wins one and loses one.`,
  };
}
