import { DEFAULT_OPTIONS, runLab, type LabReport } from './evaluate.js';
import { createMarketAdjustedModel, fitLogistic, marketModel } from './models.js';
import { NBA_MARKETS, toQuotes, type GameRecord } from './nba-games.js';
import { fairPrice } from './nba-price.js';
import { DEFAULT_PROJECTION, projectSeason } from './nba-projection.js';
import type { LabModel, ModelInput, Observation } from './types.js';

export const nbaModel: LabModel = {
  id: 'nba-projection',
  predict: (input) => input.features?.['nbaOver'] ?? null,
};

const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const REFIT_SECONDS = 86_400;

/**
 * Version 2. Starts at the sportsbooks' average and learns, from settled earlier
 * props in all four markets together, how far to move toward the exchanges, toward
 * our projection, and against each market's lean to the over.
 */
export function createCombinedModel(id: string, use: { exchanges: boolean; projection: boolean }): LabModel {
  let fitted: { at: number; beta: number[] | null } | null = null;
  const row = (input: ModelInput): number[] => {
    const books = logit(input.marketProbability);
    const { exchange, nbaOver } = input.features ?? {};
    return [
      ...NBA_MARKETS.map((market) => (market === input.market ? 1 : 0)),
      books,
      use.exchanges && exchange !== undefined ? logit(exchange) - books : 0,
      use.projection && nbaOver !== undefined ? logit(nbaOver) - books : 0,
    ];
  };
  return {
    id,
    predict(input, context) {
      if (fitted === null || input.decidedAt - fitted.at >= REFIT_SECONDS || input.decidedAt < fitted.at) {
        const settled = NBA_MARKETS.flatMap((market) => context.settled(market));
        fitted = {
          at: input.decidedAt,
          beta: settled.length < 2_000 ? null
            : fitLogistic(settled.map((example) => row(example.input)), settled.map((example) => example.over), [0, 0, 0, 0, 1, 0, 0], 50),
        };
      }
      const { beta } = fitted;
      if (beta === null) return null;
      return Math.min(0.99, Math.max(0.01, sigmoid(row(input).reduce((sum, x, i) => sum + x * beta[i]!, 0))));
    },
  };
}

export interface NbaTestOptions {
  /** Which price the model sees and could bet at. */
  at: 'open' | 'close';
  /** Only games in this period are scored (epoch seconds). Earlier ones are history to learn from. */
  scoreFrom: number;
  scoreBefore: number;
}

/**
 * Books post opening prices at different, unrecorded times. History for an
 * opening price therefore stops 30 hours before the game.
 */
const OPEN_GAP_SECONDS = 30 * 3600;

export function nbaObservations(games: readonly GameRecord[], at: 'open' | 'close'): Observation[] {
  const observations: Observation[] = [];
  const gapSeconds = at === 'open' ? OPEN_GAP_SECONDS : DEFAULT_PROJECTION.gapSeconds;
  projectSeason(games, (game, project, varianceAt) => {
    const decidedAt = at === 'open' ? game.startsAt - OPEN_GAP_SECONDS + DEFAULT_OPTIONS.resultDelaySeconds : game.startsAt - 1;
    for (const prop of game.props) {
      const projection = project(prop.player, prop.market);
      const spread = (mean: number) => varianceAt(prop.market, mean);
      const seen = at === 'open' ? prop.open : prop.close;
      const price = fairPrice(seen, spread);
      const closing = at === 'open' ? fairPrice(prop.close, spread) : price;
      const trusted = (prices: typeof seen, from: typeof price) => prices.filter(([book]) => !from?.suspects.has(book));
      observations.push({
        eventId: game.eventId,
        startsAt: game.startsAt,
        decidedAt,
        participantId: prop.player,
        market: prop.market,
        decision: toQuotes(trusted(seen, price), decidedAt),
        close: toQuotes(trusted(prop.close, closing), game.startsAt - 1),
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
          };
        },
        closeAtLine: (line) => {
          const books = closing?.books(line) ?? null;
          return books === null ? null : sigmoid(books);
        },
      });
    }
  }, { ...DEFAULT_PROJECTION, gapSeconds });
  return observations;
}

export function runNbaTest(games: readonly GameRecord[], options: NbaTestOptions): LabReport {
  // Later games are dropped before anything runs, so a development run cannot see the final test.
  const allowed = games.filter((game) => game.startsAt < options.scoreBefore);
  return runLab(
    nbaObservations(allowed, options.at),
    [],
    [
      marketModel,
      nbaModel,
      createMarketAdjustedModel('market-plus-nba', nbaModel.id),
      createCombinedModel('v2-lean-only', { exchanges: false, projection: false }),
      createCombinedModel('v2-no-projection', { exchanges: true, projection: false }),
      createCombinedModel('v2', { exchanges: true, projection: true }),
    ],
    { ...DEFAULT_OPTIONS, dropLineMismatches: false, betEveryLine: true, scoreFrom: options.scoreFrom },
  );
}
