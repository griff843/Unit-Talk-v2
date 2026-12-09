/**
 * The grading staleness monitor's verdict, with no I/O (WORK-2026120603).
 *
 * Split out of `grading-alert-check.ts` so the rule can be tested without a
 * database. The rule is unchanged under the default `active` posture:
 *   1. No grading.run in the window      -> CRITICAL (the grader is not running)
 *   2. Any run that graded zero picks    -> WARN, and the run fails
 *
 * Under a declared `parked` provider-ingestion posture, a zero-graded run is
 * explained by parking only when the run itself says so: it recorded no
 * errors, and its grading input (game results) was stale or missing. Such
 * runs make the verdict PARKED, a passing but annotated outcome. Any zero-graded
 * run that recorded an error, or whose input was fresh, is not explained by
 * parking and still fails the run. Case 1 is never relabelled.
 */
import type { ProviderIngestionPosture } from './provider-ingestion-posture.js';

export interface GradingRunDetails {
  picksGraded?: number;
  failed?: number;
  error_count?: number;
  errors?: unknown[];
  outcome_class?: string;
  input_freshness?: { status?: string } | null;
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
  message: string;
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

/** A zero-graded run that parked ingestion fully explains. */
export function isExplainedByParkedIngestion(run: GradingRunRow): boolean {
  const details = run.details;
  if (!details) return false;
  if (errorCount(details) > 0) return false;
  const inputStatus = details.input_freshness?.status;
  return (
    inputStatus === 'stale' ||
    inputStatus === 'missing' ||
    details.outcome_class === 'degraded_stale_input'
  );
}

export function evaluateGradingRuns(
  runs: readonly GradingRunRow[],
  windowHours: number,
  posture: ProviderIngestionPosture,
  now: Date = new Date(),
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
        'each with no errors and stale or missing game-result input. Provider ingestion is declared parked, ' +
        'so there is nothing to grade; this is expected, not a fault.',
      exitCode: 0,
      notify: false,
    };
  }

  const parkedNote =
    posture === 'parked'
      ? ` ${zeroGraded.length - unexplained.length} are explained by parked ingestion; ` +
        `${unexplained.length} are not (recorded errors or fresh input).`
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
