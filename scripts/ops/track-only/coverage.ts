/**
 * Track Only cohort coverage — the mission's own success measures, read off the
 * report rows rather than counted by hand: quantity, diversity (cappers, sports,
 * markets), truthful completion (lifecycle buckets), what blocks the open picks,
 * where results came from, and whether any Track Only pick touched delivery.
 *
 * Pure: computed from the same `picks` array the report prints, never from a
 * second read, so the coverage block cannot disagree with the rows beside it.
 * Every tally is a partition of the cohort; if one does not sum to the cohort
 * size the function throws instead of printing figures that do not reconcile.
 */
import type { TrackOnlyPickReport } from '../track-only-report.ts';
import { UNATTRIBUTED_CAPPER } from './stats.ts';

export const SPORT_NOT_RECORDED = '(sport not recorded)';
export const MARKET_NOT_RECORDED = '(market not recorded)';
export const NO_FAILING_PRECONDITION = '(no failing precondition)';

export type CoveragePick = Pick<
  TrackOnlyPickReport,
  'capperId' | 'sport' | 'market' | 'firstBlocker' | 'resultProvenance' | 'settlement' | 'deliveryClean'
>;

export interface CoverageTally {
  /** Number of distinct keys. */
  distinct: number;
  /** Count per key, ordered by count descending, then key. */
  counts: Array<{ key: string; count: number }>;
}

export type LifecycleBucket = 'settled' | 'manualReview' | 'unresolvable' | 'open';

export interface TrackOnlyCoverage {
  picks: number;
  cappers: CoverageTally;
  sports: CoverageTally;
  markets: CoverageTally;
  /**
   * `settled`, `manualReview`, `unresolvable` and `open` partition the cohort.
   * `corrected` is the subset of `settled` whose effective row is a correction.
   */
  lifecycle: Record<LifecycleBucket, number> & { corrected: number };
  /** `ratePct` is null for an empty cohort: nothing measured is not 0%. */
  completion: { completed: number; of: number; ratePct: number | null };
  /** First failing precondition per open pick. */
  openBlockers: CoverageTally;
  resultProvenance: CoverageTally;
  /** Track Only picks with any delivery-bearing row. Must be 0; reported, not asserted. */
  deliveryViolations: number;
}

export function tally(keys: readonly string[]): CoverageTally {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return {
    distinct: counts.size,
    counts: [...counts]
      .map(([key, count]) => ({ key, count }))
      // Code-point order, not localeCompare: the same cohort sorts the same on every machine.
      .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
  };
}

function recorded(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Lifecycle bucket of one pick, from its resolved settlement:
 * no settlement row → open; rows that cannot be resolved to one effective record →
 * unresolvable; an effective record with no result (manual review) → manualReview;
 * an effective record with a result → settled.
 */
export function lifecycleBucket(settlement: CoveragePick['settlement']): LifecycleBucket {
  if (settlement.rows === 0) return 'open';
  if (settlement.unresolvableReason !== null) return 'unresolvable';
  if (settlement.result === null) return 'manualReview';
  return 'settled';
}

function assertPartition(label: string, tallied: number, picks: number): void {
  if (tallied !== picks) {
    throw new Error(`Track Only coverage ${label} does not reconcile: ${tallied} of ${picks} picks`);
  }
}

function sumCounts(t: CoverageTally): number {
  return t.counts.reduce((sum, entry) => sum + entry.count, 0);
}

export function computeTrackOnlyCoverage(picks: readonly CoveragePick[]): TrackOnlyCoverage {
  const size = picks.length;
  const buckets = picks.map((pick) => lifecycleBucket(pick.settlement));
  const lifecycle = {
    settled: buckets.filter((bucket) => bucket === 'settled').length,
    manualReview: buckets.filter((bucket) => bucket === 'manualReview').length,
    unresolvable: buckets.filter((bucket) => bucket === 'unresolvable').length,
    open: buckets.filter((bucket) => bucket === 'open').length,
    corrected: picks.filter((pick, index) =>
      buckets[index] === 'settled' && (pick.settlement.correctionDepth ?? 0) > 0).length,
  };
  const coverage: TrackOnlyCoverage = {
    picks: size,
    // Keyed exactly as `partitionByCapper` (stats.ts) keys `statsByCapper`, so the two
    // capper views in one report always name the same buckets.
    cappers: tally(picks.map((pick) => pick.capperId ?? UNATTRIBUTED_CAPPER)),
    sports: tally(picks.map((pick) => recorded(pick.sport) ?? SPORT_NOT_RECORDED)),
    markets: tally(picks.map((pick) => recorded(pick.market) ?? MARKET_NOT_RECORDED)),
    lifecycle,
    completion: {
      completed: lifecycle.settled,
      of: size,
      ratePct: size === 0 ? null : Math.round((lifecycle.settled / size) * 1000) / 10,
    },
    openBlockers: tally(picks
      .filter((_, index) => buckets[index] === 'open')
      .map((pick) => pick.firstBlocker ?? NO_FAILING_PRECONDITION)),
    resultProvenance: tally(picks.map((pick) => pick.resultProvenance.class)),
    deliveryViolations: picks.filter((pick) => !pick.deliveryClean).length,
  };

  assertCoverageReconciles(coverage);
  return coverage;
}

/**
 * Every tally is a partition of the cohort. The buckets above are exhaustive by
 * construction, so this guards against a future edit that breaks that, rather
 * than against input: a coverage block that does not sum to its cohort throws.
 */
export function assertCoverageReconciles(coverage: TrackOnlyCoverage): void {
  const size = coverage.picks;
  const { lifecycle } = coverage;
  assertPartition('cappers', sumCounts(coverage.cappers), size);
  assertPartition('sports', sumCounts(coverage.sports), size);
  assertPartition('markets', sumCounts(coverage.markets), size);
  assertPartition('result provenance', sumCounts(coverage.resultProvenance), size);
  assertPartition('lifecycle', lifecycle.settled + lifecycle.manualReview + lifecycle.unresolvable + lifecycle.open, size);
  assertPartition('open blockers', sumCounts(coverage.openBlockers), lifecycle.open);
  if (lifecycle.corrected > lifecycle.settled) {
    throw new Error('Track Only coverage corrected count exceeds settled count');
  }
  if (coverage.completion.completed !== lifecycle.settled || coverage.completion.of !== size) {
    throw new Error('Track Only coverage completion does not reconcile');
  }
}
