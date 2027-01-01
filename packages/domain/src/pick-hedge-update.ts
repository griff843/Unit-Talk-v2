import { americanToImpliedProbability } from './hedge-detection.js';
import {
  bookName, chanceBetween, currentQuotes, easierGap, playerResultSpread, showQuote, TIE_SPORTS, TWO_WAY_SPORTS,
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
  | { state: 'covered'; other: string; book: string; posted: string; cost: number;
      /** For each $100 on the pick: dollars to put on the other side, and the least both bets then end up ahead. */
      against: number; ahead: number;
      /** One result returns both bets, so nothing is won: landing exactly on the line, or a tied game. */
      push: boolean }
  | { state: 'none'; reason: string };

/** One book's price can be a mistake or already gone. */
const MIN_BOOKS = 2;
/** At least this likely that both win, and at least this much more likely than the fees cost. */
const MIN_BOTH_CHANCE = 0.1;
const MIN_MARGIN = 0.03;
/**
 * Below this line the estimate is far too high. At a line of 0.5 threes it says exactly one comes
 * 45 times in 100; it came 6 times in 38 (NBA, December 28 and 29, 2026).
 */
const MIN_BOTH_LINE = 1.5;
/** Both sides together pay at least this much more than they cost. */
const MIN_COVERED = 0.02;

/**
 * What both bets cost when only one of them wins, for stakes that would pay back the same. With
 * other stakes it can be more or less, so the words always name that condition.
 */
export function hedgeCostWords(cost: number): string {
  return cost <= 0 ? 'about break even' : cost <= 0.1 ? 'a small loss' : 'a loss';
}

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
    const chance = spread !== null && gap > 0 && Math.min(position.line!, quote.line!) >= MIN_BOTH_LINE && isHalf(position.line!) && isHalf(quote.line!)
      ? chanceBetween(gap, spread) : 0;
    return [{ quote, gap, cost, chance }];
  });
  const said = (found: (typeof quotes)[number]) => ({
    other: showQuote(otherSide, found.quote), book: bookName(found.quote.bookmakerKey),
    posted: showQuote(position, position), cost: found.cost,
  });

  const covered = quotes.filter((found) => found.cost <= -MIN_COVERED).sort((left, right) => left.cost - right.cost);
  if (covered.length >= MIN_BOOKS) {
    const best = covered[0]!;
    return {
      state: 'covered', ...said(best), ...split(position.odds, best.quote.odds),
      push: position.marketType === 'moneyline' ? TIE_SPORTS.has(market.sport ?? '') : best.gap === 0 && Number.isInteger(position.line),
    };
  }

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

/** Whole dollars when they are close enough, cents when rounding would eat the gain. */
function split(postedOdds: number, otherOdds: number): { against: number; ahead: number } {
  const [posted, other] = [1 / americanToImpliedProbability(postedOdds)!, 1 / americanToImpliedProbability(otherOdds)!];
  const exact = (100 * posted) / other;
  const ahead = (against: number) => Math.min(100 * posted, against * other) - 100 - against;
  const whole = Math.round(exact);
  const against = ahead(exact) - ahead(whole) < 1 ? whole : Math.round(exact * 100) / 100;
  return { against, ahead: Math.floor(ahead(against)) };
}

/** What members read. It states the other price and what each result does; it never says what to bet. */
export function pickHedgeText(
  selection: string,
  hedge: Exclude<PickHedgeUpdate, { state: 'none' }>,
  /** No book has the posted side at a price worth taking any more. */
  late = false,
): { title: string; text: string } {
  const price = `Posted: ${hedge.posted}. Other side now: ${hedge.other} (${hedge.book}).`;
  const needs = `This needs the posted bet${late ? ". It's too late for that side now" : ''}.`;
  if (hedge.state === 'covered') {
    return {
      title: `Both sides covered · ${selection}`,
      text: `${price}\nIf you got the posted price and the other side is still there, $${
        Number.isInteger(hedge.against) ? hedge.against : hedge.against.toFixed(2)
      } on it for each $100 ends at least $${hedge.ahead} up, whichever side wins.${
        hedge.push ? ' A push returns both bets.' : ''}\n${needs}`,
    };
  }
  const first = hedge.wins[0]!;
  const last = hedge.wins[hedge.wins.length - 1]!;
  return {
    title: `Both can win · ${selection}`,
    text: `${price}\n${first === last ? `Exactly ${first}` : `${first} to ${last}`} wins both. From past NBA results, we estimate that happens ${
      Math.round(hedge.chance * 100)} times in 100. Any other result: one wins, one loses. With stakes that would pay back the same, that's ${
      hedgeCostWords(hedge.cost)}.\n${needs}`,
  };
}
