import { basename, resolve } from 'node:path';
import type { ProjectionOptions } from './nba-projection.js';

export interface LeagueSetup {
  id: 'NBA' | 'NHL' | 'NFL';
  markets: readonly string[];
  /** False when the feed has no playing time. Every appearance then counts as one full game. */
  hasPlayingTime: boolean;
  projection: Partial<ProjectionOptions>;
  /** How long before a game an opening price may have been posted, so no later result is used. */
  openGapSeconds: number;
  /** First day of the final test. Development commands refuse to go this far. */
  sealedFrom: string;
  /** Preseason: [first day, first day after it]. */
  skip: readonly (readonly [string, string])[];
}

export const LEAGUES: Record<LeagueSetup['id'], LeagueSetup> = {
  NBA: {
    id: 'NBA', markets: ['points', 'rebounds', 'assists', 'threePointersMade'], hasPlayingTime: true,
    projection: {}, openGapSeconds: 30 * 3600, sealedFrom: '2026-10-01', skip: [],
  },
  NHL: {
    id: 'NHL', markets: ['shots_onGoal', 'goalie_saves', 'points', 'assists', 'blocks'], hasPlayingTime: true,
    projection: {}, openGapSeconds: 30 * 3600, sealedFrom: '2026-09-29', skip: [['2026-09-01', '2026-09-29']],
  },
  NFL: {
    // Three games is all a player has by October, and few players throw or run, so both minimums are lower.
    id: 'NFL', markets: ['receiving_receptions', 'receiving_yards', 'rushing_yards', 'passing_yards'], hasPlayingTime: false,
    projection: { rateHalfLife: 6, minGames: 3, minSpreadGames: 150 },
    openGapSeconds: 72 * 3600, sealedFrom: '2026-12-01', skip: [['2026-08-01', '2026-09-09']],
  },
};

/** The downloader puts the league in the folder's name. */
export function leagueOf(folder: string): LeagueSetup {
  const name = basename(resolve(folder)).toLowerCase();
  const found = Object.values(LEAGUES).filter(({ id }) => name.includes(id.toLowerCase()));
  if (found.length !== 1) throw new Error('The folder name must contain one of nba, nhl or nfl.');
  return found[0]!;
}
