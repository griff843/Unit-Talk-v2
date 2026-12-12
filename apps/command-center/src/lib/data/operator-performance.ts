import { SCORE_BANDS, computeStats, pickProfitUnits, type Stats } from './analytics';
import { getPerformanceCohort, type PerformancePick } from './performance-cohort';

type Row = Record<string, unknown>;
export interface OperatorPerformanceStats extends Stats {
  voids: number;
  cancelled: number;
  unsettled: number;
  unitsReturned: number | null;
  refundUnits: number | null;
  unpricedRefunds: number;
  rateSample: number;
  flatBetRoiPct: number | null;
  flatBetSample: number;
  corrections: number;
  submissions: number;
  firstSubmittedAt: string | null;
  lastSubmittedAt: string | null;
}
export interface OperatorPerformanceGroup {
  id: string;
  name: string;
  stats: OperatorPerformanceStats;
  modes: Array<{ mode: string; count: number }>;
}
/**
 * Segment analysis (contract §14.1, §15.1). Each list is a complete partition of
 * the rows `aggregate` summarizes: a pick with no recorded value lands in an
 * explicit bucket, never outside the partition.
 */
export interface OperatorPerformanceSegments {
  sport: OperatorPerformanceGroup[];
  market: OperatorPerformanceGroup[];
  scoreBand: OperatorPerformanceGroup[];
}
export interface OperatorPerformance {
  observedAt: string;
  windowDays: number | null;
  aggregate: OperatorPerformanceStats;
  cappers: OperatorPerformanceGroup[];
  modes: OperatorPerformanceGroup[];
  segments: OperatorPerformanceSegments;
}

export const SPORT_NOT_RECORDED = 'Sport not recorded';
export const MARKET_NOT_RECORDED = 'Market not recorded';
export const NO_PROMOTION_SCORE = 'No promotion score';
export const SCORE_OUT_OF_RANGE = 'Score outside 0–100';

/**
 * Score band for a promotion score. Bands are half-open `[min, max)` except the
 * top band, which includes its upper bound so a score of exactly 100 is banded.
 * A recorded score outside every band is reported as out of range, never as missing.
 */
export function scoreBandFor(score: unknown): string {
  if (typeof score !== 'number' || !Number.isFinite(score)) return NO_PROMOTION_SCORE;
  const top = SCORE_BANDS[SCORE_BANDS.length - 1]!;
  for (const band of SCORE_BANDS) {
    if (score >= band.min && (score < band.max || (band === top && score <= band.max))) return band.range;
  }
  return SCORE_OUT_OF_RANGE;
}

function recordedText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * A partition must reproduce the aggregate it splits. If it does not, the read
 * refuses rather than showing segment figures that disagree with the record.
 */
export function assertPartitionReconciles(
  label: string,
  aggregate: OperatorPerformanceStats,
  groups: OperatorPerformanceGroup[],
): void {
  for (const key of ['total', 'wins', 'losses', 'pushes', 'voids', 'cancelled', 'unsettled', 'corrections'] as const) {
    if (groups.reduce((sum, group) => sum + group.stats[key], 0) !== aggregate[key]) {
      throw new Error(`Performance ${label} partitions do not reconcile`);
    }
  }
  for (const key of ['unitsStaked', 'unitsNet', 'unitsReturned'] as const) {
    const sum = groups.reduce((total, group) => total + (group.stats[key] ?? 0), 0);
    if (Math.abs(sum - (aggregate[key] ?? 0)) > Math.max(0.0001, groups.length * 0.0001)) {
      throw new Error(`Performance ${label} units do not reconcile`);
    }
  }
}

/** Groups rows by a key, ordered by `order` when given, otherwise alphabetically. */
export function partitionPerformance(
  rows: Row[],
  keyOf: (row: Row) => string,
  nameOf: (id: string, group: Row[]) => string = (id) => id,
  order?: readonly string[],
): OperatorPerformanceGroup[] {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const id = keyOf(row);
    const group = groups.get(id) ?? [];
    group.push(row);
    groups.set(id, group);
  }
  const rank = (id: string) => {
    const index = order?.indexOf(id) ?? -1;
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return [...groups].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b)).map(([id, group]) => ({
    id, name: nameOf(id, group), stats: summarizeOperatorPerformance(group), modes: modeCounts(group),
  }));
}

export function summarizeOperatorPerformance(rows: Row[]): OperatorPerformanceStats {
  const stats = computeStats(rows);
  const decided = rows.filter((row) => ['win', 'loss', 'push'].includes(String(row.result)));
  const refunds = rows.filter((row) => row.result === 'void' || row.result === 'cancelled');
  const knownRefunds = refunds.filter((row) => typeof row.stake_units === 'number' && Number.isFinite(row.stake_units) && row.stake_units > 0);
  const flatRows = decided.filter((row) => pickProfitUnits(row.result as 'win' | 'loss' | 'push', row.odds, 1) !== null);
  const flatStats = computeStats(flatRows.map((row) => ({ ...row, stake_units: 1 })));
  const dates = rows.map((row) => row.created_at).filter((value): value is string => typeof value === 'string').sort();
  return {
    ...stats,
    voids: rows.filter((row) => row.result === 'void').length,
    cancelled: rows.filter((row) => row.result === 'cancelled').length,
    unsettled: rows.filter((row) => row.result === null).length,
    unitsReturned: stats.unitsStaked === null || stats.unitsNet === null ? null : Math.round((stats.unitsStaked + stats.unitsNet) * 10_000) / 10_000,
    refundUnits: knownRefunds.length > 0 ? knownRefunds.reduce((sum, row) => sum + Number(row.stake_units), 0) : refunds.length === 0 ? 0 : null,
    unpricedRefunds: refunds.length - knownRefunds.length,
    rateSample: stats.wins + stats.losses,
    flatBetRoiPct: flatStats.roiPct,
    flatBetSample: flatStats.settled,
    corrections: rows.reduce((sum, row) => sum + Number(row.corrections ?? 0), 0),
    submissions: rows.filter((row) => row.submittedInWindow === true).length,
    firstSubmittedAt: dates[0] ?? null,
    lastSubmittedAt: dates.at(-1) ?? null,
  };
}

function metadata(pick: PerformancePick): Row {
  return pick.metadata !== null && typeof pick.metadata === 'object' && !Array.isArray(pick.metadata) ? pick.metadata : {};
}
function modeCounts(rows: Row[]) {
  const modes = new Map<string, number>();
  for (const row of rows) modes.set(String(row.mode), (modes.get(String(row.mode)) ?? 0) + 1);
  return [...modes].map(([mode, count]) => ({ mode, count }));
}

export async function getOperatorPerformance(windowDays: number | null): Promise<OperatorPerformance> {
  const cohort = await getPerformanceCohort();
  const cutoff = windowDays === null ? null : new Date(Date.parse(cohort.observedAt) - windowDays * 86_400_000).toISOString();
  const settlementByPick = new Map(cohort.settlements.map((record) => [record.pick_id, record]));
  const rows: Row[] = cohort.picks.flatMap((pick) => {
    const record = settlementByPick.get(pick.id ?? '');
    const result = record?.status === 'settled' ? record.result : null;
    if (result !== null && !['win', 'loss', 'push', 'void', 'cancelled'].includes(result)) {
      throw new Error('Performance settlement result is unsupported');
    }
    const recordedAt = result === null ? pick.created_at : record?.settled_at;
    if (cutoff !== null && (!recordedAt || recordedAt < cutoff)) return [];
    return [{
      ...pick, result, payload: record?.payload ?? {},
      mode: typeof metadata(pick).distributionMode === 'string' ? metadata(pick).distributionMode : 'not-recorded',
      corrections: cohort.correctionCounts.get(pick.id ?? '') ?? 0,
      submittedInWindow: cutoff === null || (pick.created_at !== null && pick.created_at >= cutoff),
    }];
  });
  const byKey = (key: 'capper_id' | 'mode') => (row: Row) =>
    typeof row[key] === 'string' && row[key] ? String(row[key]) : 'unassigned';
  const aggregate = summarizeOperatorPerformance(rows);
  const cappers = partitionPerformance(rows, byKey('capper_id'), (id, group) =>
    id === 'unassigned' ? 'No capper assigned' : String(group[0]?.capper_display_name ?? id));
  assertPartitionReconciles('capper', aggregate, cappers);
  const segments: OperatorPerformanceSegments = {
    sport: partitionPerformance(rows, (row) => recordedText(row.sport_display_name) ?? SPORT_NOT_RECORDED),
    market: partitionPerformance(rows, (row) => recordedText(row.market) ?? MARKET_NOT_RECORDED),
    scoreBand: partitionPerformance(rows, (row) => scoreBandFor(row.promotion_score), undefined,
      [...SCORE_BANDS.map((band) => band.range), SCORE_OUT_OF_RANGE, NO_PROMOTION_SCORE]),
  };
  assertPartitionReconciles('sport', aggregate, segments.sport);
  assertPartitionReconciles('market', aggregate, segments.market);
  assertPartitionReconciles('score band', aggregate, segments.scoreBand);
  return { observedAt: cohort.observedAt, windowDays, aggregate, cappers, modes: partitionPerformance(rows, byKey('mode')), segments };
}
