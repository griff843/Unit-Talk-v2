/** Shapes shared by the reference catalog dry run. See README.md in this folder. */
import { SGO_TEAM_IDS } from '../../../apps/ingestor/src/sgo-team-ids.js';

export interface CatalogParticipant {
  id: string;
  external_id: string | null;
  participant_type: string;
  sport: string | null;
  league: string | null;
  display_name: string;
  metadata: Record<string, unknown> | null;
}

/** What export-baseline.sql returns. */
export interface CatalogBaseline {
  exportedAt: string;
  sports: Array<{ id: string; display_name: string }>;
  leagues: Array<{ id: string; sport_id: string; display_name: string }>;
  participants: CatalogParticipant[];
}

export interface ProviderTeam {
  teamID: string;
  leagueID: string;
  names: { long?: string; medium?: string; short?: string };
  aliases: string[];
}

export interface ProviderPlayer {
  playerID: string;
  leagueID: string | null;
  /** The provider's current team. Null means it named none. */
  teamID: string | null;
  displayName: string;
  position: string | null;
  jerseyNumber: string | null;
  aliases: string[];
}

export type ScopeKey = 'sports' | 'leagues' | `teams:${string}` | `players:${string}`;

export interface SnapshotScope {
  key: ScopeKey;
  /** False when paging stopped early or the provider said it withheld rows. */
  complete: boolean;
  pages: number;
  objects: number;
  problem: string | null;
  /** Rows that name another league or team than the one asked for. */
  others?: number;
}

export interface ProviderSnapshot {
  provider: 'sgo';
  observedAt: string;
  scopes: SnapshotScope[];
  sports: Array<{ sportID: string; name: string }>;
  leagues: Array<{ leagueID: string; sportID: string; name: string; enabled: boolean }>;
  teams: ProviderTeam[];
  players: ProviderPlayer[];
  /** Team or player rows without an id or a name. Counted, never guessed. */
  unreadableRows: number;
}

/**
 * Catalog sport id (`participants.sport`) to SGO league id. Soccer, MMA and Tennis are
 * left out on purpose: one catalog sport there covers many provider leagues, or has no
 * teams, so mapping them is an owner decision.
 */
export const SGO_LEAGUE_BY_SPORT: Readonly<Record<string, string>> = {
  NBA: 'NBA',
  NFL: 'NFL',
  MLB: 'MLB',
  NHL: 'NHL',
  WNBA: 'WNBA',
  NCAAF: 'NCAAF',
  NCAAB: 'NCAAB',
};

/** What one league's roster read must look like before anything in it may change. */
export interface RosterRule {
  /** Teams in the league. Null when the number is not agreed, so unmatched teams are only listed. */
  teams: number | null;
  /** Players one team may list. Outside this range the read is not believed. */
  minPlayers: number;
  maxPlayers: number;
  /** Our teams SGO is known not to list. They are never read, and nobody linked to one is called gone. */
  notListed?: readonly string[];
}

/**
 * The minimums sit just under each league's smallest normal roster. The maximums sit well above the
 * largest team SGO listed on 2026-12-30: NBA 29, NFL 118, NHL 36, MLB 85, because SGO also lists
 * players who are not on the active roster. They are ours, not SGO's: SGO does not say how many
 * players a team should list.
 * The college limits are estimates: no college roster has been read yet, and the first plan's counts
 * replace them. SGO listed no football team for the four named here on 2026-12-25.
 */
export const ROSTER_RULES: Readonly<Record<string, RosterRule>> = {
  NBA: { teams: 30, minPlayers: 12, maxPlayers: 40 },
  NFL: { teams: 32, minPlayers: 40, maxPlayers: 150 },
  NHL: { teams: 32, minPlayers: 18, maxPlayers: 60 },
  MLB: { teams: 30, minPlayers: 24, maxPlayers: 110 },
  NCAAF: {
    teams: 266,
    minPlayers: 40,
    maxPlayers: 300,
    notListed: [
      'unit-talk:ncaaf:ncaa:136', // Chicago State University
      'unit-talk:ncaaf:ncaa:470', // University of New Haven
      'unit-talk:ncaaf:ncaa:11740', // University of West Florida
      'unit-talk:ncaaf:ncaa:766', // University of West Georgia
    ],
  },
  NCAAB: { teams: 365, minPlayers: 8, maxPlayers: 60 },
};

/** SGO team ids that differ from our id for the same team. Exact ids only, never names. */
export const CATALOG_TEAM_BY_SGO_ID: Readonly<Record<string, string>> = {
  LA_CLIPPERS_NBA: 'LOS_ANGELES_CLIPPERS_NBA',
};

/**
 * Our id for an SGO team whose id differs from ours, or undefined. WNBA and college teams use the
 * collector's own reviewed list and nothing else, so a roster and a game always link a player to the
 * same team. `teamMap` is the operator's file for leagues without such a list.
 */
export function catalogTeamFor(
  providerLeague: string,
  sgoTeamId: string,
  teamMap?: Readonly<Record<string, string>>,
): string | undefined {
  const reviewed = SGO_TEAM_IDS[providerLeague];
  return reviewed ? reviewed[sgoTeamId] : (teamMap?.[sgoTeamId] ?? CATALOG_TEAM_BY_SGO_ID[sgoTeamId]);
}

/**
 * Whether a team's roster is read. In a league with a reviewed list only its teams are: SGO also
 * lists teams we do not carry, and reading those would only use quota.
 */
export function readsRoster(providerLeague: string, sgoTeamId: string): boolean {
  const reviewed = SGO_TEAM_IDS[providerLeague];
  return !reviewed || sgoTeamId in reviewed;
}
