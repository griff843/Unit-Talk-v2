import type { SettlementRecord } from '@unit-talk/db';

type SettlementLink = Pick<
  SettlementRecord,
  'id' | 'corrects_id' | 'status' | 'result'
>;

/**
 * Whether a settled row replaced a different earlier result, and which one.
 *
 * `corrects_id` alone doesn't say so. The first result entered after a manual
 * review points at that review, which is not a result. A row that only fixes a
 * note keeps the result it had. Both are passed over. A link that cannot be
 * followed still counts as a correction, with the old result unknown.
 */
export function readReplacedResult(
  settlement: SettlementLink,
  history: readonly SettlementLink[],
): { corrected: boolean; previousResult: string | null } {
  if (settlement.status !== 'settled') {
    return { corrected: false, previousResult: null };
  }
  const seen = new Set([settlement.id]);
  let link = settlement.corrects_id;
  while (link) {
    const row = history.find((candidate) => candidate.id === link);
    if (!row || seen.has(row.id)) return { corrected: true, previousResult: null };
    if (row.status === 'settled' && shown(row.result) !== shown(settlement.result)) {
      return { corrected: true, previousResult: row.result };
    }
    seen.add(row.id);
    link = row.corrects_id;
  }
  return { corrected: false, previousResult: null };
}

/** A cancelled bet is shown as a void, so one replacing the other changes nothing. */
function shown(result: string | null) {
  return result === 'cancelled' ? 'void' : result;
}
