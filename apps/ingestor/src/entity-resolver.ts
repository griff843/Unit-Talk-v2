import type { EventParticipantRole, EventRow, IngestorRepositoryBundle, ParticipantRow } from '@unit-talk/db';
import { mapWithConcurrency, withRetry } from './cooperative.js';
import type {
  SGOEventStatus,
  SGOResolvedEvent,
  SGOResolvedPlayer,
  SGOResolvedTeam,
} from './sgo-fetcher.js';
import { deriveDisplayNameFromProviderId } from './sgo-fetcher.js';
import { playerTeamAfter, type PlayerTeamSighting } from './player-team.js';
import { catalogSportId, hasOnePersonSides } from './sgo-leagues.js';

function toEasternDate(utcIso: string): string {
  return new Date(utcIso).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

/**
 * Conservative default for per-event player entity-resolution concurrency (UTV2-1298).
 * Caps concurrent PostgREST writes so a heavy MLB slate (~15 events × ~55 players =
 * ~1,700 round-trips) drains well under the 240s per-league wall-clock without a
 * connection / schema-cache / statement-timeout storm.
 */
export const DEFAULT_ENTITY_RESOLUTION_CONCURRENCY = 8;

/** Players saved per request (WORK-2026121527). One at a time, a full slate ran out of time. */
export const ENTITY_BATCH_SIZE = 50;

/**
 * Default total attempt count per participant/event-participant upsert call (UTV2-1373).
 * 3 total = 1 initial attempt + 2 retries, per PM requirement.
 */
export const DEFAULT_ENTITY_UPSERT_ATTEMPTS = 3;

/**
 * Resolve the effective total attempt count for participant upsert operations.
 * `UNIT_TALK_INGESTOR_ENTITY_UPSERT_RETRIES` sets the total attempt count (not a
 * separate retry count); `options.upsertAttempts` wins over env. Always >= 1.
 */
export function resolveEntityUpsertAttempts(options: ResolveEntityOptions): number {
  if (typeof options.upsertAttempts === 'number' && Number.isFinite(options.upsertAttempts)) {
    return Math.max(1, Math.floor(options.upsertAttempts));
  }
  const envValue = Number(process.env.UNIT_TALK_INGESTOR_ENTITY_UPSERT_RETRIES);
  if (Number.isFinite(envValue) && envValue >= 1) {
    return Math.floor(envValue);
  }
  return DEFAULT_ENTITY_UPSERT_ATTEMPTS;
}

/**
 * Resolve the effective entity-resolution concurrency. Reversible + observable:
 * `UNIT_TALK_INGESTOR_ENTITY_RESOLUTION_SEQUENTIAL=true` forces the old sequential
 * behavior (concurrency 1); `UNIT_TALK_INGESTOR_ENTITY_CONCURRENCY=<n>` overrides the
 * cap; an explicit `options.concurrency` (tests) wins over both. Always >= 1.
 */
export function resolveEntityConcurrency(options: ResolveEntityOptions): number {
  if (
    String(process.env.UNIT_TALK_INGESTOR_ENTITY_RESOLUTION_SEQUENTIAL).toLowerCase() ===
    'true'
  ) {
    return 1;
  }
  if (typeof options.concurrency === 'number' && Number.isFinite(options.concurrency)) {
    return Math.max(1, Math.floor(options.concurrency));
  }
  const envValue = Number(process.env.UNIT_TALK_INGESTOR_ENTITY_CONCURRENCY);
  if (Number.isFinite(envValue) && envValue >= 1) {
    return Math.floor(envValue);
  }
  return DEFAULT_ENTITY_RESOLUTION_CONCURRENCY;
}

export interface ResolveEntityOptions {
  logger?: Pick<Console, 'warn'>;
  providerKey?: string;
  ingestionCycleRunId?: string;
  snapshotAt?: string;
  historical?: boolean;
  /** Batches of players saved at once, per event. Overrides env. 1 = sequential. */
  concurrency?: number;
  /** Checked before every game and batch of players, so a timed-out cycle really stops. (WORK-2026121527) */
  signal?: AbortSignal | undefined;
  /** Share between calls to load each sport's teams once. */
  teamCache?: Map<string, ParticipantRow[]>;
  /** Feed ids of the players these finished games show playing. Only they prove a team. */
  playedIds?: ReadonlySet<string>;
  /** Total per-call attempt count for participant/event-participant upserts. Overrides env. 1 = no retry. */
  upsertAttempts?: number;
}

/** Phase timing + counts for the entity-resolution phase (UTV2-1298 observability). */
export interface EntityResolutionTimings {
  totalMs: number;
  eventUpsertMs: number;
  teamLinkMs: number;
  playerUpsertMs: number;
  eventParticipantMs: number;
  concurrency: number;
  events: number;
  teamLinks: number;
  /** Feed teams with no single catalog team carrying their feed id. Never linked by name (WORK-2026121512). */
  teamLinksUnmatched: number;
  players: number;
  eventParticipants: number;
  errors: number;
  /** How many upsert calls succeeded only after a transient timeout retry (UTV2-1373). Non-zero is informational, not a failure. */
  transientRetryCount: number;
}

/** What a poll showed about the feed's team ids and our catalog. (WORK-2026121511) */
export interface TeamIdReport {
  /** Feed team ids our catalog has. */
  matched: string[];
  /** Feed team ids our catalog does not have, with the feed's name for each. */
  unmatched: Record<string, string>;
}

export interface EntityResolutionSummary {
  resolvedEventsCount: number;
  resolvedParticipantsCount: number;
  /** Present when entity resolution actually ran; omitted on skip/default paths. */
  timings?: EntityResolutionTimings;
  teams?: TeamIdReport;
}

export async function resolveSgoEntities(
  events: SGOResolvedEvent[],
  repositories: Pick<
    IngestorRepositoryBundle,
    'events' | 'eventParticipants' | 'participants'
  >,
  options: ResolveEntityOptions = {},
): Promise<EntityResolutionSummary> {
  const resolvedEventIds = new Set<string>();
  const resolvedParticipantIds = new Set<string>();
  const teamCache = options.teamCache ?? new Map<string, ParticipantRow[]>();
  const teams: TeamIdReport = { matched: [], unmatched: {} };
  const concurrency = resolveEntityConcurrency(options);
  const upsertAttempts = resolveEntityUpsertAttempts(options);

  // UTV2-1298 phase timing: aggregate time spent per DB sub-phase. Player sub-phase
  // sums overlap under concurrency (sum > wall-clock), which is intentional — the gap
  // between `totalMs` (wall-clock) and the summed sub-phases shows the concurrency win.
  const t = {
    eventUpsertMs: 0,
    teamLinkMs: 0,
    playerUpsertMs: 0,
    eventParticipantMs: 0,
    events: 0,
    teamLinks: 0,
    teamLinksUnmatched: 0,
    players: 0,
    eventParticipants: 0,
    errors: 0,
    transientRetryCount: 0,
  };
  const startedAt = performance.now();

  const readable = events.flatMap((event) => {
    const sportId = catalogSportId(event.leagueKey ?? event.sportKey);
    if (sportId && event.startsAt) return [{ event, sportId, startsAt: event.startsAt }];
    options.logger?.warn?.(
      `Skipping entity resolution for event ${event.providerEventId}: missing sport or start time`,
    );
    return [];
  });

  // Loaded first, so games saved at once share one read of each sport's teams.
  for (const { event, sportId } of readable) {
    const hasTeams = event.teams.home ?? event.teams.away;
    if (hasTeams && !hasOnePersonSides(event.leagueKey)) {
      await getTeamsForSport(sportId, repositories, teamCache);
    }
  }

  // Games are saved several at a time: one at a time took about 0.8 seconds each, so a full
  // college basketball week would pass the league's time limit. The feed can repeat a game, and
  // the later copy must win, so copies of one game stay in order.
  const copiesByGame = new Map<string, typeof readable>();
  for (const entry of readable) {
    const copies = copiesByGame.get(entry.event.providerEventId) ?? [];
    copies.push(entry);
    copiesByGame.set(entry.event.providerEventId, copies);
  }
  const saveGame = async ({ event, sportId, startsAt }: (typeof readable)[number]) => {
    options.signal?.throwIfAborted();
    const eventUpsertStart = performance.now();
    const resolvedEvent = await repositories.events.upsertByExternalId({
      externalId: event.providerEventId,
      sportId,
      eventName: event.eventName,
      eventDate: toEasternDate(startsAt),
      status: mapSGOStatus(event.status),
      metadata: {
        source: options.providerKey ?? 'sgo',
        providerKey: options.providerKey ?? 'sgo',
        ingestionSource: 'ingestor.cycle',
        ingestionCycleRunId: options.ingestionCycleRunId ?? null,
        ingestedAt: options.snapshotAt ?? new Date().toISOString(),
        ingestionMode: options.historical ? 'historical' : 'live',
        venue: event.venue ?? null,
        broadcast: event.broadcast ?? null,
        home_team_external_id: event.teams.home?.teamId ?? null,
        away_team_external_id: event.teams.away?.teamId ?? null,
        starts_at: event.startsAt ?? null,
      },
    });
    t.eventUpsertMs += performance.now() - eventUpsertStart;
    t.events += 1;
    resolvedEventIds.add(resolvedEvent.id);

    const teamLinkStart = performance.now();
    const teamSides = [
      [event.teams.home, 'home'] as const,
      [event.teams.away, 'away'] as const,
    ];
    for (const [team, role] of hasOnePersonSides(event.leagueKey) ? [] : teamSides) {
      if (team) {
        t.teamLinks += 1;
      }
      options.signal?.throwIfAborted();
      const linkedEventParticipants = await linkResolvedTeam(
        team,
        role,
        sportId,
        resolvedEvent.id,
        repositories,
        teamCache,
        resolvedParticipantIds,
        options,
      );
      t.eventParticipants += linkedEventParticipants;
      if (team && linkedEventParticipants === 0) {
        t.teamLinksUnmatched += 1;
        teams.unmatched[team.teamId?.trim() || `no id for ${team.displayName}`] = team.displayName;
      } else if (team?.teamId) {
        teams.matched.push(team.teamId.trim());
      }
    }
    t.teamLinkMs += performance.now() - teamLinkStart;
    return resolvedEvent;
  };
  const savedRows = new Map<(typeof readable)[number], EventRow>();
  await mapWithConcurrency([...copiesByGame.values()], concurrency, async (copies) => {
    for (const copy of copies) savedRows.set(copy, await saveGame(copy));
  });

  // Players stay one game at a time: a player can be in several of these games, and each save
  // of their team reads what the game before it stored.
  for (const entry of readable) {
    options.signal?.throwIfAborted();
    const { event, sportId } = entry;
    const resolvedEvent = savedRows.get(entry)!;
    const onePersonSides = hasOnePersonSides(event.leagueKey);

    const { playerMap, placeholderNames } = readListedPeople(event);

    const sideRoles = new Map<string, SideRole>();
    if (onePersonSides) {
      const sides = resolveOnePersonSides(event.teams, playerMap, placeholderNames);
      for (const [playerId, role] of sides.roles) {
        sideRoles.set(playerId, role);
      }
      for (const side of sides.unmatched) {
        t.teamLinksUnmatched += 1;
        teams.unmatched[side.teamId?.trim() || `no id for ${side.displayName}`] = side.displayName;
        options.logger?.warn?.(
          `Unable to tell which ${sportId} participant is "${side.displayName}" ` +
            `(feed id ${side.teamId?.trim() || 'none'}) in event ${event.providerEventId}; skipping side link`,
        );
      }
    }

    // Players are independent within an event, so they are saved in batches with bounded
    // concurrency. Each batch saves its players before it links them to the event.
    const players = [...playerMap.values()];
    const seenAt = options.snapshotAt ?? new Date().toISOString();
    const batches: SGOResolvedPlayer[][] = [];
    for (let i = 0; i < players.length; i += ENTITY_BATCH_SIZE) {
      batches.push(players.slice(i, i + ENTITY_BATCH_SIZE));
    }
    const retry = {
      attempts: upsertAttempts,
      baseDelayMs: 100,
      maxDelayMs: 1500,
      isRetryable: isTransientParticipantUpsertTimeout,
      onRetry: () => { t.transientRetryCount += 1; },
    };
    await mapWithConcurrency(batches, concurrency, async (batch) => {
      options.signal?.throwIfAborted();
      const participantStart = performance.now();
      const participants = await withRetry(
        () =>
          repositories.participants.upsertManyByExternalId(
            batch.map((player) => {
              const sighting = teamSighting(event, player, options.playedIds, seenAt);
              return {
                externalId: player.playerId,
                displayName:
                  player.displayName.length > 0
                    ? player.displayName
                    : deriveDisplayNameFromProviderId(player.playerId),
                // A name made from the provider id must not replace a stored real name.
                displayNameIsPlaceholder:
                  player.displayName.length === 0 || placeholderNames.has(player),
                participantType: 'player' as const,
                sport: sportId,
                league: event.leagueKey ?? null,
                // Send only what the game feed says. A null here would erase a stored value.
                metadata: {},
                ...(sighting
                  ? { metadataFromStored: (stored: Record<string, unknown> | null) => playerTeamAfter(stored, sighting) }
                  : {}),
              };
            }),
          ),
        retry,
      );
      t.playerUpsertMs += performance.now() - participantStart;
      t.players += participants.length;
      for (const participant of participants) {
        resolvedParticipantIds.add(participant.id);
      }

      options.signal?.throwIfAborted();
      const linkStart = performance.now();
      await withRetry(
        () =>
          repositories.eventParticipants.upsertMany(
            participants.map((participant) => ({
              eventId: resolvedEvent.id,
              participantId: participant.id,
              role: sideRoles.get(participant.external_id ?? '') ?? ('competitor' as const),
            })),
          ),
        retry,
      );
      t.eventParticipantMs += performance.now() - linkStart;
      t.eventParticipants += participants.length;
    });
  }

  return {
    resolvedEventsCount: resolvedEventIds.size,
    resolvedParticipantsCount: resolvedParticipantIds.size,
    teams,
    timings: {
      totalMs: Math.round(performance.now() - startedAt),
      eventUpsertMs: Math.round(t.eventUpsertMs),
      teamLinkMs: Math.round(t.teamLinkMs),
      playerUpsertMs: Math.round(t.playerUpsertMs),
      eventParticipantMs: Math.round(t.eventParticipantMs),
      concurrency,
      events: t.events,
      teamLinks: t.teamLinks,
      teamLinksUnmatched: t.teamLinksUnmatched,
      players: t.players,
      eventParticipants: t.eventParticipants,
      errors: t.errors,
      transientRetryCount: t.transientRetryCount,
    },
  };
}

/** What a game says about one player's team. Null when it names none. */
function teamSighting(
  event: SGOResolvedEvent,
  { playerId, teamId }: SGOResolvedPlayer,
  playedIds: ReadonlySet<string> | undefined,
  seenAt: string,
): PlayerTeamSighting | null {
  // A fighter's `teamId` is their own side of the bout, not a team.
  if (!teamId || !event.startsAt || hasOnePersonSides(event.leagueKey)) return null;
  const inThisGame = teamId === event.teams.home?.teamId || teamId === event.teams.away?.teamId;
  return { teamId, gameAt: event.startsAt, seenAt, played: inThisGame && (playedIds?.has(playerId) ?? false) };
}

/**
 * True when a finished game someone played in is newer than what is stored about their team: it
 * moves them, or confirms the stored team at a later date. Its stats can arrive after its results
 * were saved. Once saved, the same game is no longer newer, so this is true at most once.
 */
export function hasNewTeamEvidence(
  event: SGOResolvedEvent,
  playedIds: ReadonlySet<string>,
  storedMetadata: (playerId: string) => Record<string, unknown> | null,
): boolean {
  return event.players.some((player) => {
    const stored = playedIds.has(player.playerId) ? storedMetadata(player.playerId) : null;
    const sighting = stored && teamSighting(event, player, playedIds, event.startsAt ?? '');
    return Boolean(sighting?.played && Object.keys(playerTeamAfter(stored, sighting)).length > 0);
  });
}

function isTransientParticipantUpsertTimeout(error: unknown): boolean {
  const msg = (error as Error | null)?.message;
  if (typeof msg !== 'string') {
    return false;
  }
  return /statement timeout|canceling statement due to statement timeout|57014/i.test(msg);
}

async function linkResolvedTeam(
  team: SGOResolvedTeam | null,
  role: Extract<EventParticipantRole, 'home' | 'away'>,
  sportId: string,
  eventId: string,
  repositories: Pick<IngestorRepositoryBundle, 'eventParticipants' | 'participants'>,
  teamCache: Map<string, ParticipantRow[]>,
  resolvedParticipantIds: Set<string>,
  options: ResolveEntityOptions,
): Promise<number> {
  if (!team) {
    return 0;
  }

  const existingTeams = await getTeamsForSport(sportId, repositories, teamCache);
  // WORK-2026121512: the feed's own team id is the only identity. Matching on how a
  // name ends never linked "Philadelphia 76ers" to "Sixers", and linked "Charlotte
  // Hornets" to the Nets whenever the Nets loaded first. No id match means no link:
  // a pick left open is recoverable, a result credited to the wrong team is not.
  const teamId = team.teamId?.trim();
  const matches = teamId
    ? existingTeams.filter((row) => row.external_id === teamId)
    : [];
  const match = matches.length === 1 ? matches[0] : undefined;

  if (!match) {
    options.logger?.warn?.(
      `Unable to match team "${team.displayName}" (feed id ${teamId || 'none'}, ` +
        `${matches.length} catalog matches) for sport ${sportId}; skipping team link`,
    );
    return 0;
  }

  resolvedParticipantIds.add(match.id);
  await repositories.eventParticipants.upsert({
    eventId,
    participantId: match.id,
    role,
  });
  return 1;
}

async function getTeamsForSport(
  sportId: string,
  repositories: Pick<IngestorRepositoryBundle, 'participants'>,
  cache: Map<string, ParticipantRow[]>,
) {
  const cached = cache.get(sportId);
  if (cached) {
    return cached;
  }

  const teams = await repositories.participants.listByType('team', sportId);
  cache.set(sportId, teams);
  return teams;
}

type SideRole = Extract<EventParticipantRole, 'home' | 'away'>;

/** Everyone the feed names in an event, by feed id. */
function readListedPeople(event: SGOResolvedEvent): {
  playerMap: Map<string, SGOResolvedPlayer>;
  placeholderNames: Set<SGOResolvedPlayer>;
} {
  const playerMap = new Map<string, SGOResolvedPlayer>();
  // Players known only from odds get a name made from their provider id.
  const placeholderNames = new Set<SGOResolvedPlayer>();
  for (const player of event.players) {
    playerMap.set(player.playerId, player);
  }
  for (const providerParticipantId of event.providerParticipantIds) {
    if (isReservedSideParticipantId(providerParticipantId)) {
      continue;
    }
    if (!playerMap.has(providerParticipantId)) {
      const oddsOnlyPlayer: SGOResolvedPlayer = {
        playerId: providerParticipantId,
        teamId: null,
        displayName: deriveDisplayNameFromProviderId(providerParticipantId),
        firstName: null,
        lastName: null,
      };
      placeholderNames.add(oddsOnlyPlayer);
      playerMap.set(providerParticipantId, oddsOnlyPlayer);
    }
  }
  return { playerMap, placeholderNames };
}

/**
 * The feed id of the one person on each side of a fight, by the rule that linked them when the
 * fight was stored. Null when the feed no longer shows who both of them are.
 */
export function readOnePersonSideIds(
  event: SGOResolvedEvent,
): { home: string; away: string } | null {
  const { playerMap, placeholderNames } = readListedPeople(event);
  const { roles } = resolveOnePersonSides(event.teams, playerMap, placeholderNames);
  const idOn = (side: SideRole) => [...roles].find(([, role]) => role === side)?.[0];
  const home = idOn('home');
  const away = idOn('away');
  return home && away ? { home, away } : null;
}

/**
 * Finds the person on each side of a one-person event and adds them to `playerMap` if the
 * feed lists them only as a side. Ids decide first, then one exact name. A side that could
 * be two people, or both sides resolving to one person, is left unlinked. So is a side with
 * no match while someone listed belongs to neither side: they may be the same person under
 * another spelling, and must not be saved twice. (WORK-2026122591)
 */
export function resolveOnePersonSides(
  teams: SGOResolvedEvent['teams'],
  playerMap: Map<string, SGOResolvedPlayer>,
  placeholderNames: ReadonlySet<SGOResolvedPlayer> = new Set(),
): { roles: Map<string, SideRole>; unmatched: SGOResolvedTeam[] } {
  const listed = [...playerMap.values()];
  const findListed = (side: SGOResolvedTeam): SGOResolvedPlayer | 'ambiguous' | null => {
    const sideId = side.teamId?.trim();
    const own = sideId ? playerMap.get(sideId) : undefined;
    if (own) return own;
    const byId = sideId ? listed.filter((player) => player.teamId?.trim() === sideId) : [];
    if (byId.length > 0) return byId.length === 1 ? byId[0]! : 'ambiguous';
    const name = normalizePersonName(side.displayName);
    const byName = listed.filter((player) => normalizePersonName(player.displayName) === name);
    if (byName.length > 0) return byName.length === 1 ? byName[0]! : 'ambiguous';
    return null;
  };

  const sides = [
    { side: teams.home, role: 'home' as const },
    { side: teams.away, role: 'away' as const },
  ].flatMap(({ side, role }) => {
    if (!side) return [];
    const found = findListed(side);
    return [{ side, role, person: found === 'ambiguous' ? null : found, isListed: found !== null }];
  });
  const claimed = new Set(sides.map(({ person }) => person?.playerId));
  if (listed.every((player) => claimed.has(player.playerId))) {
    for (const entry of sides) {
      const sideId = entry.side.teamId?.trim();
      if (!entry.isListed && sideId) {
        entry.person = { playerId: sideId, teamId: null, displayName: entry.side.displayName, firstName: null, lastName: null };
      }
    }
  }
  const [first, second] = sides;
  const samePerson = Boolean(first?.person && first.person.playerId === second?.person?.playerId);

  const roles = new Map<string, SideRole>();
  const unmatched: SGOResolvedTeam[] = [];
  for (const { side, role, person } of sides) {
    if (!person || samePerson) {
      unmatched.push(side);
      continue;
    }
    roles.set(person.playerId, role);
    playerMap.set(
      person.playerId,
      placeholderNames.has(person) ? { ...person, displayName: side.displayName } : person,
    );
  }
  return { roles, unmatched };
}

function normalizePersonName(value: string) {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function isReservedSideParticipantId(value: string) {
  const normalized = value.trim().toLowerCase();
  return /^(player[-_])?(home|away)$/.test(normalized);
}

export function mapSGOStatus(status: SGOEventStatus | null | undefined) {
  if (!status) {
    return 'scheduled';
  }
  // WORK-2026121512: checked before `finalized`, so a cancelled game that the feed
  // also marks final can never open the results gate.
  if (status.cancelled) {
    return 'cancelled';
  }
  // Also before `finalized`: a game that never started has no result to settle on. The
  // event store keeps `postponed` until the game is played and final.
  if (status.delayed && !status.started) {
    return 'postponed';
  }
  // SGO uses status.finalized (not status.completed) as the authoritative completion signal.
  // status.completed is unreliable — SGO does not set it consistently across all event types
  // (e.g. playoff games). Use status.finalized as the sole gate for 'completed'.
  // See: docs/05_operations/PROVIDER_KNOWLEDGE_BASE.md
  if (status.finalized) {
    return 'completed';
  }
  if (status.live) {
    return 'in_progress';
  }
  return 'scheduled';
}
