import { DEFAULT_OPTIONS, gameInterval, runLab, type Interval, type LabReport } from './evaluate.js';
import { LEAGUES, type LeagueSetup } from './leagues.js';
import { createMarketAdjustedModel, fitLogistic, marketModel } from './models.js';
import { comparable, toQuotes, type GameRecord } from './nba-games.js';
import { shortGameRisk, type ShortGame } from './nba-minutes.js';
import { fairPrice } from './nba-price.js';
import { DEFAULT_PROJECTION, projectSeason } from './nba-projection.js';
import { decimalOdds, fairLine } from './quotes.js';
import type { LabModel, ModelInput, Observation } from './types.js';

export const nbaModel: LabModel = {
  id: 'nba-projection',
  predict: (input) => input.features?.['nbaOver'] ?? null,
};

const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const REFIT_SECONDS = 86_400;
const USUAL_SHORT_RISK = logit(0.05);

/**
 * Version 2. Starts at the sportsbooks' average and learns, from settled earlier
 * props in all the league's markets together, how far to move toward the exchanges, toward
 * our projection, and against each market's lean to the over. Version 3 drops the
 * projection and learns how far to move for the chance of a short game.
 */
export function createCombinedModel(id: string, use: { exchanges: boolean; projection: boolean; minutes?: boolean; learnUntil?: number; markets?: readonly string[] }): LabModel {
  let fitted: { at: number; beta: number[] | null } | null = null;
  const markets = use.markets ?? LEAGUES.NBA.markets;
  const row = (input: ModelInput): number[] => {
    const books = logit(input.marketProbability);
    const { exchange, nbaOver, shortRisk } = input.features ?? {};
    return [
      ...markets.map((market) => (market === input.market ? 1 : 0)),
      books,
      use.exchanges && exchange !== undefined ? logit(exchange) - books : 0,
      use.projection && nbaOver !== undefined ? logit(nbaOver) - books : 0,
      use.minutes && shortRisk !== undefined ? logit(shortRisk) - USUAL_SHORT_RISK : 0,
    ];
  };
  return {
    id,
    predict(input, context) {
      const frozen = fitted !== null && fitted.beta !== null && use.learnUntil !== undefined && input.decidedAt >= use.learnUntil;
      if (fitted === null || (!frozen && input.decidedAt - fitted.at >= REFIT_SECONDS)) {
        const settled = markets.flatMap((market) => context.settled(market))
          .filter((example) => example.input.startsAt < (use.learnUntil ?? Number.POSITIVE_INFINITY));
        fitted = {
          at: input.decidedAt,
          beta: settled.length < 2_000 ? null
            : fitLogistic(settled.map((example) => row(example.input)), settled.map((example) => example.over), [...markets.map(() => 0), 1, 0, 0, 0], 50),
        };
      }
      const { beta } = fitted;
      if (beta === null) return null;
      return Math.min(0.99, Math.max(0.01, sigmoid(row(input).reduce((sum, x, i) => sum + x * beta[i]!, 0))));
    },
  };
}

export interface NbaTestOptions {
  league?: LeagueSetup;
  /** Which price the model sees and could bet at. */
  at: 'open' | 'close';
  /** Only games in this period are scored (epoch seconds). Earlier ones are history to learn from. */
  scoreFrom: number;
  scoreBefore: number;
  /** Stop learning here (epoch seconds), so the scored games never shape the model. */
  learnUntil?: number;
}

export interface FlatBets {
  market: string;
  side: 'over' | 'under';
  /** Median price among the trusted books on the main line, or the best one. */
  price: 'typical' | 'best';
  bets: number;
  roi: Interval;
}

/** What betting one side of every prop would have returned. A model has to add something to this. */
export function flatBets(observations: readonly Observation[], scoreFrom: number, markets: readonly string[] = LEAGUES.NBA.markets): FlatBets[] {
  const rows: { eventId: string; market: string; side: 'over' | 'under'; typical: number; best: number }[] = [];
  for (const o of observations) {
    const fair = fairLine(o.decision);
    if (o.startsAt < scoreFrom || o.actual === null || fair === null || fair.books < 3) continue;
    for (const side of ['over', 'under'] as const) {
      const prices = o.decision.filter((quote) => quote.line === fair.line).map((quote) => decimalOdds(quote[side]!)).sort((a, b) => a - b);
      const won = o.actual === fair.line ? null : (side === 'over') === o.actual > fair.line;
      const profit = (decimal: number) => (won === null ? 0 : won ? decimal - 1 : -1);
      rows.push({ eventId: o.eventId, market: o.market, side, typical: profit(prices[Math.floor((prices.length - 1) / 2)]!), best: profit(prices[prices.length - 1]!) });
    }
  }
  return ['all', ...markets].flatMap((market) => (['over', 'under'] as const).flatMap((side) => {
    const group = rows.filter((row) => row.side === side && (market === 'all' || row.market === market));
    return group.length === 0 ? [] : (['typical', 'best'] as const).map((price) =>
      ({ market, side, price, bets: group.length, roi: gameInterval(group, (row) => row[price], 1000) }));
  }));
}

export interface ShortGameGroup { fifth: number; props: number; risk: number; short: number; over: number; priced: number }

/** Props in five equal groups from least to most likely short game: did it happen, and did the price know? */
export function shortGameGroups(games: readonly GameRecord[], observations: readonly Observation[], options: NbaTestOptions): ShortGameGroup[] {
  const outcomes = shortGameRisk(games, DEFAULT_PROJECTION.gapSeconds, options.learnUntil);
  const rows = observations.flatMap((o) => {
    const fair = fairLine(o.decision);
    if (o.startsAt < options.scoreFrom || o.actual === null || fair === null || fair.books < 3 || o.actual === fair.line) return [];
    const risk = o.featuresAtLine?.(fair.line)['shortRisk'];
    return risk === undefined ? [] : [{ risk, short: Number(outcomes.get(`${o.eventId}|${o.participantId}`)?.short ?? false), over: Number(o.actual > fair.line), priced: fair.over }];
  }).sort((a, b) => a.risk - b.risk);
  return [1, 2, 3, 4, 5].flatMap((fifth) => {
    const group = rows.slice(Math.floor(((fifth - 1) * rows.length) / 5), Math.floor((fifth * rows.length) / 5));
    const mean = (key: 'risk' | 'short' | 'over' | 'priced') => group.reduce((sum, row) => sum + row[key], 0) / group.length;
    return group.length === 0 ? [] : [{ fifth, props: group.length, risk: mean('risk'), short: mean('short'), over: mean('over'), priced: mean('priced') }];
  });
}

/**
 * Books post opening prices at different, unrecorded times. History for an
 * opening price therefore stops well before the game (`openGapSeconds`).
 */
export function nbaObservations(games: readonly GameRecord[], at: 'open' | 'close', learnUntil?: number, league: LeagueSetup = LEAGUES.NBA): Observation[] {
  const observations: Observation[] = [];
  const gapSeconds = at === 'open' ? league.openGapSeconds : DEFAULT_PROJECTION.gapSeconds;
  const risks = league.id === 'NBA' ? shortGameRisk(games, gapSeconds, learnUntil) : new Map<string, ShortGame>();
  projectSeason(games, (game, project, varianceAt) => {
    const decidedAt = at === 'open' ? game.startsAt - league.openGapSeconds + DEFAULT_OPTIONS.resultDelaySeconds : game.startsAt - 1;
    for (const prop of game.props) {
      const projection = project(prop.player, prop.market);
      const spread = (mean: number) => varianceAt(prop.market, mean);
      const last = comparable(prop.close);
      const seen = at === 'open' ? comparable(prop.open) : last;
      const price = fairPrice(seen, spread);
      const closing = at === 'open' ? fairPrice(last, spread) : price;
      const trusted = (prices: typeof seen, from: typeof price) => prices.filter(([book]) => from?.trusted.has(book));
      const shortRisk = risks.get(`${game.eventId}|${prop.player}`)?.risk ?? null;
      observations.push({
        eventId: game.eventId,
        startsAt: game.startsAt,
        decidedAt,
        participantId: prop.player,
        market: prop.market,
        decision: toQuotes(trusted(seen, price), decidedAt),
        close: toQuotes(trusted(last, closing), game.startsAt - 1),
        // A player with no minutes did not play, and books void the bet.
        actual: game.players.some((line) => line.id === prop.player) ? prop.actual : null,
        featuresAtLine: (line, exceptBook): Record<string, number> => {
          const books = price?.books(line, exceptBook) ?? null;
          const exchange = price?.exchanges(line) ?? null;
          const nbaOver = projection?.overProbability(line) ?? null;
          return {
            ...(books === null ? {} : { price: sigmoid(books) }),
            ...(exchange === null ? {} : { exchange: sigmoid(exchange) }),
            ...(nbaOver === null ? {} : { nbaOver }),
            ...(shortRisk === null ? {} : { shortRisk }),
          };
        },
        closeAtLine: (line) => {
          const books = closing?.books(line) ?? null;
          return books === null ? null : sigmoid(books);
        },
      });
    }
  }, { ...DEFAULT_PROJECTION, ...league.projection, markets: league.markets, gapSeconds });
  return observations;
}

export function runNbaTest(games: readonly GameRecord[], options: NbaTestOptions): LabReport & { flat: FlatBets[]; shortGames: ShortGameGroup[] } {
  // Later games are dropped before anything runs, so a development run cannot see the final test.
  const allowed = games.filter((game) => game.startsAt < options.scoreBefore);
  const { league = LEAGUES.NBA } = options;
  const nba = league.id === 'NBA';
  const observations = nbaObservations(allowed, options.at, options.learnUntil, league);
  const shared = { markets: league.markets, ...(options.learnUntil === undefined ? {} : { learnUntil: options.learnUntil }) };
  const report = runLab(
    observations,
    [],
    [
      marketModel,
      nbaModel,
      createMarketAdjustedModel('market-plus-nba', nbaModel.id, 300, options.learnUntil),
      createCombinedModel('v2-lean-only', { exchanges: false, projection: false, ...shared }),
      createCombinedModel('v2-no-projection', { exchanges: true, projection: false, ...shared }),
      createCombinedModel('v2', { exchanges: true, projection: true, ...shared }),
      ...(nba ? [createCombinedModel('v3', { exchanges: true, projection: false, minutes: true, ...shared })] : []),
    ],
    { ...DEFAULT_OPTIONS, dropLineMismatches: false, betEveryLine: true, scoreFrom: options.scoreFrom },
  );
  return { ...report, flat: flatBets(observations, options.scoreFrom, league.markets), shortGames: nba ? shortGameGroups(allowed, observations, options) : [] };
}
