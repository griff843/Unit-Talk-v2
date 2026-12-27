import { REFERENCE_PAGE_LIMIT } from './sgo-reference-source.js';

/**
 * Planning assumptions, not measurements: [low, high] players SGO returns per team, and
 * teams per league. The first real pull replaces them with its manifest counts.
 */
export const LEAGUE_ASSUMPTIONS: Readonly<
  Record<string, { teams: number; players: readonly [number, number] }>
> = {
  NBA: { teams: 30, players: [15, 25] },
  WNBA: { teams: 15, players: [12, 18] },
  NHL: { teams: 32, players: [23, 45] },
  MLB: { teams: 30, players: [26, 45] },
  NFL: { teams: 32, players: [53, 90] },
  NCAAF: { teams: 266, players: [85, 125] },
  NCAAB: { teams: 365, players: [13, 20] },
};

/** /sports plus /leagues plus one account-usage read. */
const FIXED = { requests: 3, objects: [40, 150] as const };

export interface QuotaEstimate {
  league: string;
  requests: readonly [number, number];
  objects: readonly [number, number];
}

export function estimateLeague(league: string): QuotaEstimate {
  const assumed = LEAGUE_ASSUMPTIONS[league];
  if (!assumed) throw new Error(`no estimate for ${league}`);
  const teamPages = Math.ceil(assumed.teams / REFERENCE_PAGE_LIMIT);
  const at = (players: number) => ({
    requests: teamPages + assumed.teams * Math.ceil(players / REFERENCE_PAGE_LIMIT),
    objects: assumed.teams + assumed.teams * players,
  });
  const [low, high] = [at(assumed.players[0]), at(assumed.players[1])];
  return {
    league,
    requests: [low.requests, high.requests],
    objects: [low.objects, high.objects],
  };
}

export function estimatePull(leagues: readonly string[]) {
  const rows = leagues.map(estimateLeague);
  const sum = (pick: (row: QuotaEstimate) => number) => rows.reduce((n, row) => n + pick(row), 0);
  return {
    rows,
    requests: [FIXED.requests + sum((r) => r.requests[0]), FIXED.requests + sum((r) => r.requests[1])] as const,
    objects: [FIXED.objects[0] + sum((r) => r.objects[0]), FIXED.objects[1] + sum((r) => r.objects[1])] as const,
  };
}
