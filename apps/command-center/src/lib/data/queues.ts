/* eslint-disable @typescript-eslint/no-explicit-any */
import { getDataClient, isTestFixturePick } from './client';
import { assertQuerySucceeded, readAuthoritativeCount } from '../query-result';
import { applyPickPopulation, applyOperatorPickPopulation, readPickPopulation } from '../governed-population';
import { pickIdPrefixRange } from '../command-palette-model';
import { readEffectiveSettlementTruth } from './results-ops';
import { mapPickIdentityRead } from './pick-identity';
import { compareWithClose } from '../close-comparison';
import { OperatorInputError } from '../describe-error';

// ── Shared internal type ─────────────────────────────────────────────────────

type Client = any;
type JsonObject = Record<string, unknown>;

// ── Public interfaces ────────────────────────────────────────────────────────

export interface ReviewPick {
  id: string;
  source: string;
  market: string;
  selection: string;
  line: number | null;
  odds: number | null;
  stake_units: number | null;
  promotion_score: number | null;
  created_at: string;
  status: string;
  approval_status: string;
  governanceQueueState?: string;
  metadata: Record<string, unknown>;
  eventName?: string | null;
  eventStartTime?: string | null;
  sportDisplayName?: string | null;
  capperDisplayName?: string | null;
  marketTypeDisplayName?: string | null;
  settlementResult?: string | null;
  reviewDecision?: string | null;
  promotionStatus?: string | null;
  promotionReason?: string | null;
}

export interface HeldPick {
  id: string;
  source: string;
  market: string;
  selection: string;
  line: number | null;
  odds: number | null;
  stake_units: number | null;
  promotion_score: number | null;
  created_at: string;
  heldBy: string;
  heldAt: string;
  holdReason: string;
  ageHours: number;
  status: string;
  approval_status: string;
  governanceQueueState?: string;
  metadata?: Record<string, unknown>;
  eventName?: string | null;
  eventStartTime?: string | null;
  sportDisplayName?: string | null;
  capperDisplayName?: string | null;
  marketTypeDisplayName?: string | null;
  settlementResult?: string | null;
  reviewDecision?: string | null;
  promotionStatus?: string | null;
  promotionReason?: string | null;
}

export interface PickDetail {
  id: string;
  status: string;
  approvalStatus: string;
  promotionStatus: string;
  promotionTarget: string | null;
  promotionReason: string | null;
  promotionScore: number | null;
  source: string;
  market: string;
  selection: string;
  line: number | null;
  odds: number | null;
  stakeUnits: number | null;
  confidence?: number | null;
  sport?: string | null;
  matchup?: string | null;
  eventStartTime?: string | null;
  capperName?: string | null;
  marketTypeLabel?: string | null;
  submittedBy: string | null;
  createdAt: string;
  postedAt: string | null;
  settledAt: string | null;
  submissionId: string | null;
  metadata: Record<string, unknown>;
}

export interface LifecycleRow {
  id: string;
  fromState: string | null;
  toState: string;
  writerRole: string;
  reason: string | null;
  createdAt: string;
}

export interface PromotionHistoryRow {
  id: string;
  target: string;
  status: string;
  score: number | null;
  version: string;
  decidedAt: string;
  decidedBy: string;
  overrideAction: string | null;
  reason: string | null;
}

export interface OutboxRow {
  payload?: unknown;
  id: string;
  target: string;
  status: string;
  attemptCount: number;
  lastError: string | null;
  claimedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReceiptRow {
  id: string;
  outboxId: string;
  externalId: string | null;
  channel: string | null;
  status: string | null;
  recordedAt: string;
}

export interface SettlementRow {
  id: string;
  result: string | null;
  status: string;
  confidence: string | null;
  evidenceRef: string | null;
  correctsId: string | null;
  settledBy: string | null;
  settledAt: string | null;
  hasClv: boolean;
  createdAt: string;
  notes?: string | null;
  reviewReason?: string | null;
  clvRaw?: number | null;
  clvPercent?: number | null;
  beatsClosingLine?: boolean | null;
  clvStatus?: string | null;
  /** The pick against its closing price, also when the line moved. */
  closeComparison?: string;
  clvUnavailableReason?: string | null;
  clvResolvedMarketKey?: string | null;
  isOpeningLineFallback?: boolean | null;
  profitLossUnits?: number | null;
  gameResult?: {
    actualValue: number;
    marketKey: string;
    participantName: string | null;
    eventName: string | null;
    sourcedAt: string;
  } | null;
  outcomeExplanation?: string | null;
  correctedSettlement?: {
    id: string;
    result: string | null;
    settledAt: string | null;
    settledBy: string | null;
  } | null;
}

export interface AuditRow {
  id: string;
  entityType: string;
  entityId: string;
  action: string;
  actor: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface PickDetailViewResponse {
  pick: PickDetail;
  lifecycle: LifecycleRow[];
  promotionHistory: PromotionHistoryRow[];
  outboxRows: OutboxRow[];
  receipts: ReceiptRow[];
  settlements: SettlementRow[];
  auditTrail: AuditRow[];
  submission: { id: string; payload: Record<string, unknown>; createdAt: string } | null;
}

// ── Accessor helpers ─────────────────────────────────────────────────────────

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asStringOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function asNumber(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function asNumberOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function asBooleanOrNull(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

function isMissingSingleRowError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && (error as Record<string, unknown>)['code'] === 'PGRST116';
}

/**
 * picks_current_state has no event_name/event_start_time columns — event
 * context lives in picks.metadata. Fail-closed: null when absent.
 */
function eventFieldsFromRow(row: JsonObject): { eventName: string | null; eventStartTime: string | null } {
  const metadata = asRecord(row['metadata']);
  return {
    eventName: asStringOrNull(metadata['eventName']) ?? asStringOrNull(metadata['event_name']),
    eventStartTime:
      asStringOrNull(metadata['eventStartTime']) ??
      asStringOrNull(metadata['eventTime']) ??
      asStringOrNull(metadata['event_start_time']),
  };
}

/**
 * Await a PostgREST query, retrying up to twice with backoff on a transient
 * statement timeout (57014). Still fail-closed: a final timeout surfaces as
 * the error and the page renders its degraded state.
 */
async function awaitWithTimeoutRetry(build: () => any): Promise<{ data: unknown; count: number | null; error: { code?: string } | null }> {
  const backoffsMs = [400, 1200];
  let result = await build();
  for (const backoffMs of backoffsMs) {
    if (!result.error || String(result.error.code) !== '57014') break;
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
    result = await build();
  }
  return result;
}

function describeQueueError(error: { code?: string; message?: string } | null): string {
  if (!error) return 'unknown query error';
  if (String(error.code) === '57014') return 'statement timeout (57014) — retried with backoff, still timing out';
  return error.message ? String(error.message) : `query error ${String(error.code ?? '')}`.trim();
}

function asRecord(v: unknown): JsonObject {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObject) : {};
}

function asRecordOrNull(v: unknown): JsonObject | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObject) : null;
}

// ── Fixture filter ────────────────────────────────────────────────────────────

function isFixtureLikePick(row: JsonObject): boolean {
  return isTestFixturePick(row);
}

// ── Queue select columns ──────────────────────────────────────────────────────

const QUEUE_SELECT = [
  'id',
  'source',
  'market',
  'selection',
  'line',
  'odds',
  'stake_units',
  'promotion_score',
  'created_at',
  'status',
  'approval_status',
  'metadata',
  'promotion_target',
  'promotion_status',
  // Dimension 5 requires a suppressed pick to carry a visible reason on every queue that
  // can show it, not only on the picks explorer. Without this column the review queue can
  // render a suppression it structurally cannot explain.
  'promotion_reason',
  'sport_display_name',
  'capper_display_name',
  'market_type_display_name',
  'settlement_result',
  'review_decision',
  'review_decided_by',
  'review_decided_at',
  'posted_at',
  'settled_at',
].join(', ');

// ── Map a raw picks_current_state row to ReviewPick ───────────────────────────

function mapReviewPick(row: JsonObject): ReviewPick {
  const metadata = asRecord(row['metadata']);
  const governanceQueueState = asString(row['status']) === 'awaiting_approval'
    ? 'awaiting_approval'
    : undefined;

  return {
    id: asString(row['id']),
    source: asString(row['source']),
    market: asString(row['market']),
    selection: asString(row['selection']),
    line: asNumberOrNull(row['line']),
    odds: asNumberOrNull(row['odds']),
    stake_units: asNumberOrNull(row['stake_units']),
    promotion_score: asNumberOrNull(row['promotion_score']),
    created_at: asString(row['created_at']),
    status: asString(row['status']),
    approval_status: asString(row['approval_status']),
    governanceQueueState,
    metadata,
    ...eventFieldsFromRow(row),
    sportDisplayName: asStringOrNull(row['sport_display_name']),
    capperDisplayName: asStringOrNull(row['capper_display_name']),
    marketTypeDisplayName: asStringOrNull(row['market_type_display_name']),
    settlementResult: asStringOrNull(row['settlement_result']),
    reviewDecision: asStringOrNull(row['review_decision']),
    promotionStatus: asStringOrNull(row['promotion_status']),
    promotionReason: asStringOrNull(row['promotion_reason']),
  };
}

// ── getReviewQueue ────────────────────────────────────────────────────────────

export async function getReviewQueue(
  params: Record<string, string>,
): Promise<{ picks: ReviewPick[]; total: number; degraded: string | null }> {
  try {
    const client: Client = await getDataClient();

    const limit = Math.min(Math.max(Number(params['limit'] ?? 50), 1), 200);
    const offset = Math.max(Number(params['offset'] ?? 0), 0);
    const source = params['source'];
    const sort = params['sort'] ?? 'created_at';
    const sortAsc = params['sortDir'] === 'asc';

    // Base query: awaiting_approval lifecycle OR pending approval_status
    let query = client
      .from('picks_current_state')
      .select(QUEUE_SELECT, { count: 'exact' })
      .or('status.eq.awaiting_approval,approval_status.eq.pending');

    // Exclude held picks (review_decision = 'hold')
    query = query.or('review_decision.is.null,review_decision.neq.hold');

    // The governed/fixture partition belongs in the query, not after the page.
    // Filtering a `.range()` window in memory makes `count: 'exact'` count the
    // fixture corpus while the rendered list counts what survived, so the page
    // reports "19,796 matching rows" above "0 candidates loaded" and an
    // operator cannot tell an empty queue from a truncated read.
    query = applyOperatorPickPopulation(query);

    if (source) query = query.eq('source', source);

    query = query
      .order(sort, { ascending: sortAsc })
      .range(offset, offset + limit - 1);

    const { data, count, error } = await awaitWithTimeoutRetry(() => query);

    assertQuerySucceeded({ error }, 'getReviewQueue');

    const rows = (data ?? []) as JsonObject[];
    const picks = rows
      .filter((row) => !isFixtureLikePick(row))
      .map(mapReviewPick);

    return {
      picks,
      total: readAuthoritativeCount({ error, count }, 'review queue picks'),
      degraded: null,
    };
  } catch (err) {
    console.error('getReviewQueue exception:', err);
    throw err instanceof Error ? err : new Error(String(err));
  }
}

// ── getHeldQueue ──────────────────────────────────────────────────────────────

export async function getHeldQueue(
  params: Record<string, string>,
): Promise<{ picks: HeldPick[]; total: number; degraded: string | null }> {
  try {
    const client: Client = await getDataClient();

    const limit = Math.min(Math.max(Number(params['limit'] ?? 50), 1), 200);
    const offset = Math.max(Number(params['offset'] ?? 0), 0);
    const source = params['source'];
    const sort = params['sort'] ?? 'review_decided_at';
    const sortAsc = params['sortDir'] === 'asc';

    // Base query: awaiting_approval OR pending, filtered to ONLY held (review_decision = 'hold')
    let query = client
      .from('picks_current_state')
      // 'exact', not 'estimated': the held queue is small and an operator acts on
      // its size. An estimate that silently falls back to the loaded page length
      // would read as a complete count and is indistinguishable from one.
      .select(QUEUE_SELECT, { count: 'exact' })
      .or('status.eq.awaiting_approval,approval_status.eq.pending')
      .eq('review_decision', 'hold');

    // Same push-down as the review queue: the exact count must describe the
    // same population the operator is shown.
    query = applyOperatorPickPopulation(query);

    if (source) query = query.eq('source', source);

    query = query
      .order(sort, { ascending: sortAsc })
      .range(offset, offset + limit - 1);

    const { data, count, error } = await awaitWithTimeoutRetry(() => query);

    if (error) {
      console.error('getHeldQueue error:', error);
      return { picks: [], total: 0, degraded: describeQueueError(error) };
    }

    const rows = (data ?? []) as JsonObject[];
    const now = Date.now();

    const picks: HeldPick[] = rows
      .filter((row) => !isFixtureLikePick(row))
      .map((row): HeldPick => {
        const metadata = asRecord(row['metadata']);
        const reviewDecidedAt = asStringOrNull(row['review_decided_at']);
        const heldAt = reviewDecidedAt ?? asString(row['created_at']);
        const heldBy = asString(row['review_decided_by'], 'unknown');

        // Hold reason: prefer audit log context in metadata, fallback to generic
        const holdReasonMeta = asStringOrNull(metadata['holdReason']) ??
          asStringOrNull(metadata['hold_reason']);
        const holdReason = holdReasonMeta ?? 'Held pending review';

        const ageMs = reviewDecidedAt
          ? now - new Date(reviewDecidedAt).getTime()
          : now - new Date(asString(row['created_at'])).getTime();
        const ageHours = Math.floor(ageMs / 3_600_000);

        const governanceQueueState = asString(row['status']) === 'awaiting_approval'
          ? 'awaiting_approval'
          : undefined;

        return {
          id: asString(row['id']),
          source: asString(row['source']),
          market: asString(row['market']),
          selection: asString(row['selection']),
          line: asNumberOrNull(row['line']),
          odds: asNumberOrNull(row['odds']),
          stake_units: asNumberOrNull(row['stake_units']),
          promotion_score: asNumberOrNull(row['promotion_score']),
          created_at: asString(row['created_at']),
          heldBy,
          heldAt,
          holdReason,
          ageHours,
          status: asString(row['status']),
          approval_status: asString(row['approval_status']),
          governanceQueueState,
          metadata,
          ...eventFieldsFromRow(row),
          sportDisplayName: asStringOrNull(row['sport_display_name']),
          capperDisplayName: asStringOrNull(row['capper_display_name']),
          marketTypeDisplayName: asStringOrNull(row['market_type_display_name']),
          settlementResult: asStringOrNull(row['settlement_result']),
          reviewDecision: asStringOrNull(row['review_decision']),
          promotionStatus: asStringOrNull(row['promotion_status']),
          promotionReason: asStringOrNull(row['promotion_reason']),
        };
      });

    return {
      picks,
      total: readAuthoritativeCount({ error, count }, 'held queue picks'),
      degraded: null,
    };
  } catch (err) {
    console.error('getHeldQueue exception:', err);
    return { picks: [], total: 0, degraded: err instanceof Error ? err.message : String(err) };
  }
}

// ── searchPicks ───────────────────────────────────────────────────────────────

/**
 * Columns `picks_current_state` derives from a join rather than from its
 * `picks` base row.
 *
 * Three of the joins are correlated laterals (`pick_promotion_history`,
 * `settlement_records`, `pick_reviews`), and running them is what made an
 * unfiltered `count` on the view cost 8,979ms against 47ms on `picks`.
 * `searchPicks` therefore counts `picks` -- which is only sound while none of
 * its filters reads a column in this set. `observed-runs.test.ts`' sibling
 * guard in `queues-count-relation.test.ts` enforces that.
 */
export const VIEW_DERIVED_COLUMNS = [
  'capper_display_name',
  'sport_display_name',
  'market_type_display_name',
  'promotion_status_current',
  'promotion_target_current',
  'promotion_score_current',
  'promotion_decided_at_current',
  'settlement_result',
  'settlement_status',
  'settlement_source',
  'settlement_recorded_at',
  'review_decision',
  'review_decided_by',
  'review_decided_at',
] as const;

/**
 * `searchPicks`' filters, as (query param -> column, operator).
 *
 * This table is the single definition: `applyFilters` below is built from it,
 * and `SEARCH_PICKS_FILTER_COLUMNS` is derived from it. A filter added here
 * therefore cannot escape the guard in `queues-count-relation.test.ts`, and a
 * filter added anywhere else is not applied at all.
 */
const SEARCH_PICKS_TEXT_COLUMNS = ['market', 'selection', 'source', 'capper_id', 'metadata->>eventName'] as const;

// Capper handles are stored lowercase (`kingro623`) and sport ids uppercase
// (`NHL`); normalising here lets an operator type either case.
const SEARCH_PICKS_EQ_FILTERS: ReadonlyArray<{ param: string; column: string; normalize?: (value: string) => string }> = [
  { param: 'source', column: 'source' },
  { param: 'status', column: 'status' },
  { param: 'approval', column: 'approval_status' },
  { param: 'capper', column: 'capper_id', normalize: (value) => value.toLowerCase() },
  { param: 'sport', column: 'sport_id', normalize: (value) => value.toUpperCase() },
];

const SEARCH_PICKS_RANGE_FILTERS = [
  { param: 'dateFrom', column: 'created_at', op: 'gte' },
  { param: 'dateTo', column: 'created_at', op: 'lte' },
] as const;

/** A search for a pick ID or ID fragment is a range on `id`, which `ilike` cannot do on a uuid. */
const SEARCH_PICKS_ID_COLUMN = 'id';

/** Base-column filters which are safe to count directly on `picks`. */
export const SEARCH_PICKS_FILTER_COLUMNS = Array.from(
  new Set<string>([
    ...SEARCH_PICKS_TEXT_COLUMNS,
    ...SEARCH_PICKS_EQ_FILTERS.map((f) => f.column),
    ...SEARCH_PICKS_RANGE_FILTERS.map((f) => f.column),
    SEARCH_PICKS_ID_COLUMN,
  ]),
);

export const SEARCH_PICKS_RESULT_FILTER_COLUMNS = ['id'] as const;


export async function searchPicks(
  params: Record<string, string>,
): Promise<{ picks: Array<Record<string, unknown>>; total: number; limit: number; offset: number }> {
  const DEFAULT_LIMIT = 25;
  const rawLimit = Number(params['limit'] ?? DEFAULT_LIMIT);
  const rawOffset = Number(params['offset'] ?? 0);
  const limit = Number.isSafeInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : DEFAULT_LIMIT;
  const offset = Number.isSafeInteger(rawOffset) ? Math.max(rawOffset, 0) : 0;
  const population = readPickPopulation(params['population']);
  const distributionMode = ['track-only', 'delivery-eligible', 'ungoverned'].includes(params['distributionMode'] ?? '')
    ? params['distributionMode'] ?? ''
    : '';

  try {
    // Validate before result-filter short circuits, and share exact bounds across rows/count.
    const rangeFilters = SEARCH_PICKS_RANGE_FILTERS.flatMap<{ column: string; op: 'gte' | 'lte' | 'lt'; value: string }>((filter) => {
      const value = params[filter.param]?.trim();
      if (!value) return [];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return [{ ...filter, value }];
      const midnight = new Date(`${value}T00:00:00.000Z`);
      if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== value) {
        throw new OperatorInputError('Use a valid calendar date for pick filters.');
      }
      if (filter.op === 'gte') return [{ ...filter, value: midnight.toISOString() }];
      // Exclusive next midnight includes the entire UTC day, including DB microseconds.
      midnight.setUTCDate(midnight.getUTCDate() + 1);
      return [{ ...filter, op: 'lt' as const, value: midnight.toISOString() }];
    });
    const client: Client = await getDataClient();
    const requestedResult = params['result'] ?? '';
    const resultFilter = ['win', 'loss', 'push', 'void', 'pending'].includes(requestedResult) ? requestedResult : '';
    const truth = resultFilter ? await readEffectiveSettlementTruth(client, { includeFixtures: population === 'fixtures' || distributionMode === 'ungoverned' }) : null;
    const effectiveResults = new Map(truth?.settlements.map((row) => [row.pickId, row.status === 'settled' ? row.result : null]) ?? []);
    const filteredIds = [...effectiveResults].filter(([, result]) => resultFilter === 'pending' ? result !== null : result === resultFilter).map(([id]) => id);
    if (filteredIds.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) throw new Error('Settlement history contains an invalid pick ID');
    if (resultFilter && resultFilter !== 'pending' && filteredIds.length === 0) return { picks: [], total: 0, limit, offset };

    const selectCols = [
      'id',
      'source',
      'market',
      'selection',
      'line',
      'odds',
      'stake_units',
      'promotion_score',
      'created_at',
      'status',
      'capper_id',
      'sport_id',
      'approval_status',
      'metadata',
      'sport_display_name',
      'capper_display_name',
      'market_type_display_name',
      'settlement_result',
      'review_decision',
      'promotion_target',
      'promotion_status',
      // Dimension 5 requires suppression to be explicit: a suppressed pick that
      // carries no visible reason is indistinguishable from one suppressed by mistake.
      'promotion_reason',
    ].join(', ');

    const q = params['q']?.trim();

    /**
     * Apply the caller's filters to a query, driven by the tables above.
     *
     * Result filters use pick IDs from the complete correction-chain reader.
     * Every predicate therefore applies equally to the base table and view.
     */
    const applyFilters = <T extends {
      or: (f: string) => T;
      eq: (c: string, v: string) => T;
      gte: (c: string, v: string) => T;
      lte: (c: string, v: string) => T;
      lt: (c: string, v: string) => T;
      neq: (c: string, v: string) => T;
      in: (c: string, v: string[]) => T;
      not: (c: string, op: string, v: string) => T;
    }>(base: T): T => {
      let next = base;
      const idRange = q ? pickIdPrefixRange(q) : null;
      if (idRange) {
        next = next.gte(SEARCH_PICKS_ID_COLUMN, idRange.from).lte(SEARCH_PICKS_ID_COLUMN, idRange.to);
      } else if (q) {
        next = next.or(SEARCH_PICKS_TEXT_COLUMNS.map((c) => `${c}.ilike.${JSON.stringify(`%${q}%`)}`).join(','));
      }
      for (const filter of SEARCH_PICKS_EQ_FILTERS) {
        const value = params[filter.param]?.trim();
        if (value) next = next.eq(filter.column, filter.normalize ? filter.normalize(value) : value);
      }
      for (const filter of rangeFilters) {
        if (filter.op === 'gte') next = next.gte(filter.column, filter.value);
        else if (filter.op === 'lt') next = next.lt(filter.column, filter.value);
        else next = next.lte(filter.column, filter.value);
      }
      if (resultFilter === 'pending') {
        next = next.neq('status', 'voided');
        if (filteredIds.length) next = next.not('id', 'in', `(${filteredIds.join(',')})`);
      } else if (resultFilter) next = next.in('id', filteredIds);
      return next;
    };

    const requestedSort = params['sort'] ?? 'created_at';
    const sortCol = ['created_at', 'id', 'selection', 'status'].includes(requestedSort) ? requestedSort : 'created_at';
    const sortAsc = params['sortDir'] === 'asc';

    const applyDistributionMode = <T extends {
      eq: (column: string, value: string) => T;
      not: (column: string, operator: string, value: null) => T;
      is: (column: string, value: null) => T;
      or: (filters: string, options?: { referencedTable?: string }) => T;
    }>(base: T): T => {
      if (population === 'fixtures') return applyPickPopulation(base, population);
      if (distributionMode === 'ungoverned') return applyPickPopulation(base, 'fixtures');
      const governed = applyOperatorPickPopulation(base);
      return distributionMode ? governed.eq('metadata->>distributionMode', distributionMode) : governed;
    };

    const rowBase = applyFilters(client.from('picks_current_state').select(selectCols));
    const rowQuery = applyDistributionMode(rowBase)
      .order(sortCol, { ascending: sortAsc })
      .order('id', { ascending: sortAsc })
      .range(offset, offset + limit - 1)
      .abortSignal(AbortSignal.timeout(8_000));

    // All counts use `picks`, including the chain-resolved ID filter.
    //
    // Counting the view makes Postgres run its three correlated lateral joins
    // once per candidate row purely to discard every joined column -- 107,866
    // times for an unfiltered explorer load. Measured against production that
    // is 8,979ms, past the 8s `authenticated` statement timeout, so /picks
    // rendered a raw "canceling statement due to statement timeout" instead of
    // any data. The identical count on `picks` is an index-only scan: 47ms.
    //
    // This is still an exact count, not an estimate -- same predicate, same
    // rows, same number. Only the relation it is counted over changes. That
    // equality is structural, not a coincidence to re-check: every join in the
    // view is a LEFT JOIN (LATERAL ... ON true for the three correlated ones),
    // so no join can drop a `picks` row or multiply one. Verified against
    // production on three predicates -- unfiltered 107866/107866,
    // source='smart-form' 62629/62629, settled since 2026-01-01 18287/18287.
    const countBase = applyFilters(client.from('picks').select('id', { count: 'exact', head: true }));
    const countQuery = applyDistributionMode(countBase).abortSignal(AbortSignal.timeout(8_000));

    const [
      { data, error },
      { count, error: countError },
    ] = await Promise.all([
      awaitWithTimeoutRetry(() => rowQuery),
      awaitWithTimeoutRetry(() => countQuery),
    ]);

    assertQuerySucceeded({ error }, 'searchPicks');
    assertQuerySucceeded({ error: countError }, 'searchPicks count');

    const rows = (data ?? []) as JsonObject[];
    // Resolve complete histories for this page even when no result filter is
    // selected. The view's newest timestamp is not necessarily a chain tip.
    const pageIds = rows.map((row) => String(row.id));
    const pageHistories = new Map<string, JsonObject[]>();
    if (pageIds.length) {
      let total: number | null = null;
      let received = 0;
      for (let from = 0; total === null || from < total; from += 1000) {
        const page = await client.from('settlement_records')
          .select('id, pick_id, status, result, source, settled_at, corrects_id, created_at, payload', { count: 'exact' })
          .in('pick_id', pageIds).order('created_at', { ascending: true }).order('id', { ascending: true })
          .range(from, from + 999).abortSignal(AbortSignal.timeout(8_000));
        assertQuerySucceeded(page, 'pick page settlement histories');
        const count = readAuthoritativeCount(page, 'pick page settlement histories');
        if (total !== null && total !== count) throw new Error('Pick page settlement histories changed during pagination');
        total = count;
        const history = (page.data ?? []) as JsonObject[];
        received += history.length;
        for (const record of history) {
          const id = String(record.pick_id);
          const group = pageHistories.get(id) ?? [];
          group.push(record);
          pageHistories.set(id, group);
        }
        if (!history.length) break;
      }
      if (received !== total) throw new Error('Pick page settlement histories are incomplete');
    }

    // Remap snake_case columns to camelCase expected by PickResultRow
    const picks: Array<Record<string, unknown>> = rows
      .map((row) => {
        const settlement = mapPickIdentityRead(row, pageHistories.get(String(row.id)) ?? []).settlement;
        const effectiveResult = settlement?.status === 'settled' ? settlement.result : null;
        if (truth && effectiveResult !== (effectiveResults.get(String(row.id)) ?? null)) {
          throw new Error('Pick settlement changed while filtering results');
        }
        return {
          ...row,
          settlement_result: effectiveResult,
          settlement_corrected: !!settlement?.correctsId,
          matchup: eventFieldsFromRow(row).eventName,
          eventStartTime: eventFieldsFromRow(row).eventStartTime,
          sport: asStringOrNull(row['sport_display_name']) ?? asStringOrNull(row['sport_id']),
          submitter: asStringOrNull(row['capper_display_name']) ?? asStringOrNull(row['capper_id']),
        };
      });

    return {
      picks,
      total: readAuthoritativeCount({ error: countError, count }, 'active picks'),
      limit,
      offset,
    };
  } catch (err) {
    console.error('searchPicks exception:', err);
    throw err instanceof Error ? err : new Error(String(err));
  }
}

// ── getPickDetail ─────────────────────────────────────────────────────────────

export async function getPickDetail(pickId: string): Promise<PickDetailViewResponse | null> {
  try {
    const client: Client = await getDataClient();

    // 1. Fetch pick from picks_current_state
    const pickResult = await client
      .from('picks_current_state')
      .select([
        'id',
        'submission_id',
        'source',
        'market',
        'selection',
        'line',
        'odds',
        'stake_units',
        'promotion_score',
        'created_at',
        'status',
        'approval_status',
        'metadata',
        'promotion_target',
        'promotion_status',
        'promotion_reason',
        'sport_display_name',
        'capper_display_name',
        'market_type_display_name',
        'settlement_result',
        'review_decision',
        'posted_at',
        'settled_at',
      ].join(', '))
      .eq('id', pickId)
      .single();

    if (isMissingSingleRowError(pickResult.error)) {
      return null;
    }
    assertQuerySucceeded(pickResult, 'getPickDetail pick');
    if (!pickResult.data) {
      return null;
    }

    const pickRow = pickResult.data as JsonObject;

    // 2. Parallel: lifecycle + promotion history + outbox + settlements
    const [lifecycleResult, promotionHistResult, outboxResult, settlementResult] = await Promise.all([
      client
        .from('pick_lifecycle')
        .select('id, pick_id, from_state, to_state, writer_role, reason, created_at')
        .eq('pick_id', pickId)
        .order('created_at', { ascending: false }),

      client
        .from('pick_promotion_history')
        .select('id, pick_id, target, status, score, version, decided_at, decided_by, override_action, reason')
        .eq('pick_id', pickId)
        .order('decided_at', { ascending: false }),

      client
        .from('distribution_outbox')
        .select('id, pick_id, target, status, attempt_count, last_error, claimed_at, created_at, updated_at, payload')
        .eq('pick_id', pickId)
        .order('created_at', { ascending: false }),

      client
        .from('settlement_records')
        .select('id, pick_id, result, status, confidence, evidence_ref, corrects_id, settled_by, settled_at, created_at, notes, review_reason, payload')
        .eq('pick_id', pickId)
        .order('created_at', { ascending: false }),
    ]);

    assertQuerySucceeded(lifecycleResult, 'getPickDetail lifecycle');
    assertQuerySucceeded(promotionHistResult, 'getPickDetail promotion history');
    assertQuerySucceeded(outboxResult, 'getPickDetail distribution outbox');
    assertQuerySucceeded(settlementResult, 'getPickDetail settlements');

    const lifecycleRows = (lifecycleResult.data ?? []) as JsonObject[];
    const promotionHistRows = (promotionHistResult.data ?? []) as JsonObject[];
    const outboxRows = (outboxResult.data ?? []) as JsonObject[];
    const settlementRows = (settlementResult.data ?? []) as JsonObject[];

    // 3. Sequential: receipts (needs outbox ids) + audit log + submission
    const outboxIds = outboxRows.map((r) => asString(r['id'])).filter(Boolean);

    const [receiptsResult, auditResult, submissionResult] = await Promise.all([
      outboxIds.length > 0
        ? client
          .from('distribution_receipts')
          .select('id, outbox_id, external_id, channel, status, recorded_at')
          .in('outbox_id', outboxIds)
          .order('recorded_at', { ascending: false })
        : Promise.resolve({ data: [], error: null }),

      client
        .from('audit_log')
        .select('id, entity_type, entity_id, action, actor, payload, created_at')
        .eq('entity_ref', pickId)
        .order('created_at', { ascending: false }),

      typeof pickRow['submission_id'] === 'string'
        ? client
          .from('submissions')
          .select('id, payload, created_at')
          .eq('id', pickRow['submission_id'])
          .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);

    assertQuerySucceeded(receiptsResult, 'getPickDetail distribution receipts');
    assertQuerySucceeded(auditResult, 'getPickDetail audit trail');
    assertQuerySucceeded(submissionResult, 'getPickDetail submission');

    const receiptRows = (receiptsResult.data ?? []) as JsonObject[];
    const auditRows = (auditResult.data ?? []) as JsonObject[];
    const submissionRow = submissionResult.data as JsonObject | null;

    // ── Map pick ─────────────────────────────────────────────────────────────

    const metadata = asRecord(pickRow['metadata']);

    // Resolve capper/submittedBy from multiple fallback locations
    const submittedBy =
      asStringOrNull(metadata['submittedBy']) ??
      asStringOrNull(metadata['capper']) ??
      asStringOrNull(pickRow['capper_display_name']);

    // Resolve sport from view or metadata
    const sport =
      asStringOrNull(pickRow['sport_display_name']) ??
      asStringOrNull(metadata['sport']) ??
      asStringOrNull(metadata['league']);

    // Resolve matchup from event_name or metadata
    const matchup =
      asStringOrNull(metadata['eventName']) ?? asStringOrNull(metadata['event_name']);

    // Resolve eventStartTime from view or metadata
    const eventStartTime =
      asStringOrNull(metadata['eventStartTime']) ??
      asStringOrNull(metadata['eventTime']);

    // Resolve capperName from view or metadata
    const capperName =
      asStringOrNull(pickRow['capper_display_name']) ??
      asStringOrNull(metadata['capper']) ??
      submittedBy;

    // Resolve marketTypeLabel from view or metadata
    const marketTypeLabel =
      asStringOrNull(pickRow['market_type_display_name']) ??
      asStringOrNull(metadata['marketType']);

    // Resolve confidence
    const confidence = asNumberOrNull(metadata['confidence']);

    // Preserve the canonical submission link even if its row is unavailable.
    const submissionId = asStringOrNull(pickRow['submission_id']);

    const pick: PickDetail = {
      id: asString(pickRow['id']),
      status: asString(pickRow['status']),
      approvalStatus: asString(pickRow['approval_status']),
      promotionStatus: asString(pickRow['promotion_status']),
      promotionTarget: asStringOrNull(pickRow['promotion_target']),
      promotionScore: asNumberOrNull(pickRow['promotion_score']),
      promotionReason: asStringOrNull(pickRow['promotion_reason']),
      source: asString(pickRow['source']),
      market: asString(pickRow['market']),
      selection: asString(pickRow['selection']),
      line: asNumberOrNull(pickRow['line']),
      odds: asNumberOrNull(pickRow['odds']),
      stakeUnits: asNumberOrNull(pickRow['stake_units']),
      confidence,
      sport,
      matchup,
      eventStartTime,
      capperName,
      marketTypeLabel,
      submittedBy,
      createdAt: asString(pickRow['created_at']),
      postedAt: asStringOrNull(pickRow['posted_at']),
      settledAt: asStringOrNull(pickRow['settled_at']),
      submissionId,
      metadata,
    };

    // ── Map lifecycle ─────────────────────────────────────────────────────────

    const lifecycle: LifecycleRow[] = lifecycleRows.map((row) => ({
      id: asString(row['id']),
      fromState: asStringOrNull(row['from_state']),
      toState: asString(row['to_state']),
      writerRole: asString(row['writer_role']),
      reason: asStringOrNull(row['reason']),
      createdAt: asString(row['created_at']),
    }));

    // ── Map promotion history ─────────────────────────────────────────────────

    const promotionHistory: PromotionHistoryRow[] = promotionHistRows.map((row) => ({
      id: asString(row['id']),
      target: asString(row['target']),
      status: asString(row['status']),
      score: asNumberOrNull(row['score']),
      version: asString(row['version']),
      decidedAt: asString(row['decided_at']),
      decidedBy: asString(row['decided_by']),
      overrideAction: asStringOrNull(row['override_action']),
      reason: asStringOrNull(row['reason']),
    }));

    // ── Map outbox ────────────────────────────────────────────────────────────

    const outbox: OutboxRow[] = outboxRows.map((row) => ({
      payload: row['payload'],
      id: asString(row['id']),
      target: asString(row['target']),
      status: asString(row['status']),
      attemptCount: asNumber(row['attempt_count']),
      lastError: asStringOrNull(row['last_error']),
      claimedAt: asStringOrNull(row['claimed_at']),
      createdAt: asString(row['created_at']),
      updatedAt: asString(row['updated_at']),
    }));

    // ── Map receipts ──────────────────────────────────────────────────────────

    const receipts: ReceiptRow[] = receiptRows.map((row) => ({
      id: asString(row['id']),
      outboxId: asString(row['outbox_id']),
      externalId: asStringOrNull(row['external_id']),
      channel: asStringOrNull(row['channel']),
      status: asStringOrNull(row['status']),
      recordedAt: asString(row['recorded_at']),
    }));

    // ── Map settlements (with CLV payload unpacking) ───────────────────────────

    const settlements: SettlementRow[] = settlementRows.map((row) => {
      const payload = asRecord(row['payload']);

      const clvRaw = asNumberOrNull(payload['clvRaw']);
      const clvPercent = asNumberOrNull(payload['clvPercent']);
      const beatsClosingLine = asBooleanOrNull(payload['beatsClosingLine']);
      const clvStatus = asStringOrNull(payload['clvStatus']);
      const clvUnavailableReason = asStringOrNull(payload['clvUnavailableReason']);
      const clvResolvedMarketKey = asStringOrNull(payload['clvResolvedMarketKey']);
      const isOpeningLineFallback = asBooleanOrNull(payload['isOpeningLineFallback']);
      const profitLossUnits = asNumberOrNull(payload['profitLossUnits']);
      const outcomeExplanation = asStringOrNull(payload['outcomeExplanation']);

      const hasClv = clvRaw !== null || clvPercent !== null;

      // gameResult sub-object
      const gameResultRaw = asRecordOrNull(payload['gameResult']);
      const gameResult = gameResultRaw
        ? {
          actualValue: asNumber(gameResultRaw['actualValue']),
          marketKey: asString(gameResultRaw['marketKey']),
          participantName: asStringOrNull(gameResultRaw['participantName']),
          eventName: asStringOrNull(gameResultRaw['eventName']),
          sourcedAt: asString(gameResultRaw['sourcedAt']),
        }
        : null;

      // correctedSettlement: populated when this row corrects another
      const correctsId = asStringOrNull(row['corrects_id']);
      const correctedSettlement = correctsId
        ? {
          id: correctsId,
          result: null as string | null,
          settledAt: null as string | null,
          settledBy: null as string | null,
        }
        : null;

      return {
        id: asString(row['id']),
        result: asStringOrNull(row['result']),
        status: asString(row['status']),
        confidence: asStringOrNull(row['confidence']),
        evidenceRef: asStringOrNull(row['evidence_ref']),
        correctsId,
        settledBy: asStringOrNull(row['settled_by']),
        settledAt: asStringOrNull(row['settled_at']),
        hasClv,
        createdAt: asString(row['created_at']),
        notes: asStringOrNull(row['notes']),
        reviewReason: asStringOrNull(row['review_reason']),
        clvRaw,
        clvPercent,
        beatsClosingLine,
        clvStatus,
        closeComparison: compareWithClose(payload, pick).text,
        clvUnavailableReason,
        clvResolvedMarketKey,
        isOpeningLineFallback,
        profitLossUnits,
        gameResult,
        outcomeExplanation,
        correctedSettlement,
      };
    });

    // ── Map audit trail ───────────────────────────────────────────────────────

    const auditTrail: AuditRow[] = auditRows.map((row) => ({
      id: asString(row['id']),
      entityType: asString(row['entity_type']),
      entityId: asString(row['entity_id']),
      action: asString(row['action']),
      actor: asStringOrNull(row['actor']),
      payload: asRecord(row['payload']),
      createdAt: asString(row['created_at']),
    }));

    // ── Map submission ────────────────────────────────────────────────────────

    const submission = submissionRow
      ? {
        id: asString(submissionRow['id']),
        payload: asRecord(submissionRow['payload']),
        createdAt: asString(submissionRow['created_at']),
      }
      : null;

    return {
      pick,
      lifecycle,
      promotionHistory,
      outboxRows: outbox,
      receipts,
      settlements,
      auditTrail,
      submission,
    };
  } catch (err) {
    console.error('getPickDetail exception:', err);
    throw err instanceof Error ? err : new Error(String(err));
  }
}

// ── Re-export getDataClient for consumers that need it ────────────────────────
export { getDataClient } from './client';
