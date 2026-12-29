import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../../../../packages/db/src/database.types.js';
import { getDataClient } from './client';
import { applyOperatorPickPopulation, governedOutboxTargets } from '../governed-population';
import { assertQuerySucceeded, readAuthoritativeCount } from '../query-result';
import { getOutboxSummary, OUTBOX_STATUSES, type OutboxStatus } from './outbox';
import { readCurrentManualReviewTruth } from './results-ops';

// One bounded projection per population keeps the Home request small. Only
// aggregate a complete result. For larger populations (or a lower PostgREST
// row cap) keep the exact server counts used by the full operational views.
const HOME_ROW_LIMIT = 100;

export async function getHomeMetrics() {
  const client = await getDataClient() as SupabaseClient<Database>;
  const observedAt = new Date().toISOString();
  const result = await applyOperatorPickPopulation(client.from('picks_current_state')
    .select('id,created_at,status,posted_at,settlement_recorded_at,settlement_status,decision:metadata->deliveryAuthorization->>decision', { count: 'exact' }))
    .limit(HOME_ROW_LIMIT).abortSignal(AbortSignal.timeout(8_000));
  const total = readAuthoritativeCount(result, 'operator picks');
  const rows = result.data;
  if (!rows || rows.length !== total || new Set(rows.map(row => row.id)).size !== total ||
      rows.some(row => row.settlement_status === 'manual_review')) {
    // Manual review requires resolving correction history, even for one pick.
    return getOperationsMetrics();
  }

  const today = Date.parse(observedAt.slice(0, 10) + 'T00:00:00Z');
  const dayAgo = Date.parse(observedAt) - 86_400_000;
  const posted = rows.filter(row => row.status === 'posted' && row.settlement_recorded_at === null);
  return {
    observedAt, total, manualReview: 0,
    submittedToday: rows.filter(row => row.created_at && Date.parse(row.created_at) >= today).length,
    awaitingSettlement: posted.filter(row => row.decision === 'authorized').length,
    agedPosted: posted.filter(row => row.posted_at && Date.parse(row.posted_at) <= dayAgo).length,
  };
}

export async function getHomeOutbox() {
  const client = await getDataClient() as SupabaseClient<Database>;
  const result = await applyOperatorPickPopulation(client.from('distribution_outbox')
    .select('id,status,created_at,pick:picks!inner(id)', { count: 'exact' }), 'pick')
    .in('target', governedOutboxTargets).in('status', OUTBOX_STATUSES)
    .order('created_at', { ascending: true }).limit(HOME_ROW_LIMIT).abortSignal(AbortSignal.timeout(8_000));
  const total = readAuthoritativeCount(result, 'operator outbox');
  const rows = result.data;
  if (!rows || rows.length !== total || new Set(rows.map(row => row.id)).size !== total) {
    return getOutboxSummary();
  }
  const counts: Record<OutboxStatus, number> = { pending: 0, processing: 0, sent: 0, failed: 0, dead_letter: 0 };
  let oldestUnsentCreatedAt: string | null = null;
  for (const row of rows) {
    const status = OUTBOX_STATUSES.find(value => value === row.status);
    if (!status) throw new Error('Unknown operator outbox status');
    counts[status]++;
    if (status === 'pending' || status === 'processing' || status === 'failed') {
      oldestUnsentCreatedAt ??= row.created_at;
    }
  }
  return { counts, oldestUnsentCreatedAt };
}

export async function getOperationsMetrics() {
  const client = await getDataClient() as SupabaseClient<Database>;
  const observedAt = new Date().toISOString();
  const today = `${observedAt.slice(0, 10)}T00:00:00.000Z`;
  const dayAgo = new Date(Date.parse(observedAt) - 86_400_000).toISOString();
  const signal = AbortSignal.timeout(8_000);
  const [total, submittedToday, manualReview, awaitingSettlement, agedPosted] = await Promise.all([
    applyOperatorPickPopulation(client.from('picks').select('id', { count: 'exact', head: true })).abortSignal(signal),
    applyOperatorPickPopulation(client.from('picks').select('id', { count: 'exact', head: true })).gte('created_at', today).abortSignal(signal),
    readCurrentManualReviewTruth(client),
    applyOperatorPickPopulation(client.from('picks_current_state').select('id', { count: 'exact', head: true }))
      .eq('status', 'posted').is('settlement_recorded_at', null).eq('metadata->deliveryAuthorization->>decision', 'authorized').abortSignal(signal),
    applyOperatorPickPopulation(client.from('picks_current_state').select('id', { count: 'exact', head: true }))
      .eq('status', 'posted').is('settlement_recorded_at', null).lte('posted_at', dayAgo).abortSignal(signal),
  ]);
  return {
    observedAt,
    total: readAuthoritativeCount(total, 'operator picks'),
    submittedToday: readAuthoritativeCount(submittedToday, 'operator submissions today'),
    manualReview: manualReview.length,
    awaitingSettlement: readAuthoritativeCount(awaitingSettlement, 'delivered awaiting settlement'),
    agedPosted: readAuthoritativeCount(agedPosted, 'posted over 24h without settlement'),
  };
}

export async function getOperationsActivity() {
  const client = await getDataClient() as SupabaseClient<Database>;
  const result = await applyOperatorPickPopulation(client.from('pick_lifecycle')
    .select('id,pick_id,from_state,to_state,writer_role,reason,created_at,pick:picks!inner(id,selection)'), 'pick')
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(10).abortSignal(AbortSignal.timeout(8_000));
  assertQuerySucceeded(result, 'recent operator lifecycle activity');
  return result.data ?? [];
}

export async function getOperationsWorkerHeartbeat(): Promise<string | null> {
  const client = await getDataClient() as SupabaseClient<Database>;
  const result = await client.from('system_runs')
    .select('started_at,finished_at')
    .eq('run_type', 'worker.heartbeat')
    .order('started_at', { ascending: false })
    .limit(1)
    .abortSignal(AbortSignal.timeout(8_000));
  assertQuerySucceeded(result, 'latest worker heartbeat');
  const heartbeat = result.data?.[0];
  return heartbeat?.finished_at ?? heartbeat?.started_at ?? null;
}
