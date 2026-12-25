import { DEFAULT_OPTIONS, gameInterval, type Interval } from './evaluate.js';
import { LEAGUES, type LeagueSetup } from './leagues.js';
import { comparable, EXCHANGES, type GameRecord } from './nba-games.js';
import { fairPrice } from './nba-price.js';
import { DEFAULT_PROJECTION, projectSeason } from './nba-projection.js';
import { decimalOdds, fairOver } from './quotes.js';

/**
 * Can we tell which way one book's opening price will move, and does betting it
 * early pay? The model sees that book's own opening price and games that started
 * well before it. It never sees another book's opener, because opening times are
 * not recorded, so no bet here needs two prices to have existed at one moment.
 */
export interface OpenerOptions {
  league?: LeagueSetup;
  scoreFrom: number;
  scoreBefore: number;
  /** A game counts as known only when it started this long before the one being bet. */
  gapSeconds?: number;
  minExpectedReturn?: number;
  /** An opener that looks better than this is treated as an error the book would void. */
  maxExpectedReturn?: number;
  /** A bet worth more than this at the other books' close is counted as cancelled by the book, not as a win or a loss. */
  maxClosingValue?: number;
}

export interface OpenerGroup {
  model: string;
  by: 'all' | 'market' | 'side' | 'book' | 'month' | 'expected';
  value: string;
  bets: number;
  props: number;
  games: number;
  /** One stake per prop, split over the books that qualified. */
  roi: Interval;
  /** Expected return of the taken price at the other books' closing price. */
  closingValue: Interval | null;
  closingValueCoverage: number;
}

export interface OpenerReport {
  games: number;
  /** Two-sided opening prices with a projection and a result. */
  openers: number;
  /** Of those, how many had a closing price to compare with. */
  withClose: number;
  /** Correlation of the predicted and the actual move, in log odds, by model. */
  moveCorrelation: Record<string, number | null>;
  /** Bets left out by `maxClosingValue`, by model. */
  cancelled: Record<string, number>;
  groups: OpenerGroup[];
}

const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const RIDGE = 50;
const MIN_ROWS = 2_000;

/** Least squares that can take one more row at any time. Pulled toward "no move". */
class MoveFit {
  private readonly xx: number[][];
  private readonly xy: number[];
  private n = 0;
  constructor(private readonly size: number) {
    this.xx = Array.from({ length: size }, (_, i) => Array.from({ length: size }, (_, j) => (i === j ? RIDGE : 0)));
    this.xy = new Array<number>(size).fill(0);
  }

  add(x: readonly number[], y: number): void {
    this.n += 1;
    for (let i = 0; i < this.size; i += 1) {
      this.xy[i]! += x[i]! * y;
      for (let j = 0; j < this.size; j += 1) this.xx[i]![j]! += x[i]! * x[j]!;
    }
  }

  solve(): number[] | null {
    if (this.n < MIN_ROWS) return null;
    const rows = this.xx.map((row, i) => [...row, this.xy[i]!]);
    for (let i = 0; i < this.size; i += 1) {
      for (let k = 0; k < this.size; k += 1) {
        if (k === i) continue;
        const factor = rows[k]![i]! / rows[i]![i]!;
        for (let j = i; j <= this.size; j += 1) rows[k]![j]! -= factor * rows[i]![j]!;
      }
    }
    return rows.map((row, i) => row[this.size]! / row[i]!);
  }
}

interface Opener { market: string; line: number; own: number; projected: number; move: number | null }

/** `lean` knows only each market's usual drift. `projection` adds how far our projection is from the opener. */
const modelsFor = (markets: readonly string[]): Record<string, (row: Opener) => number[]> => ({
  lean: ({ market }) => markets.map((m) => (m === market ? 1 : 0)),
  projection: ({ market, own, projected }) => [
    ...markets.map((m) => (m === market ? 1 : 0)),
    ...markets.map((m) => (m === market ? projected - own : 0)),
  ],
});

interface Bet {
  eventId: string;
  prop: string;
  market: string;
  side: 'over' | 'under';
  book: string;
  month: string;
  expected: string;
  profit: number;
  closingValue: number | null;
}

export function testOpeners(games: readonly GameRecord[], options: OpenerOptions): OpenerReport {
  const { league = LEAGUES.NBA, gapSeconds = league.openGapSeconds, minExpectedReturn = DEFAULT_OPTIONS.minExpectedReturn, maxExpectedReturn = 0.15, maxClosingValue = 0.25 } = options;
  const MODELS = modelsFor(league.markets);
  const allowed = games.filter((game) => game.startsAt < options.scoreBefore);
  const names = Object.keys(MODELS);
  const fits = new Map(names.map((name) => [name, new MoveFit(name === 'lean' ? league.markets.length : 2 * league.markets.length)]));
  const waiting: { startsAt: number; rows: Opener[] }[] = [];
  const bets = new Map<string, Bet[]>(names.map((name) => [name, []]));
  const moves = new Map<string, [number, number][]>(names.map((name) => [name, []]));
  const scoredGames = new Set<string>();
  const cancelled: Record<string, number> = Object.fromEntries(names.map((name) => [name, 0]));
  let openers = 0;
  let withClose = 0;

  projectSeason(allowed, (game, project, varianceAt) => {
    while (waiting.length > 0 && waiting[0]!.startsAt + gapSeconds <= game.startsAt) {
      for (const row of waiting.shift()!.rows) if (row.move !== null) for (const name of names) fits.get(name)!.add(MODELS[name]!(row), row.move);
    }
    const betas = new Map(names.map((name) => [name, fits.get(name)!.solve()]));
    const played = new Set(game.players.map((line) => line.id));
    const rows: Opener[] = [];
    for (const prop of game.props) {
      const projection = project(prop.player, prop.market);
      if (projection === null || prop.actual === null || !played.has(prop.player)) continue;
      const closing = fairPrice(comparable(prop.close), (mean) => varianceAt(prop.market, mean));
      for (const [book, line, over, under] of comparable(prop.open)) {
        if (EXCHANGES.has(book)) continue;
        const fair = fairOver({ book, line, over, under, at: 0 });
        const projected = projection.overProbability(line);
        if (fair === null || fair <= 0.02 || fair >= 0.98 || projected === null) continue;
        const own = logit(fair);
        const close = closing?.books(line, book) ?? null;
        const row: Opener = { market: prop.market, line, own, projected: logit(Math.min(0.98, Math.max(0.02, projected))), move: close === null ? null : close - own };
        rows.push(row);
        if (game.startsAt < options.scoreFrom || betas.get('projection') === null) continue;
        scoredGames.add(game.eventId);
        openers += 1;
        if (close !== null) withClose += 1;
        for (const name of names) {
          const move = MODELS[name]!(row).reduce((sum, x, i) => sum + x * betas.get(name)![i]!, 0);
          if (row.move !== null) moves.get(name)!.push([move, row.move]);
          const p = sigmoid(own + move);
          for (const side of ['over', 'under'] as const) {
            const decimal = decimalOdds((side === 'over' ? over : under)!);
            const chance = (value: number) => (side === 'over' ? value : 1 - value);
            const expected = chance(p) * decimal - 1;
            if (expected < minExpectedReturn || expected > maxExpectedReturn) continue;
            const closingValue = close === null ? null : chance(sigmoid(close)) * decimal - 1;
            if (closingValue !== null && closingValue > maxClosingValue) { cancelled[name]! += 1; continue; }
            bets.get(name)!.push({
              eventId: game.eventId, prop: `${game.eventId}|${prop.player}|${prop.market}`, market: prop.market, side, book,
              month: new Date(game.startsAt * 1000).toISOString().slice(0, 7),
              expected: expected < 0.05 ? '3-5%' : expected < 0.08 ? '5-8%' : '8-15%',
              profit: prop.actual === line ? 0 : (side === 'over') === prop.actual > line ? decimal - 1 : -1,
              closingValue,
            });
          }
        }
      }
    }
    waiting.push({ startsAt: game.startsAt, rows });
  }, { ...DEFAULT_PROJECTION, ...league.projection, markets: league.markets, gapSeconds });

  return {
    games: scoredGames.size,
    openers,
    withClose,
    moveCorrelation: Object.fromEntries(names.map((name) => [name, correlation(moves.get(name)!)])),
    cancelled,
    groups: names.flatMap((name) => (['all', 'market', 'side', 'book', 'month', 'expected'] as const).flatMap((by) => {
      const own = bets.get(name)!;
      const of = (bet: Bet) => (by === 'all' ? 'all' : bet[by]);
      return [...new Set(own.map(of))].sort().map((value) => summarize(name, by, value, own.filter((bet) => of(bet) === value)));
    })),
  };
}

function summarize(model: string, by: OpenerGroup['by'], value: string, bets: readonly Bet[]): OpenerGroup {
  const props = perProp(bets, (bet) => bet.profit);
  const valued = bets.filter((bet) => bet.closingValue !== null);
  return {
    model, by, value,
    bets: bets.length,
    props: props.length,
    games: new Set(bets.map((bet) => bet.eventId)).size,
    roi: gameInterval(props, (row) => row.value, DEFAULT_OPTIONS.bootstrapRuns),
    closingValue: valued.length ? gameInterval(perProp(valued, (bet) => bet.closingValue!), (row) => row.value, DEFAULT_OPTIONS.bootstrapRuns) : null,
    closingValueCoverage: valued.length / bets.length,
  };
}

/** Ten books opening the same prop are one opinion, not ten. */
function perProp(bets: readonly Bet[], value: (bet: Bet) => number): { eventId: string; value: number }[] {
  const props = new Map<string, { eventId: string; sum: number; count: number }>();
  for (const bet of bets) {
    const entry = props.get(bet.prop) ?? { eventId: bet.eventId, sum: 0, count: 0 };
    entry.sum += value(bet);
    entry.count += 1;
    props.set(bet.prop, entry);
  }
  return [...props.values()].map(({ eventId, sum, count }) => ({ eventId, value: sum / count }));
}

function correlation(pairs: readonly [number, number][]): number | null {
  if (pairs.length < 100) return null;
  const mean = (i: 0 | 1) => pairs.reduce((sum, pair) => sum + pair[i], 0) / pairs.length;
  const [a, b] = [mean(0), mean(1)];
  let ab = 0; let aa = 0; let bb = 0;
  for (const [x, y] of pairs) { ab += (x - a) * (y - b); aa += (x - a) ** 2; bb += (y - b) ** 2; }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : null;
}
