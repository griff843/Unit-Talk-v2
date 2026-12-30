/**
 * The grading staleness monitor's verdict, with no I/O (WORK-2026120603).
 *
 * Split out of `grading-alert-check.ts` so the rule can be tested without a
 * database. The rule is unchanged under the default `active` posture:
 *   1. No grading.run in the window      -> CRITICAL (the grader is not running)
 *   2. Any run that graded zero picks    -> WARN, and the run fails
 *
 * Under a declared `parked` provider-ingestion posture, a zero-graded run is
 * explained by parking only when it is a completed, legitimate stale-input run.
 * The run must say so itself, on every one of these points:
 *   - it finished: `finished_at` is set and `status` is terminal (`succeeded` or
 *     `failed`), never `running` or `cancelled`;
 *   - the grader classified it `outcome_class: 'degraded_stale_input'`;
 *   - it recorded no errors;
 *   - its grading input (game results) was `stale` or `missing`.
 * Such runs make the verdict PARKED, a passing but annotated outcome.
 *
 * `status: 'failed'` alone does not disqualify a run: grading-service completes
 * every `degraded_stale_input` run with `status: 'failed'` by design. What
 * disqualifies it is any other signal. Examples:
 *   - The grader's own start row (`outcome_class: 'failed'`, no `finished_at`,
 *     zero counts, `input_freshness: missing`) is written fail-closed before any
 *     work. It is NOT a parked run, whether it is still running or the process
 *     died.
 *   - An explicit `outcome_class: 'failed'` is not a parked run.
 *   - A run that recorded errors is not a parked run.
 *   - A run whose freshness contradicts its outcome is not a parked run.
 * Every such zero-graded run still fails the check. Case 1 is never relabelled.
 *
 * WORK-2026122921: when the caller also knows which picks are overdue, `active` posture
 * asks the better question. Most runs grade nothing because no game has just ended, so
 * rule 2 failed every day and said nothing. With that list, it warns when
 *   - a pick is overdue (named, with the reason);
 *   - the last run is over STALLED_AFTER_MINUTES old;
 *   - a zero-graded run did not finish cleanly.
 * Without the list, rule 2 stands as it was. `parked` posture is unchanged either way.
 */
import { describeOverduePicks, summarizeOverduePicks, type OverduePicks } from './open-picks-overdue.js';
import type { ProviderIngestionPosture } from './provider-ingestion-posture.js';

/** The grader runs every few minutes. */
export const STALLED_AFTER_MINUTES = 60;
/** A run takes seconds; an unfinished one is only still working if it just started. */
const STILL_WORKING_MINUTES = 10;

export interface GradingRunDetails {
  picksGraded?: number;
  failed?: number;
  error_count?: number;
  errors?: unknown[];
  outcome_class?: string;
  input_freshness?: { status?: string; [key: string]: unknown } | null;
  [key: string]: unknown;
}

export interface GradingRunRow {
  id: string;
  run_type: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  details: GradingRunDetails | null;
}

export type GradingVerdictLevel = 'OK' | 'WARN' | 'CRITICAL' | 'PARKED';

export interface GradingVerdict {
  level: GradingVerdictLevel;
  /** For the ops channel. It can name picks, so it must never be printed. */
  message: string;
  /** What to print instead, when `message` names picks. Workflow logs are public. */
  logMessage?: string;
  /** 0 passes the workflow step; 1 fails it. PARKED passes but is annotated. */
  exitCode: 0 | 1;
  /** Whether the ops alert webhook should be notified. PARKED never pages. */
  notify: boolean;
}

function errorCount(details: GradingRunDetails): number {
  const counts = [details.error_count, details.failed].filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value),
  );
  const listed = Array.isArray(details.errors) ? details.errors.length : 0;
  return Math.max(listed, ...counts, 0);
}

/** Terminal statuses a completed grading run can carry (see grading-service completeRun). */
const COMPLETED_STATUSES: ReadonlySet<string> = new Set(['succeeded', 'failed']);

/**
 * A zero-graded run that parked ingestion fully explains: a completed,
 * error-free run that the grader itself classified as degraded by stale or
 * missing input. Everything else fails closed.
 */
export function isExplainedByParkedIngestion(run: GradingRunRow): boolean {
  const details = run.details;
  if (!details) return false;
  // Unfinished: the grader's fail-closed start row, or a run whose process died.
  if (run.finished_at === null || run.finished_at === undefined || run.finished_at === '') return false;
  if (!COMPLETED_STATUSES.has(run.status)) return false;
  // The grader's own classification must say stale input. An explicit 'failed'
  // (or a missing or other class) is never relabelled.
  if (details.outcome_class !== 'degraded_stale_input') return false;
  if (errorCount(details) > 0) return false;
  // Freshness must agree with the outcome: 'fresh' (or absent) contradicts it.
  const inputStatus = details.input_freshness?.status;
  return inputStatus === 'stale' || inputStatus === 'missing';
}

export function evaluateGradingRuns(
  runs: readonly GradingRunRow[],
  windowHours: number,
  posture: ProviderIngestionPosture,
  now: Date = new Date(),
  overdue?: OverduePicks,
): GradingVerdict {
  if (runs.length === 0) {
    return {
      level: 'CRITICAL',
      message: `No grading.run in the last ${windowHours}h. Grading cron may be stalled or not configured.`,
      exitCode: 1,
      notify: true,
    };
  }

  const mostRecent = runs[0]!;
  const ageMin = Math.round((now.getTime() - new Date(mostRecent.started_at).getTime()) / 60_000);
  if (posture === 'active' && overdue) {
    return evaluateWithOpenPicks(runs, windowHours, now, ageMin, overdue);
  }

  const zeroGraded = runs.filter(
    (run) => typeof run.details?.picksGraded === 'number' && run.details.picksGraded === 0,
  );

  if (zeroGraded.length === 0) {
    return {
      level: 'OK',
      message:
        `${runs.length} grading.run(s) in last ${windowHours}h. ` +
        `Most recent was ${ageMin}m ago (status: ${mostRecent.status}, ` +
        `picksGraded: ${mostRecent.details?.picksGraded ?? 'unknown'}).`,
      exitCode: 0,
      notify: false,
    };
  }

  const unexplained =
    posture === 'parked' ? zeroGraded.filter((run) => !isExplainedByParkedIngestion(run)) : zeroGraded;

  if (unexplained.length === 0) {
    return {
      level: 'PARKED',
      message:
        `PARKED: ${zeroGraded.length} of ${runs.length} grading.run(s) in the last ${windowHours}h graded 0 picks, ` +
        'each a completed run classified degraded_stale_input with no errors and stale or missing game-result input. ' +
        'Provider ingestion is declared parked, ' +
        'so there is nothing to grade; this is expected, not a fault.',
      exitCode: 0,
      notify: false,
    };
  }

  const parkedNote =
    posture === 'parked'
      ? ` ${zeroGraded.length - unexplained.length} are explained by parked ingestion; ` +
        `${unexplained.length} are not (unfinished, failed, recorded errors, or contradictory freshness).`
      : '';
  return {
    level: 'WARN',
    message:
      `${zeroGraded.length} of ${runs.length} grading.run(s) in the last ${windowHours}h ` +
      `completed with 0 picks graded. Last run was ${ageMin}m ago (status: ${mostRecent.status}).` +
      `${parkedNote} Possible cause: no settled game results, no eligible picks, or upstream blockage.`,
    exitCode: 1,
    notify: true,
  };
}

function finishedCleanly(run: GradingRunRow, now: Date): boolean {
  if (!run.finished_at) {
    const minutes = (now.getTime() - new Date(run.started_at).getTime()) / 60_000;
    return run.status === 'running' && minutes <= STILL_WORKING_MINUTES;
  }
  return (
    COMPLETED_STATUSES.has(run.status) &&
    run.details !== null &&
    typeof run.details.outcome_class === 'string' &&
    run.details.outcome_class !== 'failed' &&
    errorCount(run.details) === 0
  );
}

function evaluateWithOpenPicks(
  runs: readonly GradingRunRow[],
  windowHours: number,
  now: Date,
  ageMin: number,
  overdue: OverduePicks,
): GradingVerdict {
  const unclean = runs.filter((run) => !finishedCleanly(run, now));
  const problems: string[] = [];
  if (ageMin > STALLED_AFTER_MINUTES) {
    problems.push(`Grading may have stopped: the last run was ${ageMin}m ago.`);
  }
  if (unclean.length > 0) {
    problems.push(
      `${unclean.length} of ${runs.length} grading run(s) in the last ${windowHours}h failed, recorded errors or never finished.`,
    );
  }
  const raised = problems.length > 0 || overdue.recent.length > 0;
  const lines = raised
    ? problems
    : [`${runs.length} grading run(s) in the last ${windowHours}h, the last ${ageMin}m ago. No pick is newly overdue.`];
  const withPicks = (picks: string) => [...lines, picks].filter(Boolean).join('\n');
  return {
    level: raised ? 'WARN' : 'OK',
    message: withPicks(describeOverduePicks(overdue)),
    logMessage: withPicks(summarizeOverduePicks(overdue)),
    exitCode: raised ? 1 : 0,
    notify: raised,
  };
}
