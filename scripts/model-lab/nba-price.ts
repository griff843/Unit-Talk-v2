import { overProbability } from './models.js';
import { EXCHANGES, type BookPrice } from './nba-games.js';
import { fairOver } from './quotes.js';

/** A price this far from the rest, in probability, is treated as stale or misfiled: not averaged and never bet. */
const SUSPECT_GAP = 0.05;

export interface FairPrice {
  /** Log odds of the over from the sportsbooks' average, without `exceptBook`. Null with fewer than three books. */
  books(line: number, exceptBook?: string): number | null;
  /** Same from exchanges. Null when none priced it. */
  exchanges(line: number): number | null;
  /** Sportsbooks with both sides priced and close to the others. Only these are averaged or bet. */
  trusted: ReadonlySet<string>;
}

const logit = (p: number) => Math.log(p / (1 - p));

/**
 * Reads one fair price out of books that quote different lines. A price on
 * another line is moved by how much the stat's own spread says that line is worth.
 */
export function fairPrice(prices: readonly BookPrice[], varianceAt: (mean: number) => number | null): FairPrice | null {
  const quotes = prices.flatMap(([book, line, over, under]) => {
    const fair = fairOver({ book, line, over, under, at: 0 });
    return fair === null || fair <= 0.02 || fair >= 0.98 ? [] : [{ book, line, value: logit(fair) }];
  });
  const sportsbooks = quotes.filter((quote) => !EXCHANGES.has(quote.book));
  if (sportsbooks.length < 3) return null;
  const byLine = new Map<number, number[]>();
  for (const quote of sportsbooks) byLine.set(quote.line, [...(byLine.get(quote.line) ?? []), quote.value]);
  const [mainLine, mainValues] = [...byLine].sort(([a, x], [b, y]) => y.length - x.length || a - b)[0]!;
  const mean = impliedMean(mainLine, average(mainValues), varianceAt);
  const variance = mean === null ? null : varianceAt(mean);
  const curve = new Map<number, number | null>();
  const at = (line: number): number | null => {
    if (!curve.has(line)) {
      const p = mean === null || variance === null ? null : overProbability(mean, variance, line);
      curve.set(line, p === null ? null : logit(p));
    }
    return curve.get(line)!;
  };
  const move = (value: number, from: number, to: number): number | null => {
    if (from === to) return value;
    const a = at(from);
    const b = at(to);
    // Far from the main line the spread's shape matters too much to trust.
    return a === null || b === null || Math.abs(b - a) > 1 ? null : value + b - a;
  };

  const probability = (value: number) => 1 / (1 + Math.exp(-value));
  const trusted = new Set<string>();
  const onMain = sportsbooks.map((quote) => ({ book: quote.book, value: move(quote.value, quote.line, mainLine) }));
  const middle = median(onMain.flatMap(({ value }) => (value === null ? [] : [value])));
  for (const { book, value } of onMain) {
    if (value !== null && Math.abs(probability(value) - probability(middle)) <= SUSPECT_GAP) trusted.add(book);
  }
  const mean0 = (group: typeof quotes, line: number, exceptBook?: string) =>
    group.flatMap((quote) => {
      if (quote.book === exceptBook || !(trusted.has(quote.book) || EXCHANGES.has(quote.book))) return [];
      const value = move(quote.value, quote.line, line);
      return value === null ? [] : [value];
    });
  const exchanges = quotes.filter((quote) => {
    if (!EXCHANGES.has(quote.book)) return false;
    const value = move(quote.value, quote.line, mainLine);
    return value !== null && Math.abs(probability(value) - probability(middle)) <= SUSPECT_GAP;
  });
  return {
    trusted,
    books(line, exceptBook) {
      const values = mean0(sportsbooks, line, exceptBook);
      return values.length < 3 ? null : average(values);
    },
    exchanges(line) {
      const values = mean0(exchanges, line);
      return values.length === 0 ? null : average(values);
    },
  };
}

function impliedMean(line: number, value: number, varianceAt: (mean: number) => number | null): number | null {
  const target = 1 / (1 + Math.exp(-value));
  let low = 0.05;
  let high = line * 3 + 5;
  for (let i = 0; i < 30; i += 1) {
    const mean = (low + high) / 2;
    const variance = varianceAt(mean);
    const p = variance === null ? null : overProbability(mean, variance, line);
    if (p === null) return null;
    if (p < target) low = mean; else high = mean;
  }
  return (low + high) / 2;
}

const average = (values: readonly number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;
const median = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
};
