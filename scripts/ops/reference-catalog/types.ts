/** Shapes shared by the reference catalog dry run. See README.md in this folder. */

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

/** SGO team ids that differ from our id for the same team. Exact ids only, never names. */
export const CATALOG_TEAM_BY_SGO_ID: Readonly<Record<string, string>> = {
  LA_CLIPPERS_NBA: 'LOS_ANGELES_CLIPPERS_NBA',
};
