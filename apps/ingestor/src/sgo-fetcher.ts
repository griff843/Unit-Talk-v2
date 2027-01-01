import type { BookTimeMemory } from './book-time-memory.js';
import type { SGOPairedProp } from './sgo-normalizer.js';
import {
  buildSgoOddsRequestUrl,
  buildSgoResultsRequestUrl,
  inferSgoParticipantId,
  normalizeSgoProviderMarketKey,
  parseSgoOddId,
  stripSgoSideSuffix,
} from './sgo-request-contract.js';
import { mapCooperatively } from './cooperative.js';
import {
  authorizeSgoRequest,
  SgoBudgetError,
  SgoUsageOutageError,
  SGO_EVENTS_PAGE_OBJECTS,
  type SgoUsageBudget,
} from './sgo-usage-budget.js';

const SGO_USAGE_ENDPOINT = 'https://api.sportsgameodds.com/v2/account/usage';
const MAX_SGO_PAGINATION_PAGES = 100;

export interface SGOFetchOptions {
  apiKey: string;
  league: string;
  snapshotAt: string;
  startsAfter?: string;
  startsBefore?: string;
  providerEventIds?: string[];
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /**
   * When true, switches from live-odds mode (oddsAvailable=true) to historical
   * mode (finalized=true + includeOpenCloseOdds=true).
   * Use for backfill of completed events.
   * Historical events have oddsAvailable=false so they are excluded by the live filter.
   */
  historical?: boolean;
  /** When true, passes bookmakerID=pinnacle to restrict response to Pinnacle odds only. */
  pinnacleOnly?: boolean;
  /**
   * When set, restricts the request to these PLAYER_ID-wildcard oddID patterns
   * (dedicated player-prop fetch). Never combined with pinnacleOnly — Pinnacle
   * carries no player props. See SGO_PLAYER_PROP_ODD_ID_PATTERNS. (UTV2-1275 Wave 1)
   */
  playerPropOddIdPatterns?: string[];
  /** When true, requests SGO open/close fields on a live fetch (used by the player-prop fetch). */
  includeOpenCloseOdds?: boolean;
  requestObserver?: SGORequestObserver;
  /**
   * External abort signal. When aborted (e.g. by the runner's per-league timeout),
   * any in-flight page fetch is cancelled and pagination stops, surfacing the
   * abort to the caller so the cycle fails closed rather than hanging. (UTV2-1280)
   */
  signal?: AbortSignal;
  /** Required for live requests: every request is charged to it first. (WORK-2026121119) */
  budget?: SgoUsageBudget;
  /**
   * Receives each raw page as it arrives. When set, the pages are released after they
   * are read, and `rawPayloads` and `rawBodies` come back empty. (WORK-2026121527)
   */
  onRawPage?: SGORawPageSink;
  /** Refuses a book's price when the book itself dates it earlier than one already seen. */
  bookTimes?: BookTimeMemory;
}

export type SGORawPageSink = (payload: unknown, rawBody: string) => Promise<void>;

export interface SGOFetchResult {
  eventsCount: number;
  events: SGOResolvedEvent[];
  pairedProps: SGOPairedProp[];
  rawPayloads: unknown[];
  rawBodies: string[];
  requestTelemetry: SGORequestTelemetry;
  /** Prices refused because they had no trustworthy line. (WORK-2026121522) */
  lineDrops: SgoLineDrops;
  /** What the answer left out, or null when it was whole. */
  gap?: SGOFetchGap | null;
  /** SGO answered in full with an empty list. Absent when nothing was asked or the reply was unreadable. */
  listedNoGames?: boolean;
}

/** Why a fetch can't be read as "this is everything". (WORK-2026122707) */
export interface SGOFetchGap {
  /** Paging stopped before SGO said it was finished. The pages already read are kept. */
  stoppedEarly: 'not_found' | 'time_budget' | null;
  /** Games asked for by id that SGO did not return. */
  missingEventIds: string[];
  /** Games returned that were not asked for. They are not used. */
  unexpectedEventIds: string[];
}

export type SgoLineMarketKind = 'spread' | 'total' | 'player-prop';

export interface SgoLineDropCount {
  /** Current prices seen that need a line. */
  prices: number;
  /** Dropped: the source sent a price without its own line. */
  missingLine: number;
  /** Dropped: the two teams' spreads were not exact opposites. */
  mismatchedSpread: number;
}

export interface SgoLineDrops {
  /** Keyed `<book or consensus>/<market kind>`. Current prices only. */
  bySource: Record<string, SgoLineDropCount>;
  /** Team-total markets skipped: they have no market key of their own yet. */
  teamTotals: number;
  /**
   * Prices skipped per book because the book dated them earlier than one already seen.
   * Absent when there were none.
   */
  olderByBook?: Record<string, number>;
  /** A few of them. A line that changed here may be a real move, not an older price. */
  olderSamples?: SgoOlderPriceSample[];
}

export interface SgoOlderPriceSample {
  book: string;
  /** SGO's id for the side whose time went back. */
  oddId: string;
  keptTime: string;
  keptLine: number | null;
  skippedTime: string;
  skippedLine: number | null;
}

const OLDER_SAMPLE_LIMIT = 3;

export function createEmptyLineDrops(): SgoLineDrops {
  return { bySource: {}, teamTotals: 0 };
}

export function mergeLineDrops(a: SgoLineDrops, b: SgoLineDrops): SgoLineDrops {
  const merged: SgoLineDrops = { bySource: {}, teamTotals: a.teamTotals + b.teamTotals };
  for (const drops of [a, b]) {
    for (const [source, count] of Object.entries(drops.bySource)) {
      const target = (merged.bySource[source] ??= { prices: 0, missingLine: 0, mismatchedSpread: 0 });
      target.prices += count.prices;
      target.missingLine += count.missingLine;
      target.mismatchedSpread += count.mismatchedSpread;
    }
    for (const [book, count] of Object.entries(drops.olderByBook ?? {})) {
      merged.olderByBook = { ...merged.olderByBook, [book]: (merged.olderByBook?.[book] ?? 0) + count };
    }
    if (drops.olderSamples) {
      merged.olderSamples = [...(merged.olderSamples ?? []), ...drops.olderSamples].slice(0, OLDER_SAMPLE_LIMIT);
    }
  }
  return merged;
}

/** Warn when a source loses more than this share of one market kind in a cycle. */
export const LINE_DROP_WARN_SHARE = 0.05;
/** ...and at least this many prices, unless it lost all of them. */
export const LINE_DROP_WARN_MIN_PRICES = 4;

const droppedPrices = (count: SgoLineDropCount) => count.missingLine + count.mismatchedSpread;

export function isExcessiveLineDrop(count: SgoLineDropCount): boolean {
  const dropped = droppedPrices(count);
  return (
    dropped > 0 &&
    (dropped === count.prices ||
      (dropped >= LINE_DROP_WARN_MIN_PRICES && dropped / count.prices > LINE_DROP_WARN_SHARE))
  );
}

/** Half the warning share, so a book hovering around it does not alert every cycle. */
export function isRecoveredLineDrop(count: SgoLineDropCount): boolean {
  return count.prices > 0 && droppedPrices(count) / count.prices <= LINE_DROP_WARN_SHARE / 2;
}

/**
 * Names each source and market kind that lost more than a small share of its
 * prices this cycle, or null. Measured per market kind: a book whose spreads all
 * vanish is hidden in its own total once several hundred player props are counted.
 */
export function describeExcessiveLineDrops(drops: SgoLineDrops): string | null {
  const parts = Object.entries(drops.bySource)
    .map(([source, count]) => ({ source, count, dropped: droppedPrices(count) }))
    .filter(({ count }) => isExcessiveLineDrop(count))
    .sort((left, right) => left.source.localeCompare(right.source))
    .map(
      ({ source, count, dropped }) =>
        `${source} ${dropped} of ${count.prices} (no line ${count.missingLine}, spread mismatch ${count.mismatchedSpread})`,
    );
  return parts.length === 0
    ? null
    : `SGO prices dropped for lack of a trustworthy line: ${parts.join('; ')}. SGO may have changed a field name.`;
}

export interface SGOResultsFetchOptions {
  apiKey: string;
  league: string;
  snapshotAt: string;
  startsAfter?: string;
  startsBefore?: string;
  providerEventIds?: string[];
  lookbackHours?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Max total time for all paginated fetches (ms). Defaults to 300_000 (5 min). */
  maxFetchMs?: number;
  requestObserver?: SGORequestObserver;
  /** External abort signal — cancels in-flight result fetches on per-league timeout. (UTV2-1280) */
  signal?: AbortSignal;
  /** Required for live requests: every request is charged to it first. (WORK-2026121119) */
  budget?: SgoUsageBudget;
  /** See {@link SGOFetchOptions.onRawPage}. */
  onRawPage?: SGORawPageSink;
}

export interface SGORequestTelemetry {
  provider: 'sgo';
  endpoint: 'odds' | 'results';
  requestCount: number;
  successfulRequests: number;
  creditsUsed: number;
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
  lastStatus: number | null;
  rateLimitHitCount: number;
  backoffCount: number;
  backoffMs: number;
  retryAfterMs: number | null;
  throttled: boolean;
  headersSeen: boolean;
}

export interface SGORequestCapture {
  provider: 'sgo';
  endpoint: 'odds' | 'results';
  url: string;
  pageIndex: number;
  cursor: string | null;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  status: number;
  headers: Record<string, string>;
  payload: unknown;
  responseBytes: number;
  endOfResults: boolean;
}

export type SGORequestObserver =
  (capture: SGORequestCapture) => void | Promise<void>;

export interface SGOResolvedTeam {
  teamId: string | null;
  displayName: string;
  abbreviation: string | null;
  city: string | null;
}

export interface SGOResolvedPlayer {
  playerId: string;
  teamId: string | null;
  displayName: string;
  firstName: string | null;
  lastName: string | null;
}

export interface SGOEventStatus {
  started: boolean;
  /** Not reliably set by SGO — use `finalized` as the authoritative completion gate. */
  completed: boolean;
  cancelled: boolean;
  /** Game has ended (scores available but not yet finalized). Acceptable for early scoring with correction risk. */
  ended: boolean;
  live: boolean;
  delayed: boolean;
  /** Authoritative completion signal from SGO. Use this to mark events completed and trigger settlement. */
  finalized: boolean;
  oddsAvailable: boolean;
}

export interface SGOPlayerStatRow {
  providerParticipantId: string;
  stats: Record<string, number>;
}

/**
 * Which team a game-line score belongs to.
 *
 * UTV2-1868: an SGO oddID is `{statID}-{statEntityID}-{periodID}-{betTypeID}-{sideID}`,
 * so `points-home-game-ml-home` carries statEntityID `home` -- the home team, a real
 * participant, not a placeholder. `normalizeExplicitParticipantId` discards `home`/`away`
 * because they are not provider participant IDs, which is correct for
 * `participants.findByExternalId` and *wrong* as a claim that the score is game-scoped.
 * This field carries the side that lookup cannot.
 */
export type SGOTeamSide = 'home' | 'away';

export interface SGOMarketScore {
  oddId: string;
  baseMarketKey: string;
  providerParticipantId: string | null;
  /**
   * The team the score belongs to, when the market's stat entity is a side rather than
   * a player or the whole game. `null` for genuinely game-scoped markets (stat entity
   * `all`, e.g. `points-all-game-ou`) and for player props.
   */
  providerSide: SGOTeamSide | null;
  score: number;
  scoringSupported: boolean;
}

export interface SGOEventResult {
  providerEventId: string;
  status: SGOEventStatus | null;
  playerStats: SGOPlayerStatRow[];
  scoredMarkets: SGOMarketScore[];
  /**
   * Players with a prop SGO grades but sent no score for. Since November 2026 SGO leaves the
   * score out, instead of sending 0, when the player did not play. (WORK-2026122708)
   */
  unscoredPlayerIds?: string[];
  /**
   * The score at the end of regulation, from `results.reg`. SGO's full-game score adds
   * overtime and every shootout goal, so this is the only sign of a shootout.
   */
  regulationScore?: { home: number; away: number } | null;
  resolvedEvent: SGOResolvedEvent | null;
}

export interface SGOResolvedEvent {
  providerEventId: string;
  leagueKey: string | null;
  sportKey: string | null;
  eventName: string;
  startsAt: string | null;
  status: SGOEventStatus | null;
  venue: string | null;
  broadcast: string | null;
  teams: {
    home: SGOResolvedTeam | null;
    away: SGOResolvedTeam | null;
  };
  players: SGOResolvedPlayer[];
  providerParticipantIds: string[];
}

interface FlatSGOOddsRow {
  providerEventId: string;
  marketKey: string;
  providerParticipantId: string | null;
  sportKey: string | null;
  line: number | string | null;
  odds: number | null;
  side: 'over' | 'under';
  /** True for a spread, total or prop price that came without its own line. */
  missingLine: boolean;
  /** SGO says no book offers this side now. The price it still sends is an old one. */
  withdrawn: boolean;
  byBookmaker?: Record<string, unknown>;
}

/** Priority bookmakers to extract from byBookmaker (in preference order for CLV). */
const PRIORITY_BOOKMAKERS = [
  'pinnacle',
  'draftkings',
  'fanduel',
  'betmgm',
  'fanatics',
  'bet365',
  'bovada',
] as const;

export async function fetchAndPairSGOProps(
  options: SGOFetchOptions,
): Promise<SGOFetchResult> {
  const url = buildSgoOddsRequestUrl(options);

  let eventsCount = 0;
  const events: SGOResolvedEvent[] = [];
  const pairedProps: SGOPairedProp[] = [];
  const lineDrops = createEmptyLineDrops();
  const scope = createRequestScope(url, { startWindow: true });
  let onlyEmptyLists = true;
  // One page at a time: each is read and paired, then released. (WORK-2026121527)
  // Yield after every event, so the per-league timeout can fire mid-page. (UTV2-1283)
  const readPage = async (payload: unknown) => {
    onlyEmptyLists &&= isEmptyEventList(payload);
    const rawEvents = extractEvents(payload).filter(scope.accept);
    eventsCount += rawEvents.length;
    await mapCooperatively(
      rawEvents,
      (event) => {
        const paired = pairEventOdds(
          event,
          options.snapshotAt,
          lineDrops,
          options.historical ?? false,
          options.bookTimes,
        );
        const resolved = extractResolvedEvent(event, paired);
        if (resolved) events.push(resolved);
        for (const prop of paired) pairedProps.push(prop);
      },
      { chunkSize: 1, signal: options.signal },
    );
  };

  const { payloads, rawBodies, telemetry, stoppedEarly } = await fetchSgoPages({
    readPage,
    ...(options.onRawPage ? { onRawPage: options.onRawPage } : {}),
    endpoint: 'odds',
    url,
    fetchImpl: options.fetchImpl ?? fetch,
    ...(options.budget ? { budget: options.budget } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.requestObserver
      ? { requestObserver: options.requestObserver }
      : {}),
  });

  const gap = scope.gap(stoppedEarly);
  return {
    eventsCount,
    events,
    pairedProps,
    rawPayloads: payloads,
    rawBodies,
    requestTelemetry: telemetry,
    lineDrops,
    gap,
    listedNoGames: onlyEmptyLists && gap === null,
  };
}

function extractResolvedEvent(
  event: Record<string, unknown>,
  pairedProps: SGOPairedProp[] = pairEventOdds(event, new Date().toISOString(), undefined, true),
): SGOResolvedEvent | null {
  const providerEventId = firstString(event.eventID, event.eventId, event.id);
  if (!providerEventId) {
    return null;
  }

  const teams = extractTeams(event.teams);
  const awayName = teams.away?.displayName;
  const homeName = teams.home?.displayName;
  const eventName =
    awayName && homeName ? `${awayName} vs. ${homeName}` : providerEventId;

  const players = extractPlayers(event.players);
  const providerParticipantIds = new Set<string>(
    players.map((player) => player.playerId),
  );
  for (const prop of pairedProps) {
    if (prop.providerParticipantId) {
      providerParticipantIds.add(prop.providerParticipantId);
    }
  }

  return {
    providerEventId,
    leagueKey: firstString(event.leagueID, event.leagueId) ?? null,
    sportKey: firstString(event.sportID, event.sportId, event.sportKey) ?? null,
    eventName,
    startsAt: getNestedString(event, ['status', 'startsAt']) ?? null,
    status: extractStatus(event.status),
    venue: getNestedString(event, ['info', 'venue', 'name']) ?? null,
    broadcast: getNestedString(event, ['info', 'broadcast']) ?? null,
    teams,
    players,
    providerParticipantIds: Array.from(providerParticipantIds).sort(),
  };
}

export async function fetchSGOResults(
  options: SGOResultsFetchOptions,
): Promise<SGOEventResult[]> {
  const { results } = await fetchSGOResultsWithTelemetry(options);
  return results;
}

export async function fetchSGOResultsWithTelemetry(
  options: SGOResultsFetchOptions,
): Promise<{
  results: SGOEventResult[];
  rawPayloads: unknown[];
  rawBodies: string[];
  requestTelemetry: SGORequestTelemetry;
  gap?: SGOFetchGap | null;
  /**
   * Games asked for by id that SGO has cancelled or still lists as postponed. Neither is final,
   * so neither is among `results`. (WORK-2026122708)
   */
  calledOffGames?: SGOResolvedEvent[];
}> {
  const url = buildSgoResultsRequestUrl(options);

  const results: SGOEventResult[] = [];
  const scope = createRequestScope(url, { startWindow: false });
  const calledOffGames: SGOResolvedEvent[] = [];
  const readPage = async (payload: unknown) => {
    await mapCooperatively(
      extractEvents(payload).filter(scope.accept),
      (event) => {
        const result = extractEventResult(event);
        if (result) results.push(result);
      },
      { chunkSize: 1, signal: options.signal },
    );
    for (const event of extractEvents(payload)) {
      const status = extractStatus(event.status);
      const calledOff = status?.cancelled || (status?.delayed && !status.started);
      if (!calledOff || status?.finalized || !scope.wasReturned(event)) continue;
      const game = extractResolvedEvent(event, []);
      // Only the game's own status is news. Its players are left as they are stored.
      if (game) calledOffGames.push({ ...game, players: [], providerParticipantIds: [] });
    }
  };

  const { payloads, rawBodies, telemetry, stoppedEarly } = await fetchSgoPages({
    readPage,
    ...(options.onRawPage ? { onRawPage: options.onRawPage } : {}),
    endpoint: 'results',
    url,
    fetchImpl: options.fetchImpl ?? fetch,
    ...(options.budget ? { budget: options.budget } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.maxFetchMs !== undefined ? { maxFetchMs: options.maxFetchMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.requestObserver
      ? { requestObserver: options.requestObserver }
      : {}),
  });

  return {
    results,
    rawPayloads: payloads,
    rawBodies,
    requestTelemetry: telemetry,
    gap: scope.gap(stoppedEarly),
    calledOffGames,
  };
}

/**
 * Holds an answer to the request that was sent. (WORK-2026122707)
 *
 * With explicit ids SGO ignores every other filter, so the league and `finalized` are applied
 * here instead. So is the start window for prices, because a backfill stamps each day's prices
 * with that day. A finished game's result is good whenever it started. SGO also returns a replacement when an old id was
 * merged into another game. That game is refused, because its own id is not one we asked
 * about, and the old id is reported as missing.
 */
function createRequestScope(url: URL, options: { startWindow: boolean }) {
  const requested = new Set((url.searchParams.get('eventIDs') ?? '').split(',').filter(Boolean));
  const league = url.searchParams.get('leagueID');
  const startsAfter = Date.parse(url.searchParams.get('startsAfter') ?? '');
  const startsBefore = Date.parse(url.searchParams.get('startsBefore') ?? '');
  const finalizedOnly = url.searchParams.get('finalized') === 'true';
  const returned = new Set<string>();
  const unexpected = new Set<string>();

  return {
    accept(event: Record<string, unknown>): boolean {
      if (requested.size === 0) return true;
      const id = firstString(event.eventID, event.eventId, event.id);
      const eventLeague = firstString(event.leagueID, event.leagueId);
      if (!id || !requested.has(id) || (eventLeague && eventLeague !== league)) {
        unexpected.add(id ?? 'no id');
        return false;
      }
      returned.add(id);
      if (finalizedOnly && extractStatus(event.status)?.finalized !== true) return false;
      if (!options.startWindow) return true;
      const start = Date.parse(getNestedString(event, ['status', 'startsAt']) ?? '');
      // `NaN` compares false, so a game or a request without a time is not refused for it.
      return !(start < startsAfter || start > startsBefore);
    },
    /** Whether this is a game that was asked for by id, final or not. */
    wasReturned(event: Record<string, unknown>): boolean {
      return returned.has(firstString(event.eventID, event.eventId, event.id) ?? '');
    },
    gap(stoppedEarly: SGOFetchGap['stoppedEarly']): SGOFetchGap | null {
      const missingEventIds = [...requested].filter((id) => !returned.has(id) && !unexpected.has(id));
      return stoppedEarly || missingEventIds.length > 0 || unexpected.size > 0
        ? { stoppedEarly, missingEventIds, unexpectedEventIds: [...unexpected] }
        : null;
    },
  };
}

const MAX_RATE_LIMIT_RETRIES = 1;
const DEFAULT_BACKOFF_MS = 60_000;
const TRANSIENT_5XX_BACKOFF_MS = 3_000;
const GATEWAY_TIMEOUT_BACKOFF_MS = 5_000;

const DEFAULT_MAX_FETCH_MS = 300_000;

async function fetchSgoPages(input: {
  endpoint: 'odds' | 'results';
  url: URL;
  fetchImpl: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxFetchMs?: number;
  requestObserver?: SGORequestObserver;
  signal?: AbortSignal;
  budget?: SgoUsageBudget;
  readPage: (payload: unknown) => Promise<void>;
  onRawPage?: SGORawPageSink;
}) {
  const telemetry = createEmptyTelemetry(input.endpoint);
  const payloads: unknown[] = [];
  const rawBodies: string[] = [];
  const seenCursors = new Set<string>();
  let nextCursor: string | null = null;
  const maxFetchMs = input.maxFetchMs ?? DEFAULT_MAX_FETCH_MS;
  const startMs = Date.now();

  for (let page = 0; page < MAX_SGO_PAGINATION_PAGES; page += 1) {
    // Fail closed promptly if the caller's deadline (per-league timeout) fired —
    // do not start another page. (UTV2-1280)
    input.signal?.throwIfAborted();
    const elapsedMs = Date.now() - startMs;
    if (elapsedMs >= maxFetchMs) {
      console.warn(
        `[sgo-fetcher] ${input.endpoint} fetch budget exhausted after ${Math.round(elapsedMs / 1000)}s — returning ${page} pages (page ${page}/${MAX_SGO_PAGINATION_PAGES})`,
      );
      return { payloads, rawBodies, telemetry, stoppedEarly: 'time_budget' as const };
    }
    const pageUrl = new URL(input.url.toString());
    if (nextCursor) {
      pageUrl.searchParams.set('cursor', nextCursor);
    }

    const result = await fetchSgoJson({
      ...input,
      url: pageUrl,
      pageIndex: page + 1,
      cursor: nextCursor,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    mergeTelemetry(telemetry, result.telemetry);
    if (result.endOfResults) {
      return { payloads, rawBodies, telemetry, stoppedEarly: 'not_found' as const };
    }
    if (input.onRawPage) {
      await input.onRawPage(result.payload, result.rawBody ?? '');
    } else {
      payloads.push(result.payload);
      rawBodies.push(result.rawBody ?? '');
    }
    await input.readPage(result.payload);

    // SGO ends paging with no cursor, or with a successful page that has no games.
    nextCursor = extractNextCursor(result.payload);
    if (!nextCursor || extractEvents(result.payload).length === 0) {
      return { payloads, rawBodies, telemetry, stoppedEarly: null };
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(
        `SGO ${input.endpoint} pagination repeated cursor: ${nextCursor}`,
      );
    }
    seenCursors.add(nextCursor);
  }

  throw new Error(
    `SGO ${input.endpoint} pagination exceeded ${MAX_SGO_PAGINATION_PAGES} pages`,
  );
}

async function fetchSgoJson(input: {
  endpoint: 'odds' | 'results';
  url: URL;
  fetchImpl: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  requestObserver?: SGORequestObserver;
  pageIndex: number;
  cursor: string | null;
  signal?: AbortSignal;
  budget?: SgoUsageBudget;
}) {
  const telemetry = createEmptyTelemetry(input.endpoint);
  let lastStatusText = 'unknown';

  for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
    input.signal?.throwIfAborted();
    // Charged per attempt, so retries count. A thrown fetch or an unparseable body
    // leaves the full page charged, because the real object count is unknown.
    const settleObjects = await authorizeSgoRequest({
      budget: input.budget,
      fetchImpl: input.fetchImpl,
      objects: SGO_EVENTS_PAGE_OBJECTS,
      pace: { signal: input.signal },
    });
    const startedAtMs = Date.now();
    // Combine the per-request 30s timeout with the caller's external deadline so
    // a hung page aborts on whichever fires first. (UTV2-1280)
    const perRequestTimeout = AbortSignal.timeout(30_000);
    const fetchSignal = input.signal
      ? AbortSignal.any([input.signal, perRequestTimeout])
      : perRequestTimeout;
    const response = await input.fetchImpl(input.url.toString(), {
      method: 'GET',
      headers: {
        accept: 'application/json',
      },
      signal: fetchSignal,
    });

    telemetry.requestCount += 1;
    telemetry.lastStatus = response.status;
    lastStatusText = response.statusText;
    applyTelemetryHeaders(telemetry, response.headers);

    if (!response.ok) {
      settleObjects(0);
    }
    if (response.ok) {
      telemetry.successfulRequests += 1;
      const rawBody = await response.text();
      let payload: unknown;
      try {
        payload = rawBody.length === 0 ? null : JSON.parse(rawBody);
      } catch {
        // Non-JSON body on a 2xx — treat as transient, retry once.
        if (attempt < MAX_RATE_LIMIT_RETRIES) {
          await (input.sleep ?? defaultSleep)(TRANSIENT_5XX_BACKOFF_MS);
          continue;
        }
        throw new Error(
          `SGO ${input.endpoint} returned non-JSON body (status ${response.status}, page ${input.pageIndex})`,
        );
      }
      settleObjects(extractEvents(payload).length);
      input.budget?.accessConfirmed();
      const completedAtMs = Date.now();
      await input.requestObserver?.({
        provider: 'sgo',
        endpoint: input.endpoint,
        url: input.url.toString(),
        pageIndex: input.pageIndex,
        cursor: input.cursor,
        startedAt: new Date(startedAtMs).toISOString(),
        completedAt: new Date(completedAtMs).toISOString(),
        durationMs: completedAtMs - startedAtMs,
        status: response.status,
        headers: headersToObject(response.headers),
        payload,
        responseBytes: rawBody.length,
        endOfResults: false,
      });
      return {
        payload,
        rawBody,
        telemetry,
        endOfResults: false,
      };
    }

    // SGO documents 404 as "the requested resource doesn't exist", never as "no games". On
    // the first page it fails like any other error. After a page was read, paging stops and
    // the fetch is reported as cut short. (WORK-2026122707)
    if (response.status === 404 && input.cursor !== null) {
      const completedAtMs = Date.now();
      const payload = { data: [] };
      await input.requestObserver?.({
        provider: 'sgo',
        endpoint: input.endpoint,
        url: input.url.toString(),
        pageIndex: input.pageIndex,
        cursor: input.cursor,
        startedAt: new Date(startedAtMs).toISOString(),
        completedAt: new Date(completedAtMs).toISOString(),
        durationMs: completedAtMs - startedAtMs,
        status: response.status,
        headers: headersToObject(response.headers),
        payload,
        responseBytes: 0,
        endOfResults: true,
      });
      return {
        payload,
        telemetry,
        endOfResults: true,
      };
    }

    if (response.status === 429 && input.budget) {
      // No retry here: the budget blocks every SGO request until the wait is over.
      await input.budget.backOff(resolveRetryAfterMs(response.headers));
      throw new SgoBudgetError(
        'provider_throttled',
        `SGO ${input.endpoint} fetch failed: 429 ${response.statusText}`,
      );
    }

    if (isAccessRefusal(response.status) && input.budget) {
      // Never retried here. The budget holds every SGO request and paces recovery.
      const detail = `SGO ${describeRequest(input.url)} refused: ${response.status} ${response.statusText}`;
      await input.budget.refused(detail);
      throw new SgoBudgetError('provider_refused', detail);
    }

    if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const backoffMs =
        resolveRetryAfterMs(response.headers) ?? DEFAULT_BACKOFF_MS;
      telemetry.rateLimitHitCount += 1;
      telemetry.backoffCount += 1;
      telemetry.backoffMs += backoffMs;
      telemetry.retryAfterMs = backoffMs;
      telemetry.throttled = true;
      await (input.sleep ?? defaultSleep)(backoffMs);
      continue;
    }

    // 5xx: retry once with short backoff (docs: "retry once after delay").
    // 504: log query complexity hint per SGO docs recommendation.
    if (response.status >= 500 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const backoffMs =
        response.status === 504
          ? GATEWAY_TIMEOUT_BACKOFF_MS
          : TRANSIENT_5XX_BACKOFF_MS;
      if (response.status === 504) {
        console.warn(
          `[sgo-fetcher] 504 gateway timeout — reduce query complexity. url=${input.url.toString()} page=${input.pageIndex}`,
        );
      }
      telemetry.backoffCount += 1;
      telemetry.backoffMs += backoffMs;
      await (input.sleep ?? defaultSleep)(backoffMs);
      continue;
    }

    throw new Error(
      `SGO ${input.endpoint} fetch failed: ${response.status} ${lastStatusText}`,
    );
  }

  throw new Error(
    `SGO ${input.endpoint} fetch failed: ${telemetry.lastStatus ?? 0} ${lastStatusText}`,
  );
}

function mergeTelemetry(
  target: SGORequestTelemetry,
  source: SGORequestTelemetry,
) {
  target.requestCount += source.requestCount;
  target.successfulRequests += source.successfulRequests;
  target.creditsUsed += source.creditsUsed;
  target.lastStatus = source.lastStatus ?? target.lastStatus;
  target.rateLimitHitCount += source.rateLimitHitCount;
  target.backoffCount += source.backoffCount;
  target.backoffMs += source.backoffMs;
  target.retryAfterMs = source.retryAfterMs ?? target.retryAfterMs;
  target.throttled = target.throttled || source.throttled;
  target.headersSeen = target.headersSeen || source.headersSeen;
  target.limit = source.limit ?? target.limit;
  target.remaining = source.remaining ?? target.remaining;
  target.resetAt = source.resetAt ?? target.resetAt;
}

function extractNextCursor(payload: unknown) {
  if (!isRecord(payload)) {
    return null;
  }

  return (
    firstString(payload.nextCursor, payload.next_cursor) ??
    getNestedString(payload, ['pagination', 'nextCursor']) ??
    getNestedString(payload, ['pagination', 'next_cursor']) ??
    getNestedString(payload, ['meta', 'nextCursor']) ??
    getNestedString(payload, ['meta', 'next_cursor']) ??
    null
  );
}

function createEmptyTelemetry(
  endpoint: 'odds' | 'results',
): SGORequestTelemetry {
  return {
    provider: 'sgo',
    endpoint,
    requestCount: 0,
    successfulRequests: 0,
    creditsUsed: 0,
    limit: null,
    remaining: null,
    resetAt: null,
    lastStatus: null,
    rateLimitHitCount: 0,
    backoffCount: 0,
    backoffMs: 0,
    retryAfterMs: null,
    throttled: false,
    headersSeen: false,
  };
}

function applyTelemetryHeaders(
  telemetry: SGORequestTelemetry,
  headers: Headers,
) {
  const limit = readHeaderNumber(headers, [
    'x-ratelimit-limit',
    'ratelimit-limit',
  ]);
  const remaining = readHeaderNumber(headers, [
    'x-ratelimit-remaining',
    'ratelimit-remaining',
  ]);
  const retryAfterMs = resolveRetryAfterMs(headers);
  const creditsUsed = readHeaderNumber(headers, [
    'x-api-credits-used',
    'x-credits-used',
    'x-ratelimit-cost',
  ]);
  const resetAt = resolveResetAt(headers);

  if (limit !== null) {
    telemetry.limit = limit;
    telemetry.headersSeen = true;
  }
  if (remaining !== null) {
    telemetry.remaining = remaining;
    telemetry.headersSeen = true;
  }
  if (creditsUsed !== null) {
    telemetry.creditsUsed += creditsUsed;
    telemetry.headersSeen = true;
  }
  if (retryAfterMs !== null) {
    telemetry.retryAfterMs = retryAfterMs;
    telemetry.headersSeen = true;
  }
  if (resetAt !== null) {
    telemetry.resetAt = resetAt;
    telemetry.headersSeen = true;
  }
}

function readHeaderNumber(headers: Headers, names: string[]) {
  for (const name of names) {
    const raw = headers.get(name);
    if (!raw) {
      continue;
    }
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function resolveRetryAfterMs(headers: Headers) {
  const retryAfter = headers.get('retry-after');
  if (!retryAfter) {
    return null;
  }

  const seconds = Number.parseFloat(retryAfter);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.round(seconds * 1000));
  }

  const retryAt = Date.parse(retryAfter);
  if (!Number.isFinite(retryAt)) {
    return null;
  }

  return Math.max(0, retryAt - Date.now());
}

function resolveResetAt(headers: Headers) {
  const raw =
    headers.get('x-ratelimit-reset') ??
    headers.get('ratelimit-reset') ??
    headers.get('x-ratelimit-reset-after');
  if (!raw) {
    return null;
  }

  const numeric = Number.parseFloat(raw);
  if (!Number.isFinite(numeric)) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }

  if (numeric > 1_000_000_000_000) {
    return new Date(numeric).toISOString();
  }
  if (numeric > 1_000_000_000) {
    return new Date(numeric * 1000).toISOString();
  }
  return new Date(Date.now() + numeric * 1000).toISOString();
}

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Names the kind of request for a person. Never includes the URL, which holds the key. */
function describeRequest(url: URL): string {
  const kind = url.searchParams.get('oddID')?.includes('PLAYER_ID')
    ? 'player props'
    : url.searchParams.has('finalized')
      ? 'results'
      : 'game lines';
  return `${kind} for ${url.searchParams.get('leagueID') ?? 'unknown league'}`;
}

function headersToObject(headers: Headers) {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

/** The line-bearing bet type of a market key, or null (moneylines and the rest). */
function lineBetType(marketKey: string): 'sp' | 'ou' | null {
  const betTypeId = stripSgoSideSuffix(marketKey).split('-').at(-1);
  return betTypeId === 'sp' || betTypeId === 'ou' ? betTypeId : null;
}

/** `points-home-game-ou-over`: one team's total, not the game's. */
function isTeamTotalMarketKey(marketKey: string): boolean {
  return (
    lineBetType(marketKey) === 'ou' &&
    parseSgoOddId(marketKey)?.statEntityKind === 'team'
  );
}

/**
 * A spread row is stored from the home team's side: home line, home price as
 * `over`, away price as `under`. The away team's own line is the opposite.
 */
function homePerspectiveLine(
  marketKey: string,
  side: 'over' | 'under',
  line: number | string | null,
): number | string | null {
  if (lineBetType(marketKey) !== 'sp' || side === 'over') return line;
  const value = firstNumber(line);
  if (value === null) return line;
  return value === 0 ? 0 : -value;
}

function countLineDrop(
  drops: SgoLineDrops | undefined,
  marketKey: string,
  providerParticipantId: string | null,
  source: string,
  field: keyof SgoLineDropCount,
  amount = 1,
) {
  const betType = lineBetType(marketKey);
  if (!drops || betType === null) return;
  const kind: SgoLineMarketKind =
    betType === 'sp' ? 'spread' : providerParticipantId ? 'player-prop' : 'total';
  const count = (drops.bySource[`${source}/${kind}`] ??= {
    prices: 0,
    missingLine: 0,
    mismatchedSpread: 0,
  });
  count[field] += amount;
}

/**
 * Keeps one spread per event, market, book and price type. Both teams' halves
 * share a key only when their lines are exact opposites; more than one left over
 * means they disagree, so none of them can be trusted.
 */
function dropMismatchedSpreads(
  props: Map<string, SGOPairedProp>,
  drops: SgoLineDrops | undefined,
): SGOPairedProp[] {
  const spreads = new Map<string, SGOPairedProp[]>();
  for (const prop of props.values()) {
    if (lineBetType(prop.marketKey) !== 'sp') continue;
    const key = JSON.stringify([
      prop.marketKey,
      prop.providerParticipantId,
      prop.bookmakerKey ?? null,
      prop.priceSource ?? null,
    ]);
    spreads.set(key, [...(spreads.get(key) ?? []), prop]);
  }
  const rejected = new Set<SGOPairedProp>();
  for (const group of spreads.values()) {
    if (group.length < 2) continue;
    for (const prop of group) {
      rejected.add(prop);
      if (prop.priceSource === 'open' || prop.priceSource === 'close') continue;
      countLineDrop(
        drops,
        prop.marketKey,
        prop.providerParticipantId,
        prop.bookmakerKey ?? 'consensus',
        'mismatchedSpread',
        Number(prop.overOdds !== null) + Number(prop.underOdds !== null),
      );
    }
  }
  return [...props.values()].filter((prop) => !rejected.has(prop));
}

/** One book's two-sided price: the over and under of one market. */
function bookPriceKey(marketKey: string, participantId: string | null, bookId: string): string {
  return JSON.stringify([marketKey, participantId, bookId]);
}

/**
 * The book prices whose own time went back since an earlier reply. When one side did, the
 * whole price is skipped: the two sides are from different moments, and a one-sided price
 * gives no edge and no closing value. A withdrawn side is not saved anyway, so it can't
 * take the other side with it.
 */
function findOlderBookPrices(
  rows: FlatSGOOddsRow[],
  bookTimes: BookTimeMemory | undefined,
  poll: string,
  lineDrops: SgoLineDrops | undefined,
): Set<string> {
  const older = new Set<string>();
  if (!bookTimes) return older;
  for (const row of rows) {
    const marketKey = normalizeSgoProviderMarketKey(row.marketKey, {
      statEntityId: row.providerParticipantId,
    });
    if (marketKey === null || isTeamTotalMarketKey(row.marketKey)) continue;
    for (const bookId of PRIORITY_BOOKMAKERS) {
      const bookData = row.byBookmaker?.[bookId];
      if (!isRecord(bookData)) continue;
      const line = firstNumber(bookData.spread, bookData.overUnder);
      // Times are kept per side, under SGO's own id for it.
      const newer = bookTimes.newerThan(
        row.providerEventId,
        JSON.stringify([row.marketKey, row.providerParticipantId, bookId]),
        { bookTime: bookData.lastUpdatedAt, line, poll },
      );
      if (!newer || bookData.available === false) continue;
      older.add(bookPriceKey(marketKey, row.providerParticipantId, bookId));
      if (!lineDrops || (lineDrops.olderSamples?.length ?? 0) >= OLDER_SAMPLE_LIMIT) continue;
      (lineDrops.olderSamples ??= []).push({
        book: bookId,
        oddId: row.marketKey,
        keptTime: new Date(newer.time).toISOString(),
        keptLine: newer.line,
        skippedTime: String(bookData.lastUpdatedAt),
        skippedLine: line,
      });
    }
  }
  return older;
}

function pairEventOdds(
  event: Record<string, unknown>,
  snapshotAt: string,
  lineDrops?: SgoLineDrops,
  historical = false,
  bookTimes?: BookTimeMemory,
) {
  const providerEventId = firstString(event.eventID, event.eventId, event.id);
  if (!providerEventId) {
    return [];
  }

  const sportKey =
    firstString(event.leagueID, event.leagueId, event.sportKey) ?? null;
  const rows: FlatSGOOddsRow[] = [];
  collectOddsRows(event.odds, providerEventId, sportKey, rows);

  const older = historical ? new Set<string>() : findOlderBookPrices(rows, bookTimes, snapshotAt, lineDrops);

  // Top-level paired props (consensus SGO odds)
  const grouped = new Map<string, SGOPairedProp>();
  // Per-bookmaker paired props, including explicit historical open/close prices.
  const bookmakerProps = new Map<string, SGOPairedProp>();

  for (const row of rows) {
    const baseMarketKey = normalizeSgoProviderMarketKey(row.marketKey, {
      statEntityId: row.providerParticipantId,
    });
    if (baseMarketKey === null) {
      continue;
    }
    // A team total normalizes to the game total's key and would overwrite it.
    if (isTeamTotalMarketKey(row.marketKey)) {
      if (lineDrops) lineDrops.teamTotals += 1;
      continue;
    }
    const isLineMarket = lineBetType(baseMarketKey) !== null;
    const consensusLine = homePerspectiveLine(baseMarketKey, row.side, row.line);
    const lineStr = formatLine(consensusLine);
    const participantKey = row.providerParticipantId ?? '_';
    const groupKey = [
      providerEventId,
      participantKey,
      baseMarketKey,
      lineStr,
    ].join(':');
    const existing = grouped.get(groupKey) ?? {
      providerEventId,
      marketKey: baseMarketKey,
      providerParticipantId: row.providerParticipantId,
      sportKey,
      line: consensusLine,
      overOdds: null,
      underOdds: null,
      snapshotAt,
    };

    // The consensus follows the same rule as a book's own price, further down.
    const consensusWithdrawn = !historical && row.withdrawn;
    if (row.odds !== null && !consensusWithdrawn) {
      countLineDrop(lineDrops, baseMarketKey, row.providerParticipantId, 'consensus', 'prices');
    }
    if (consensusWithdrawn) {
      // Not saved: this poll's time would make an old price look current.
    } else if (row.missingLine) {
      countLineDrop(lineDrops, baseMarketKey, row.providerParticipantId, 'consensus', 'missingLine');
    } else if (!isLineMarket || row.odds !== null) {
      if (row.side === 'over') {
        existing.overOdds = row.odds;
      } else {
        existing.underOdds = row.odds;
      }
      grouped.set(groupKey, existing);
    }

    // Extract per-bookmaker current/open/close prices from byBookmaker.
    if (row.byBookmaker) {
      for (const bookId of PRIORITY_BOOKMAKERS) {
        const bookData = row.byBookmaker[bookId];
        if (!isRecord(bookData)) continue;
        // SGO keeps a price in the reply after the book withdraws it, marked
        // `available: false`. Saving it would stamp it with this poll's time and make
        // it look fresh. Its open and close prices stay valid. A historical fetch reads
        // finished games, where every price is withdrawn. (WORK-2026122712)
        let bookOdds =
          !historical && bookData.available === false ? null : firstNumber(bookData.odds as unknown);
        if (bookOdds !== null && older.has(bookPriceKey(baseMarketKey, row.providerParticipantId, bookId))) {
          bookOdds = null;
          if (lineDrops) {
            const counts = (lineDrops.olderByBook ??= {});
            counts[bookId] = (counts[bookId] ?? 0) + 1;
          }
        }
        // This book's own line. Never the consensus line: the price was not
        // offered at it. No line of its own means no row.
        const bookLine =
          lineBetType(baseMarketKey) === 'sp'
            ? firstNumber(bookData.spread)
            : isLineMarket
              ? firstNumber(bookData.overUnder)
              : row.line;
        if (bookOdds !== null) {
          countLineDrop(lineDrops, baseMarketKey, row.providerParticipantId, bookId, 'prices');
          if (isLineMarket && bookLine === null) {
            countLineDrop(lineDrops, baseMarketKey, row.providerParticipantId, bookId, 'missingLine');
          }
        }
        if (bookOdds !== null && !(isLineMarket && bookLine === null)) {
          addBookmakerPairedProp(bookmakerProps, {
            providerEventId,
            marketKey: baseMarketKey,
            providerParticipantId: row.providerParticipantId,
            sportKey,
            line: homePerspectiveLine(baseMarketKey, row.side, bookLine),
            side: row.side,
            odds: bookOdds,
            snapshotAt,
            bookmakerKey: bookId,
            priceSource: 'current',
          });
        }

        const openOdds = firstNumber(
          bookData.openOdds,
          bookData.openBookOdds,
          bookData.openFairOdds,
        );
        const openLine = resolveHistoricalLine({
          marketKey: baseMarketKey,
          currentLine: row.line,
          historicalOverUnder: bookData.openOverUnder,
          historicalSpread: bookData.openSpread,
        });
        if (openOdds !== null && openLine.ok) {
          addBookmakerPairedProp(bookmakerProps, {
            providerEventId,
            marketKey: baseMarketKey,
            providerParticipantId: row.providerParticipantId,
            sportKey,
            line: homePerspectiveLine(baseMarketKey, row.side, openLine.line),
            side: row.side,
            odds: openOdds,
            snapshotAt,
            bookmakerKey: bookId,
            priceSource: 'open',
            isOpening: true,
          });
        }

        const closeOdds = firstNumber(
          bookData.closeOdds,
          bookData.closeBookOdds,
          bookData.closeFairOdds,
        );
        const closeLine = resolveHistoricalLine({
          marketKey: baseMarketKey,
          currentLine: row.line,
          historicalOverUnder: bookData.closeOverUnder,
          historicalSpread: bookData.closeSpread,
        });
        if (closeOdds !== null && closeLine.ok) {
          addBookmakerPairedProp(bookmakerProps, {
            providerEventId,
            marketKey: baseMarketKey,
            providerParticipantId: row.providerParticipantId,
            sportKey,
            line: homePerspectiveLine(baseMarketKey, row.side, closeLine.line),
            side: row.side,
            odds: closeOdds,
            snapshotAt,
            bookmakerKey: bookId,
            priceSource: 'close',
            isClosing: true,
          });
        }
      }
    }
  }

  return [
    ...dropMismatchedSpreads(grouped, lineDrops),
    ...dropMismatchedSpreads(bookmakerProps, lineDrops),
  ];
}

/**
 * The consensus price and the line it was offered at. Book and fair values are
 * separate sources: a book price is never paired with the fair line. The last
 * pair covers the generic, non-SGO field names.
 */
function resolveConsensusPrice(
  node: Record<string, unknown>,
  marketKey: string,
): { line: number | null; odds: number | null; missingLine: boolean } {
  const betType = lineBetType(marketKey);
  const anyOdds = firstNumber(
    node.bookOdds,
    node.fairOdds,
    node.americanOdds,
    node.oddsAmerican,
    node.odds,
    node.price,
  );
  if (betType === null) {
    return {
      line: firstNumber(
        node.bookOverUnder,
        node.fairOverUnder,
        node.line,
        node.points,
        node.total,
        node.handicap,
      ),
      odds: anyOdds,
      missingLine: false,
    };
  }
  const isSpread = betType === 'sp';
  const candidates: Array<[unknown[], unknown[]]> = [
    [[node.bookOdds], [isSpread ? node.bookSpread : node.bookOverUnder]],
    [[node.fairOdds], [isSpread ? node.fairSpread : node.fairOverUnder]],
    [
      [node.americanOdds, node.oddsAmerican, node.odds, node.price],
      [node.line, node.points, node.total, node.handicap],
    ],
  ];
  for (const [oddsFields, lineFields] of candidates) {
    const odds = firstNumber(...oddsFields);
    const line = firstNumber(...lineFields);
    if (odds !== null && line !== null) {
      return { line, odds, missingLine: false };
    }
  }
  return { line: null, odds: anyOdds, missingLine: anyOdds !== null };
}

/**
 * Resolves the line for an explicit historical (open/close) bookmaker price.
 *
 * Totals (`-ou`) and spreads (`-sp`) must be paired with the line the book
 * actually offered at that time: `openOverUnder`/`closeOverUnder` for totals,
 * `openSpread`/`closeSpread` for spreads. If the book omits that historical
 * line, the price is dropped (`ok: false`) instead of being paired with the
 * current line. Persisting it as an open or close row would attach the price
 * to a line it was never offered at, and CLV and opening-line features would
 * inherit that line. Markets that carry no line (moneylines and other
 * non-line bet types) keep their current behaviour. (Issue #1936)
 */
export function resolveHistoricalLine(input: {
  marketKey: string;
  currentLine: number | string | null;
  historicalOverUnder: unknown;
  historicalSpread: unknown;
}): { ok: true; line: number | string | null } | { ok: false } {
  const betTypeId = input.marketKey.split('-').at(-1);
  if (betTypeId === 'ou') {
    const line = firstNumber(input.historicalOverUnder);
    return line === null ? { ok: false } : { ok: true, line };
  }
  if (betTypeId === 'sp') {
    const line = firstNumber(input.historicalSpread);
    return line === null ? { ok: false } : { ok: true, line };
  }
  return { ok: true, line: input.currentLine };
}

function addBookmakerPairedProp(
  props: Map<string, SGOPairedProp>,
  input: {
    providerEventId: string;
    marketKey: string;
    providerParticipantId: string | null;
    sportKey: string | null;
    line: number | string | null;
    side: 'over' | 'under';
    odds: number;
    snapshotAt: string;
    bookmakerKey: string;
    priceSource: 'current' | 'open' | 'close';
    isOpening?: boolean;
    isClosing?: boolean;
  },
) {
  const lineStr = formatLine(input.line);
  const participantKey = input.providerParticipantId ?? '_';
  const key = [
    input.providerEventId,
    participantKey,
    input.marketKey,
    lineStr,
    input.bookmakerKey,
    input.priceSource,
  ].join(':');
  const existing = props.get(key) ?? {
    providerEventId: input.providerEventId,
    marketKey: input.marketKey,
    providerParticipantId: input.providerParticipantId,
    sportKey: input.sportKey,
    line: input.line,
    overOdds: null,
    underOdds: null,
    snapshotAt: input.snapshotAt,
    bookmakerKey: input.bookmakerKey,
    priceSource: input.priceSource,
    isOpening: input.isOpening ?? false,
    isClosing: input.isClosing ?? false,
  };

  if (input.side === 'over') {
    existing.overOdds = input.odds;
  } else {
    existing.underOdds = input.odds;
  }
  existing.isOpening = existing.isOpening || (input.isOpening ?? false);
  existing.isClosing = existing.isClosing || (input.isClosing ?? false);
  props.set(key, existing);
}

function collectOddsRows(
  node: unknown,
  providerEventId: string,
  sportKey: string | null,
  rows: FlatSGOOddsRow[],
  inheritedMarketKey?: string,
): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectOddsRows(
        item,
        providerEventId,
        sportKey,
        rows,
        inheritedMarketKey,
      );
    }
    return;
  }

  if (!isRecord(node)) {
    return;
  }

  const marketKey = firstString(
    node.marketKey,
    node.marketID,
    node.oddID,
    node.oddId,
    inheritedMarketKey,
  );
  const side = inferSide(marketKey);

  if (marketKey && side) {
    rows.push({
      providerEventId,
      marketKey,
      providerParticipantId:
        normalizeExplicitParticipantId(
          firstString(
            node.playerID,
            node.playerId,
            node.participantID,
            node.participantId,
            node.entityID,
            node.entityId,
            node.statEntityID,
            node.statEntityId,
          ),
        ) ?? inferSgoParticipantId(marketKey),
      sportKey,
      ...resolveConsensusPrice(node, marketKey),
      withdrawn: node.bookOddsAvailable === false,
      side,
      ...(isRecord(node.byBookmaker)
        ? { byBookmaker: node.byBookmaker as Record<string, unknown> }
        : {}),
    });
    return;
  }

  for (const [key, value] of Object.entries(node)) {
    collectOddsRows(value, providerEventId, sportKey, rows, key);
  }
}

function extractEvents(payload: unknown) {
  if (Array.isArray(payload)) {
    return payload.filter(isRecord);
  }

  if (isRecord(payload) && Array.isArray(payload.data)) {
    return payload.data.filter(isRecord);
  }

  return [];
}

/** A readable reply that lists nothing, as opposed to one whose games could not be read. */
function isEmptyEventList(payload: unknown) {
  const list = isRecord(payload) ? payload.data : payload;
  return Array.isArray(list) && list.length === 0;
}

function extractTeams(value: unknown): SGOResolvedEvent['teams'] {
  const teams = isRecord(value) ? value : {};
  return {
    home: extractTeam(teams.home),
    away: extractTeam(teams.away),
  };
}

/** Feed team ids that differ from our catalog's id for the same team. Exact ids only, never names. */
const CATALOG_TEAM_ID_BY_FEED_ID: ReadonlyMap<string, string> = new Map([
  ['LA_CLIPPERS_NBA', 'LOS_ANGELES_CLIPPERS_NBA'],
]);

function catalogTeamId(feedTeamId: string | null | undefined): string | null {
  const id = feedTeamId?.trim();
  return id ? (CATALOG_TEAM_ID_BY_FEED_ID.get(id) ?? id) : null;
}

function extractTeam(value: unknown): SGOResolvedTeam | null {
  if (!isRecord(value)) {
    return null;
  }

  const names = isRecord(value.names) ? value.names : {};
  const displayName = firstString(names.long, value.name, value.displayName);
  if (!displayName) {
    return null;
  }

  return {
    teamId: catalogTeamId(firstString(value.teamID, value.teamId, value.id)),
    displayName,
    abbreviation: firstString(names.short) ?? null,
    city: firstString(names.location) ?? null,
  };
}

function extractPlayers(value: unknown): SGOResolvedPlayer[] {
  if (!isRecord(value)) {
    return [];
  }

  const players: SGOResolvedPlayer[] = [];
  for (const [playerId, playerValue] of Object.entries(value)) {
    if (!isRecord(playerValue)) {
      continue;
    }

    const resolvedPlayerId =
      firstString(playerValue.playerID, playerValue.playerId, playerId) ??
      playerId;
    const firstName = firstString(playerValue.firstName) ?? null;
    const lastName = firstString(playerValue.lastName) ?? null;
    const displayName =
      firstString(playerValue.name, buildDisplayName(firstName, lastName)) ??
      deriveDisplayNameFromProviderId(resolvedPlayerId);

    players.push({
      playerId: resolvedPlayerId,
      teamId: catalogTeamId(firstString(playerValue.teamID, playerValue.teamId)),
      displayName,
      firstName,
      lastName,
    });
  }

  return players.sort((left, right) =>
    left.displayName.localeCompare(right.displayName),
  );
}

function extractEventResult(
  event: Record<string, unknown>,
): SGOEventResult | null {
  const providerEventId = firstString(event.eventID, event.eventId, event.id);
  if (!providerEventId) {
    return null;
  }

  const status = extractStatus(event.status);
  // Use status.finalized as the completion gate — SGO does not reliably set status.completed.
  // See: docs/05_operations/PROVIDER_KNOWLEDGE_BASE.md
  if (!status || !status.finalized) {
    return null;
  }

  const unscoredPlayerIds = new Set<string>();
  return {
    providerEventId,
    status,
    playerStats: extractPlayerStatRows(event.results),
    scoredMarkets: extractScoredMarkets(event.odds, unscoredPlayerIds),
    unscoredPlayerIds: [...unscoredPlayerIds],
    regulationScore: extractRegulationScore(event.results),
    resolvedEvent: extractResolvedEvent(event),
  };
}

function extractRegulationScore(results: unknown): { home: number; away: number } | null {
  if (!isRecord(results) || !isRecord(results.reg)) {
    return null;
  }
  const { home, away } = results.reg;
  const homeScore = isRecord(home) ? firstNumber(home.points) : null;
  const awayScore = isRecord(away) ? firstNumber(away.points) : null;
  return homeScore === null || awayScore === null ? null : { home: homeScore, away: awayScore };
}

function extractScoredMarkets(odds: unknown, unscoredPlayerIds: Set<string>): SGOMarketScore[] {
  const markets: SGOMarketScore[] = [];

  if (Array.isArray(odds)) {
    for (const item of odds) {
      markets.push(...extractScoredMarkets(item, unscoredPlayerIds));
    }
    return markets;
  }

  if (!isRecord(odds)) {
    return markets;
  }

  const selfOddId = firstString(
    odds.oddID,
    odds.oddId,
    odds.marketKey,
    odds.marketID,
  );
  if (
    'scoringSupported' in odds &&
    odds.scoringSupported === true &&
    selfOddId
  ) {
    const score = firstNumber(odds.score);
    const explicitEntityId = firstString(
      odds.playerID,
      odds.playerId,
      odds.participantID,
      odds.participantId,
      odds.entityID,
      odds.entityId,
      odds.statEntityID,
      odds.statEntityId,
    );
    const providerParticipantId =
      normalizeExplicitParticipantId(explicitEntityId) ??
      inferSgoParticipantId(selfOddId);
    const providerSide = providerParticipantId
      ? null
      : resolveTeamSideEntity(explicitEntityId, selfOddId);
    const baseMarketKey = normalizeMarketKey(selfOddId, providerParticipantId);
    if (score === null && providerParticipantId) unscoredPlayerIds.add(providerParticipantId);
    if (score !== null && baseMarketKey !== null) {
      markets.push({
        oddId: selfOddId,
        baseMarketKey,
        providerParticipantId,
        providerSide,
        score,
        scoringSupported: true,
      });
    }
    return markets;
  }

  for (const [oddId, oddValue] of Object.entries(odds)) {
    if (Array.isArray(oddValue)) {
      markets.push(...extractScoredMarkets(oddValue, unscoredPlayerIds));
      continue;
    }

    if (!isRecord(oddValue)) {
      continue;
    }

    const explicitOddId = firstString(
      oddValue.oddID,
      oddValue.oddId,
      oddValue.marketKey,
      oddValue.marketID,
      oddId,
    );

    // Recursively handle nested market groups (e.g. odds.market.{oddId: ...})
    // If the value doesn't have scoringSupported, it may be a group — recurse into it
    if (!('scoringSupported' in oddValue)) {
      const nested = extractScoredMarkets(oddValue, unscoredPlayerIds);
      markets.push(...nested);
      continue;
    }

    if (oddValue.scoringSupported !== true) {
      continue;
    }
    if (!explicitOddId) {
      continue;
    }

    const score = firstNumber(oddValue.score);
    const explicitEntityId = firstString(
      oddValue.playerID,
      oddValue.playerId,
      oddValue.participantID,
      oddValue.participantId,
      oddValue.entityID,
      oddValue.entityId,
      oddValue.statEntityID,
      oddValue.statEntityId,
    );
    const providerParticipantId =
      normalizeExplicitParticipantId(explicitEntityId) ??
      inferSgoParticipantId(explicitOddId);
    if (score === null) {
      if (providerParticipantId) unscoredPlayerIds.add(providerParticipantId);
      continue;
    }
    const providerSide = providerParticipantId
      ? null
      : resolveTeamSideEntity(explicitEntityId, explicitOddId);
    const baseMarketKey = normalizeMarketKey(
      explicitOddId,
      providerParticipantId,
    );
    if (baseMarketKey === null) {
      continue;
    }

    markets.push({
      oddId: explicitOddId,
      baseMarketKey,
      providerParticipantId,
      providerSide,
      score,
      scoringSupported: true,
    });
  }

  return markets;
}

function normalizeMarketKey(
  oddId: string,
  providerParticipantId: string | null,
): string | null {
  return normalizeSgoProviderMarketKey(oddId, {
    statEntityId: providerParticipantId,
  });
}

function extractStatus(value: unknown): SGOEventStatus | null {
  if (!isRecord(value)) {
    return null;
  }

  return {
    started: readBoolean(value.started),
    completed: readBoolean(value.completed),
    cancelled: readBoolean(value.cancelled),
    ended: readBoolean(value.ended),
    live: readBoolean(value.live),
    delayed: readBoolean(value.delayed),
    finalized: readBoolean(value.finalized),
    oddsAvailable: readBoolean(value.oddsAvailable),
  };
}

function extractPlayerStatRows(results: unknown): SGOPlayerStatRow[] {
  if (!isRecord(results) || !isRecord(results.game)) {
    return [];
  }

  const rows: SGOPlayerStatRow[] = [];
  for (const [providerParticipantId, statsValue] of Object.entries(
    results.game,
  )) {
    if (
      !isRecord(statsValue) ||
      isReservedSidePlaceholder(providerParticipantId.toLowerCase())
    ) {
      continue;
    }

    const stats: Record<string, number> = {};
    for (const [field, rawValue] of Object.entries(statsValue)) {
      const numericValue = firstNumber(rawValue);
      if (numericValue !== null) {
        stats[field] = numericValue;
      }
    }

    rows.push({
      providerParticipantId,
      stats,
    });
  }

  return rows.sort((left, right) =>
    left.providerParticipantId.localeCompare(right.providerParticipantId),
  );
}

function getNestedString(value: Record<string, unknown>, path: string[]) {
  let current: unknown = value;
  for (const segment of path) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[segment];
  }
  return typeof current === 'string' && current.length > 0
    ? current
    : undefined;
}

function buildDisplayName(firstName: string | null, lastName: string | null) {
  const fullName = [firstName, lastName].filter(Boolean).join(' ').trim();
  return fullName.length > 0 ? fullName : undefined;
}

function isAccessRefusal(status: number): boolean {
  return status === 401 || status === 403;
}

export interface SGOAccountUsage {
  plan: string | null;
  objectsUsed: number | null;
  objectsLimit: number | null;
  creditsUsed: number | null;
  creditsLimit: number | null;
  resetAt: string | null;
  raw: unknown;
}

export async function fetchSGOAccountUsage(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  budget?: SgoUsageBudget,
  options: {
    /** Set when trying several keys: the caller reports the refusal once none works. */
    deferRefusal?: boolean;
  } = {},
): Promise<SGOAccountUsage> {
  await authorizeSgoRequest({ budget, fetchImpl, objects: 0 });
  const url = new URL(SGO_USAGE_ENDPOINT);
  url.searchParams.set('apiKey', apiKey);

  // A fetch that throws never got an answer. The URL holds the key, so only the error's
  // own message is kept.
  const unanswered = (error: unknown) =>
    new SgoUsageOutageError(
      `SGO account/usage fetch failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  const response = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: { accept: 'application/json' },
  }).catch((error: unknown) => {
    throw unanswered(error);
  });

  if (response.status === 429) {
    await budget?.backOff(resolveRetryAfterMs(response.headers));
  }
  if (!response.ok) {
    const detail = `SGO account/usage fetch failed: ${response.status} ${response.statusText}`;
    if (budget && isAccessRefusal(response.status)) {
      if (!options.deferRefusal) {
        await budget.refused(detail);
      }
      throw new SgoBudgetError('provider_refused', detail);
    }
    throw response.status >= 500 ? new SgoUsageOutageError(detail) : new Error(detail);
  }

  // A connection lost mid-answer is an outage. A complete answer that is not JSON is not.
  const body = await response.text().catch((error: unknown) => {
    throw unanswered(error);
  });
  const raw = JSON.parse(body) as unknown;
  const data = isRecord(raw) ? raw : {};

  return {
    plan: firstString(data.plan, data.planName, data.tier) ?? null,
    objectsUsed:
      firstNumber(data.objectsUsed, data.objects_used, data.used) ?? null,
    objectsLimit:
      firstNumber(data.objectsLimit, data.objects_limit, data.limit) ?? null,
    creditsUsed: firstNumber(data.creditsUsed, data.credits_used) ?? null,
    creditsLimit: firstNumber(data.creditsLimit, data.credits_limit) ?? null,
    resetAt:
      firstString(
        data.resetAt,
        data.reset_at,
        data.periodEnd,
        data.period_end,
      ) ?? null,
    raw,
  };
}

/**
 * Strip sensitive fields from an SGO account/usage response before logging.
 * Redacts keyID, email, and customerID — fields confirmed present in live responses.
 */
export function sanitizeSGOUsageForLog(raw: unknown): unknown {
  if (!isRecord(raw)) {
    return raw;
  }
  const REDACTED = '[REDACTED]';
  const result: Record<string, unknown> = { ...raw };
  for (const key of Object.keys(result)) {
    const lower = key.toLowerCase();
    if (
      lower === 'keyid' ||
      lower === 'email' ||
      lower === 'customerid' ||
      lower === 'apikey' ||
      lower === 'api_key' ||
      lower === 'key_id' ||
      lower === 'customer_id'
    ) {
      result[key] = REDACTED;
    }
  }
  return result;
}

export function deriveDisplayNameFromProviderId(providerParticipantId: string) {
  const segments = providerParticipantId
    .split('_')
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return providerParticipantId;
  }

  const trimmed = [...segments];
  if (
    trimmed.length > 0 &&
    /^[A-Z]{2,5}$/.test(trimmed[trimmed.length - 1] ?? '')
  ) {
    trimmed.pop();
  }
  if (trimmed.length > 0 && /^\d+$/.test(trimmed[trimmed.length - 1] ?? '')) {
    trimmed.pop();
  }

  const source = trimmed.length > 0 ? trimmed : segments;
  return source
    .map((segment) => segment.charAt(0) + segment.slice(1).toLowerCase())
    .join(' ');
}

function inferSide(marketKey: string | undefined) {
  if (!marketKey) {
    return null;
  }
  if (marketKey.endsWith('-over') || marketKey.endsWith('-home')) {
    return 'over';
  }
  if (marketKey.endsWith('-under') || marketKey.endsWith('-away')) {
    return 'under';
  }
  return null;
}

/**
 * UTV2-1868: recover the team side an SGO scored market belongs to.
 *
 * Prefers the explicit stat-entity field on the payload and falls back to the oddID's
 * own statEntityID segment, which `parseSgoOddId` already isolates. Returns null for
 * `all` (game-scoped) and for player entities, so player props and game totals are
 * untouched.
 */
function resolveTeamSideEntity(
  explicitEntityId: string | undefined,
  oddId: string,
): SGOTeamSide | null {
  const explicit = explicitEntityId
    ?.toLowerCase()
    .replace(/^player[-_]/, '');
  if (explicit === 'home' || explicit === 'away') {
    return explicit;
  }
  const parsed = parseSgoOddId(oddId);
  const parsedEntity = parsed?.statEntityId?.toLowerCase();
  if (parsedEntity === 'home' || parsedEntity === 'away') {
    return parsedEntity;
  }
  // Last resort: the sideID segment. Observed game-line ids carry the side in both
  // places (`points-home-game-ml-home`), but a market whose stat entity is genuinely
  // `all` can still be sided -- a 3-way moneyline is `...-ml3way-home`. `over`/`under`
  // and `yes`/`no` sides do not match, so a real game total is unaffected.
  const parsedSide = parsed?.sideId?.toLowerCase();
  if (parsedSide === 'home' || parsedSide === 'away') {
    return parsedSide;
  }
  return null;
}

function normalizeExplicitParticipantId(value: string | undefined) {
  if (
    !value ||
    /^(player[-_])?(home|away)$/i.test(value) ||
    value.toLowerCase() === 'all'
  ) {
    return null;
  }
  return value;
}

function formatLine(line: number | string | null) {
  if (typeof line === 'number' && Number.isFinite(line)) {
    return line.toFixed(1);
  }
  if (typeof line === 'string' && line.length > 0) {
    const parsed = Number.parseFloat(line);
    return Number.isFinite(parsed) ? parsed.toFixed(1) : 'null';
  }
  return 'null';
}

function firstString(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function firstNumber(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.length > 0) {
      const parsed = Number.parseFloat(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return null;
}

function readBoolean(value: unknown) {
  return value === true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReservedSidePlaceholder(value: string) {
  return /^(player[-_])?(home|away)$/i.test(value);
}
