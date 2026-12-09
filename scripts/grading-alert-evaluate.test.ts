import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  evaluateGradingRuns,
  isExplainedByParkedIngestion,
  type GradingRunRow,
} from './grading-alert-evaluate.js';

const NOW = new Date('2026-12-06T14:00:00.000Z');

// The 2026-12-06 production shapes (read-only reading of system_runs).
function staleInputRun(id: string, startedAt = '2026-12-06T13:25:19.000Z'): GradingRunRow {
  return {
    id,
    run_type: 'grading.run',
    status: 'failed',
    started_at: startedAt,
    finished_at: startedAt,
    details: {
      picksGraded: 0,
      failed: 0,
      error_count: 0,
      outcome_class: 'degraded_stale_input',
      input_freshness: { status: 'stale' },
    },
  };
}

function fetchFailedRun(id: string): GradingRunRow {
  return {
    ...staleInputRun(id, '2026-12-06T13:42:28.000Z'),
    details: {
      picksGraded: 0,
      failed: 1,
      error_count: 1,
      errors: [{ pickId: 'p', reason: 'Failed to load event by id: TypeError: fetch failed' }],
      outcome_class: 'failed',
      input_freshness: { status: 'stale' },
    },
  };
}

test('no grading run is CRITICAL under every posture', () => {
  for (const posture of ['active', 'parked'] as const) {
    const verdict = evaluateGradingRuns([], 24, posture, NOW);
    assert.equal(verdict.level, 'CRITICAL');
    assert.equal(verdict.exitCode, 1);
    assert.equal(verdict.notify, true);
  }
});

test('active posture: zero-graded runs still WARN and fail, as before', () => {
  const verdict = evaluateGradingRuns([staleInputRun('a'), staleInputRun('b')], 24, 'active', NOW);
  assert.equal(verdict.level, 'WARN');
  assert.equal(verdict.exitCode, 1);
  assert.match(verdict.message, /2 of 2 grading\.run\(s\) in the last 24h completed with 0 picks graded/);
});

test('parked posture: zero-graded runs with stale input and no errors are PARKED, not OK', () => {
  const verdict = evaluateGradingRuns([staleInputRun('a'), staleInputRun('b')], 24, 'parked', NOW);
  assert.equal(verdict.level, 'PARKED');
  assert.equal(verdict.exitCode, 0);
  assert.equal(verdict.notify, false);
  assert.match(verdict.message, /^PARKED: /);
});

test('parked posture never hides a run that recorded errors', () => {
  const verdict = evaluateGradingRuns([fetchFailedRun('x'), staleInputRun('a')], 24, 'parked', NOW);
  assert.equal(verdict.level, 'WARN');
  assert.equal(verdict.exitCode, 1);
  assert.match(verdict.message, /1 are explained by parked ingestion; 1 are not/);
});

test('parked posture never hides a zero-graded run whose input was fresh', () => {
  const fresh: GradingRunRow = {
    ...staleInputRun('f'),
    details: { picksGraded: 0, error_count: 0, outcome_class: 'no_eligible_picks', input_freshness: { status: 'fresh' } },
  };
  assert.equal(isExplainedByParkedIngestion(fresh), false);
  assert.equal(evaluateGradingRuns([fresh], 24, 'parked', NOW).level, 'WARN');
});

test('a run with no details is never explained by parking', () => {
  assert.equal(isExplainedByParkedIngestion({ ...staleInputRun('n'), details: null }), false);
});

test('runs that graded picks are OK', () => {
  const graded: GradingRunRow = { ...staleInputRun('g'), status: 'succeeded', details: { picksGraded: 3 } };
  assert.equal(evaluateGradingRuns([graded], 24, 'parked', NOW).level, 'OK');
});

test('the grading workflow reads the posture from the repository variable', () => {
  const workflow = readFileSync('.github/workflows/grading-staleness-check.yml', 'utf8');
  assert.match(workflow, /PROVIDER_INGESTION_POSTURE: \$\{\{ vars\.PROVIDER_INGESTION_POSTURE \}\}/);
});

// Review finding on 747e742: the grader's own start row. grading-service writes it fail-closed
// before any work (startRun, apps/api/src/grading-service.ts): zero counts, outcome_class
// 'failed', input_freshness 'missing', status 'running', no finished_at. Shaped exactly as
// buildGradingRunDetails emits it for that call; credential-free.
function graderStartRow(id: string, status = 'running'): GradingRunRow {
  return {
    id,
    run_type: 'grading.run',
    status,
    started_at: '2026-12-06T13:50:00.000Z',
    finished_at: null,
    details: {
      outcome_class: 'failed',
      restricted: false,
      requested_pick_count: null,
      rows_scanned: 0,
      gradeable_rows: 0,
      graded_count: 0,
      skipped_count: 0,
      skipped_reasons: {},
      skipped_picks: [],
      skipped_picks_truncated_count: 0,
      data_dependent_skipped_count: 0,
      identity_skipped_count: 0,
      error_count: 0,
      newest_game_result_sourced_at: null,
      input_freshness: { status: 'missing', age_ms: null, threshold_ms: 172800000, threshold_hours: 48 },
      freshness_threshold_ms: 172800000,
      freshness_threshold_hours: 48,
      picksGraded: 0,
      failed: 0,
    },
  };
}

test('parked posture never relabels the grader start row (unfinished, outcome_class failed)', () => {
  const start = graderStartRow('s');
  assert.equal(isExplainedByParkedIngestion(start), false);
  const verdict = evaluateGradingRuns([start], 24, 'parked', NOW);
  assert.equal(verdict.level, 'WARN');
  assert.equal(verdict.exitCode, 1);
  assert.equal(verdict.notify, true);
});

test('parked posture never relabels a start row whose process died (status failed, no finished_at)', () => {
  const dead = graderStartRow('d', 'failed');
  assert.equal(isExplainedByParkedIngestion(dead), false);
  assert.equal(evaluateGradingRuns([dead, staleInputRun('a')], 24, 'parked', NOW).exitCode, 1);
});

test('parked posture never relabels a finished run whose outcome_class is failed', () => {
  const failed: GradingRunRow = {
    ...staleInputRun('x'),
    details: { picksGraded: 0, failed: 0, error_count: 0, outcome_class: 'failed', input_freshness: { status: 'missing' } },
  };
  assert.equal(isExplainedByParkedIngestion(failed), false);
  assert.equal(evaluateGradingRuns([failed], 24, 'parked', NOW).level, 'WARN');
});

test('parked posture never relabels a run with contradictory or absent freshness', () => {
  for (const input_freshness of [{ status: 'fresh' }, {}, null]) {
    const run: GradingRunRow = {
      ...staleInputRun('c'),
      details: { picksGraded: 0, error_count: 0, outcome_class: 'degraded_stale_input', input_freshness },
    };
    assert.equal(isExplainedByParkedIngestion(run), false, JSON.stringify(input_freshness));
  }
});

test('parked posture requires the grader to classify the run degraded_stale_input', () => {
  for (const outcome_class of [undefined, 'no_op_no_input', 'no_op_nothing_gradeable']) {
    const run: GradingRunRow = {
      ...staleInputRun('o'),
      details: { picksGraded: 0, error_count: 0, outcome_class, input_freshness: { status: 'stale' } },
    };
    assert.equal(isExplainedByParkedIngestion(run), false, String(outcome_class));
  }
});

test('parked posture never relabels a cancelled or still-running row, even with a parked-looking body', () => {
  for (const status of ['running', 'cancelled']) {
    assert.equal(isExplainedByParkedIngestion({ ...staleInputRun('r'), status }), false, status);
  }
});

test('a completed degraded_stale_input run (grader completes it with status failed) stays PARKED', () => {
  for (const freshness of ['stale', 'missing']) {
    const run: GradingRunRow = {
      ...staleInputRun('p'),
      details: { picksGraded: 0, failed: 0, error_count: 0, outcome_class: 'degraded_stale_input', input_freshness: { status: freshness } },
    };
    assert.equal(run.status, 'failed');
    assert.equal(isExplainedByParkedIngestion(run), true, freshness);
  }
  const verdict = evaluateGradingRuns([staleInputRun('a'), staleInputRun('b')], 24, 'parked', NOW);
  assert.equal(verdict.level, 'PARKED');
  assert.equal(verdict.exitCode, 0);
});

test('grading-service still writes the start row fail-closed and completes stale input as failed', () => {
  const service = readFileSync('apps/api/src/grading-service.ts', 'utf8');
  assert.match(service, /startRun\(\{\s*runType: 'grading\.run'[\s\S]{0,400}outcomeClass: 'failed'/);
  assert.match(service, /outcomeClass === 'degraded_stale_input' \|\| outcomeClass === 'failed'\s*\? 'failed'/);
});
