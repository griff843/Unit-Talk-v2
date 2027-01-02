import {
  bookName, currentQuotes, LINE_MIN_BOOKS, showQuote,
  type CurrentBookOffer, type PickMarket, type PublishedPickPosition,
} from './pick-line-update.js';

/**
 * Is every book's line now well away from the posted one?
 *
 * Pure, and facts only: it says how far the line is and which side of ours, never whether to bet.
 * "Too late", "Market turned" and a hedge say more, so the caller uses this only when none of them fits.
 */
export type PickMoveUpdate =
  | { state: 'moved'; direction: 'harder' | 'easier'; posted: string; now: string; book: string; books: number;
      /** How far the closest book is from the posted line. Every other book is at least this far. */
      by: number;
      /** The capper's own limit, when the line is harder now and the shown book is still inside it. */
      insideLimit?: string }
  | { state: 'none'; reason: string };

/**
 * Points away from the posted line before it is said (line-move/v1). A named stat wins over the
 * bet type's default, because 2 is a lot of rebounds and few rushing yards. PROVISIONAL.
 *
 * NBA: counted from stored prices in the last five hours before the start, all books moving the
 * same way in two readings. Few lines reach these (points 1 to 3 in 100; rebounds, assists and
 * threes 3 to 4 in 100). NFL yards and receptions are GUESSES: no usable prices were stored.
 */
export const LINE_MOVE_SIZE = { spread: 2, total: 2, player_prop: 2 } as const;
export const LINE_MOVE_SIZE_BY_STAT: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  NBA: { 'rebounds-all-game-ou': 1, 'assists-all-game-ou': 1, 'threePointersMade-all-game-ou': 1 },
  NFL: {
    'passing_yards-all-game-ou': 10,
    'rushing_yards-all-game-ou': 5,
    'receiving_yards-all-game-ou': 5,
    'rushing+receiving_yards-all-game-ou': 5,
    'receiving_receptions-all-game-ou': 1,
  },
};

export function lineMoveSize(position: PublishedPickPosition, market?: PickMarket): number | null {
  if (position.marketType === 'moneyline') return null;
  const stats = LINE_MOVE_SIZE_BY_STAT[market?.sport ?? ''];
  const named = stats && Object.hasOwn(stats, market!.providerMarketKey) ? stats[market!.providerMarketKey] : undefined;
  return named ?? LINE_MOVE_SIZE[position.marketType];
}

export function evaluatePickMove(
  position: PublishedPickPosition,
  offers: readonly CurrentBookOffer[],
  now: Date,
  market?: PickMarket,
): PickMoveUpdate {
  const size = lineMoveSize(position, market);
  const posted = position.line;
  if (size === null || posted === null || !Number.isFinite(posted)) return { state: 'none', reason: 'the pick has no line' };
  const current = currentQuotes(position, offers, now);
  if (current.length < LINE_MIN_BOOKS) return { state: 'none', reason: 'fewer than two books have a current price' };
  // An over wants a low number. An under, and a spread seen from its own team, want a high one.
  const wantsLow = position.marketType !== 'spread' && position.side === 'over';
  const harder = (line: number) => (wantsLow ? line - posted : posted - line);
  const [closest] = [...current].sort((left, right) =>
    Math.abs(harder(left.line!)) - Math.abs(harder(right.line!)) || left.bookmakerKey.localeCompare(right.bookmakerKey));
  const gap = harder(closest!.line!);
  if (Math.abs(gap) < size) return { state: 'none', reason: 'a book is still close to the posted line' };
  if (current.some((quote) => Math.sign(harder(quote.line!)) !== Math.sign(gap))) return { state: 'none', reason: 'the books moved different ways' };
  return {
    state: 'moved', direction: gap > 0 ? 'harder' : 'easier', posted: showQuote(position, position),
    now: showQuote(position, closest!), book: bookName(closest!.bookmakerKey), books: current.length, by: Math.abs(gap),
  };
}

/** What members read, in the order the card shows it. */
export const lineMoveWords = {
  inside: (limit: string) => `The line is harder to beat now, but still inside the capper's limit of ${limit}.`,
  why: (by: number) => `Every book we checked is at least ${by} from our line.`,
  out: {
    harder: "The line is harder to beat now. We don't know why it moved.",
    easier: "The line is easier to beat now. We don't know why it moved.",
  },
  in: {
    harder: 'If you got the posted line, it is easier to beat than any we found now.',
    easier: 'The posted line is harder to beat than any we found now.',
  },
} as const;

export function pickMoveText(
  selection: string,
  move: Exclude<PickMoveUpdate, { state: 'none' }>,
): { title: string; text: string } {
  return {
    title: `Line moved · ${selection}`,
    text: `Posted: ${move.posted}. Closest of ${move.books} books now: ${move.now} (${move.book}). ${lineMoveWords.why(move.by)}\n`
      + `Haven't bet it? ${move.insideLimit ? lineMoveWords.inside(move.insideLimit) : lineMoveWords.out[move.direction]}\nAlready bet it? ${lineMoveWords.in[move.direction]}`,
  };
}
