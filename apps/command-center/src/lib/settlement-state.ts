import { resolveEffectiveSettlement, type SettlementInput } from '@unit-talk/domain';
import type { PickIdentityRead } from './data/pick-identity.js';
import { isMemberVisibleDeliveryAudience } from '@unit-talk/contracts';
import type { PickDetailViewResponse, SettlementRow } from './data/queues.js';
import { getAllowedActions } from './pick-actions.js';

type HistoryRow = Pick<SettlementRow, 'id' | 'status' | 'result' | 'correctsId' | 'confidence' | 'settledAt'>;
type Target = Pick<PickIdentityRead, 'id' | 'status' | 'settlement'>;

// null means the operator must reload. The identity reader checks the exact
// history count; compare its current result with the independent detail read.
export function isPickAlreadySettled(
  pick: { id: string; status: string },
  history: HistoryRow[],
  target: Target | null,
): boolean | null {
  if (!target || target.id !== pick.id || target.status !== pick.status) return null;
  const actions = getAllowedActions(pick.status);
  if (!actions.length) return null;
  const current = target.settlement;
  if (!history.length) return !current && actions.includes('settle') ? false : null;
  if (!current) return null;

  const records: SettlementInput[] = [];
  for (const row of history) {
    if (row.status !== 'settled' && row.status !== 'manual_review') return null;
    if (row.status === 'manual_review' ? row.result !== null : !row.result) return null;
    records.push({
      id: row.id, pick_id: pick.id, status: row.status, result: row.result,
      corrects_id: row.correctsId, confidence: row.confidence ?? '', settled_at: row.settledAt ?? '',
    });
  }
  const resolved = resolveEffectiveSettlement(records);
  if ((history.length === 1 && history[0]?.correctsId) || !resolved.ok || resolved.settlement.correction_depth !== records.length - 1) return null;
  const effective = resolved.settlement;
  const tip = history.find(row => row.id === effective.effective_record_id);
  if (!tip || tip.correctsId !== current.correctsId || effective.status !== current.status) return null;
  if (effective.status === 'manual_review') {
    return pick.status === 'posted' && history.length === 1 && !tip.correctsId ? false : null;
  }
  // Track Only can have a final result without advancing its lifecycle.
  if (pick.status === 'posted' || current.result !== effective.result || current.result === 'unknown') return null;
  return true;
}

export function settlementFormContext({ pick, outboxRows }: PickDetailViewResponse) {
  return {
    memberVisible: isMemberVisibleDeliveryAudience(pick.metadata, outboxRows.map(row => row.payload)),
    eventName: pick.matchup,
    market: pick.market,
    selection: pick.selection,
    line: pick.line,
    odds: pick.odds,
  };
}
