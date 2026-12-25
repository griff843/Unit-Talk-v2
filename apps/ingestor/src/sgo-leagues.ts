import { SGO_TEAM_IDS, type SgoTeamIds } from './sgo-team-ids.js';

/** Leagues collected when none are configured. */
export const DEFAULT_SGO_LEAGUES = ['NBA', 'NFL', 'MLB', 'NHL'] as const;

/** Leagues the collector can read, but only when `UNIT_TALK_INGESTOR_LEAGUES` names them. */
export const OPT_IN_SGO_LEAGUES = ['UFC', 'WNBA', 'NCAAF', 'NCAAB'] as const;

/**
 * Leagues whose catalog teams were added without SGO's ids. They stay unreadable until
 * `sgo-team-ids.ts` lists their teams, because no game could be linked to its teams.
 */
const LEAGUES_NEEDING_TEAM_IDS: ReadonlySet<string> = new Set(['WNBA', 'NCAAF', 'NCAAB']);

/**
 * Leagues where each side of an event is one person. The feed still puts them in
 * `teams.home` and `teams.away`. (WORK-2026122591)
 */
const ONE_PERSON_SIDE_LEAGUES: ReadonlySet<string> = new Set(['UFC']);

/** Feed leagues whose `sports` row has another id. Every other league uses its own name. */
const CATALOG_SPORT_BY_LEAGUE: ReadonlyMap<string, string> = new Map([['UFC', 'MMA']]);

export function isReadableSgoLeague(league: string): boolean {
  return ([...DEFAULT_SGO_LEAGUES, ...OPT_IN_SGO_LEAGUES] as string[]).includes(league);
}

export function isMissingTeamIds(league: string, teamIds: SgoTeamIds = SGO_TEAM_IDS): boolean {
  return LEAGUES_NEEDING_TEAM_IDS.has(league) && Object.keys(teamIds[league] ?? {}).length === 0;
}

export function hasOnePersonSides(league: string | null): boolean {
  return league !== null && ONE_PERSON_SIDE_LEAGUES.has(league.toUpperCase());
}

export function catalogSportId(leagueOrSport: string | null): string | null {
  const key = leagueOrSport?.toUpperCase();
  return key ? (CATALOG_SPORT_BY_LEAGUE.get(key) ?? key) : null;
}
