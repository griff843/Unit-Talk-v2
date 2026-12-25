import {
  americanToImplied,
  proportionalDevig,
} from '../../packages/domain/src/probability/devig.js';
import type { Quote } from './types.js';

export const CONSENSUS_BOOK = 'consensus';

export interface FairLine {
  line: number;
  over: number;
  books: number;
}

export function fairOver(quote: Quote): number | null {
  if (quote.over === null || quote.under === null) return null;
  const fair = proportionalDevig(americanToImplied(quote.over), americanToImplied(quote.under));
  // A two-way book sums to a little over 1. Outside this range the pair is not one market.
  if (fair === null || fair.overround < 1 || fair.overround > 1.25) return null;
  return fair.overFair;
}

/** No-vig average on the line most books quote. The provider's own consensus row is left out. */
export function fairLine(quotes: readonly Quote[], excludeBook?: string): FairLine | null {
  const byLine = new Map<number, number[]>();
  for (const quote of quotes) {
    if (quote.book === CONSENSUS_BOOK || quote.book === excludeBook) continue;
    const over = fairOver(quote);
    if (over === null) continue;
    byLine.set(quote.line, [...(byLine.get(quote.line) ?? []), over]);
  }
  let best: FairLine | null = null;
  for (const [line, values] of [...byLine].sort(([a], [b]) => a - b)) {
    if (best !== null && values.length <= best.books) continue;
    best = { line, over: values.reduce((sum, v) => sum + v, 0) / values.length, books: values.length };
  }
  return best;
}

/**
 * True when one book is far from the others on what claims to be the same line.
 * Before 2026-12 the collector could store a book's price against another
 * source's line (issue #1936), which looks exactly like a large edge.
 */
export function hasLineMismatch(quotes: readonly Quote[], tolerance = 0.05): boolean {
  return quotes.some((quote) => {
    if (quote.book === CONSENSUS_BOOK) return false;
    const others = fairLine(quotes, quote.book);
    if (others === null || others.books < 2 || others.line !== quote.line) return false;
    const own = fairOver(quote);
    if (own !== null) return Math.abs(own - others.over) > tolerance;
    // One side only: a real price carries margin, so it should not sit well below the fair chance.
    return (quote.over !== null && americanToImplied(quote.over) < others.over - tolerance)
      || (quote.under !== null && americanToImplied(quote.under) < 1 - others.over - tolerance);
  });
}

export function decimalOdds(american: number): number {
  return american > 0 ? 1 + american / 100 : 1 + 100 / Math.abs(american);
}
