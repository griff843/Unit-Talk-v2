/**
 * T1 Live-DB Proof: UTV2-1954 promotion replay reproduces the market-adjusted score
 *
 * The promotion score a pick is persisted with includes the market-family
 * multipliers and caps, which depend on the pick's market and sport. Before
 * UTV2-1954 the snapshot in `pick_promotion_history.payload` stored neither, so
 * `replayPromotion()` scored without them and could re-decide a pick: the
 * independent review of #1630 found an eager-path NBA player prop persisted
 * best-bets `suppressed` at 60.15 that replayed `qualified` at 70.76.
 *
 * This proof submits real picks through the real controller against the staging
 * database, reads every promotion history row back out of Postgres -- so the
 * payload has made the JSONB round trip -- and replays each one with nothing but
 * what the row recorded: its snapshot, its scoring context and its saved policy.
 *
 * FIXTURES
 * --------
 * WORK-2026122292 added the promotion-write cases at the end of this file.
 *
 * Every pick is Track Only, so no outbox row is written, and is tagged
 * `proof_issue: UTV2-1954` plus a run id. The picks are evidence and are NOT
 * deleted. No row this file did not create is read for an assertion or mutated.
 *
 * Gated on SUPABASE_SERVICE_ROLE_KEY and executed by the
 * `Writable DB proof (staging only)` job via `pnpm test:t1-proof:live`.
 *
 * Run: UNIT_TALK_APP_ENV=local npx tsx --test apps/api/src/t1-proof-utv2-1954-promotion-replay.test.ts
 */

import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadEnvironment } from '@unit-talk/config';
import { parsePromotionSnapshot, promotionOverrideActions, type SubmissionPayload } from '@unit-talk/contracts';
import {
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  PromotionPersistenceError,
  type PickRecord,
  type PromotionPersistenceResult,
  type RepositoryBundle,
} from '@unit-talk/db';
import { replayRecordedPromotion } from '@unit-talk/domain';
import { overridePromotionController } from './controllers/override-promotion-controller.js';
import { submitPickController } from './controllers/submit-pick-controller.js';
import { applyPromotionOverride, evaluateAllPoliciesEagerAndPersist } from './promotion-service.js';

function hasSupabaseEnv(): boolean {
  try {
    const env = loadEnvironment();
    return Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
  } catch {
    return false;
  }
}

const skipReason = hasSupabaseEnv()
  ? false
  : 'SUPABASE_SERVICE_ROLE_KEY not configured — skipping live DB proof';

const RUN_ID = randomUUID().slice(0, 8);

let repositories: RepositoryBundle;
let supabaseUrl: string;
let serviceRoleKey: string;

before(() => {
  if (skipReason) return;
  const env = loadEnvironment();
  supabaseUrl = env.SUPABASE_URL!;
  serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY!;
  repositories = createDatabaseRepositoryBundle(createServiceRoleDatabaseConnectionConfig(env));
});

async function restQuery<T>(path: string): Promise<T[]> {
  const resp = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
    },
  });
  const body = await resp.json();
  if (!resp.ok) throw new Error(`GET ${path} failed: ${JSON.stringify(body)}`);
  return body as T[];
}

interface HistoryRow {
  id: string;
  target: string;
  status: string;
  // numeric(5,2): PostgREST may return it as a JSON number or as decimal text.
  score: number | string | null;
  decided_at: string;
  override_action: string | null;
  payload: Record<string, unknown>;
}

async function submitTrackOnly(
  label: string,
  market: string,
  sport: string,
  promotionScores: Record<string, number>,
  submitter = 'utv2-1954',
): Promise<{ pickId: string; rows: HistoryRow[] }> {
  const payload: SubmissionPayload = {
    source: 'api',
    // A run-scoped submitter. The exposure gate counts a submitter's open picks
    // for the day (metadata.capper, else the source), so without one this
    // proof shares the 'api' daily budget with every other api pick on the
    // database. On a populated database that budget is already spent, and every
    // pick here is exposure-suppressed at score 0 with no scoring snapshot to
    // replay. The gate still runs; it now counts only this run's picks.
    submittedBy: `system:t1-proof-${submitter}-${RUN_ID}`,
    market,
    selection: `UTV2-1954 ${label} ${RUN_ID} Over 25.5`,
    odds: -110,
    confidence: 0.7,
    metadata: {
      sport,
      // A real pick names its game. Without one, getPromotionBoardState counts
      // every other eventName-less pick on the target's board as the same game
      // (undefined === undefined), so the per-game cap reflects unrelated CI
      // fixtures rather than this pick. The in-memory fixture carries one too.
      eventName: `UTV2-1954 ${label} ${RUN_ID} Away at Home`,
      distributionMode: 'track-only',
      promotionScores,
      proof_run: RUN_ID,
      proof_issue: 'UTV2-1954',
    },
  };
  const response = await submitPickController(payload, repositories);
  assert.equal(response.status, 201, `${label}: submission expected 201, got ${response.status}`);
  const data = (response.body as { ok: true; data: { pickId: string; outboxEnqueued: boolean } }).data;
  assert.equal(data.outboxEnqueued, false, `${label}: a Track Only submission must not enqueue delivery`);

  const rows = await restQuery<HistoryRow>(
    `pick_promotion_history?pick_id=eq.${data.pickId}` +
      '&select=id,target,status,score,decided_at,override_action,payload&order=target.asc',
  );
  // Asserted, not assumed: a proof that returned early here would pass having
  // replayed nothing.
  assert.equal(rows.length, 3, `${label}: one persisted history row per policy, got ${rows.length}`);
  for (const row of rows) {
    assert.equal(
      row.payload['exposureGateRejection'] ?? null,
      null,
      `${label}/${row.target}: not exposure-gated, so the scored decision is what is replayed ${decisionContext(row)}`,
    );
  }

  const outbox = await restQuery<{ id: string }>(`distribution_outbox?pick_id=eq.${data.pickId}&select=id`);
  assert.equal(outbox.length, 0, `${label}: no outbox row`);
  return { pickId: data.pickId, rows };
}

/**
 * Why a recorded decision has the status it has: its suppression reasons and
 * the board state it was evaluated against. Attached to every status assertion
 * so a staging failure names the gate that fired.
 */
function decisionContext(row: HistoryRow): string {
  const explanation = row.payload['explanation'] as { suppressionReasons?: unknown } | undefined;
  return JSON.stringify({
    status: row.status,
    suppressionReasons: explanation?.suppressionReasons ?? null,
    boardStateAtDecision: row.payload['boardStateAtDecision'] ?? null,
  });
}

function assertRowReproduces(label: string, row: HistoryRow) {
  // The helper is handed the row's own score column, exactly as PostgREST
  // returned it, so `agrees` covers the column and not only payload.score.
  const replay = replayRecordedPromotion(row.payload, { status: row.status, decidedAt: row.decided_at, score: row.score });
  assert.equal(replay.outcome, 'replayed', `${label}/${row.target}: reproducible (${JSON.stringify(replay)})`);
  if (replay.outcome !== 'replayed') return replay;
  assert.equal(replay.decision.score, row.payload['score'], `${label}/${row.target}: exact recorded score`);
  assert.equal(
    replay.persistedScoreMatches,
    true,
    `${label}/${row.target}: agrees with the numeric(5,2) score column ${row.score} (replayed ${replay.decision.score} -> ${replay.replayedColumnScore})`,
  );
  assert.equal(replay.decision.status, row.status, `${label}/${row.target}: recorded status ${decisionContext(row)}`);
  assert.deepEqual(replay.disagreements, [], `${label}/${row.target}: no field disagrees`);
  assert.equal(replay.agrees, true, `${label}/${row.target}: replay agrees`);
  return replay;
}

test('UTV2-1954 live-DB: the reported NBA prop replays suppressed at 60.15, not qualified at 70.76', { skip: skipReason }, async () => {
  const { rows } = await submitTrackOnly('nba-prop', 'NBA - Player Points', 'NBA', {
    edge: 72.5,
    trust: 72.5,
    readiness: 72.5,
    uniqueness: 72.5,
    boardFit: 72.5,
  });
  const bestBets = rows.find((row) => row.target === 'best-bets');
  assert.ok(bestBets, 'a best-bets row was persisted');
  assert.equal(bestBets.status, 'suppressed', `nba-prop/best-bets: ${decisionContext(bestBets)}`);
  assert.equal(Number(Number(bestBets.payload['score']).toFixed(2)), 60.15);
  const explanation = bestBets.payload['explanation'] as { suppressionReasons: string[] };
  assert.deepEqual(explanation.suppressionReasons, ['promotion score 60.15 is below threshold 70.00']);
  assert.deepEqual(parsePromotionSnapshot(bestBets.payload)?.scoringContext, {
    market: 'NBA - Player Points',
    sport: 'NBA',
  });

  const replay = assertRowReproduces('nba-prop', bestBets);
  assert.equal(replay.outcome, 'replayed');
  if (replay.outcome !== 'replayed') return;
  assert.equal(replay.decision.qualified, false);
  assert.equal(Number(replay.decision.score.toFixed(2)), 60.15);
  assert.deepEqual(replay.decision.explanation.suppressionReasons, explanation.suppressionReasons);

  for (const row of rows) assertRowReproduces('nba-prop', row);
});

test('UTV2-1954 live-DB: a qualifying canonical player prop replays qualified at its recorded score', { skip: skipReason }, async () => {
  const { rows } = await submitTrackOnly('nba-prop-qualified', 'player.points', 'NBA', {
    edge: 80,
    trust: 80,
    readiness: 85,
    uniqueness: 82,
    boardFit: 83,
  });
  const bestBets = rows.find((row) => row.target === 'best-bets');
  assert.ok(bestBets);
  assert.equal(bestBets.status, 'qualified', `nba-prop-qualified/best-bets: ${decisionContext(bestBets)}`);
  for (const row of rows) assertRowReproduces('nba-prop-qualified', row);
});

test('UTV2-1954 live-DB: a game line and an unsupported sport replay at their recorded scores', { skip: skipReason }, async () => {
  const gameLine = await submitTrackOnly('mlb-moneyline', 'moneyline', 'MLB', {
    edge: 30,
    trust: 30,
    readiness: 35,
    uniqueness: 30,
    boardFit: 35,
  });
  for (const row of gameLine.rows) assertRowReproduces('mlb-moneyline', row);

  const unsupported = await submitTrackOnly('curling-moneyline', 'moneyline', 'CURLING', {
    edge: 85,
    trust: 85,
    readiness: 85,
    uniqueness: 85,
    boardFit: 85,
  });
  for (const row of unsupported.rows) {
    assertRowReproduces('curling-moneyline', row);
    // The unsupported-sport cap is part of what replay must reproduce.
    assert.ok(Number(row.payload['score']) <= 60, `${row.target}: capped at 60 for an unsupported sport`);
  }
});

test('UTV2-1954 live-DB: a persisted row stripped of its scoring context is not reproducible', { skip: skipReason }, async () => {
  const { rows } = await submitTrackOnly('legacy-shape', 'NBA - Player Points', 'NBA', {
    edge: 72.5,
    trust: 72.5,
    readiness: 72.5,
    uniqueness: 72.5,
    boardFit: 72.5,
  });
  for (const row of rows) {
    const { scoringContext: _dropped, ...legacyPayload } = row.payload;
    assert.deepEqual(
      replayRecordedPromotion(legacyPayload, { status: row.status, decidedAt: row.decided_at, score: row.score }),
      { outcome: 'not-reproducible', reason: 'scoring-context-missing' },
      `${row.target}: a pre-UTV2-1954 row is never silently re-decided`,
    );
  }
});

test('UTV2-1954 live-DB: a persisted row whose score column disagrees with its payload is a disagreement', { skip: skipReason }, async () => {
  const { rows } = await submitTrackOnly('column-drift', 'NBA - Player Points', 'NBA', {
    edge: 72.5,
    trust: 72.5,
    readiness: 72.5,
    uniqueness: 72.5,
    boardFit: 72.5,
  });
  for (const row of rows) {
    // Control: the row as Postgres returned it reproduces.
    assert.equal(assertRowReproduces('column-drift', row).outcome, 'replayed');
    assert.notEqual(row.score, null, `${row.target}: the column was written`);

    // A deliberately inconsistent row-shaped input built from the real row:
    // payload untouched (so payload.score still matches the replay), only the
    // score column moved by one cent. The helper itself must refuse to agree.
    const drifted: HistoryRow = { ...row, score: Number(row.score) + 0.01 };
    const replay = replayRecordedPromotion(drifted.payload, {
      status: drifted.status,
      decidedAt: drifted.decided_at,
      score: drifted.score,
    });
    assert.equal(replay.outcome, 'replayed', `column-drift/${row.target}: ${JSON.stringify(replay)}`);
    if (replay.outcome !== 'replayed') continue;
    assert.equal(replay.scoreMatches, true, `column-drift/${row.target}: payload.score still matches`);
    assert.equal(replay.statusMatches, true, `column-drift/${row.target}: status still matches`);
    assert.deepEqual(replay.disagreements, ['persisted-score'], `column-drift/${row.target}`);
    assert.equal(replay.agrees, false, `column-drift/${row.target}: the helper disagrees`);

    // And an empty column refuses the replay rather than agreeing.
    assert.deepEqual(
      replayRecordedPromotion(row.payload, { status: row.status, decidedAt: row.decided_at, score: null }),
      { outcome: 'not-reproducible', reason: 'persisted-score-missing' },
      `column-drift/${row.target}: a null column is not reproducible`,
    );
  }
});

// ---------------------------------------------------------------------------
// WORK-2026122292: Suppress is saved, and a failed or contested promotion write
// never loses the pick's earlier or newer state. Same database, same fixtures
// (Track Only, synthetic, tagged with this run). Faults are injected between the
// real repository and the real database by wrapping fetch, and every test asserts
// that its fault actually fired.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Override = Parameters<typeof applyPromotionOverride>[0];

const realFetch = globalThis.fetch;
// The one column a trigger rewrites on every update of picks (set_updated_at).
const TRIGGER_COLUMNS = ['updated_at'];
const UNKNOWN_ACTION = 'work-2026122292-unknown-word' as Override['action'];

async function restWrite(method: 'POST' | 'PATCH', path: string, body: Row) {
  const resp = await realFetch(`${supabaseUrl}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify(body),
  });
  return { status: resp.status, body: (await resp.json()) as unknown };
}

async function interveneOnPick(pickId: string, change: Row) {
  const written = await restWrite('PATCH', `picks?id=eq.${pickId}`, change);
  assert.equal(written.status, 200, `the intervening change was written: ${JSON.stringify(written.body)}`);
  assert.equal((written.body as Row[]).length, 1);
}

interface PickState {
  pick: Row;
  history: Row[];
  audit: Row[];
  lifecycle: Row[];
  outbox: Row[];
  receipts: Row[];
}

async function readState(pickId: string): Promise<PickState> {
  const [picks, history, audit, lifecycle, outbox, receipts] = await Promise.all([
    restQuery<Row>(`picks?id=eq.${pickId}`),
    restQuery<Row>(`pick_promotion_history?pick_id=eq.${pickId}&order=created_at.asc,id.asc`),
    restQuery<Row>(`audit_log?entity_ref=eq.${pickId}&order=created_at.asc,id.asc`),
    restQuery<Row>(`pick_lifecycle?pick_id=eq.${pickId}&order=created_at.asc,id.asc`),
    restQuery<Row>(`distribution_outbox?pick_id=eq.${pickId}`),
    restQuery<Row>(`distribution_receipts?select=id,distribution_outbox!inner(pick_id)&distribution_outbox.pick_id=eq.${pickId}`),
  ]);
  assert.equal(picks.length, 1);
  return { pick: picks[0]!, history, audit, lifecycle, outbox, receipts };
}

function without(row: Row, columns: string[]): Row {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !columns.includes(key)));
}

function addedRows(before: Row[], after: Row[]): Row[] {
  const known = new Set(before.map((row) => row['id']));
  for (const row of before) {
    assert.deepEqual(after.find((candidate) => candidate['id'] === row['id']), row, 'an earlier row is never rewritten');
  }
  return after.filter((row) => !known.has(row['id']));
}

type Send = () => Promise<Response>;
type Fault = (method: string, url: URL, send: Send) => Promise<Response> | undefined;

/** Runs `work` with every request offered to `fault` first; returns the requests made. */
async function withFault<T>(fault: Fault, work: () => Promise<T>) {
  const requests: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push(`${method} ${url.pathname.split('/').pop()}`);
    const send: Send = () => realFetch(input, init);
    return (await fault(method, url, send)) ?? send();
  }) as typeof fetch;
  try {
    const [outcome] = await Promise.allSettled([work()]);
    return { outcome: outcome!, requests };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const isPickUpdate = (method: string, url: URL) => method === 'PATCH' && url.pathname.endsWith('/picks');
const isHistoryInsert = (method: string, url: URL) =>
  method === 'POST' && url.pathname.endsWith('/pick_promotion_history');
const lostReply = () => new TypeError('fetch failed (injected lost reply)');

function rejection(outcome: PromiseSettledResult<unknown>): PromotionPersistenceError {
  assert.equal(outcome.status, 'rejected', 'the write reports a failure');
  const error = (outcome as PromiseRejectedResult).reason as unknown;
  assert.ok(error instanceof PromotionPersistenceError, `a typed persistence error, got ${String(error)}`);
  return error;
}

const count = (requests: string[], request: string) => requests.filter((made) => made === request).length;

const QUALIFYING = { edge: 80, trust: 80, readiness: 85, uniqueness: 82, boardFit: 83 };
const FAILING = { edge: 30, trust: 30, readiness: 35, uniqueness: 30, boardFit: 35 };

// One submitter per pick: these cases need more picks than one submitter's daily exposure limit.
function submitSynthetic(label: string, market: string, sport: string, scores: Record<string, number>) {
  return submitTrackOnly(`WORK-2026122292 ${label}`, market, sport, scores, `work-2026122292-${randomUUID().slice(0, 8)}`);
}

function submitQualified(label: string) {
  return submitSynthetic(label, 'player.points', 'NBA', QUALIFYING);
}

function override(pickId: string, action: Override['action'], target?: Override['target'], audit = repositories.audit) {
  return applyPromotionOverride(
    { pickId, actor: `operator-${RUN_ID}`, action, reason: `reason ${RUN_ID}`, target },
    repositories.picks,
    audit,
  );
}

/** Exactly one failure audit, no success audit, for one failed override. */
function assertFailureAudit(before: PickState, after: PickState, action: string, recovery: string) {
  const added = addedRows(before.audit, after.audit);
  assert.deepEqual(added.map((row) => row['action']), ['promotion.override_failed']);
  const row = added[0]!;
  assert.equal(row['entity_type'], 'pick');
  assert.equal(row['entity_id'], before.pick['id']);
  assert.equal(row['entity_ref'], before.pick['id']);
  assert.equal(row['actor'], `operator-${RUN_ID}`);
  const payload = row['payload'] as Row;
  assert.equal(payload['overrideAction'], action);
  assert.equal(payload['target'], 'best-bets');
  assert.equal(payload['reason'], `reason ${RUN_ID}`);
  assert.equal(payload['recovery'], recovery);
  return payload['cause'] as Row;
}

test('WORK-2026122292 live-DB S01: suppress is saved on every board, with no target or the board it names', { skip: skipReason }, async () => {
  const boards = ['best-bets', 'trader-insights', 'exclusive-insights'] as const;
  for (const [board, target] of boards.flatMap((b) => [[b, undefined], [b, b]] as const)) {
    const label = `${target ?? 'no target'} on ${board}`;
    const { pickId } = await submitQualified(`suppress ${label}`);
    // Put the pick on the board first: a suppress acts on the board the pick is on. This calls the
    // service, because the controller refuses to force-promote a Track Only pick (WORK-2026122106).
    await applyPromotionOverride(
      { pickId, actor: `operator-${RUN_ID}`, action: 'force_promote', target: board, reason: `place ${RUN_ID}` },
      repositories.picks,
      repositories.audit,
    );
    const before = await readState(pickId);
    assert.equal(before.pick['promotion_target'], board, `${label}: the pick is on ${board}`);
    assert.notEqual(before.pick['promotion_target'], null, `${label}: the pick holds a target to clear`);

    const response = await overridePromotionController(
      pickId,
      { action: 'suppress', reason: `reason ${RUN_ID}`, actor: `operator-${RUN_ID}`, ...(target ? { target } : {}) },
      repositories,
    );
    assert.equal(response.status, 200, `${label}: ${JSON.stringify(response.body)}`);

    const after = await readState(pickId);
    // The domain records an operator suppress as not_eligible; 'suppressed' means a score below threshold.
    assert.equal(after.pick['promotion_status'], 'not_eligible', label);
    assert.equal(after.pick['promotion_target'], null, label);
    for (const column of ['status', 'approval_status', 'posted_at', 'settled_at', 'submission_id', 'source']) {
      assert.deepEqual(after.pick[column], before.pick[column], `${label}: ${column} unchanged`);
    }
    assert.equal((after.pick['metadata'] as Row)['distributionMode'], 'track-only', `${label}: mode unchanged`);
    assert.deepEqual(after.lifecycle, before.lifecycle, `${label}: lifecycle unchanged`);
    assert.deepEqual(after.outbox, [], `${label}: no outbox row, so no delivery attempt`);
    assert.deepEqual(after.receipts, [], `${label}: no receipt`);

    const history = addedRows(before.history, after.history);
    assert.equal(history.length, 1, `${label}: one history row`);
    const saved = history[0]!;
    assert.equal(saved['override_action'], 'suppress', label);
    assert.equal(saved['status'], 'not_eligible', label);
    assert.equal(saved['target'], board, label);
    assert.equal(saved['decided_by'], `operator-${RUN_ID}`, label);
    assert.match(String(saved['reason']), new RegExp(`reason ${RUN_ID}`), label);

    const audit = addedRows(before.audit, after.audit);
    assert.deepEqual(audit.map((row) => row['action']).sort(), ['promotion.override.suppress', 'promotion.suppress'], label);
    const linked = Object.fromEntries(audit.map((row) => [row['action'], [row['entity_type'], row['entity_id']]]));
    assert.deepEqual(linked, {
      'promotion.suppress': ['pick_promotion_history', saved['id']],
      'promotion.override.suppress': ['pick', pickId],
    }, label);
  }
});

test('WORK-2026122292 live-DB S02: the constraint accepts every action the code can send, and nothing unknown', { skip: skipReason }, async () => {
  const { pickId } = await submitQualified('constraint');
  const insert = (action: string | null) =>
    restWrite('POST', 'pick_promotion_history', {
      pick_id: pickId,
      target: 'best-bets',
      status: 'suppressed',
      version: 'work-2026122292-constraint-probe',
      decided_at: new Date().toISOString(),
      decided_by: `probe-${RUN_ID}`,
      override_action: action,
      payload: {},
    });
  // The code list drives this, so a word added there without a migration fails here.
  const accepted = [...promotionOverrideActions, null, 'suppress_from_best_bets', 'suppress_from_trader_insights'];
  for (const action of accepted) {
    const { status, body } = await insert(action);
    assert.equal(status, 201, `${action}: ${JSON.stringify(body)}`);
  }
  const refused = await insert(UNKNOWN_ACTION);
  assert.equal(refused.status, 400);
  assert.equal((refused.body as Row)['code'], '23514');
  assert.match(String((refused.body as Row)['message']), /pick_promotion_history_override_action_check/);
});

test('WORK-2026122292 live-DB S03: force_promote still qualifies the pick and is audited', { skip: skipReason }, async () => {
  const { pickId } = await submitSynthetic('force', 'moneyline', 'MLB', FAILING);
  const before = await readState(pickId);
  assert.equal(before.pick['promotion_target'], null);
  const result = await override(pickId, 'force_promote', 'best-bets');
  const after = await readState(pickId);
  assert.equal(after.pick['promotion_status'], 'qualified');
  assert.equal(after.pick['promotion_target'], 'best-bets');
  const history = addedRows(before.history, after.history);
  assert.equal(history.length, 1);
  assert.equal(history[0]!['override_action'], 'force_promote');
  assert.equal(result.history.id, history[0]!['id']);
  assert.equal('xmin' in result.pickRecord, false, 'the row version does not leak into the pick record');
  assert.deepEqual(addedRows(before.audit, after.audit).map((row) => row['action']), ['promotion.force_promote']);
});

test('WORK-2026122292 live-DB S04/S10: a rejected history row puts the whole pick back and is audited once', { skip: skipReason }, async () => {
  const picks = {
    qualified: (await submitQualified('restore qualified')).pickId,
    suppressed: (await submitSynthetic('restore suppressed', 'moneyline', 'MLB', FAILING)).pickId,
  };
  for (const [status, pickId] of Object.entries(picks)) {
    const before = await readState(pickId);
    assert.equal(before.pick['promotion_status'], status);
    const { outcome, requests } = await withFault(() => undefined, () => override(pickId, UNKNOWN_ACTION, 'best-bets'));
    const error = rejection(outcome);
    assert.match(error.message, /pick_promotion_history_override_action_check/, 'the original database error is kept');
    assert.equal(error.recovery, 'restored');
    assert.equal(count(requests, 'PATCH picks'), 2, 'the pick was really changed and put back');

    const after = await readState(pickId);
    assert.deepEqual(without(after.pick, TRIGGER_COLUMNS), without(before.pick, TRIGGER_COLUMNS), `${status}: full row restored`);
    assert.deepEqual(after.history, before.history);
    assert.deepEqual(after.lifecycle, before.lifecycle);
    assert.deepEqual(after.outbox, []);
    const cause = assertFailureAudit(before, after, UNKNOWN_ACTION, 'restored');
    assert.deepEqual(cause, {
      stage: 'history_insert',
      code: 'PROMOTION_PERSISTENCE_FAILED',
      causeCode: '23514',
      undoCauseCode: null,
    });
  }
});

test('WORK-2026122292 live-DB S10: the original error survives a failed failure-audit', { skip: skipReason }, async () => {
  const { pickId } = await submitQualified('audit down');
  const before = await readState(pickId);
  let attempts = 0;
  const audit = Object.create(repositories.audit) as RepositoryBundle['audit'];
  audit.record = async () => {
    attempts += 1;
    throw new Error('audit store unavailable');
  };
  const { outcome } = await withFault(() => undefined, () => override(pickId, UNKNOWN_ACTION, 'best-bets', audit));
  const error = rejection(outcome);
  assert.match(error.message, /pick_promotion_history_override_action_check/);
  assert.equal(attempts, 1);
  const after = await readState(pickId);
  assert.deepEqual(after.audit, before.audit);
  assert.deepEqual(without(after.pick, TRIGGER_COLUMNS), without(before.pick, TRIGGER_COLUMNS));
});

const INTERVENING_CHANGES: Record<string, Row> = {
  promotion: { promotion_reason: 'an intervening decision' },
  metadata: { metadata: { distributionMode: 'track-only', intervening: true } },
  approval: { approval_status: 'rejected' },
  status: { status: 'voided' },
};

test('WORK-2026122292 live-DB S05: a change made before our update is a conflict that writes nothing', { skip: skipReason }, async () => {
  for (const [kind, change] of Object.entries(INTERVENING_CHANGES)) {
    const { pickId } = await submitQualified(`stale ${kind}`);
    const before = await readState(pickId);
    let fired = 0;
    const { outcome, requests } = await withFault((method, url, send) => {
      if (!isPickUpdate(method, url) || fired++) return undefined;
      return interveneOnPick(pickId, change).then(send);
    }, () => override(pickId, 'suppress', 'best-bets'));
    const error = rejection(outcome);
    assert.ok(fired >= 1, `${kind}: the change really intervened`);
    assert.equal(error.code, 'PROMOTION_CONFLICT', kind);
    assert.equal(error.recovery, 'unchanged', kind);
    assert.equal(count(requests, 'PATCH picks'), 1, `${kind}: no second write to the pick`);
    assert.equal(count(requests, 'POST pick_promotion_history'), 0, kind);

    const after = await readState(pickId);
    assert.deepEqual(without(after.pick, TRIGGER_COLUMNS), without({ ...before.pick, ...change }, TRIGGER_COLUMNS), kind);
    assert.deepEqual(after.history, before.history, kind);
    assertFailureAudit(before, after, 'suppress', 'unchanged');
  }
});

test('WORK-2026122292 live-DB S13: a decision made on a different row is refused even when updated_at matches', { skip: skipReason }, async () => {
  const { pickId } = await submitQualified('same timestamp');
  const found = await repositories.picks.findPickById(pickId);
  assert.ok(found);
  const read: PickRecord = found;
  const before = await readState(pickId);
  const save = (expectedPick: PickRecord): Promise<PromotionPersistenceResult> => repositories.picks.persistPromotionDecision({
    pickId,
    target: 'best-bets',
    approvalStatus: 'approved',
    promotionStatus: 'not_eligible',
    promotionTarget: null,
    promotionVersion: 'work-2026122292',
    promotionDecidedAt: new Date().toISOString(),
    promotionDecidedBy: `operator-${RUN_ID}`,
    expectedPick,
    payload: {},
  });
  const earlier: Record<string, Partial<PickRecord>> = {
    'promotion status': { promotion_status: 'suppressed' },
    'promotion target': { promotion_target: 'exclusive-insights' },
    'promotion score': { promotion_score: 1.5 },
    status: { status: 'voided' },
    metadata: { metadata: { intervening: true } },
  };
  for (const [kind, difference] of Object.entries(earlier)) {
    const { outcome, requests } = await withFault(() => undefined, () => save({ ...read, ...difference }));
    assert.equal(rejection(outcome).code, 'PROMOTION_CONFLICT', kind);
    assert.deepEqual(requests, ['GET picks'], `${kind}: read once, wrote nothing`);
  }
  assert.deepEqual(await readState(pickId), before);

  // Control: the row exactly as read is accepted.
  assert.equal((await save(read)).pick.promotion_status, 'not_eligible');
});

test('WORK-2026122292 live-DB S05: a change made after our update is never undone', { skip: skipReason }, async () => {
  for (const [kind, change] of Object.entries(INTERVENING_CHANGES)) {
    const { pickId } = await submitQualified(`undo ${kind}`);
    const before = await readState(pickId);
    let atIntervention: Row | undefined;
    const { outcome } = await withFault((method, url, send) => {
      if (!isHistoryInsert(method, url)) return undefined;
      return interveneOnPick(pickId, change)
        .then(async () => {
          atIntervention = (await readState(pickId)).pick;
        })
        .then(send);
    }, () => override(pickId, UNKNOWN_ACTION, 'best-bets'));
    const error = rejection(outcome);
    assert.ok(atIntervention, `${kind}: the change really intervened`);
    assert.equal(error.recovery, 'not_restored', kind);
    assert.match(error.message, /override_action_check.*it changed after this attempt/, kind);

    const after = await readState(pickId);
    // updated_at included: the undo did not touch the row at all.
    assert.deepEqual(after.pick, atIntervention, `${kind}: the newer row is exactly as it was left`);
    assert.deepEqual(after.history, before.history, kind);
    assertFailureAudit(before, after, UNKNOWN_ACTION, 'not_restored');
  }
});

test('WORK-2026122292 live-DB S05: a failed undo names both failures', { skip: skipReason }, async () => {
  const cases = [
    {
      recovery: 'not_restored',
      reply: () => Promise.resolve(new Response(JSON.stringify({ code: '55P03', message: 'injected undo refusal' }), { status: 400 })),
      message: /override_action_check.*injected undo refusal/,
      undoCauseCode: '55P03',
    },
    {
      recovery: 'unknown',
      reply: () => Promise.reject(lostReply()),
      message: /override_action_check.*injected lost reply/,
      undoCauseCode: null,
    },
  ];
  for (const { recovery, reply, message, undoCauseCode } of cases) {
    const { pickId } = await submitQualified(`undo fails ${recovery}`);
    const before = await readState(pickId);
    let updates = 0;
    const { outcome } = await withFault((method, url) => {
      if (!isPickUpdate(method, url)) return undefined;
      updates += 1;
      return updates === 2 ? reply() : undefined;
    }, () => override(pickId, UNKNOWN_ACTION, 'best-bets'));
    const error = rejection(outcome);
    assert.equal(updates, 2, `${recovery}: one update, one undo, no retry`);
    assert.equal(error.recovery, recovery);
    assert.match(error.message, message);
    const cause = assertFailureAudit(before, await readState(pickId), UNKNOWN_ACTION, recovery);
    assert.equal(cause['causeCode'], '23514');
    assert.equal(cause['undoCauseCode'], undoCauseCode);
  }
});

test('WORK-2026122292 live-DB S11: a lost reply after a saved history row is one success', { skip: skipReason }, async () => {
  const { pickId } = await submitQualified('lost history reply');
  const before = await readState(pickId);
  let fired = 0;
  const { outcome, requests } = await withFault((method, url, send) => {
    if (!isHistoryInsert(method, url)) return undefined;
    fired += 1;
    return send().then(() => Promise.reject(lostReply()));
  }, () => override(pickId, 'suppress', 'best-bets'));
  assert.equal(fired, 1);
  assert.equal(outcome.status, 'fulfilled', JSON.stringify(outcome));
  assert.equal(count(requests, 'PATCH picks'), 1);
  const after = await readState(pickId);
  assert.equal(after.pick['promotion_status'], 'not_eligible');
  const history = addedRows(before.history, after.history);
  assert.equal(history.length, 1);
  assert.equal(history[0]!['decided_by'], after.pick['promotion_decided_by']);
  assert.equal(history[0]!['decided_at'], after.pick['promotion_decided_at']);
  assert.deepEqual(addedRows(before.audit, after.audit).map((row) => row['action']), ['promotion.suppress']);
});

test('WORK-2026122292 live-DB S11: an unconfirmed history write leaves the pick alone and reports unknown', { skip: skipReason }, async () => {
  for (const mode of ['failed lookup', 'delayed commit'] as const) {
    const { pickId } = await submitQualified(mode);
    const before = await readState(pickId);
    let delayed: Send | undefined;
    let lookups = 0;
    const { outcome, requests } = await withFault((method, url, send) => {
      if (isHistoryInsert(method, url)) {
        if (mode === 'delayed commit') {
          delayed = send;
          return Promise.reject(lostReply());
        }
        return send().then(() => Promise.reject(lostReply()));
      }
      if (method === 'GET' && url.pathname.endsWith('/pick_promotion_history')) {
        lookups += 1;
        return mode === 'failed lookup' ? Promise.reject(lostReply()) : undefined;
      }
      return undefined;
    }, () => override(pickId, 'suppress', 'best-bets'));
    const error = rejection(outcome);
    assert.equal(lookups, 1, `${mode}: looked up once`);
    assert.equal(error.recovery, 'unknown', mode);
    assert.equal(count(requests, 'PATCH picks'), 1, `${mode}: the pick is not changed again`);
    assert.equal(count(requests, 'POST pick_promotion_history'), 1, `${mode}: the insert is not retried`);
    if (delayed) assert.equal((await delayed()).status, 201, 'the delayed insert commits after the lookup');

    const after = await readState(pickId);
    const history = addedRows(before.history, after.history);
    assert.equal(history.length, 1, `${mode}: the row did commit`);
    assert.equal(history[0]!['decided_at'], after.pick['promotion_decided_at'], `${mode}: pick and history agree`);
    assertFailureAudit(before, after, 'suppress', 'unknown');
  }
});

test('WORK-2026122292 live-DB S11: a lost reply to the pick update is unknown, with no history and no second write', { skip: skipReason }, async () => {
  const { pickId } = await submitQualified('lost pick reply');
  const before = await readState(pickId);
  const { outcome, requests } = await withFault((method, url, send) =>
    isPickUpdate(method, url) ? send().then(() => Promise.reject(lostReply())) : undefined,
  () => override(pickId, 'suppress', 'best-bets'));
  const error = rejection(outcome);
  assert.equal(error.recovery, 'unknown');
  assert.equal(error.stage, 'pick_update');
  assert.equal(count(requests, 'PATCH picks'), 1);
  assert.equal(count(requests, 'POST pick_promotion_history'), 0);
  const after = await readState(pickId);
  assert.deepEqual(after.history, before.history);
  assertFailureAudit(before, after, 'suppress', 'unknown');
});

test('WORK-2026122292 live-DB condition 1: ordinary scoring reports a conflict and writes nothing when the pick changed', { skip: skipReason }, async () => {
  const score = (pickId: string) =>
    evaluateAllPoliciesEagerAndPersist(pickId, 'system', repositories.picks, repositories.audit, repositories.settlements);
  for (const [kind, change] of Object.entries(INTERVENING_CHANGES)) {
    const { pickId } = await submitQualified(`scoring ${kind}`);
    const before = await readState(pickId);
    let fired = 0;
    const { outcome, requests } = await withFault((method, url, send) => {
      if (!isPickUpdate(method, url) || fired++) return undefined;
      return interveneOnPick(pickId, change).then(send);
    }, () => score(pickId));
    const error = rejection(outcome);
    assert.equal(fired, 1, `${kind}: the change really intervened, and scoring tried once`);
    assert.equal(error.code, 'PROMOTION_CONFLICT', kind);
    assert.equal(requests.filter((made) => made.startsWith('POST')).length, 0, `${kind}: nothing was inserted`);

    const after = await readState(pickId);
    assert.deepEqual(without(after.pick, TRIGGER_COLUMNS), without({ ...before.pick, ...change }, TRIGGER_COLUMNS), kind);
    assert.deepEqual(without(after as unknown as Row, ['pick']), without(before as unknown as Row, ['pick']), kind);
  }

  // An approval change between scoring's read and the save is also a conflict, not a revert.
  const early = await submitQualified('scoring early approval');
  let reads = 0;
  const { outcome } = await withFault((method, url, send) => {
    if (method !== 'GET' || !url.pathname.endsWith('/picks') || !url.searchParams.get('select')?.includes('xmin')) return undefined;
    reads += 1;
    return interveneOnPick(early.pickId, INTERVENING_CHANGES['approval']!).then(send);
  }, () => score(early.pickId));
  assert.equal(rejection(outcome).code, 'PROMOTION_CONFLICT');
  assert.equal(reads, 1);
  assert.equal((await readState(early.pickId)).pick['approval_status'], 'rejected');

  // Control: with no intervening change the same scoring succeeds as before.
  const { pickId } = await submitQualified('scoring unchanged');
  const before = await readState(pickId);
  const scored = await score(pickId);
  const after = await readState(pickId);
  assert.equal(scored.resolvedTarget, after.pick['promotion_target']);
  assert.equal(addedRows(before.history, after.history).length, 3, 'one history row per policy');
});
