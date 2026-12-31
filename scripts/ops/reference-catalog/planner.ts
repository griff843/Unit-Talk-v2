import { createHash } from 'node:crypto';
import type { ParticipantUpsertInput } from '../../../packages/db/src/repositories.js';
import {
  catalogTeamFor,
  readsRoster,
  ROSTER_RULES,
  SGO_LEAGUE_BY_SPORT,
  type CatalogBaseline,
  type CatalogParticipant,
  type ProviderPlayer,
  type ProviderSnapshot,
  type ProviderTeam,
  type RosterRule,
} from './types.js';

/** Policy section 7: more than this many roster changes in one league needs an operator. */
export const BULK_TRANSFER_LIMIT = 10;

export type ChangeKind = 'new-player' | 'transfer' | 'first-link' | 'link-fix' | 'detail-fill';

export interface PlannedChange {
  kind: ChangeKind;
  sport: string;
  /** Null only for a new player. An existing id is never changed. */
  participantId: string | null;
  before: { teamExternalId: string | null } | null;
  /**
   * For the existing participant upsert, which keeps the metadata keys it is not sent
   * (WORK-2026122402). Only the keys this change owns are here, so a plan can never write
   * back an old copy of an injury status or a headshot.
   */
  input: ParticipantUpsertInput;
}

export interface Finding {
  sport: string;
  key: string;
  name: string;
  detail: string;
}

/** One of our teams, and what the provider's roster for it held. */
export interface TeamCoverage {
  /** Our external id. */
  team: string;
  /** Null when no provider team matched. */
  providerTeam: string | null;
  read: boolean;
  /** Different players whose own current team, as the provider gives it, is this one. */
  players: number;
  /** Rows in this team's answer that name another team. They count there, not here. */
  others: number;
}

export interface LeagueCoverage {
  sport: string;
  leagueId: string;
  providerLeague: string | null;
  /** Complete only when every team below was matched, read and lists a believable number of players. */
  read: 'complete' | 'partial' | 'not-read' | 'not-mapped';
  teams: TeamCoverage[];
  catalogTeams: number;
  catalogPlayers: number;
  /** Stored team link agrees with the provider. */
  linksConfirmed: number;
  transfers: number;
  /** The league's read is complete and the player is on no roster. */
  staleLinks: number;
  /** Not enough was read to judge the stored link. */
  linksUnverified: number;
  newPlayers: number;
}

export interface CatalogPlan {
  /** Names exactly these changes. An import applies one reviewed plan id and nothing else. */
  planId: string;
  baselineHash: string;
  snapshotHash: string;
  observedAt: string;
  changes: PlannedChange[];
  coverage: LeagueCoverage[];
  proofFixturesExcluded: number;
  unreadableProviderRows: number;
  held: { transfers: Finding[]; reason: string }[];
  findings: {
    transfers: Finding[];
    staleLinks: Finding[];
    noProviderTeam: Finding[];
    teamIdChanged: Finding[];
    providerTeamsNotInCatalog: Finding[];
    catalogTeamsNotReturned: Finding[];
    playerIdChanged: Finding[];
    possibleDuplicates: Finding[];
    conflicts: Finding[];
    nameDifferences: Finding[];
    brokenLinks: Finding[];
    missingLeagues: Finding[];
    providerLeaguesNotInCatalog: Finding[];
    incompleteScopes: Finding[];
  };
}

export interface PlanOptions {
  /** Owner-approved SGO team id to catalog external id, for teams seeded without SGO ids. */
  approvedTeamMap?: Readonly<Record<string, string>>;
  /** Sports whose transfers may exceed BULK_TRANSFER_LIMIT. */
  approvedTransferSports?: readonly string[];
  /** For tests with a small invented league. No command accepts it. */
  rosterRules?: Readonly<Record<string, RosterRule>>;
}

/** For a league without an agreed size: every team that was matched must still list someone. */
const UNSIZED_LEAGUE: RosterRule = { teams: null, minPlayers: 1, maxPlayers: Infinity };

/** Why a league's rosters do not count as fully read. Finished requests alone never prove it. */
export function rosterProblems(teams: readonly TeamCoverage[], rule: RosterRule): string[] {
  const known = new Set(teams.map((entry) => entry.team)).size;
  return [
    ...(rule.teams !== null && known !== rule.teams ? [`${known} teams, expected ${rule.teams}`] : []),
    ...teams.flatMap((entry) => {
      if (!entry.providerTeam) return rule.teams === null || rule.notListed?.includes(entry.team) ? [] : [`no SGO team matched ${entry.team}`];
      if (!entry.read) return [`${entry.team} was not read`];
      if (entry.players < rule.minPlayers) return [`${entry.team} lists ${entry.players} players, fewer than ${rule.minPlayers}`];
      if (entry.players > rule.maxPlayers) return [`${entry.team} lists ${entry.players} players, more than ${rule.maxPlayers}`];
      return [];
    }),
  ];
}

/**
 * Compare one provider snapshot with `participants`, which is what the Smart Form reads:
 * a player's team is `metadata.team_external_id` matched to one team's `external_id` in
 * the same sport. Pure: no clock, network or database. Provider teams never create a
 * catalog team (policy section 2).
 */
export function planReferenceCatalog(
  baseline: CatalogBaseline,
  snapshot: ProviderSnapshot,
  options: PlanOptions = {},
): CatalogPlan {
  const findings: CatalogPlan['findings'] = {
    transfers: [],
    staleLinks: [],
    noProviderTeam: [],
    teamIdChanged: [],
    providerTeamsNotInCatalog: [],
    catalogTeamsNotReturned: [],
    playerIdChanged: [],
    possibleDuplicates: [],
    conflicts: [],
    nameDifferences: [],
    brokenLinks: [],
    missingLeagues: [],
    providerLeaguesNotInCatalog: [],
    incompleteScopes: [],
  };
  const held: CatalogPlan['held'] = [];
  const changes: PlannedChange[] = [];
  const coverage: LeagueCoverage[] = [];

  const byExternalId = new Map(
    baseline.participants.flatMap((row) => (row.external_id ? [[row.external_id, row]] : [])),
  ) as Map<string, CatalogParticipant>;
  const real = baseline.participants.filter((row) => !isProofFixture(row));
  const complete = new Set(snapshot.scopes.filter((scope) => scope.complete).map((s) => s.key));
  for (const scope of snapshot.scopes) {
    if (!scope.complete) {
      findings.incompleteScopes.push({
        sport: '-',
        key: scope.key,
        name: scope.key,
        detail: scope.problem ?? 'not finished',
      });
    }
  }

  // A player listed by two teams' reads must say the same thing both times.
  const players = new Map<string, ProviderPlayer>();
  const contradictory = new Set<string>();
  for (const player of snapshot.players) {
    const seen = players.get(player.playerID);
    if (seen && seen.teamID !== player.teamID) contradictory.add(player.playerID);
    players.set(player.playerID, seen ?? player);
  }

  for (const league of [...baseline.leagues].sort((a, b) => a.id.localeCompare(b.id))) {
    const sport = league.sport_id;
    const providerLeague = SGO_LEAGUE_BY_SPORT[sport] ?? null;
    const catalogTeams = real.filter((r) => r.participant_type === 'team' && r.sport === sport);
    const catalogPlayers = real.filter((r) => r.participant_type === 'player' && r.sport === sport);
    const row: LeagueCoverage = {
      sport,
      leagueId: league.id,
      providerLeague,
      read: providerLeague ? 'not-read' : 'not-mapped',
      teams: [],
      catalogTeams: catalogTeams.length,
      catalogPlayers: catalogPlayers.length,
      linksConfirmed: 0,
      transfers: 0,
      staleLinks: 0,
      linksUnverified: 0,
      newPlayers: 0,
    };
    coverage.push(row);
    const note = (key: string, name: string, detail: string): Finding => ({
      sport,
      key,
      name,
      detail,
    });

    const teamByExternalId = new Map(catalogTeams.map((team) => [team.external_id, team]));
    for (const player of catalogPlayers) {
      const link = teamLink(player);
      if (link && !teamByExternalId.has(link)) {
        findings.brokenLinks.push(
          note(player.external_id ?? player.id, player.display_name, `stored team ${link} is not a ${sport} team`),
        );
      }
    }
    if (catalogTeams.length === 0 || catalogPlayers.length === 0) {
      const missing = [
        catalogTeams.length === 0 ? 'teams' : null,
        catalogPlayers.length === 0 ? 'players' : null,
      ].filter(Boolean);
      findings.missingLeagues.push(
        note(
          league.id,
          league.display_name,
          `no ${missing.join(' or ')}; ${providerLeague ? `SGO league ${providerLeague}` : 'no agreed SGO league'}`,
        ),
      );
    }

    if (!providerLeague || !complete.has(`teams:${providerLeague}`)) {
      row.linksUnverified = catalogPlayers.length;
      if (providerLeague && snapshot.scopes.some((s) => s.key === `teams:${providerLeague}`)) {
        row.read = 'partial';
      }
      continue;
    }

    const providerTeams = [
      ...new Map(
        snapshot.teams.filter((t) => t.leagueID === providerLeague).map((t) => [t.teamID, t]),
      ).values(),
    ];
    const teamToCatalog = matchTeams(providerTeams, catalogTeams, options, findings, note);
    const wantedTeams = providerTeams.filter((team) => readsRoster(providerLeague, team.teamID));
    const rostersRead = wantedTeams.filter((team) => complete.has(`players:${team.teamID}`));
    const providerTeamOf = new Map([...teamToCatalog].map(([providerTeam, ours]) => [ours, providerTeam]));
    // Counted by the team each player names, so a filter the provider ignored cannot fill a roster.
    const listed = new Map<string, number>();
    for (const player of players.values()) {
      if (player.teamID && !contradictory.has(player.playerID)) listed.set(player.teamID, (listed.get(player.teamID) ?? 0) + 1);
    }
    row.teams = catalogTeams
      .map((entry): TeamCoverage => {
        const providerTeam = providerTeamOf.get(entry.external_id as string) ?? null;
        return {
          team: entry.external_id ?? entry.id,
          providerTeam,
          read: providerTeam !== null && complete.has(`players:${providerTeam}`),
          players: providerTeam ? (listed.get(providerTeam) ?? 0) : 0,
          others: snapshot.scopes.find((scope) => scope.key === `players:${providerTeam}`)?.others ?? 0,
        };
      })
      .sort((a, b) => a.team.localeCompare(b.team));
    const rule = (options.rosterRules ?? ROSTER_RULES)[sport] ?? UNSIZED_LEAGUE;
    const problems = rosterProblems(row.teams, rule);
    const fullyRead = wantedTeams.length > 0 && rostersRead.length === wantedTeams.length && problems.length === 0;
    row.read = fullyRead ? 'complete' : 'partial';

    const providerTeamIds = new Set(providerTeams.map((team) => team.teamID));
    const leaguePlayers = [...players.values()]
      .filter((p) => p.leagueID === providerLeague || (p.teamID && providerTeamIds.has(p.teamID)))
      .sort((a, b) => a.playerID.localeCompare(b.playerID));
    const matched = matchPlayers(leaguePlayers, catalogPlayers, byExternalId, findings, note);

    const leagueChanges: PlannedChange[] = [];
    const transferChanges: PlannedChange[] = [];
    const transferFindings: Finding[] = [];
    for (const player of leaguePlayers) {
      const existing = matched.byProviderId.get(player.playerID);
      if (existing === undefined) continue;
      if (contradictory.has(player.playerID)) {
        findings.conflicts.push(
          note(player.playerID, player.displayName, 'the provider gave two different teams in one pull'),
        );
        if (existing) row.linksUnverified += 1;
        continue;
      }
      const observed = player.teamID ? teamToCatalog.get(player.teamID) : undefined;

      if (existing === null) {
        if (!observed) {
          findings.noProviderTeam.push(
            note(player.playerID, player.displayName, `new, but team ${player.teamID ?? 'none'} is not in the catalog`),
          );
          continue;
        }
        row.newPlayers += 1;
        leagueChanges.push({
          kind: 'new-player',
          sport,
          participantId: null,
          before: null,
          input: {
            externalId: player.playerID,
            displayName: player.displayName,
            participantType: 'player',
            sport,
            league: providerLeague,
            metadata: {
              position: player.position,
              jersey_number: player.jerseyNumber,
              team_external_id: observed,
              reference_catalog: { source: 'sgo', observed_at: snapshot.observedAt },
            },
          },
        });
        continue;
      }

      if (normalizeName(existing.display_name) !== normalizeName(player.displayName)) {
        findings.nameDifferences.push(
          note(player.playerID, existing.display_name, `the provider says "${player.displayName}"; the stored name stays`),
        );
      }
      // The collector used to save SGO's own team id, so that link names the same team.
      const link = teamLink(existing);
      const stored = link && !teamByExternalId.has(link) ? (catalogTeamFor(providerLeague, link) ?? link) : link;
      const lastObserved = catalogBlock(existing)?.observed_at;
      if (typeof lastObserved === 'string' && Date.parse(lastObserved) > Date.parse(snapshot.observedAt)) {
        findings.conflicts.push(
          note(player.playerID, existing.display_name, `the stored link was read ${lastObserved}, after this provider data`),
        );
        row.linksUnverified += 1;
        continue;
      }
      if (!observed) {
        findings.noProviderTeam.push(
          note(player.playerID, existing.display_name, `team ${player.teamID ?? 'none'} is not in the catalog; stored link ${stored ?? 'none'} stays`),
        );
        row.linksUnverified += 1;
        continue;
      }
      if (stored === observed) {
        row.linksConfirmed += 1;
        const filled = fillDetails(existing, player);
        if (link !== stored) {
          leagueChanges.push(changeFor('link-fix', existing, sport, link, { ...filled, team_external_id: observed }));
        } else if (filled) {
          leagueChanges.push(changeFor('detail-fill', existing, sport, stored, filled));
        }
        continue;
      }
      const metadata = {
        position: player.position ?? existing.metadata?.position ?? null,
        // A number belongs to the old team, so an unknown one is cleared rather than kept.
        jersey_number: stored ? player.jerseyNumber : (player.jerseyNumber ?? existing.metadata?.jersey_number ?? null),
        team_external_id: observed,
        reference_catalog: {
          source: 'sgo',
          observed_at: snapshot.observedAt,
          previous_teams: [
            ...previousTeams(existing),
            ...(stored ? [{ team_external_id: stored, replaced_at: snapshot.observedAt }] : []),
          ],
        },
      };
      if (!stored) {
        leagueChanges.push(changeFor('first-link', existing, sport, null, metadata));
        continue;
      }
      row.transfers += 1;
      transferFindings.push(note(player.playerID, existing.display_name, `${stored} to ${observed}`));
      transferChanges.push(changeFor('transfer', existing, sport, stored, metadata));
    }
    findings.transfers.push(...transferFindings);
    if (!fullyRead) {
      // Half a league can hide the other side of a move. Held even with no change planned, because
      // an empty league plans none.
      const count = leagueChanges.length + transferChanges.length;
      const shown = problems.slice(0, 5).join('; ');
      held.push({
        transfers: transferFindings,
        reason: `${sport}: ${rostersRead.length} of ${wantedTeams.length} rosters were read, so ${count} changes wait${shown ? ` (${shown}${problems.length > 5 ? `; and ${problems.length - 5} more` : ''})` : ''}`,
      });
    } else if (
      transferChanges.length > BULK_TRANSFER_LIMIT &&
      !options.approvedTransferSports?.includes(sport)
    ) {
      held.push({
        transfers: transferFindings,
        reason: `${sport}: ${transferChanges.length} transfers is over ${BULK_TRANSFER_LIMIT}, so an operator must approve them`,
      });
    } else {
      leagueChanges.push(...transferChanges);
    }
    if (fullyRead) changes.push(...leagueChanges);

    const observedIds = new Set(
      [...matched.byProviderId.values()].flatMap((existing) => (existing ? [existing.id] : [])),
    );
    for (const player of catalogPlayers) {
      if (observedIds.has(player.id)) continue;
      const link = teamLink(player);
      const unreadable = link !== null && rule.notListed?.includes(link) && !providerTeamOf.has(link);
      if (matched.heldIds.has(player.id) || !fullyRead || unreadable) {
        row.linksUnverified += 1;
        continue;
      }
      row.staleLinks += 1;
      findings.staleLinks.push(
        note(player.external_id ?? player.id, player.display_name, `stored team ${link ?? 'none'}; on no roster read ${snapshot.observedAt.slice(0, 10)}. Kept, not changed`),
      );
    }
  }

  const mapped = new Set(Object.values(SGO_LEAGUE_BY_SPORT));
  for (const league of snapshot.leagues) {
    if (league.enabled && !mapped.has(league.leagueID)) {
      findings.providerLeaguesNotInCatalog.push({
        sport: league.sportID,
        key: league.leagueID,
        name: league.name,
        detail: 'offered by the provider, not mapped to a catalog league',
      });
    }
  }

  changes.sort((a, b) => a.input.externalId.localeCompare(b.input.externalId));
  for (const list of Object.values(findings)) {
    list.sort((a, b) => a.sport.localeCompare(b.sport) || a.key.localeCompare(b.key));
  }
  return {
    planId: hashOf(changes),
    baselineHash: hashOf({ ...baseline, exportedAt: null }),
    snapshotHash: hashOf(snapshot),
    observedAt: snapshot.observedAt,
    changes,
    coverage,
    proofFixturesExcluded: baseline.participants.length - real.length,
    unreadableProviderRows: snapshot.unreadableRows,
    held,
    findings,
  };
}

/** The catalog after the plan, in memory. Used to prove that a second run changes nothing. */
export function projectPlan(baseline: CatalogBaseline, plan: CatalogPlan): CatalogBaseline {
  const changed = new Map(plan.changes.map((change) => [change.input.externalId, change.input]));
  const known = new Set(baseline.participants.map((row) => row.external_id));
  const toRow = (input: ParticipantUpsertInput, id: string, existing?: CatalogParticipant): CatalogParticipant => ({
    id,
    external_id: input.externalId,
    participant_type: input.participantType,
    sport: input.sport ?? null,
    league: input.league ?? null,
    display_name: input.displayName,
    metadata: { ...(existing?.metadata ?? {}), ...input.metadata },
  });
  return {
    ...baseline,
    participants: [
      ...baseline.participants.map((row) => {
        const input = row.external_id ? changed.get(row.external_id) : undefined;
        return input ? toRow(input, row.id, row) : row;
      }),
      ...[...changed.values()]
        .filter((input) => !known.has(input.externalId))
        .map((input) => toRow(input, `new:${input.externalId}`)),
    ],
  };
}

function matchTeams(
  providerTeams: ProviderTeam[],
  catalogTeams: CatalogParticipant[],
  options: PlanOptions,
  findings: CatalogPlan['findings'],
  note: (key: string, name: string, detail: string) => Finding,
): Map<string, string> {
  const catalog = new Map(catalogTeams.map((team) => [team.external_id as string, team]));
  const result = new Map<string, string>();
  const claimedBy = new Map<string, string>();
  for (const team of [...providerTeams].sort((a, b) => a.teamID.localeCompare(b.teamID))) {
    const name = team.names.long ?? team.names.medium ?? team.teamID;
    const approved = options.approvedTeamMap?.[team.teamID] ?? catalogTeamFor(team.leagueID, team.teamID);
    const target = catalog.has(team.teamID)
      ? [team.teamID]
      : approved && catalog.has(approved)
        ? [approved]
        : team.aliases.filter((alias) => catalog.has(alias));
    if (target.length > 1) {
      findings.conflicts.push(note(team.teamID, name, `old ids match ${target.length} catalog teams: ${target.join(', ')}`));
      continue;
    }
    const externalId = target[0];
    if (!externalId) {
      const suggestions = catalogTeams.filter((entry) => sameTeamName(team, entry));
      findings.providerTeamsNotInCatalog.push(
        note(
          team.teamID,
          name,
          suggestions.length === 1
            ? `name suggests ${suggestions[0]?.external_id}; needs approval in the team map`
            : `${suggestions.length} name matches; not created`,
        ),
      );
      continue;
    }
    const other = claimedBy.get(externalId);
    if (other) {
      findings.conflicts.push(note(team.teamID, name, `${externalId} is already matched by ${other}`));
      continue;
    }
    claimedBy.set(externalId, team.teamID);
    result.set(team.teamID, externalId);
    if (externalId !== team.teamID && externalId !== approved) {
      findings.teamIdChanged.push(note(team.teamID, name, `the catalog has the older id ${externalId}; it stays, and links use it`));
    }
  }
  for (const team of catalogTeams) {
    if (!claimedBy.has(team.external_id as string)) {
      findings.catalogTeamsNotReturned.push(note(team.external_id ?? team.id, team.display_name, 'no provider team matched'));
    }
  }
  return result;
}

/**
 * Provider player to catalog row: a row, null for a genuinely new player, or absent when a
 * person must decide. Names never link two people by themselves.
 */
function matchPlayers(
  providerPlayers: ProviderPlayer[],
  catalogPlayers: CatalogParticipant[],
  byExternalId: Map<string, CatalogParticipant>,
  findings: CatalogPlan['findings'],
  note: (key: string, name: string, detail: string) => Finding,
) {
  const byProviderId = new Map<string, CatalogParticipant | null>();
  const heldIds = new Set<string>();
  const claimedBy = new Map<string, string>();
  const inLeague = new Set(catalogPlayers.map((row) => row.id));
  const unmatched: ProviderPlayer[] = [];

  // Current ids first, so an old id listed by someone else can never take their row.
  for (const player of providerPlayers) {
    const row = byExternalId.get(player.playerID);
    if (!row) {
      unmatched.push(player);
    } else if (!inLeague.has(row.id)) {
      findings.conflicts.push(
        note(player.playerID, player.displayName, isProofFixture(row) ? 'the id belongs to a proof fixture' : `the id belongs to a ${row.sport} ${row.participant_type}`),
      );
    } else {
      byProviderId.set(player.playerID, row);
      claimedBy.set(row.id, player.playerID);
    }
  }
  const stillUnmatched: ProviderPlayer[] = [];
  for (const player of unmatched) {
    const rows = [...new Set(player.aliases.map((alias) => byExternalId.get(alias)))].filter(
      (row): row is CatalogParticipant => !!row && inLeague.has(row.id),
    );
    const row = rows[0];
    if (!row) {
      stillUnmatched.push(player);
    } else if (rows.length > 1 || claimedBy.has(row.id)) {
      for (const entry of rows) if (!claimedBy.has(entry.id)) heldIds.add(entry.id);
      findings.conflicts.push(note(player.playerID, player.displayName, `old ids match ${rows.map((r) => r.external_id).join(', ')}, which is not one free player`));
    } else {
      byProviderId.set(player.playerID, row);
      claimedBy.set(row.id, player.playerID);
      findings.playerIdChanged.push(note(player.playerID, row.display_name, `the catalog has the older id ${row.external_id}; the participant and its id stay`));
    }
  }
  const freeByName = new Map<string, CatalogParticipant[]>();
  for (const row of catalogPlayers) {
    if (claimedBy.has(row.id)) continue;
    const key = normalizeName(row.display_name);
    freeByName.set(key, [...(freeByName.get(key) ?? []), row]);
  }
  for (const player of stillUnmatched) {
    const same = freeByName.get(normalizeName(player.displayName)) ?? [];
    if (same.length === 0) {
      byProviderId.set(player.playerID, null);
      continue;
    }
    for (const row of same) heldIds.add(row.id);
    findings.possibleDuplicates.push(
      note(player.playerID, player.displayName, `same name as ${same.map((row) => row.external_id).join(', ')}, which the provider did not return. Not created until a person decides`),
    );
  }
  return { byProviderId, heldIds };
}

function changeFor(
  kind: ChangeKind,
  existing: CatalogParticipant,
  sport: string,
  stored: string | null,
  metadata: Record<string, unknown>,
): PlannedChange {
  return {
    kind,
    sport,
    participantId: existing.id,
    before: { teamExternalId: stored },
    input: {
      externalId: existing.external_id as string,
      displayName: existing.display_name,
      participantType: 'player',
      sport: existing.sport,
      league: existing.league,
      metadata,
    },
  };
}

function fillDetails(existing: CatalogParticipant, player: ProviderPlayer) {
  const metadata = existing.metadata ?? {};
  const position = metadata.position == null && player.position;
  const jersey = metadata.jersey_number == null && player.jerseyNumber;
  if (!position && !jersey) return null;
  return {
    ...(position ? { position } : {}),
    ...(jersey ? { jersey_number: jersey } : {}),
  };
}

/** The same rule the Smart Form's search uses: a non-null `proofIssue` marks a fixture. */
function isProofFixture(row: CatalogParticipant): boolean {
  return row.metadata?.proofIssue != null;
}

function teamLink(row: CatalogParticipant): string | null {
  const value = row.metadata?.team_external_id;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function previousTeams(row: CatalogParticipant): unknown[] {
  const previous = catalogBlock(row)?.previous_teams;
  return Array.isArray(previous) ? previous : [];
}

function catalogBlock(row: CatalogParticipant) {
  return row.metadata?.reference_catalog as { previous_teams?: unknown; observed_at?: unknown } | null | undefined;
}

export function normalizeName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/ (jr|sr|ii|iii|iv)$/, '');
}

/** Suggestion only. "Akron Zips" minus "Zips" is compared with a school's short name. */
function sameTeamName(team: ProviderTeam, entry: CatalogParticipant): boolean {
  const long = normalizeName(team.names.long ?? '');
  const medium = normalizeName(team.names.medium ?? '');
  const place = medium && long.endsWith(` ${medium}`) ? long.slice(0, -medium.length - 1) : '';
  const provider = new Set([long, place].filter(Boolean));
  return [entry.display_name, entry.metadata?.abbreviation, entry.metadata?.shortName].some(
    (name) => typeof name === 'string' && provider.has(normalizeName(name)),
  );
}

export function hashOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(sortKeys(value))).digest('hex');
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => [key, sortKeys(entry)]),
  );
}
