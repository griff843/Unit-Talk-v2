import { americanToImplied } from '../../packages/domain/src/probability/devig.js';
import { gameInterval, type Interval } from './evaluate.js';
import { toQuotes, type GameRecord } from './nba-games.js';
import { fairLine, fairOver } from './quotes.js';

export interface BookReport {
  when: 'open' | 'close';
  book: string;
  /** Markets this book priced, and how many of those had both sides. */
  markets: number;
  twoSided: number;
  /** Share of two-sided prices on another line than most sportsbooks use. */
  otherLine: number;
  /** Two-sided, on the line at least three other sportsbooks use, with a result. The figures below use these. */
  compared: number;
  margin: number;
  meanGap: number;
  gapOver5Points: number;
  /** Log loss of the other sportsbooks' average minus this book's. Above zero: this book was closer to the truth. */
  gainOverOthers: Interval | null;
  /** Minutes from the last update to the start: 10th, 50th and 90th percentile. */
  lastUpdate: [number, number, number] | null;
}

/** Shows which books are accurate, which are stale and which sit on odd lines. No price is returned. */
export function compareBooks(games: readonly GameRecord[]): BookReport[] {
  const reports: BookReport[] = [];
  for (const when of ['open', 'close'] as const) {
    const books = new Map<string, { markets: number; twoSided: number; otherLine: number; updates: number[]; rows: { eventId: string; gap: number; gain: number; margin: number }[] }>();
    for (const game of games) {
      const played = new Set(game.players.map((line) => line.id));
      for (const prop of game.props) {
        const quotes = toQuotes(prop[when], 0);
        for (const [book, line, over, under, minutes] of prop[when]) {
          const entry = books.get(book) ?? { markets: 0, twoSided: 0, otherLine: 0, updates: [], rows: [] };
          books.set(book, entry);
          entry.markets += 1;
          if (minutes !== null && minutes !== undefined) entry.updates.push(minutes);
          const own = fairOver({ book, line, over, under, at: 0 });
          if (own === null) continue;
          entry.twoSided += 1;
          const others = fairLine(quotes, book);
          if (others === null) continue;
          if (others.line !== line) { entry.otherLine += 1; continue; }
          if (others.books < 3 || prop.actual === null || prop.actual === line || !played.has(prop.player)) continue;
          const won = prop.actual > line;
          entry.rows.push({
            eventId: game.eventId,
            gap: own - others.over,
            gain: Math.log(won ? own : 1 - own) - Math.log(won ? others.over : 1 - others.over),
            margin: americanToImplied(over!) + americanToImplied(under!) - 1,
          });
        }
      }
    }
    for (const [book, entry] of [...books].sort(([a], [b]) => a.localeCompare(b))) {
      const n = entry.rows.length;
      const average = (value: (row: (typeof entry.rows)[number]) => number) => (n ? entry.rows.reduce((sum, row) => sum + value(row), 0) / n : 0);
      const updates = entry.updates.sort((a, b) => a - b);
      const at = (share: number) => updates[Math.floor(share * (updates.length - 1))]!;
      reports.push({
        when, book,
        markets: entry.markets,
        twoSided: entry.twoSided,
        otherLine: entry.twoSided ? round(entry.otherLine / entry.twoSided) : 0,
        compared: n,
        margin: round(average((row) => row.margin)),
        meanGap: round(average((row) => Math.abs(row.gap))),
        gapOver5Points: round(average((row) => (Math.abs(row.gap) > 0.05 ? 1 : 0))),
        gainOverOthers: n >= 200 ? roundInterval(gameInterval(entry.rows, (row) => row.gain, 1000)) : null,
        lastUpdate: updates.length ? [at(0.1), at(0.5), at(0.9)] : null,
      });
    }
  }
  return reports;
}

const round = (value: number) => Math.round(value * 1e5) / 1e5;
const roundInterval = ({ value, low, high }: Interval): Interval => ({ value: round(value), low: round(low), high: round(high) });
