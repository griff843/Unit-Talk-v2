/**
 * SGO uses one set of market keys per kind of sport, but `provider_market_aliases` names them
 * for the main league only. WNBA and college games borrow those names. (WORK-2026122592)
 */
const BORROWED_ALIAS_SPORT: ReadonlyMap<string, string> = new Map([
  ['WNBA', 'NBA'],
  ['NCAAB', 'NBA'],
  ['NCAAF', 'NFL'],
]);

/** The sport whose market names this one falls back to when it has none of its own. */
export function borrowedMarketAliasSport(sportId: string): string | null {
  return BORROWED_ALIAS_SPORT.get(sportId.toUpperCase()) ?? null;
}
