/**
 * Track A monitor read layer (WORK-2026120901).
 *
 * Every read the monitor makes, against the tables and columns that actually exist in
 * `packages/db/src/database.types.ts`. The four front-of-funnel reads used to target
 * a table that does not exist (`ingestor_cycles`) and columns that do not exist
 * (`events.start_time`, `provider_offer_history.market` / `event_start_time`), so
 * every scheduled run reported four read errors. Primary sources now:
 *
 *   - scanner telemetry  -> `pick_candidates`: the most recent scan by the scanner-owned
 *                           `provenance.runAt` (ISO timestamp, paired with the row's
 *                           `scan_run_id` via `provenance.scan_run_id`), its candidate
 *                           count, and how many were rejected for `stale_price_data`
 *                           (the scanner writes the first failing filter key as
 *                           `rejection_reason`; apps/api/src/board-scan-service.ts).
 *                           Not `created_at`: the scanner upserts per universe row, so a
 *                           re-scanned row keeps its first insert time. Not `updated_at`:
 *                           downstream writers may touch it.
 *   - ingestor props     -> `system_runs` where `run_type = 'ingestor.cycle'`, the most
 *                           recent succeeded SGO cycle's `details.pairedCount`
 *                           (apps/ingestor/src/ingest-league.ts completeRun).
 *   - upcoming events    -> `events.metadata->>starts_at` (the start timestamp the
 *                           ingestor stores), pre-filtered on `events.event_date`.
 *   - offer freshness    -> `provider_offer_current` player-prop rows
 *                           (`provider_participant_id` not null) for those events,
 *                           joined on `provider_event_id = events.external_id`.
 *
 * Event and offer reads page to the end (PAGE_SIZE rows a page). A read that reaches
 * MAX_PAGES records an error, so coverage is never presented as exact when it was capped.
 *
 * READ-ONLY: count and select requests only. The reader is injected, so tests run
 * these reads against offline fixtures and never touch a database.
 */

import { PROVIDER_FRESHNESS_THRESHOLD_MINUTES, type TrackASnapshot } from './track-a-triggers.js';

export const PENDING_STATUSES = 'posted,awaiting_approval,queued';
/** Upcoming-event schedule window. */
export const SCHEDULE_WINDOW_HOURS = 24;
/** Max events per `in.(...)` filter, to keep request URLs bounded. */
export const EVENT_ID_CHUNK = 100;
/** Page size for paged reads. */
export const PAGE_SIZE = 500;
/** Hard cap on pages per paged read; reaching it is reported as an incomplete read. */
export const MAX_PAGES = 20;
/** Scan rows inspected to find the newest valid `provenance.runAt`. */
export const SCAN_LOOKBACK_ROWS = 50;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u;

/** Injected PostgREST reader. Implementations record failures in `errors` and return 0 / []. */
export interface TrackAReader {
  count(query: string): Promise<number>;
  json<T>(query: string): Promise<T[]>;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** PostgREST `in.(...)` list with each value double-quoted and URL-encoded. */
export function inList(values: readonly string[]): string {
  return encodeURIComponent(`(${values.map((v) => `"${v.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"`).join(',')})`);
}

/** The fixed-shape count reads (CLV path). Exported so the schema test can check them. */
export const CLV_COUNT_QUERIES = {
  closingForClvTotal: 'pick_offer_snapshots?snapshot_kind=eq.closing_for_clv',
  closingForClvBackfilled: 'pick_offer_snapshots?snapshot_kind=eq.closing_for_clv&payload->>backfill=eq.true',
  settledClvPathNative:
    'settlement_records?select=id,picks!inner(id),pick_offer_snapshots!inner(id)' +
    '&status=eq.settled&result=in.(win,loss,push)' +
    '&pick_offer_snapshots.snapshot_kind=eq.closing_for_clv' +
    '&pick_offer_snapshots.payload->>backfill=not.eq.true',
  wellFormedPendingPlayerProps: `picks?market=like.player_*&participant_id=not.is.null&status=in.(${PENDING_STATUSES})`,
  wellFormedSettledPlayerProps: 'picks?market=like.player_*&participant_id=not.is.null&status=eq.settled',
  clvComputed: 'settlement_records?payload->>clvStatus=eq.computed',
  clvMissingEventContext: 'settlement_records?payload->>clvStatus=eq.missing_event_context',
  clvMissingClosingLine: 'settlement_records?payload->>clvStatus=eq.missing_closing_line',
  suppressPicks: 'picks?metadata->>band=eq.SUPPRESS',
} as const;

export const LATEST_SCAN_QUERY =
  'pick_candidates?select=scan_run_id,run_at:provenance->>runAt,provenance_scan_run_id:provenance->>scan_run_id' +
  '&scan_run_id=not.is.null&provenance->>runAt=not.is.null' +
  `&order=provenance->>runAt.desc.nullslast&limit=${SCAN_LOOKBACK_ROWS}`;
export const scanCandidatesQuery = (scanRunId: string) => `pick_candidates?scan_run_id=eq.${encodeURIComponent(scanRunId)}`;
export const scanStaleQuery = (scanRunId: string) =>
  `${scanCandidatesQuery(scanRunId)}&rejection_reason=eq.stale_price_data`;
export const LATEST_INGESTOR_CYCLE_QUERY =
  'system_runs?select=details,started_at&run_type=eq.ingestor.cycle&status=eq.succeeded' +
  '&details->>provider=eq.sgo&order=started_at.desc&limit=1';
const page = (n: number) => `&limit=${PAGE_SIZE}&offset=${n * PAGE_SIZE}`;
/** Events whose calendar day can fall inside [now, now + window]; exact start filtered in process. */
export function upcomingEventsQuery(nowMs: number, windowEndMs: number, pageNo = 0): string {
  return (
    'events?select=external_id,starts_at:metadata->>starts_at' +
    `&event_date=gte.${isoDay(nowMs - 86_400_000)}&event_date=lt.${isoDay(windowEndMs + 86_400_000)}` +
    `&external_id=not.is.null&order=id.asc${page(pageNo)}`
  );
}
export function propOffersQuery(eventIds: readonly string[], pageNo = 0): string {
  return (
    'provider_offer_current?select=provider_event_id,snapshot_at' +
    `&provider_event_id=in.${inList(eventIds)}&provider_participant_id=not.is.null` +
    `&order=id.asc${page(pageNo)}`
  );
}

/**
 * Read every page of a query until a short page. Reaching MAX_PAGES records an error, so
 * the snapshot reports the read as incomplete instead of presenting a capped count as exact.
 */
async function readAllPages<T>(
  reader: TrackAReader,
  errors: string[],
  label: string,
  query: (pageNo: number) => string,
): Promise<T[]> {
  const rows: T[] = [];
  for (let n = 0; n < MAX_PAGES; n++) {
    const got = await reader.json<T>(query(n));
    rows.push(...got);
    if (got.length < PAGE_SIZE) return rows;
  }
  errors.push(`${label} -> incomplete: stopped at ${MAX_PAGES * PAGE_SIZE} rows (MAX_PAGES); coverage and counts are lower bounds`);
  return rows;
}

export type FrontOfFunnel = Pick<
  TrackASnapshot,
  | 'stalePriceRejections'
  | 'candidatesScanned'
  | 'providerOfferMaxAgeMinutes'
  | 'providerOfferMedianAgeMinutes'
  | 'upcomingEventsWithPropCoverage'
  | 'upcomingEventsTotal'
  | 'ingestorPropsFetched'
>;

interface ScanRow {
  scan_run_id: string | null;
  run_at: string | null;
  provenance_scan_run_id: string | null;
}

/**
 * The newest scan among rows whose `provenance.runAt` is a valid ISO instant and whose
 * `provenance.scan_run_id` matches the row's `scan_run_id`. Ordering is by parsed time, so a
 * malformed value can never win. Exported for tests.
 */
export function latestValidScan(rows: readonly ScanRow[]): { scanRunId: string; runAt: string } | null {
  let best: { scanRunId: string; runAt: string; ms: number } | null = null;
  for (const r of rows) {
    if (!r.scan_run_id || !r.run_at || !ISO_INSTANT.test(r.run_at)) continue;
    if (r.provenance_scan_run_id !== r.scan_run_id) continue;
    const ms = Date.parse(r.run_at);
    if (!Number.isFinite(ms)) continue;
    if (!best || ms > best.ms) best = { scanRunId: r.scan_run_id, runAt: r.run_at, ms };
  }
  return best ? { scanRunId: best.scanRunId, runAt: best.runAt } : null;
}

async function readScanner(
  reader: TrackAReader,
  errors: string[],
): Promise<{ stalePriceRejections: number; candidatesScanned: number }> {
  const rows = await reader.json<ScanRow>(LATEST_SCAN_QUERY);
  const latest = latestValidScan(rows);
  if (!latest) {
    if (rows.length > 0) errors.push('pick_candidates -> no row with a valid provenance.runAt paired with its scan_run_id');
    return { stalePriceRejections: 0, candidatesScanned: 0 };
  }
  const [candidatesScanned, stalePriceRejections] = await Promise.all([
    reader.count(scanCandidatesQuery(latest.scanRunId)),
    reader.count(scanStaleQuery(latest.scanRunId)),
  ]);
  return { stalePriceRejections, candidatesScanned };
}

async function readIngestorProps(reader: TrackAReader): Promise<number | null> {
  const [cycle] = await reader.json<{ details: Record<string, unknown> | null }>(LATEST_INGESTOR_CYCLE_QUERY);
  const paired = cycle?.details?.['pairedCount'];
  return typeof paired === 'number' && Number.isFinite(paired) ? paired : null;
}

async function readScheduleAndOffers(
  reader: TrackAReader,
  errors: string[],
  nowMs: number,
): Promise<Omit<FrontOfFunnel, 'stalePriceRejections' | 'candidatesScanned' | 'ingestorPropsFetched'>> {
  const windowEndMs = nowMs + SCHEDULE_WINDOW_HOURS * 3_600_000;
  const events = await readAllPages<{ external_id: string | null; starts_at: string | null }>(
    reader, errors, 'events', (n) => upcomingEventsQuery(nowMs, windowEndMs, n),
  );
  const upcoming = [
    ...new Set(
      events
        .filter((e) => {
          const start = e.starts_at ? Date.parse(e.starts_at) : Number.NaN;
          return e.external_id && Number.isFinite(start) && start >= nowMs && start <= windowEndMs;
        })
        .map((e) => e.external_id!),
    ),
  ];
  const empty = { providerOfferMaxAgeMinutes: null, providerOfferMedianAgeMinutes: null, upcomingEventsWithPropCoverage: 0 };
  if (upcoming.length === 0) return { ...empty, upcomingEventsTotal: 0 };

  const rows: Array<{ provider_event_id: string; snapshot_at: string }> = [];
  for (let i = 0; i < upcoming.length; i += EVENT_ID_CHUNK) {
    const ids = upcoming.slice(i, i + EVENT_ID_CHUNK);
    rows.push(...(await readAllPages<{ provider_event_id: string; snapshot_at: string }>(
      reader, errors, 'provider_offer_current', (n) => propOffersQuery(ids, n),
    )));
  }
  const aged = rows
    .map((r) => ({ event: r.provider_event_id, age: (nowMs - Date.parse(r.snapshot_at)) / 60_000 }))
    .filter((r) => Number.isFinite(r.age));
  const ages = aged.map((r) => r.age);
  const covered = new Set(aged.filter((r) => r.age <= PROVIDER_FRESHNESS_THRESHOLD_MINUTES).map((r) => r.event));
  return {
    upcomingEventsTotal: upcoming.length,
    upcomingEventsWithPropCoverage: covered.size,
    providerOfferMaxAgeMinutes: ages.length > 0 ? Math.max(...ages) : null,
    providerOfferMedianAgeMinutes: median(ages),
  };
}

/** Collect the full snapshot through `reader`. Read failures land in `errors`. */
export async function collectTrackASnapshot(
  reader: TrackAReader,
  errors: string[],
  nowMs: number = Date.now(),
): Promise<TrackASnapshot> {
  const capturedAt = new Date(nowMs).toISOString();
  const keys = Object.keys(CLV_COUNT_QUERIES) as Array<keyof typeof CLV_COUNT_QUERIES>;
  const [counts, scanner, ingestorPropsFetched, schedule] = await Promise.all([
    Promise.all(keys.map((k) => reader.count(CLV_COUNT_QUERIES[k]))),
    readScanner(reader, errors),
    readIngestorProps(reader),
    readScheduleAndOffers(reader, errors, nowMs),
  ]);
  const c = Object.fromEntries(keys.map((k, i) => [k, counts[i]!])) as Record<keyof typeof CLV_COUNT_QUERIES, number>;
  return {
    capturedAt,
    ...c,
    closingForClvNative: Math.max(0, c.closingForClvTotal - c.closingForClvBackfilled),
    publicDiscordRecentPosts: null, // monitor never queries/changes delivery; public gate stays held.
    errors,
    ...scanner,
    ingestorPropsFetched,
    ...schedule,
  };
}
