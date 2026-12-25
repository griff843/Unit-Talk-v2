/**
 * WORK-2026122531: is a published pick still good at the prices books offer now?
 *
 * Pure: no I/O, no environment, no clock. A price counts as still good only when it is at
 * least as good as the pick's posted number, or as good as the limit its capper set. This
 * says nothing about value against a fair price and never invents a limit. Sides and lines
 * follow `PublishedPickPosition`.
 */
import type { PublishedPickPosition } from './published-pick-update.js';

export interface PickQuote {
  /** The line from the pick's own side. Null for moneylines. */
  line: number | null;
  /** American price. */
  odds: number;
}

/** One book's current price, in the stored offer convention (home line for spreads). */
export interface CurrentBookPrice {
  bookmakerKey: string;
  line: number | null;
  overOdds: number | null;
  underOdds: number | null;
  observedAt: string;
}

/** `mixed`: the line and the price disagree, so neither quote is plainly better. */
export type QuoteComparison = 'better' | 'same' | 'worse' | 'mixed';

export interface PickPriceOffer extends PickQuote {
  bookmakerKey: string;
  observedAt: string;
}

export type PickPriceStatus =
  | { state: 'still-good'; best: PickPriceOffer; basis: 'posted' | 'limit' }
  /** Every current price is plainly worse than the pick's number and limit. */
  | { state: 'moved'; best: PickPriceOffer }
  /** The line changed and the price changed the other way. No claim is made. */
  | { state: 'unclear'; best: PickPriceOffer }
  | { state: 'closed' }
  | { state: 'unavailable'; reason: string };

export interface EvaluatePickPriceInput {
  position: PublishedPickPosition;
  /** The worst number the capper would still take. Null when the capper set none. */
  limit: PickQuote | null;
  prices: readonly CurrentBookPrice[];
  startsAt: string | null;
  now: Date;
  /** A price seen longer ago than this is not current. */
  maxAgeMs: number;
}

/** Clocks may differ slightly; a price from further ahead than this is not trusted. */
const MAX_CLOCK_SKEW_MS = 60_000;

/** Profit on a one unit stake. Null for a price that is not a real American price. */
function profitPerUnit(odds: number): number | null {
  if (!Number.isFinite(odds) || Math.abs(odds) < 100) return null;
  return odds > 0 ? odds / 100 : 100 / -odds;
}

function usableQuote(position: PublishedPickPosition, quote: PickQuote): boolean {
  if (profitPerUnit(quote.odds) === null) return false;
  return position.marketType === 'moneyline' || (quote.line !== null && Number.isFinite(quote.line));
}

/** Above zero when `left` has the easier line for the pick. */
function compareLines(position: PublishedPickPosition, left: PickQuote, right: PickQuote): number {
  if (position.marketType === 'moneyline') return 0;
  const difference = left.line! - right.line!;
  // An over wants a lower line. An under, and a spread seen from its own side, want a higher one.
  const wantsLower = position.marketType !== 'spread' && position.side === 'over';
  return Math.sign(wantsLower ? -difference : difference);
}

/** Compares two usable quotes for the same pick. */
export function comparePickQuotes(
  position: PublishedPickPosition,
  left: PickQuote,
  right: PickQuote,
): QuoteComparison {
  if (!usableQuote(position, left) || !usableQuote(position, right)) {
    throw new RangeError('both quotes need a real price, and a line unless the pick is a moneyline');
  }
  const line = compareLines(position, left, right);
  const price = Math.sign(profitPerUnit(left.odds)! - profitPerUnit(right.odds)!);
  if (line === 0 && price === 0) return 'same';
  if (line >= 0 && price >= 0) return 'better';
  if (line <= 0 && price <= 0) return 'worse';
  return 'mixed';
}

function offerForPick(position: PublishedPickPosition, price: CurrentBookPrice): PickPriceOffer | null {
  const odds = position.side === 'over' ? price.overOdds : price.underOdds;
  if (odds === null) return null;
  let line = position.marketType === 'moneyline' ? null : price.line;
  // Stored spreads are the home line; the away line is its opposite.
  if (line !== null && position.marketType === 'spread' && position.side === 'under') line = 0 - line;
  const offer = { line, odds, bookmakerKey: price.bookmakerKey, observedAt: price.observedAt };
  return usableQuote(position, offer) ? offer : null;
}

/** The posted line first, then the easier line, then the better price. */
function pickBest(position: PublishedPickPosition, offers: PickPriceOffer[]): PickPriceOffer {
  const offPostedLine = (offer: PickPriceOffer) =>
    position.marketType !== 'moneyline' && offer.line !== position.line ? 1 : 0;
  return [...offers].sort(
    (left, right) =>
      offPostedLine(left) - offPostedLine(right) ||
      compareLines(position, right, left) ||
      profitPerUnit(right.odds)! - profitPerUnit(left.odds)! ||
      left.bookmakerKey.localeCompare(right.bookmakerKey),
  )[0]!;
}

export function evaluatePickPrice(input: EvaluatePickPriceInput): PickPriceStatus {
  const { position, limit } = input;
  const now = input.now.getTime();
  const startsAt = input.startsAt === null ? Number.NaN : Date.parse(input.startsAt);
  if (!Number.isFinite(startsAt)) return { state: 'unavailable', reason: 'the start time is unknown' };
  if (now >= startsAt) return { state: 'closed' };

  const posted: PickQuote = { line: position.line, odds: position.odds };
  if (!usableQuote(position, posted)) {
    return { state: 'unavailable', reason: 'the pick has no usable posted price' };
  }
  if (limit !== null && !usableQuote(position, limit)) {
    return { state: 'unavailable', reason: "the capper's limit is not a usable price" };
  }

  const offers = input.prices.flatMap((price) => {
    const age = now - Date.parse(price.observedAt);
    if (!Number.isFinite(age) || age > input.maxAgeMs || age < -MAX_CLOCK_SKEW_MS) return [];
    const offer = offerForPick(position, price);
    return offer ? [offer] : [];
  });
  if (offers.length === 0) return { state: 'unavailable', reason: 'no current price for this pick' };

  const atLeast = (quote: PickQuote) =>
    offers.filter((offer) => ['better', 'same'].includes(comparePickQuotes(position, offer, quote)));
  const asPosted = atLeast(posted);
  if (asPosted.length > 0) {
    return { state: 'still-good', best: pickBest(position, asPosted), basis: 'posted' };
  }
  const withinLimit = limit === null ? [] : atLeast(limit);
  if (withinLimit.length > 0) {
    return { state: 'still-good', best: pickBest(position, withinLimit), basis: 'limit' };
  }
  const unclear = offers.filter(
    (offer) =>
      comparePickQuotes(position, offer, posted) === 'mixed' &&
      (limit === null || comparePickQuotes(position, offer, limit) === 'mixed'),
  );
  return unclear.length > 0
    ? { state: 'unclear', best: pickBest(position, unclear) }
    : { state: 'moved', best: pickBest(position, offers) };
}

const BOOK_NAMES: Record<string, string> = {
  pinnacle: 'Pinnacle',
  draftkings: 'DraftKings',
  fanduel: 'FanDuel',
  betmgm: 'BetMGM',
  fanatics: 'Fanatics',
  bet365: 'bet365',
  bovada: 'Bovada',
};

function formatQuote(position: PublishedPickPosition, quote: PickQuote): string {
  const odds = quote.odds > 0 ? `+${quote.odds}` : `${quote.odds}`;
  if (position.marketType === 'moneyline') return odds;
  if (position.marketType === 'spread') {
    const line = quote.line === 0 ? 'PK' : quote.line! > 0 ? `+${quote.line}` : `${quote.line}`;
    return `${line} (${odds})`;
  }
  return `${position.side === 'over' ? 'Over' : 'Under'} ${quote.line} (${odds})`;
}

/**
 * The status as member text. The time is a Discord relative timestamp, so the age stays
 * true on a message that is not edited again.
 */
export function formatPickPriceStatus(
  position: PublishedPickPosition,
  limit: PickQuote | null,
  status: PickPriceStatus,
): string {
  if (status.state === 'closed') return 'Closed: the game has started.';
  if (status.state === 'unavailable') return 'Current price unavailable.';
  const { best } = status;
  const now = `${formatQuote(position, best)} at ${BOOK_NAMES[best.bookmakerKey] ?? best.bookmakerKey}`;
  const headline = {
    'still-good': `Still good: ${now}`,
    moved: `Price moved: now ${now}`,
    unclear: `Line changed: now ${now}`,
  }[status.state];
  return [
    headline,
    `Posted: ${formatQuote(position, { line: position.line, odds: position.odds })}`,
    ...(limit ? [`Good down to: ${formatQuote(position, limit)}`] : []),
    `Price seen <t:${Math.floor(Date.parse(best.observedAt) / 1000)}:R>`,
  ].join('\n');
}
