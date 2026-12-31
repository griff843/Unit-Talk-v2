import { overProbability } from './models.js';
import { LEAGUES } from './leagues.js';
import type { GameRecord } from './nba-games.js';

/**
 * Projects a player's stat from finished games only: expected minutes, times
 * rate per minute, times how much the opponent allows. No price goes in.
 */
export interface ProjectionOptions {
  /** A game counts only when it started at least this long before the projected one. */
  gapSeconds: number;
  minutesHalfLife: number;
  rateHalfLife: number;
  opponentHalfLife: number;
  minGames: number;
  /** Results needed in a market before its spread is trusted. */
  minSpreadGames: number;
  markets: readonly string[];
}

// Set from basketball judgement before any run, not fitted to results.
export const DEFAULT_PROJECTION: ProjectionOptions = {
  gapSeconds: 6 * 3600,
  minutesHalfLife: 6,
  rateHalfLife: 25,
  opponentHalfLife: 15,
  minGames: 5,
  minSpreadGames: 500,
  markets: LEAGUES.NBA.markets,
};

const PRIOR_MINUTES_GAMES = 1.5; // weight of the player's long-run minutes against recent minutes
const PRIOR_RATE_SECONDS = 200 * 60; // league-average time mixed into a player's own rate
const PRIOR_OPPONENT_GAMES = 10;

interface PlayerGame { seconds: number; stats: Record<string, number> }

export interface Projection {
  mean: number;
  variance: number;
  overProbability(line: number): number | null;
}

export type ProjectGame = (playerId: string, market: string) => Projection | null;

/** Calls `visit` once per game in time order, with projections made from earlier games only. */
export function projectSeason(
  games: readonly GameRecord[],
  visit: (game: GameRecord, project: ProjectGame, varianceAt: (market: string, mean: number) => number | null) => void,
  options: ProjectionOptions = DEFAULT_PROJECTION,
): void {
  const ordered = [...games].sort((a, b) => a.startsAt - b.startsAt || a.eventId.localeCompare(b.eventId));
  const players = new Map<string, PlayerGame[]>();
  const league = { seconds: {} as Record<string, number>, stats: {} as Record<string, number> };
  const allowed = new Map<string, number[]>(); // team|market -> actual over expected, newest last
  const spread = new Map<string, Spread>();
  const waiting: Array<{ game: GameRecord; made: Map<string, Projection> }> = [];

  const learn = ({ game, made }: { game: GameRecord; made: Map<string, Projection> }) => {
    const ratio = new Map<string, { actual: number; expected: number }>();
    for (const line of game.players) {
      for (const market of options.markets) {
        const actual = line.stats[market];
        if (actual === undefined) continue;
        const projection = made.get(`${line.id}|${market}`);
        if (projection) {
          const key = market;
          const s = spread.get(key) ?? new Spread(options.minSpreadGames);
          s.add(projection.mean, actual);
          spread.set(key, s);
        }
        const opponent = opponentOf(game, line.team);
        const rate = playerRate(line.id, market);
        if (opponent && rate !== null) {
          const total = ratio.get(`${opponent}|${market}`) ?? { actual: 0, expected: 0 };
          total.actual += actual;
          total.expected += rate * line.seconds;
          ratio.set(`${opponent}|${market}`, total);
        }
        league.stats[market] = (league.stats[market] ?? 0) + actual;
        league.seconds[market] = (league.seconds[market] ?? 0) + line.seconds;
      }
    }
    for (const [key, { actual, expected }] of ratio) {
      if (expected > 0) allowed.set(key, [...(allowed.get(key) ?? []), actual / expected]);
    }
    // Added last, so the rates above did not include this game.
    for (const line of game.players) {
      const past = players.get(line.id) ?? [];
      past.push({ seconds: line.seconds, stats: line.stats });
      players.set(line.id, past);
    }
  };

  const playerRate = (id: string, market: string): number | null => {
    const past = players.get(id);
    const leagueSeconds = league.seconds[market] ?? 0;
    if (!past?.length || leagueSeconds === 0) return null;
    let seconds = PRIOR_RATE_SECONDS;
    let total = PRIOR_RATE_SECONDS * ((league.stats[market] ?? 0) / leagueSeconds);
    forEachRecent(past, options.rateHalfLife, (game, weight) => {
      seconds += weight * game.seconds;
      total += weight * (game.stats[market] ?? 0);
    });
    return total / seconds;
  };

  for (const game of ordered) {
    while (waiting.length > 0 && waiting[0]!.game.startsAt + options.gapSeconds <= game.startsAt) learn(waiting.shift()!);
    const made = new Map<string, Projection>();
    const teamOf = new Map(game.players.map((line) => [line.id, line.team]));
    const project: ProjectGame = (id, market) => {
      const known = made.get(`${id}|${market}`);
      if (known) return known;
      const past = players.get(id);
      const rate = playerRate(id, market);
      const dispersion = spread.get(market);
      if (!past || past.length < options.minGames || rate === null) return null;
      const longRun = past.reduce((sum, g) => sum + g.seconds, 0) / past.length;
      let weight = PRIOR_MINUTES_GAMES;
      let seconds = PRIOR_MINUTES_GAMES * longRun;
      forEachRecent(past, options.minutesHalfLife, (g, w) => { weight += w; seconds += w * g.seconds; });
      const opponent = opponentOf(game, teamOf.get(id) ?? null);
      let factor = 1;
      if (opponent) {
        let games = PRIOR_OPPONENT_GAMES;
        let total = PRIOR_OPPONENT_GAMES;
        forEachRecent(allowed.get(`${opponent}|${market}`) ?? [], options.opponentHalfLife, (value, w) => { games += w; total += w * value; });
        factor = total / games;
      }
      const mean = (seconds / weight) * rate * factor;
      if (!(mean > 0)) return null;
      const variance = dispersion?.variance(mean) ?? null;
      const projection: Projection = {
        mean,
        variance: variance ?? Number.NaN,
        overProbability: (line) => (variance === null ? null : overProbability(mean, variance, line)),
      };
      made.set(`${id}|${market}`, projection);
      return projection;
    };
    // Made for everyone who played, so the spread is learned from all of them and not just those with a price.
    for (const line of game.players) for (const market of options.markets) project(line.id, market);
    visit(game, project, (market, mean) => spread.get(market)?.variance(mean) ?? null);
    waiting.push({ game, made });
  }
}

const opponentOf = (game: GameRecord, team: string | null): string | null =>
  team !== null && team === game.home ? game.away : team !== null && team === game.away ? game.home : null;

function forEachRecent<T>(values: readonly T[], halfLife: number, use: (value: T, weight: number) => void): void {
  for (let age = 0; age < values.length && age < halfLife * 8; age += 1) use(values[values.length - 1 - age]!, 0.5 ** (age / halfLife));
}

/** Learns how wide results fall around a projection: variance = a * mean + b * mean squared. */
class Spread {
  private n = 0;
  private m = 0;
  private mm = 0;
  private y = 0;
  private my = 0;
  constructor(private readonly minGames: number) {}

  add(mean: number, actual: number): void {
    const y = (actual - mean) ** 2 / mean;
    this.n += 1;
    this.m += mean;
    this.mm += mean * mean;
    this.y += y;
    this.my += mean * y;
  }

  variance(mean: number): number | null {
    if (this.n < this.minGames) return null;
    const b = Math.max(0, (this.n * this.my - this.m * this.y) / (this.n * this.mm - this.m * this.m));
    const a = Math.max(0.5, (this.y - b * this.m) / this.n);
    return mean * a + mean * mean * b;
  }
}
