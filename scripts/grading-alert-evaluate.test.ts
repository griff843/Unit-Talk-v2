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
