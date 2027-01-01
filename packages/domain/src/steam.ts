import { americanToImpliedProbability } from './hedge-detection.js';
import {
  bookName, chanceBetween, playerResultSpread, showQuote,
  type BookQuote, type CurrentBookOffer, type PickMarket, type PublishedPickPosition,
} from './pick-line-update.js';

/**
 * Steam: several books move the same bet the same way within minutes.
 *
 * Pure. It can mean respected money or news. Nothing here can tell which, so no text may call it
 * sharp money. Line and price are judged together, as chance of winning without the books' fees.
 *
 * steam/v1 is PROVISIONAL. It was chosen on stored prices of 45 NBA games (December 27, 2026 to
 * January 1, 2027), never on results: 94 in 100 such moves kept at least half their size until the
 * start, and a book that had not moved yet kept its old number for about 9 more minutes 4 times in 10.
 */
export const STEAM_MIN_BOOKS = 3;
/** A book's own move counts from this size. */
export const STEAM_STEP = 0.03;
/** Every book must have moved within this time. Two full collector rounds fit, and so do one-minute checks. */
export const STEAM_WINDOW_MS = 21 * 60_000;
/** How much better than the books that moved a leftover price must be before it is worth showing. */
export const STEAM_OPEN_EDGE = 0.03;
/** A price older than this is not called current. */
const MAX_AGE_MS = 15 * 60_000;
const MAX_CLOCK_SKEW_MS = 60_000;

/**
 * How far a full game usually finishes from its spread or total. Common published estimates, not
 * measured here, so they only size a move and are never shown to anyone.
 */
const GAME_RESULT_SPREAD: Readonly<Record<string, { spread: number; total: number }>> = {
  NBA: { spread: 12.5, total: 18 },
  NCAAB: { spread: 11, total: 17 },
  NFL: { spread: 13, total: 13.3 },
  NCAAF: { spread: 15, total: 16 },
};
const FULL_GAME_KEYS: ReadonlySet<string> = new Set(['points-all-game-sp', 'points-all-game-ou']);

export type SteamMarket = PickMarket & { marketType: PublishedPickPosition['marketType'] };

export interface Steam {
  /** The side the books moved towards. `over` is the over, or the home team. */
  side: 'over' | 'under';
  /** The books that moved, by name order. */
  moved: string[];
  /** Books compared. */
  books: number;
  /** Their middle move, as chance of winning. */
  size: number;
  /** The best number left on that side at a book that is clearly behind the others. Null when it is gone. */
  open: { bookmakerKey: string; line: number | null; odds: number; edge: number } | null;
}

interface Price { bookmakerKey: string; line: number | null; over: number; under: number }

const chanceOf = (odds: number) => americanToImpliedProbability(odds)!;
const usable = (odds: number | null): odds is number => odds !== null && Number.isFinite(odds) && Math.abs(odds) >= 100;

/** Each book's newest price with both sides. A price for one side only can be another line of the same bet. */
function prices(market: SteamMarket, offers: readonly CurrentBookOffer[], now: Date): Price[] {
  const found = new Map<string, { price: Price; at: number }>();
  for (const offer of offers) {
    const at = Date.parse(offer.observedAt ?? '');
    const age = now.getTime() - at;
    if (!offer.bookmakerKey || !(age <= MAX_AGE_MS && age >= -MAX_CLOCK_SKEW_MS)) continue;
    if (!usable(offer.overOdds) || !usable(offer.underOdds)) continue;
    const line = market.marketType === 'moneyline' ? null : offer.line;
    if (market.marketType !== 'moneyline' && (line === null || !Number.isFinite(line))) continue;
    const seen = found.get(offer.bookmakerKey);
    if (!seen || at > seen.at) found.set(offer.bookmakerKey, { at, price: { bookmakerKey: offer.bookmakerKey, line, over: offer.overOdds, under: offer.underOdds } });
  }
  return [...found.values()].map((entry) => entry.price);
}

/** What a line says about the over (or the home team), against the line `from`. Null when a point has no known worth. */
function lineWorth(market: SteamMarket, line: number | null, from: number | null): number | null {
  if (line === from || line === null || from === null) return line === from ? 0 : null;
  const game = FULL_GAME_KEYS.has(market.providerMarketKey) ? GAME_RESULT_SPREAD[market.sport ?? ''] : undefined;
  const spread = market.marketType === 'player_prop' ? playerResultSpread(market, from)
    : market.marketType === 'spread' ? game?.spread : game?.total;
  if (!spread) return null;
  const worth = Math.sign(line - from) * chanceBetween(line - from, spread);
  // A higher total means more points expected. A higher home line means a weaker home team.
  return market.marketType === 'spread' ? 0 - worth : worth;
}

const middle = (values: number[]) => {
  const sorted = [...values].sort((left, right) => left - right);
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
};

export function findSteam(
  market: SteamMarket,
  before: { offers: readonly CurrentBookOffer[]; at: Date },
  after: { offers: readonly CurrentBookOffer[]; at: Date },
): Steam | null {
  const was = new Map(prices(market, before.offers, before.at).map((price) => [price.bookmakerKey, price]));
  const current = prices(market, after.offers, after.at);
  const both = current.filter((price) => was.has(price.bookmakerKey));
  if (both.length < STEAM_MIN_BOOKS) return null;
  const lines = both.flatMap((price) => was.get(price.bookmakerKey)!.line ?? []).sort((left, right) => left - right);
  const from = lines.length > 0 ? lines[Math.floor((lines.length - 1) / 2)]! : null;
  /** The market's own chance for the over at the line `from`. */
  const fair = (price: Price) => {
    const worth = lineWorth(market, price.line, from);
    const [over, under] = [chanceOf(price.over), chanceOf(price.under)];
    return worth === null ? null : over / (over + under) + worth;
  };
  const changes = both.flatMap((price) => {
    const [then, now] = [fair(was.get(price.bookmakerKey)!), fair(price)];
    return then === null || now === null ? [] : [{ price, now, change: now - then }];
  });
  // Rounding must not decide a move of exactly this size.
  const went = (sign: 1 | -1) => changes.filter((entry) => sign * entry.change >= STEAM_STEP - 1e-9);
  const [up, down] = [went(1), went(-1)];
  // A book going the other way means they don't agree.
  if (Math.max(up.length, down.length) < STEAM_MIN_BOOKS || (up.length > 0 && down.length > 0)) return null;
  const side = up.length > 0 ? 'over' as const : 'under' as const;
  const movers = side === 'over' ? up : down;
  const target = middle(movers.map((entry) => (side === 'over' ? entry.now : 1 - entry.now)));
  const [best] = current.flatMap((price) => {
    const worth = lineWorth(market, price.line, from);
    if (worth === null) return [];
    const odds = side === 'over' ? price.over : price.under;
    return [{ bookmakerKey: price.bookmakerKey, line: price.line, odds, edge: target - chanceOf(odds) - (side === 'over' ? worth : 0 - worth) }];
  }).sort((left, right) => right.edge - left.edge || left.bookmakerKey.localeCompare(right.bookmakerKey));
  return {
    side, moved: movers.map((entry) => entry.price.bookmakerKey).sort(), books: changes.length,
    size: middle(movers.map((entry) => Math.abs(entry.change))),
    open: best && best.edge >= STEAM_OPEN_EDGE ? best : null,
  };
}

/** Steam since the first of these readings that shows any. */
export function firstSteam<T extends { offers: readonly CurrentBookOffer[]; at: string }>(
  market: SteamMarket,
  readings: readonly T[],
  after: { offers: readonly CurrentBookOffer[]; at: Date },
): { steam: Steam; from: T } | null {
  for (const from of readings) {
    const steam = findSteam(market, { offers: from.offers, at: new Date(from.at) }, after);
    if (steam) return { steam, from };
  }
  return null;
}

/** The same steam at a later price: the same side, counting only the books that moved both times. */
export function confirmSteam(seen: Pick<Steam, 'side' | 'moved'>, later: Steam): Steam | null {
  const moved = later.moved.filter((book) => seen.moved.includes(book));
  return later.side === seen.side && moved.length >= STEAM_MIN_BOOKS ? { ...later, moved } : null;
}

/** Steam on a published pick. `with`: the books moved towards the pick's own side. */
export interface PickSteam {
  direction: 'with' | 'against';
  posted: string;
  /** The easiest number left for the pick. */
  now: string;
  book: string;
  books: number;
  moved: string[];
  /** The capper's own limit, when the shown number is still inside it. */
  insideLimit?: string;
}

export function pickSteam(
  position: PublishedPickPosition,
  steam: Steam,
  quotes: readonly BookQuote[],
  market: PickMarket,
  insideLimit?: { limit: string; best: string; book: string },
): PickSteam | null {
  const worth = (quote: BookQuote) => {
    // Quotes and the position both read a spread from the pick's own team. Above zero is harder for us.
    const gap = lineWorth({ ...market, marketType: position.marketType }, quote.line, position.line);
    if (gap === null) return null;
    return (position.marketType === 'spread' || position.side === 'over' ? gap : 0 - gap) + chanceOf(quote.odds);
  };
  const ranked = quotes.flatMap((quote) => {
    const cost = usable(quote.odds) ? worth(quote) : null;
    return cost === null ? [] : [{ quote, cost }];
  }).sort((left, right) => left.cost - right.cost || left.quote.bookmakerKey.localeCompare(right.quote.bookmakerKey));
  const best = ranked[0]?.quote;
  if (!best) return null;
  const direction = steam.side === position.side ? 'with' : 'against';
  return {
    direction, posted: showQuote(position, position), now: showQuote(position, best), book: bookName(best.bookmakerKey),
    books: ranked.length, moved: steam.moved.map(bookName),
    ...(insideLimit && direction === 'with' ? { now: insideLimit.best, book: insideLimit.book, insideLimit: insideLimit.limit } : {}),
  };
}

/** What members read, also on the card. DRAFT words, not approved for members. */
export const steamWords = {
  why: (moved: number, direction: PickSteam['direction']) =>
    `${moved} books moved ${direction === 'with' ? 'towards' : 'away from'} our side within about 20 minutes.`,
  inside: (limit: string) => `Still inside the capper's limit of ${limit}. Check the price before you bet.`,
  out: {
    with: "Haven't bet it? Check the price before you bet. It may be gone.",
    against: 'The books moved away from our side. Check the news before you bet.',
  },
  cause: "That can mean respected money or news. We can't tell which.",
} as const;
export const steamAdvice = (steam: Pick<PickSteam, 'direction' | 'insideLimit'>) =>
  steam.insideLimit ? steamWords.inside(steam.insideLimit) : steamWords.out[steam.direction];

export function pickSteamText(selection: string, steam: PickSteam): { title: string; text: string } {
  return {
    title: `Several books moved · ${selection}`,
    text: `Posted: ${steam.posted}. Best of ${steam.books} ${steam.books === 1 ? 'book' : 'books'} now: ${steam.now} (${steam.book}).\n`
      + `${steamWords.why(steam.moved.length, steam.direction)} ${steamWords.cause}\n${steamAdvice(steam)}`,
  };
}
