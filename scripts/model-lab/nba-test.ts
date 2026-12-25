import { DEFAULT_OPTIONS, runLab, type LabReport } from './evaluate.js';
import { createMarketAdjustedModel, marketModel } from './models.js';
import { toQuotes, type GameRecord } from './nba-games.js';
import { DEFAULT_PROJECTION, projectSeason } from './nba-projection.js';
import type { LabModel, Observation } from './types.js';

export const nbaModel: LabModel = {
  id: 'nba-projection',
  predict: (input) => input.features?.['nbaOver'] ?? null,
};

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
  projectSeason(games, (game, project) => {
    const decidedAt = at === 'open' ? game.startsAt - OPEN_GAP_SECONDS + DEFAULT_OPTIONS.resultDelaySeconds : game.startsAt - 1;
    for (const prop of game.props) {
      const projection = project(prop.player, prop.market);
      observations.push({
        eventId: game.eventId,
        startsAt: game.startsAt,
        decidedAt,
        participantId: prop.player,
        market: prop.market,
        decision: toQuotes(at === 'open' ? prop.open : prop.close, decidedAt),
        close: toQuotes(prop.close, game.startsAt - 1),
        // A player with no minutes did not play, and books void the bet.
        actual: game.players.some((line) => line.id === prop.player) ? prop.actual : null,
        featuresAtLine: (line): Record<string, number> => {
          const over = projection?.overProbability(line) ?? null;
          return over === null ? {} : { nbaOver: over };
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
    [marketModel, nbaModel, createMarketAdjustedModel('market-corrected', null), createMarketAdjustedModel('market-plus-nba', nbaModel.id)],
    { ...DEFAULT_OPTIONS, scoreFrom: options.scoreFrom },
  );
}
