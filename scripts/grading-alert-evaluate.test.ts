import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  evaluateGradingRuns,
  isExplainedByParkedIngestion,
  type GradingRunRow,
} from './grading-alert-evaluate.js';
import type { PickRecord, SettlementRecord } from '@unit-talk/db';
import {
  describeOverduePicks,
  findOverduePicks,
  loadOpenPicks,
  type OverduePicks,
} from './open-picks-overdue.js';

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

// WORK-2026122921: picks that stay open after their game.
function openPick(id: string, metadata: Record<string, unknown>, extra: Partial<PickRecord> = {}): PickRecord {
  return {
    id,
    status: 'validated',
    selection: 'Player Rushing Yards U 40.5',
    created_at: '2026-12-01T00:00:00.000Z',
    metadata: { distributionMode: 'track-only', sport: 'NFL', eventName: 'Giants vs. Lions', ...metadata },
    ...extra,
  } as unknown as PickRecord;
}

function overdueAt(
  picks: PickRecord[],
  skipped: Record<string, string> = {},
  settlements: Array<[string, string]> = [],
): OverduePicks {
  return findOverduePicks({
    picks,
    settlements: new Map(settlements.map(([id, status]) => [id, { status } as unknown as SettlementRecord])),
    latestRunDetails: {
      skipped_picks: Object.entries(skipped).map(([pick_id, reason]) => ({ pick_id, reason })),
    },
    now: NOW,
  });
}

const LAST_NIGHT = { eventStartTime: '2026-12-06T01:15:00.000Z' };
const NONE: OverduePicks = { recent: [], olderCount: 0 };
const recentRun = (id: string) => staleInputRun(id, '2026-12-06T13:57:00.000Z');

test('a pick the feed never scored is named, with the reason, and raises the alert', () => {
  for (const reason of ['game_result_not_found', 'game_result_retry_pending', 'grade_skipped_final']) {
    const overdue = overdueAt([openPick('abcdef12-0000', { ...LAST_NIGHT, player: 'A Player' })], { 'abcdef12-0000': reason });
    const verdict = evaluateGradingRuns([recentRun('a')], 24, 'active', NOW, overdue);
    assert.equal(verdict.level, 'WARN');
    assert.equal(verdict.exitCode, 1);
    assert.equal(verdict.notify, true);
    assert.match(
      verdict.message,
      /Player Rushing Yards U 40\.5, NFL Giants vs\. Lions \(abcdef12\): the game is final but no score came/,
    );
  }
});

test('a game line with no usable score does not blame a player', () => {
  const overdue = overdueAt([openPick('p', { ...LAST_NIGHT, player: '' })], { p: 'game_result_not_found' });
  assert.equal(overdue.recent[0]?.reason, 'the game is final but no score that settles this pick is stored');
});

test('a pick is due 12 hours after its game starts, not before', () => {
  assert.equal(overdueAt([openPick('p', { eventStartTime: '2026-12-06T02:00:00.000Z' })]).recent.length, 1);
  assert.equal(overdueAt([openPick('p', { eventStartTime: '2026-12-06T02:00:01.000Z' })]).recent.length, 0);
  assert.equal(overdueAt([openPick('p', { eventTime: '2026-12-09T02:00:00.000Z' })]).recent.length, 0);
});

test('a pick with only a date is due 12 hours after that day ends in the East', () => {
  assert.equal(overdueAt([openPick('p', { date: '2026-12-04' })]).recent.length, 1);
  assert.equal(overdueAt([openPick('p', { date: '2026-12-05' })]).recent.length, 0);
  // Nothing to go by but the day it was saved: still reported, never dropped.
  assert.equal(overdueAt([openPick('p', {})]).recent.length, 1);
});

test('a settled pick is never reported; one held for review is', () => {
  assert.deepEqual(overdueAt([openPick('p', LAST_NIGHT)], {}, [['p', 'settled']]), NONE);
  const held = overdueAt([openPick('p', LAST_NIGHT)], { p: 'settlement_already_exists' }, [['p', 'manual_review']]);
  assert.equal(held.recent[0]?.reason, 'held for a person to review');
});

test('after seven days a pick is counted but no longer raises the alert by itself', () => {
  const overdue = overdueAt([openPick('old', { eventStartTime: '2026-11-20T01:00:00.000Z' })]);
  assert.deepEqual(overdue, { recent: [], olderCount: 1 });
  const verdict = evaluateGradingRuns([recentRun('a')], 24, 'active', NOW, overdue);
  assert.equal(verdict.level, 'OK');
  assert.equal(verdict.notify, false);
  assert.match(verdict.message, /1 older pick\(s\) have been open for more than 7 days/);
});

test('a long list is cut to ten names, the rest are counted, and it fits one Discord message', () => {
  const picks = Array.from({ length: 13 }, (_, i) => openPick(`p${i}`, LAST_NIGHT, { selection: 'x'.repeat(500) }));
  const text = describeOverduePicks(overdueAt(picks));
  assert.equal(text.split('\n').filter((line) => line.startsWith('- x')).length, 10);
  assert.match(text, /- and 3 more/);
  assert.ok(text.length < 4096);
});

test('quiet runs with nothing overdue are OK instead of a warning every day', () => {
  const verdict = evaluateGradingRuns([recentRun('a'), staleInputRun('b')], 24, 'active', NOW, NONE);
  assert.equal(verdict.level, 'OK');
  assert.equal(verdict.exitCode, 0);
  assert.equal(verdict.notify, false);
});

test('a stopped, failed or unfinished grader still warns when nothing is overdue', () => {
  const stopped = evaluateGradingRuns([staleInputRun('a', '2026-12-06T12:00:00.000Z')], 24, 'active', NOW, NONE);
  assert.match(stopped.message, /may have stopped: the last run was 120m ago/);
  const starting = { ...graderStartRow('s'), started_at: '2026-12-06T13:58:00.000Z' };
  assert.equal(evaluateGradingRuns([starting, recentRun('a')], 24, 'active', NOW, NONE).level, 'OK');
  const died = { ...graderStartRow('d'), started_at: '2026-12-06T13:30:00.000Z' };
  const noDetails = { ...recentRun('n'), details: null };
  for (const bad of [fetchFailedRun('x'), died, graderStartRow('f', 'failed'), noDetails]) {
    const verdict = evaluateGradingRuns([recentRun('a'), bad], 24, 'active', NOW, NONE);
    assert.equal(verdict.level, 'WARN', bad.id);
    assert.equal(verdict.notify, true, bad.id);
  }
  assert.equal(evaluateGradingRuns([], 24, 'active', NOW, NONE).level, 'CRITICAL');
});

test('parked posture is unchanged by overdue picks', () => {
  const overdue = overdueAt([openPick('p', LAST_NIGHT)]);
  assert.equal(evaluateGradingRuns([staleInputRun('a')], 24, 'parked', NOW, overdue).level, 'PARKED');
});

test('open picks are every posted, awaiting and Track Only pick, past one page', async () => {
  const posted = Array.from({ length: 1001 }, (_, i) => openPick(`posted-${i}`, {}));
  let asked: readonly string[] = [];
  const reader = {
    picks: {
      listByLifecycleState: async (state: string, limit = 1000, offset = 0) =>
        state === 'posted' ? posted.slice(offset, offset + limit) : offset === 0 ? [openPick('awaiting', {})] : [],
      listTrackOnlyByLifecycleState: async () => [openPick('track', {})],
    },
    settlements: {
      findLatestForPicks: async (ids: readonly string[]) => {
        asked = ids;
        return new Map<string, SettlementRecord>();
      },
    },
  };
  assert.equal((await loadOpenPicks(reader)).picks.length, 1003);
  assert.equal(asked.length, 1003);
  await assert.rejects(
    loadOpenPicks({ ...reader, picks: { listByLifecycleState: reader.picks.listByLifecycleState } }),
    /cannot be checked/,
  );
});

// The repository is public, so its workflow logs are too. This runs the real script against a
// stand-in database and ops channel, and reads everything it prints.
async function runCheck(options: { webhook: boolean; posture: string; picksFail?: boolean }) {
  const pick = openPick('secretid-0000-4000-8000-000000000001', {
    eventStartTime: new Date(Date.now() - 14 * 3_600_000).toISOString(),
    eventName: 'Secret Game',
    player: 'Secret Player',
  }, { selection: 'Secret Selection' });
  const run = {
    ...staleInputRun('run', new Date(Date.now() - 60_000).toISOString()),
    details: {
      ...staleInputRun('run').details,
      skipped_picks: [{ pick_id: pick.id, reason: `odd_reason: for result=${pick.id}` }],
    },
  };
  const sent: string[] = [];
  const server = createServer((request, response) => {
    const url = request.url ?? '';
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      if (url.startsWith('/ops')) {
        sent.push(body);
        response.writeHead(204).end();
        return;
      }
      const failing = options.picksFail === true && url.includes('/picks');
      const rows = url.includes('/system_runs')
        ? [run]
        : url.includes('/picks') && url.includes('track-only')
          ? [pick]
          : [];
      response.writeHead(failing ? 400 : 200, { 'content-type': 'application/json', 'content-range': '*/0' });
      response.end(JSON.stringify(failing ? { message: `bad row ${pick.id} Secret Selection` } : rows));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/grading-alert-check.ts'], {
      env: {
        ...process.env,
        SUPABASE_URL: base,
        SUPABASE_ANON_KEY: 'stand-in',
        SUPABASE_SERVICE_ROLE_KEY: 'stand-in',
        UNIT_TALK_OPS_ALERT_WEBHOOK_URL: options.webhook ? `${base}/ops` : '',
        PROVIDER_INGESTION_POSTURE: options.posture,
        GITHUB_ACTIONS: 'true',
        NO_PROXY: '127.0.0.1',
      },
    });
    let printed = '';
    child.stdout.on('data', (chunk) => (printed += chunk));
    child.stderr.on('data', (chunk) => (printed += chunk));
    const exitCode = await new Promise<number | null>((resolve) => child.on('close', resolve));
    return { printed, sent, exitCode };
  } finally {
    server.close();
  }
}

test('no selection, game or pick id is ever printed; the ops channel gets the names', async () => {
  const named = await runCheck({ webhook: true, posture: 'active' });
  assert.equal(named.exitCode, 1, named.printed);
  assert.equal(named.sent.length, 1);
  assert.match(named.sent[0]!, /Secret Selection, NFL Secret Game \(secretid\)/);
  assert.match(named.printed, /1 pick\(s\) still have no result/);
  assert.match(named.printed, /- 1: grading left it open \(odd_reason\)/);

  const unsent = await runCheck({ webhook: false, posture: 'active' });
  assert.equal(unsent.exitCode, 1);
  assert.match(unsent.printed, /details were left out/);

  const parked = await runCheck({ webhook: true, posture: 'parked' });
  assert.equal(parked.exitCode, 0, parked.printed);
  assert.equal(parked.sent.length, 0);

  const unreadable = await runCheck({ webhook: true, posture: 'active', picksFail: true });
  assert.equal(unreadable.exitCode, 1);
  assert.equal(unreadable.sent.length, 1);
  assert.match(unreadable.printed, /Open picks could not be read/);

  for (const { printed } of [named, unsent, parked, unreadable]) {
    assert.doesNotMatch(printed, /secret/i);
  }
});
