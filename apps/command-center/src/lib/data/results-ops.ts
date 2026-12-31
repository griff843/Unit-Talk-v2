// Results / settlement ops data module.
// Reads settlement_records, picks_current_state (posted-stuck detection),
// and game_results (freshness). Columns verified against
// packages/db/src/database.types.ts.

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  resolveEffectiveSettlement,
  type SettlementInput,
} from '@unit-talk/domain';
import type { Database } from '../../../../../packages/db/src/database.types.js';
import { getDataClient } from './client';
import { applyOperatorPickPopulation } from '../governed-population';
import { assertQuerySucceeded, readAuthoritativeCount } from '../query-result';
import {
  compareWithClose,
  countCloseOutcomes,
  type CloseComparison,
  type CloseRecord,
  type ComparedPick,
} from '../close-comparison';


export interface SettlementOpsRow {
  id: string;
  pickId: string;
  status: string;
  result: string | null;
  source: string;
  confidence: string;
  reviewReason: string | null;
  settledBy: string | null;
  correctsId: string | null;
  settledAt: string;
  createdAt: string;
  payload: Record<string, unknown>;
  /**
   * CLV fields unpacked from settlement_records.payload. All are null today —
   * closing-line capture depends on a provider that is deliberately off — and the
   * surface renders that absence explicitly rather than as a dash.
   */
  clvRaw: number | null;
  clvPercent: number | null;
  beatsClosingLine: boolean | null;
  isOpeningLineFallback: boolean | null;
  clvStatus: string | null;
  clvUnavailableReason: string | null;
}

export interface StuckPostedPick {
  id: string;
  market: string | null;
  selection: string | null;
  sportDisplayName: string | null;
  postedAt: string | null;
  createdAt: string | null;
  ageHours: number | null;
}

/**
 * UTV2-1939: a delivered human-capper pick whose result is not in yet.
 *
 * This is deliberately NOT the "stuck posted" list. That one keys off a 24h age
 * proxy, so a pick delivered today whose game finishes tonight appears in it
 * only tomorrow -- and by then the recap window has passed. Until this list
 * existed the only route to such a pick was hand-constructing
 * `/settlement?pickId=<uuid>` from a database read, which is exactly the
 * per-submission engineering intervention Milestone 2 condition 1 forbids.
 *
 * The predicate is positive identification, never absence: a pick is here
 * because it carries an `authorized` server delivery authorization, not because
 * it merely lacks something.
 */
export interface DeliveredAwaitingSettlementRow {
  id: string;
  capperId: string | null;
  market: string | null;
  selection: string | null;
  odds: number | null;
  stakeUnits: number | null;
  sportDisplayName: string | null;
  postedAt: string | null;
}

export interface TrackOnlyAwaitingSettlementRow {
  id: string;
  capperId: string | null;
  capperDisplayName: string | null;
  eventName: string | null;
  market: string | null;
  selection: string | null;
  line: number | null;
  odds: number | null;
  stakeUnits: number | null;
  sportDisplayName: string | null;
  submittedAt: string | null;
}

export interface ResultsOpsSnapshot {
  counts: {
    settled24h: number;
    manualReviewOpen: number;
    corrections: number;
    stuckPosted: number;
    deliveredAwaitingSettlement: number;
    trackOnlyAwaitingSettlement: number;
  };
  deliveredAwaitingSettlement: DeliveredAwaitingSettlementRow[];
  trackOnlyAwaitingSettlement: TrackOnlyAwaitingSettlementRow[];
  recentSettlements: SettlementOpsRow[];
  /** Each shown or counted settlement against its closing price, by settlement id. */
  closeComparisons: Record<string, CloseComparison>;
  /** Settled picks of the last 30 days, without voided or cancelled ones. */
  closeRecord: CloseRecord;
  manualReview: SettlementOpsRow[];
  corrections: SettlementOpsRow[];
  pagination: {
    settlements: SettlementPage;
    manualReview: SettlementPage;
    corrections: SettlementPage;
  };
  stuckPosted: StuckPostedPick[];
  gameResults: {
    latestSourcedAt: string | null;
    count24h: number | null;
    unavailable?: boolean;
  };
}

export interface SettlementPage {
  page: number;
  pageSize: number;
  total: number;
  lastPage: number;
}

export interface ResultsOpsFilter {
  settlementsPage?: number;
  manualReviewPage?: number;
  correctionsPage?: number;
}

export interface EffectiveSettlementTruth {
  settlements: SettlementOpsRow[];
  manualReview: SettlementOpsRow[];
  corrections: SettlementOpsRow[];
}

const HISTORY_PAGE_SIZE = 1_000;
const CURRENT_REVIEW_PAGE_SIZE = 250;
const COMPARED_PICKS_BATCH_SIZE = 100;
const CLOSE_RECORD_DAYS = 30;
const CURRENT_REVIEW_HISTORY_BATCH_SIZE = 100;
const SETTLEMENT_COLUMNS =
  'id, pick_id, status, result, source, confidence, review_reason, settled_by, corrects_id, settled_at, created_at, payload';
export const SETTLEMENT_DISPLAY_PAGE_SIZE = 25;

function settlementPayload(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
}

export function mapSettlementRow(row: Record<string, unknown>): SettlementOpsRow {
  const payload = settlementPayload(row['payload']);
  return {
    id: String(row['id'] ?? ''),
    pickId: String(row['pick_id'] ?? ''),
    status: String(row['status'] ?? ''),
    result: typeof row['result'] === 'string' ? row['result'] : null,
    source: String(row['source'] ?? ''),
    confidence: String(row['confidence'] ?? ''),
    reviewReason: typeof row['review_reason'] === 'string' ? row['review_reason'] : null,
    settledBy: typeof row['settled_by'] === 'string' ? row['settled_by'] : null,
    correctsId: typeof row['corrects_id'] === 'string' ? row['corrects_id'] : null,
    settledAt: String(row['settled_at'] ?? ''),
    createdAt: String(row['created_at'] ?? ''),
    payload,
    ...readClvFields(payload),
  };
}

async function readCompleteSettlementRows(
  client: SupabaseClient<Database>,
  options: {
    includeFixtures?: boolean;
    pickIds?: string[];
    label: string;
  },
): Promise<SettlementOpsRow[]> {
  const rows: SettlementOpsRow[] = [];
  const seen = new Set<string>();
  let exactTotal: number | null = null;

  for (let from = 0; exactTotal === null || from < exactTotal; from += HISTORY_PAGE_SIZE) {
    const base = client
      .from('settlement_records')
      .select(`${SETTLEMENT_COLUMNS}, pick:picks!inner(id)`, { count: 'exact' });
    const governed = options.includeFixtures ? base : applyOperatorPickPopulation(base, 'pick');
    const filtered = options.pickIds ? governed.in('pick_id', options.pickIds) : governed;
    const result = await filtered
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + HISTORY_PAGE_SIZE - 1)
      .abortSignal(AbortSignal.timeout(8_000));
    assertQuerySucceeded(result, options.label);
    const reportedTotal = readAuthoritativeCount(result, options.label);
    if (exactTotal !== null && reportedTotal !== exactTotal) {
      throw new Error(`${options.label} changed during pagination (${exactTotal} -> ${reportedTotal})`);
    }
    exactTotal = reportedTotal;
    for (const raw of (result.data ?? []) as Array<Record<string, unknown>>) {
      const row = mapSettlementRow(raw);
      if (seen.has(row.id)) throw new Error(`Duplicate settlement row ${row.id} across history pages`);
      seen.add(row.id);
      rows.push(row);
    }
    if ((result.data ?? []).length === 0) break;
  }

  if (rows.length !== exactTotal) {
    throw new Error(`${options.label} incomplete: read ${rows.length} of ${exactTotal ?? 'unknown'} rows`);
  }
  return rows;
}

function compareRowsDesc(
  left: SettlementOpsRow,
  right: SettlementOpsRow,
  timestamp: 'settledAt' | 'createdAt',
) {
  return right[timestamp].localeCompare(left[timestamp]) || right.id.localeCompare(left.id);
}

function settlementInput(row: SettlementOpsRow): SettlementInput {
  if (row.status !== 'settled' && row.status !== 'manual_review') {
    throw new Error(`Unsupported settlement status ${row.status} on ${row.id}`);
  }
  return {
    id: row.id,
    pick_id: row.pickId,
    status: row.status,
    result: row.result,
    confidence: row.confidence,
    corrects_id: row.correctsId,
    settled_at: row.settledAt,
  };
}

/**
 * Resolve only complete per-pick histories. Callers are responsible for
 * loading every row for each included pick before entering this function.
 */
function resolveSettlementRows(rows: SettlementOpsRow[]): EffectiveSettlementTruth {
  const byPick = new Map<string, SettlementOpsRow[]>();
  for (const row of rows) {
    const group = byPick.get(row.pickId);
    if (group) group.push(row);
    else byPick.set(row.pickId, [row]);
  }

  const settlements: SettlementOpsRow[] = [];
  for (const [pickId, history] of byPick) {
    const ids = new Set(history.map((row) => row.id));
    if (history.some((row) => row.correctsId !== null && !ids.has(row.correctsId))) {
      throw new Error(`Settlement chain for ${pickId} is missing a corrected record`);
    }
    const children = new Map<string, SettlementOpsRow[]>();
    for (const row of history) {
      if (row.correctsId === null) continue;
      const existing = children.get(row.correctsId);
      if (existing) existing.push(row);
      else children.set(row.correctsId, [row]);
    }
    if ([...children.values()].some((rowsForParent) => rowsForParent.length !== 1)) {
      throw new Error(`Settlement chain for ${pickId} branches and has no single effective result`);
    }
    const visited = new Set<string>();
    const additiveTips: SettlementOpsRow[] = [];
    for (const root of history.filter((row) => row.correctsId === null)) {
      const chain: SettlementOpsRow[] = [];
      let current: SettlementOpsRow | undefined = root;
      while (current) {
        if (visited.has(current.id)) throw new Error(`Settlement chain for ${pickId} is circular`);
        visited.add(current.id);
        chain.push(current);
        current = children.get(current.id)?.[0];
      }
      const resolved = resolveEffectiveSettlement(chain.map(settlementInput));
      if (!resolved.ok || resolved.settlement.correction_depth + 1 !== chain.length) {
        throw new Error(`Settlement chain for ${pickId} is incomplete or ambiguous`);
      }
      const effective = chain.find((row) => row.id === resolved.settlement.effective_record_id);
      if (!effective) throw new Error(`Effective settlement ${resolved.settlement.effective_record_id} is unavailable`);
      additiveTips.push(effective);
    }
    if (visited.size !== history.length || additiveTips.length === 0) {
      throw new Error(`Settlement chain for ${pickId} is incomplete or has no root`);
    }
    // A manual-review row may be followed by a separately recorded settlement
    // (both roots, both immutable). Each correction chain is resolved first;
    // the newest chain tip is then the pick's current additive truth.
    additiveTips.sort((left, right) => compareRowsDesc(left, right, 'createdAt'));
    settlements.push(additiveTips[0]!);
  }

  settlements.sort((left, right) => compareRowsDesc(left, right, 'settledAt'));
  const manualReview = settlements
    .filter((row) => row.status === 'manual_review')
    .sort((left, right) => compareRowsDesc(left, right, 'createdAt'));
  const corrections = rows
    .filter((row) => row.correctsId !== null)
    .sort((left, right) => compareRowsDesc(left, right, 'createdAt'));
  return { settlements, manualReview, corrections };
}

/**
 * Resolve the full settlement plane for history and pagination surfaces. A
 * PostgREST response is capped at 1,000 rows, so every page is ordered by the
 * immutable `(created_at, id)` tuple and reconciled against an exact count.
 * This reader intentionally loads every governed row because those surfaces
 * expose exact settlement and correction totals.
 */
export async function readEffectiveSettlementTruth(
  client: SupabaseClient<Database>,
  options: { includeFixtures?: boolean } = {},
): Promise<EffectiveSettlementTruth> {
  const rows = await readCompleteSettlementRows(client, {
    includeFixtures: options.includeFixtures,
    label: 'complete settlement history',
  });
  return resolveSettlementRows(rows);
}

/**
 * Read only the presently open manual-review population for overview metrics.
 * `picks_current_state` narrows the candidate set to the newest settlement row;
 * complete immutable histories are then loaded only for those candidates and
 * resolved with the same fail-closed chain rules as the settlement surface.
 * Work is therefore bounded by the current review queue, not lifetime history.
 */
export async function readCurrentManualReviewTruth(
  client: SupabaseClient<Database>,
  options: { includeFixtures?: boolean } = {},
): Promise<SettlementOpsRow[]> {
  const candidateIds: string[] = [];
  const seen = new Set<string>();
  let exactTotal: number | null = null;

  for (let from = 0; exactTotal === null || from < exactTotal; from += CURRENT_REVIEW_PAGE_SIZE) {
    const base = client
      .from('picks_current_state')
      .select('id', { count: 'exact' });
    const governed = options.includeFixtures ? base : applyOperatorPickPopulation(base);
    const result = await governed
      .eq('settlement_status', 'manual_review')
      .order('id', { ascending: true })
      .range(from, from + CURRENT_REVIEW_PAGE_SIZE - 1)
      .abortSignal(AbortSignal.timeout(8_000));
    assertQuerySucceeded(result, 'current manual-review candidates');
    const reportedTotal = readAuthoritativeCount(result, 'current manual-review candidates');
    if (exactTotal !== null && reportedTotal !== exactTotal) {
      throw new Error(`Current manual-review population changed during pagination (${exactTotal} -> ${reportedTotal})`);
    }
    exactTotal = reportedTotal;
    for (const raw of (result.data ?? []) as Array<Record<string, unknown>>) {
      const id = String(raw['id'] ?? '');
      if (!id || seen.has(id)) throw new Error(`Invalid or duplicate current manual-review pick ${id}`);
      seen.add(id);
      candidateIds.push(id);
    }
    if ((result.data ?? []).length === 0) break;
  }

  if (candidateIds.length !== exactTotal) {
    throw new Error(`Current manual-review candidates incomplete: read ${candidateIds.length} of ${exactTotal ?? 'unknown'} picks`);
  }
  if (candidateIds.length === 0) return [];

  const history: SettlementOpsRow[] = [];
  for (let index = 0; index < candidateIds.length; index += CURRENT_REVIEW_HISTORY_BATCH_SIZE) {
    history.push(...await readCompleteSettlementRows(client, {
      includeFixtures: options.includeFixtures,
      pickIds: candidateIds.slice(index, index + CURRENT_REVIEW_HISTORY_BATCH_SIZE),
      label: 'current manual-review settlement history',
    }));
  }
  const truth = resolveSettlementRows(history);
  const effectiveByPick = new Map(truth.settlements.map((row) => [row.pickId, row]));
  for (const pickId of candidateIds) {
    const effective = effectiveByPick.get(pickId);
    if (!effective || effective.status !== 'manual_review') {
      throw new Error(`Current manual-review state disagrees with effective settlement for ${pickId}`);
    }
  }
  if (truth.manualReview.length !== candidateIds.length) {
    throw new Error(`Current manual-review resolution mismatch: ${candidateIds.length} candidates, ${truth.manualReview.length} effective rows`);
  }
  return truth.manualReview;
}

function normalizePage(value: unknown) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1;
}

function pageRows<T>(rows: T[], requestedPage: unknown) {
  const lastPage = Math.max(1, Math.ceil(rows.length / SETTLEMENT_DISPLAY_PAGE_SIZE));
  const page = Math.min(normalizePage(requestedPage), lastPage);
  const from = (page - 1) * SETTLEMENT_DISPLAY_PAGE_SIZE;
  return {
    rows: rows.slice(from, from + SETTLEMENT_DISPLAY_PAGE_SIZE),
    pagination: { page, pageSize: SETTLEMENT_DISPLAY_PAGE_SIZE, total: rows.length, lastPage },
  };
}

function readClvFields(payload: unknown): Pick<
  SettlementOpsRow,
  'clvRaw' | 'clvPercent' | 'beatsClosingLine' | 'isOpeningLineFallback' | 'clvStatus' | 'clvUnavailableReason'
> {
  const p = settlementPayload(payload);

  const numOrNull = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const boolOrNull = (v: unknown) => (typeof v === 'boolean' ? v : null);
  const strOrNull = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);

  return {
    clvRaw: numOrNull(p['clvRaw']),
    clvPercent: numOrNull(p['clvPercent']),
    beatsClosingLine: boolOrNull(p['beatsClosingLine']),
    isOpeningLineFallback: boolOrNull(p['isOpeningLineFallback']),
    clvStatus: strOrNull(p['clvStatus']),
    clvUnavailableReason: strOrNull(p['clvUnavailableReason']),
  };
}

/**
 * Only a moved line needs the pick itself, for its price and side. A failed read leaves those
 * settlements without a comparison and does not take the settlement page down.
 */
async function readComparedPicks(
  client: SupabaseClient<Database>,
  rows: SettlementOpsRow[],
): Promise<Map<string, ComparedPick>> {
  const ids = [...new Set(rows.filter((row) => row.clvStatus === 'closing_line_moved').map((row) => row.pickId))];
  const picks = new Map<string, ComparedPick>();
  for (let from = 0; from < ids.length; from += COMPARED_PICKS_BATCH_SIZE) {
    const { data, error } = await client
      .from('picks')
      .select('id, selection, odds, metadata')
      .in('id', ids.slice(from, from + COMPARED_PICKS_BATCH_SIZE));
    if (error) {
      console.error('Closing price comparison: picks could not be read', error.message);
      continue;
    }
    for (const pick of data ?? []) {
      picks.set(pick.id, {
        selection: pick.selection,
        odds: pick.odds === null ? null : Number(pick.odds),
        metadata: pick.metadata,
      });
    }
  }
  return picks;
}

export async function getResultsOpsSnapshot(filter: ResultsOpsFilter = {}): Promise<ResultsOpsSnapshot> {
  const client = await getDataClient() as SupabaseClient<Database>;
  const nowMs = Date.now();
  const dayAgo = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();

  const [
    settlementTruth,
    stuckResult,
    stuckCountResult,
    deliveredAwaitingResult,
    deliveredAwaitingCountResult,
    trackOnlyAwaitingResult,
    trackOnlyAwaitingCountResult,
    gameLatestResult,
    game24hResult,
  ] =
    await Promise.all([
      readEffectiveSettlementTruth(client),
      // Picks still lifecycle "posted" more than 24h after posting — age-based
      // proxy for "event started but never settled".
      // TODO(data-contract): join events (via pick metadata eventId) so stuck
      // detection keys off actual event start time rather than posted age.
      applyOperatorPickPopulation(client
        .from('picks_current_state')
        .select('id, market, selection, sport_display_name, posted_at, created_at'))
        .eq('status', 'posted')
        .lte('posted_at', dayAgo)
        .order('posted_at', { ascending: true })
        .limit(50),
      applyOperatorPickPopulation(client
        .from('picks_current_state')
        .select('id', { count: 'exact', head: true }))
        .eq('status', 'posted')
        .lte('posted_at', dayAgo),
      // UTV2-1939: delivered human-capper picks awaiting their result.
      // Predicate validated against production 2026-09-18 -- returns exactly the
      // one live delivered pick and nothing else. No age filter: the 24h delay
      // on `stuckPosted` above is the defect this list exists to avoid.
      applyOperatorPickPopulation(client
        .from('picks_current_state')
        .select('id, capper_id, market, selection, odds, stake_units, sport_display_name, posted_at'))
        .eq('status', 'posted')
        .is('settlement_recorded_at', null)
        .eq('metadata->deliveryAuthorization->>decision', 'authorized')
        .order('posted_at', { ascending: true })
        .limit(50),
      applyOperatorPickPopulation(client.from('picks_current_state').select('id', { count: 'exact', head: true }))
        .eq('status', 'posted')
        .is('settlement_recorded_at', null)
        .eq('metadata->deliveryAuthorization->>decision', 'authorized'),
      // Track-only picks intentionally never enter delivery. They remain
      // operator-settleable by their canonical pick id until settlement is recorded.
      applyOperatorPickPopulation(client
        .from('picks_current_state')
        .select('id, capper_id, capper_display_name, metadata, sport_display_name, market, selection, line, odds, stake_units, created_at'))
        .is('settlement_recorded_at', null)
        .eq('metadata->>distributionMode', 'track-only')
        .neq('status', 'voided')
        .order('created_at', { ascending: true })
        .limit(50),
      applyOperatorPickPopulation(client.from('picks_current_state').select('id', { count: 'exact', head: true }))
        .is('settlement_recorded_at', null)
        .eq('metadata->>distributionMode', 'track-only')
        .neq('status', 'voided'),
      client.from('game_results').select('sourced_at').order('sourced_at', { ascending: false }).limit(1),
      client.from('game_results').select('id', { count: 'exact', head: true }).gte('sourced_at', dayAgo),
    ]);

  for (const result of [
    stuckResult,
    deliveredAwaitingResult,
    trackOnlyAwaitingResult,
  ]) {
    if (result.error) throw result.error;
  }

  const settled24h = settlementTruth.settlements.filter((row) => row.settledAt >= dayAgo).length;
  const manualReviewOpen = settlementTruth.manualReview.length;
  const correctionCount = settlementTruth.corrections.length;
  const stuckPostedCount = readAuthoritativeCount(stuckCountResult, 'stuck posted picks');
  // Results-feed availability is independent of operator settlement. A provider
  // read failure must not remove the operator's own history and controls.
  const gameUnavailable = Boolean(gameLatestResult.error || game24hResult.error || game24hResult.count == null);
  const gameResults24h = gameUnavailable ? null : readAuthoritativeCount(game24hResult, 'game results in 24h');

  const settlementsPage = pageRows(settlementTruth.settlements, filter.settlementsPage);
  const manualReviewPage = pageRows(settlementTruth.manualReview, filter.manualReviewPage);
  const correctionsPage = pageRows(settlementTruth.corrections, filter.correctionsPage);

  const recordSince = new Date(nowMs - CLOSE_RECORD_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const recordRows = settlementTruth.settlements.filter(
    (row) =>
      row.status === 'settled' &&
      row.result !== 'void' &&
      row.result !== 'cancelled' &&
      row.settledAt >= recordSince,
  );
  const comparedRows = [
    ...new Set([...recordRows, ...settlementsPage.rows, ...manualReviewPage.rows, ...correctionsPage.rows]),
  ];
  const comparedPicks = await readComparedPicks(client, comparedRows);
  const closeComparisons = Object.fromEntries(
    comparedRows.map((row) => [row.id, compareWithClose(row.payload, comparedPicks.get(row.pickId) ?? null)]),
  );
  const closeRecord = countCloseOutcomes(recordRows.map((row) => closeComparisons[row.id]!.outcome));

  const stuckPosted: StuckPostedPick[] = ((stuckResult.data ?? []) as Array<Record<string, unknown>>).map((row) => {
    const createdAt = typeof row['created_at'] === 'string' ? row['created_at'] : null;
    const postedAt = typeof row['posted_at'] === 'string' ? row['posted_at'] : null;
    return {
      id: String(row['id'] ?? ''),
      market: typeof row['market'] === 'string' ? row['market'] : null,
      selection: typeof row['selection'] === 'string' ? row['selection'] : null,
      sportDisplayName: typeof row['sport_display_name'] === 'string' ? row['sport_display_name'] : null,
      postedAt,
      createdAt,
      ageHours: postedAt && Number.isFinite(Date.parse(postedAt))
        ? Math.max(0, Math.floor((nowMs - Date.parse(postedAt)) / 3_600_000))
        : null,
    };
  });

  const deliveredAwaitingSettlement: DeliveredAwaitingSettlementRow[] = (
    (deliveredAwaitingResult.data ?? []) as Array<Record<string, unknown>>
  ).map((row) => {
    // Number(null) is 0 and 0 is finite, so a null column would render as a real
    // zero price or a real zero stake. Both are lies an operator could act on.
    const toNumber = (value: unknown): number | null => {
      if (value === null || value === undefined || value === '') return null;
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    };
    const odds = toNumber(row['odds']);
    const stake = toNumber(row['stake_units']);
    return {
      id: String(row['id'] ?? ''),
      capperId: typeof row['capper_id'] === 'string' ? row['capper_id'] : null,
      market: typeof row['market'] === 'string' ? row['market'] : null,
      selection: typeof row['selection'] === 'string' ? row['selection'] : null,
      odds,
      stakeUnits: stake,
      sportDisplayName:
        typeof row['sport_display_name'] === 'string' ? row['sport_display_name'] : null,
      postedAt: typeof row['posted_at'] === 'string' ? row['posted_at'] : null,
    };
  });

  const trackOnlyAwaitingSettlement: TrackOnlyAwaitingSettlementRow[] = (
    (trackOnlyAwaitingResult.data ?? []) as Array<Record<string, unknown>>
  ).map((row) => {
    const metadata = row['metadata'];
    const pickMetadata = metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
      ? metadata as Record<string, unknown>
      : {};
    const toNumber = (value: unknown): number | null => {
      if (value === null || value === undefined || value === '') return null;
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    };
    return {
      id: String(row['id'] ?? ''),
      capperId: typeof row['capper_id'] === 'string' ? row['capper_id'] : null,
      capperDisplayName: typeof row['capper_display_name'] === 'string' ? row['capper_display_name'] : null,
      eventName: typeof pickMetadata['eventName'] === 'string' ? pickMetadata['eventName'] : null,
      market: typeof row['market'] === 'string' ? row['market'] : null,
      selection: typeof row['selection'] === 'string' ? row['selection'] : null,
      line: toNumber(row['line']),
      odds: toNumber(row['odds']),
      stakeUnits: toNumber(row['stake_units']),
      sportDisplayName: typeof row['sport_display_name'] === 'string' ? row['sport_display_name'] : null,
      submittedAt: typeof row['created_at'] === 'string' ? row['created_at'] : null,
    };
  });

  const latestGameRow = ((gameLatestResult.data ?? []) as Array<Record<string, unknown>>)[0];

  return {
    counts: {
      settled24h,
      manualReviewOpen,
      corrections: correctionCount,
      stuckPosted: stuckPostedCount,
      deliveredAwaitingSettlement: readAuthoritativeCount(deliveredAwaitingCountResult, 'delivered awaiting settlement'),
      trackOnlyAwaitingSettlement: readAuthoritativeCount(trackOnlyAwaitingCountResult, 'track-only awaiting settlement'),
    },
    deliveredAwaitingSettlement,
    trackOnlyAwaitingSettlement,
    recentSettlements: settlementsPage.rows,
    closeComparisons,
    closeRecord,
    manualReview: manualReviewPage.rows,
    corrections: correctionsPage.rows,
    pagination: {
      settlements: settlementsPage.pagination,
      manualReview: manualReviewPage.pagination,
      corrections: correctionsPage.pagination,
    },
    stuckPosted,
    gameResults: {
      latestSourcedAt: !gameUnavailable && typeof latestGameRow?.['sourced_at'] === 'string' ? latestGameRow['sourced_at'] : null,
      count24h: gameResults24h,
      unavailable: gameUnavailable,
    },
  };
}
