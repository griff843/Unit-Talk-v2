/**
 * Track A monitor read layer (WORK-2026120901).
 *
 * Every read the monitor makes, against the tables and columns that actually exist in
 * `packages/db/src/database.types.ts`. The four front-of-funnel reads used to target
 * a table that does not exist (`ingestor_cycles`) and columns that do not exist
 * (`events.start_time`, `provider_offer_history.market` / `event_start_time`), so
 * every scheduled run reported four read errors. Primary sources now:
 *
 *   - scanner telemetry  -> `pick_candidates`: the latest `scan_run_id`, its candidate
 *                           count, and how many were rejected for `stale_price_data`
 *                           (the scanner writes the first failing filter key as
 *                           `rejection_reason`; apps/api/src/board-scan-service.ts).
 *   - ingestor props     -> `system_runs` where `run_type = 'ingestor.cycle'`, the most
 *                           recent succeeded SGO cycle's `details.pairedCount`
 *                           (apps/ingestor/src/ingest-league.ts completeRun).
 *   - upcoming events    -> `events.metadata->>starts_at` (the start timestamp the
 *                           ingestor stores), pre-filtered on `events.event_date`.
 *   - offer freshness    -> `provider_offer_current` player-prop rows
 *                           (`provider_participant_id` not null) for those events,
 *                           joined on `provider_event_id = events.external_id`.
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
/** Max offer rows read per chunk (distribution, not an exhaustive scan). */
export const OFFER_ROW_LIMIT = 500;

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
  'pick_candidates?select=scan_run_id,created_at&scan_run_id=not.is.null&order=created_at.desc&limit=1';
export const scanCandidatesQuery = (scanRunId: string) => `pick_candidates?scan_run_id=eq.${encodeURIComponent(scanRunId)}`;
export const scanStaleQuery = (scanRunId: string) =>
  `${scanCandidatesQuery(scanRunId)}&rejection_reason=eq.stale_price_data`;
export const LATEST_INGESTOR_CYCLE_QUERY =
  'system_runs?select=details,started_at&run_type=eq.ingestor.cycle&status=eq.succeeded' +
  '&details->>provider=eq.sgo&order=started_at.desc&limit=1';
/** Events whose calendar day can fall inside [now, now + window]; exact start filtered in process. */
export function upcomingEventsQuery(nowMs: number, windowEndMs: number): string {
  return (
    'events?select=external_id,starts_at:metadata->>starts_at' +
    `&event_date=gte.${isoDay(nowMs - 86_400_000)}&event_date=lt.${isoDay(windowEndMs + 86_400_000)}` +
    '&external_id=not.is.null&limit=5000'
  );
}
export function propOffersQuery(eventIds: readonly string[]): string {
  return (
    'provider_offer_current?select=provider_event_id,snapshot_at' +
    `&provider_event_id=in.${inList(eventIds)}&provider_participant_id=not.is.null` +
    `&order=snapshot_at.desc&limit=${OFFER_ROW_LIMIT}`
  );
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

async function readScanner(reader: TrackAReader): Promise<{ stalePriceRejections: number; candidatesScanned: number }> {
  const [latest] = await reader.json<{ scan_run_id: string | null }>(LATEST_SCAN_QUERY);
  if (!latest?.scan_run_id) return { stalePriceRejections: 0, candidatesScanned: 0 };
  const [candidatesScanned, stalePriceRejections] = await Promise.all([
    reader.count(scanCandidatesQuery(latest.scan_run_id)),
    reader.count(scanStaleQuery(latest.scan_run_id)),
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
  nowMs: number,
): Promise<Omit<FrontOfFunnel, 'stalePriceRejections' | 'candidatesScanned' | 'ingestorPropsFetched'>> {
  const windowEndMs = nowMs + SCHEDULE_WINDOW_HOURS * 3_600_000;
  const events = await reader.json<{ external_id: string | null; starts_at: string | null }>(
    upcomingEventsQuery(nowMs, windowEndMs),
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
    rows.push(...(await reader.json<{ provider_event_id: string; snapshot_at: string }>(
      propOffersQuery(upcoming.slice(i, i + EVENT_ID_CHUNK)),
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
    readScanner(reader),
    readIngestorProps(reader),
    readScheduleAndOffers(reader, nowMs),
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
