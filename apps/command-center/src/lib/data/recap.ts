import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../../../../packages/db/src/database.types.js';
import { getDataClient } from './client';
import { readAllQueryPages } from '../query-result';
import { summarizeRecapEvidence, summarizeSavedNotice } from '../recap-status';

type Run = Database['public']['Tables']['system_runs']['Row'];
export async function getSettlementRecapStatus(pickId: string, settlementRecordId: string, verifiedNoDelivery: boolean) {
  const client = await getDataClient() as SupabaseClient<Database>;
  const signal = AbortSignal.timeout(8_000);
  // A saved notice decides: its run record says only that the direct request stood aside.
  const { data: fact, error } = await client.from('pick_notice_facts')
    .select('kind, pick_notices(id, status, channel_id, message_id, error, changed_at)')
    .eq('fact_key', `settlement:${settlementRecordId}`).eq('pick_id', pickId)
    .abortSignal(signal).maybeSingle();
  // PGRST205: the tables are not in this database yet, so no result can have been saved.
  if (error && error.code !== 'PGRST205') throw new Error(`Saved result message could not be read: ${error.message}`);
  if (fact) return summarizeSavedNotice({ factKind: fact.kind, notices: fact.pick_notices });
  const runs = await readAllQueryPages<Run>('per-pick recap evidence', (from, to) => client.from('system_runs')
    .select('*', { count: 'exact' }).eq('run_type', 'recap.post')
    .eq('details->>recapKind', 'settlement-pick').eq('details->>pickId', pickId)
    .eq('details->>settlementRecordId', settlementRecordId)
    .order('started_at', { ascending: false }).order('id', { ascending: false })
    .range(from, to).abortSignal(signal));
  return summarizeRecapEvidence(runs.map((run) => ({ ...run,
    details: run.details && typeof run.details === 'object' && !Array.isArray(run.details) ? run.details : {},
  })), verifiedNoDelivery);
}

/** Whether settlements save their result message for the worker to send (WORK-2026122995). */
export async function readSavesResultMessages(): Promise<boolean> {
  const client = await getDataClient() as SupabaseClient<Database>;
  const { data, error } = await client.from('pick_notice_settings').select('owns_results')
    .abortSignal(AbortSignal.timeout(8_000)).maybeSingle();
  if (error && error.code !== 'PGRST205') throw new Error(`Result message setting could not be read: ${error.message}`);
  return data?.owns_results ?? false;
}
