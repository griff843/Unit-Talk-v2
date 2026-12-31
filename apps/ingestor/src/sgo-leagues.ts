/** Leagues collected when none are configured. */
export const DEFAULT_SGO_LEAGUES = ['NBA', 'NFL', 'MLB', 'NHL'] as const;

/**
 * Leagues the collector can read, but only when `UNIT_TALK_INGESTOR_LEAGUES` names them: college
 * (WORK-2026122802) and UFC (WORK-2026122591).
 */
export const OPT_IN_SGO_LEAGUES = ['NCAAF', 'NCAAB', 'UFC'] as const;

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

export function hasOnePersonSides(league: string | null): boolean {
  return league !== null && ONE_PERSON_SIDE_LEAGUES.has(league.toUpperCase());
}

/** The same, for a sport as our catalog names it. Stored events carry this, not the league. */
export function isOnePersonSideSport(sportId: string | null): boolean {
  return [...ONE_PERSON_SIDE_LEAGUES].some((league) => catalogSportId(league) === catalogSportId(sportId));
}

export function catalogSportId(leagueOrSport: string | null): string | null {
  const key = leagueOrSport?.toUpperCase();
  return key ? (CATALOG_SPORT_BY_LEAGUE.get(key) ?? key) : null;
}
