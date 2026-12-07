import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// WORK-2026120602: also run the ledger-store tests inside test:ops (they are
// wired through readiness-regression-gate.yml; package.json is held by another lane).
import './readiness-ledger-store.test.js';
import {
  CANONICAL_LEDGER_PATH,
  collectLedger,
  computeObservability,
  computeVerdict,
  measureProofCoverage,
  probeConstitutionConvergence,
  probeDbTripwires,
  DB_TRIPWIRE_VERDICT_STEP,
  probeDeadLetterCount,
  SELECT_PAGE_SIZE,
  probeDeploySha,
  probeCiVerify,
  resolveEffectiveMainHead,
  LEDGER_BOT_EMAIL,
  probeIngestorHealth,
  probeWorkerOutboxHealth,
  bucketStaleProcessingRows,
  STALE_PROCESSING_READ_LIMIT,
  resolveProductionDb,
  wrapReadOnlyClient,
  type DbFilter,
  type GithubReader,
  type ProbeContext,
  type ReadinessDimension,
  type ReadOnlyDb,
  type WorkflowRun,
  type BranchCommit,
} from './readiness-refresh.js';

const NOW = new Date('2026-07-30T12:00:00.000Z');

function minutesAgo(minutes: number): string {
  return new Date(NOW.getTime() - minutes * 60_000).toISOString();
}

function dimension(overrides: Partial<ReadinessDimension>): ReadinessDimension {
  return {
    id: 'x',
    title: 'x',
    blocking: true,
    status: 'pass',
    observed_at: NOW.toISOString(),
    method: { kind: 'repo_scan', source: 'test', query: 'test' },
    evidence: 'test',
    measured: null,
    unreadable_reason: null,
    ...overrides,
  };
}

function stubDb(handlers: {
  rows?: Record<string, Record<string, unknown> | null>;
  counts?: Record<string, number>;
  selected?: Record<string, unknown>[];
  throwOn?: string;
}): ReadOnlyDb {
  const key = (table: string, filters: DbFilter[]) =>
    `${table}|${filters.map((f) => `${f.column}${f.op}${f.value}`).join(',')}`;
  return {
    projectRef: 'zfzdnfwdarxucxtaojxm',
    async latestRow(table, _columns, filters) {
      if (handlers.throwOn === table) throw new Error(`${table} exploded`);
      const rows = handlers.rows ?? {};
      return rows[key(table, filters)] ?? rows[table] ?? null;
    },
    async countRows(table, filters) {
      if (handlers.throwOn === table) throw new Error(`${table} exploded`);
      const counts = handlers.counts ?? {};
      const exact = counts[key(table, filters)];
      return exact ?? 0;
    },
    async selectRows(table, _columns, _filters, limit) {
      if (handlers.throwOn === table) throw new Error(`${table} exploded`);
      return (handlers.selected ?? []).slice(0, limit);
    },
  };
}

/** One dead-letter row, shaped as `selectRows` returns it. */
function deadLetterRow(attemptCount: number, lastError: string | null): Record<string, unknown> {
  return { attempt_count: attemptCount, last_error: lastError };
}

function stubGithub(overrides: Partial<GithubReader> = {}): GithubReader {
  return {
    repo: 'unit-talk/v2',
    async headSha() {
      return 'a'.repeat(40);
    },
    async latestRun() {
      return null;
    },
    async commitsBetween() {
      return null;
    },
    async failedSteps() {
      return [];
    },
    ...overrides,
  };
}

function context(overrides: Partial<ProbeContext> = {}): ProbeContext {
  return {
    now: NOW,
    db: null,
    dbUnavailableReason: 'no db in this test',
    github: null,
    githubUnavailableReason: 'no github in this test',
    repoRoot: process.cwd(),
    ...overrides,
  };
}

function run(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 1,
    head_sha: 'b'.repeat(40),
    status: 'completed',
    conclusion: 'success',
    created_at: minutesAgo(60),
    updated_at: minutesAgo(30),
    html_url: 'https://github.com/unit-talk/v2/actions/runs/1',
    ...overrides,
  };
}

// ── Fail-closed scoring ──────────────────────────────────────────────────────

test('an unreadable blocking dimension is never scored as passing', () => {
  const dimensions = [
    dimension({ id: 'a', status: 'pass' }),
    dimension({ id: 'b', status: 'unknown' }),
  ];
  assert.equal(computeVerdict(dimensions), 'UNKNOWN');
  assert.notEqual(computeVerdict(dimensions), 'GREEN');
  assert.equal(computeObservability(dimensions), 'degraded');
});

test('a measured failure outranks an unreadable dimension — RED is still RED', () => {
  assert.equal(
    computeVerdict([dimension({ id: 'a', status: 'fail' }), dimension({ id: 'b', status: 'unknown' })]),
    'RED',
  );
});

test('a non-blocking gap yields YELLOW, not GREEN', () => {
  assert.equal(
    computeVerdict([dimension({ status: 'pass' }), dimension({ blocking: false, status: 'fail' })]),
    'YELLOW',
  );
});

test('GREEN requires every dimension measured and passing', () => {
  assert.equal(computeVerdict([dimension({}), dimension({ blocking: false })]), 'GREEN');
  assert.equal(computeObservability([dimension({}), dimension({ blocking: false })]), 'complete');
});

// ── Probes record how and when, and degrade to unknown ───────────────────────

test('a probe whose reader is missing records unknown with the reason, not a default', async () => {
  const result = await probeIngestorHealth(context());
  assert.equal(result.status, 'unknown');
  assert.equal(result.observed_at, NOW.toISOString());
  assert.match(result.unreadable_reason ?? '', /no db in this test/);
  assert.equal(result.measured, null);
});

test('a probe whose read throws records unknown, never pass', async () => {
  const result = await probeIngestorHealth(
    context({ db: stubDb({ throwOn: 'system_runs' }), dbUnavailableReason: null }),
  );
  assert.equal(result.status, 'unknown');
  assert.match(result.unreadable_reason ?? '', /system_runs exploded/);
});

test('ingestor health passes only when the cycle and merged offers are both current', async () => {
  const healthy = await probeIngestorHealth(
    context({
      dbUnavailableReason: null,
      db: stubDb({
        rows: {
          system_runs: { status: 'success', started_at: minutesAgo(3) },
          provider_cycle_status: { updated_at: minutesAgo(4) },
          game_results: { created_at: minutesAgo(20) },
        },
      }),
    }),
  );
  assert.equal(healthy.status, 'pass');
  assert.equal(healthy.method.kind, 'supabase_read');
  assert.equal(healthy.measured?.['latest_cycle_age_minutes'], 3);

  const stale = await probeIngestorHealth(
    context({
      dbUnavailableReason: null,
      db: stubDb({
        rows: {
          system_runs: { status: 'failed', started_at: minutesAgo(20_000) },
          provider_cycle_status: { updated_at: minutesAgo(20_000) },
          game_results: { created_at: minutesAgo(30_000) },
        },
      }),
    }),
  );
  assert.equal(stale.status, 'fail');
  assert.match(stale.evidence, /threshold 30m/);
});

async function deadLetterProbe(rows: Record<string, unknown>[], total = rows.length) {
  return probeDeadLetterCount(
    context({
      dbUnavailableReason: null,
      db: stubDb({
        counts: { 'distribution_outbox|statuseqdead_letter': total },
        selected: rows,
      }),
    }),
  );
}

// UTV2-1875 assertion 1. This is the row that made a BLOCKING readiness
// dimension fail in production on 2026-09-09: a governance refusal that
// consumed one attempt, byte-identical in target and last_error to 1,613 rows
// the same probe called governance holds.
test('a governance refusal that consumed an attempt is not a true delivery failure', async () => {
  const result = await deadLetterProbe([
    deadLetterRow(0, "proof-pick-blocked: source 't1-proof' is not a live source"),
    deadLetterRow(1, "proof-pick-blocked: source 't1-proof' is not a live source"),
    deadLetterRow(0, 'stale_pending_operator_review'),
    deadLetterRow(0, 'operator-disposition-2026-06-10: stale posts voided per PM go'),
    deadLetterRow(0, 'governance_public_delivery_suppressed_mode1_predeploy'),
  ]);

  assert.equal(result.status, 'pass');
  assert.equal(result.measured?.['governance_hold_count'], 5);
  assert.equal(result.measured?.['true_failure_count'], 0);
});

// UTV2-1875 assertion 2 -- the fail-open direction, so it is asserted rather
// than assumed. An attempted row whose reason nothing recognises is a failure
// until something classifies it.
test('an attempted dead letter with an unrecognised or absent reason is a true failure', async () => {
  const unrecognised = await deadLetterProbe([
    deadLetterRow(3, 'ECONNRESET talking to discord'),
  ]);
  assert.equal(unrecognised.status, 'fail');
  assert.equal(unrecognised.measured?.['true_failure_count'], 1);

  const noReason = await deadLetterProbe([deadLetterRow(2, null)]);
  assert.equal(noReason.status, 'fail');
  assert.equal(noReason.measured?.['true_failure_count'], 1);
});

// UTV2-1875 assertion 3. The four production rows with a NULL last_error and an
// identical updated_at were never attempted, so whatever they are they are not
// *delivery* failures -- which is why a reason-only rule would also be wrong.
test('a dead letter that was never attempted is never a true failure', async () => {
  const result = await deadLetterProbe([
    deadLetterRow(0, null),
    deadLetterRow(0, ''),
    deadLetterRow(0, 'something nothing recognises'),
  ]);

  assert.equal(result.status, 'pass');
  assert.equal(result.measured?.['unattempted_unclassified_count'], 3);
  assert.equal(result.measured?.['true_failure_count'], 0);
});

// UTV2-1875 assertion 4. Under-reading shrinks true_failure toward zero -- the
// reassuring direction -- so a partial read must not produce a verdict at all.
test('a partial dead-letter read is unreadable, not a pass on the rows that arrived', async () => {
  const result = await deadLetterProbe([deadLetterRow(0, 'stale_pending_operator_review')], 1954);

  assert.equal(result.status, 'unknown');
  assert.match(result.unreadable_reason ?? '', /read 1 of 1954/);
  assert.match(result.unreadable_reason ?? '', /under-count true failures/);
});

test('the dead-letter evidence names the buckets it actually used', async () => {
  const result = await deadLetterProbe([
    deadLetterRow(1, "proof-pick-blocked: source 't1-proof' is not a live source"),
    deadLetterRow(0, null),
    deadLetterRow(1, 'unexplained'),
  ]);

  assert.match(result.evidence, /bucket:governance_hold/);
  assert.match(result.evidence, /bucket:unattempted_unclassified/);
  assert.match(result.evidence, /bucket:true_failure/);
});

// A non-numeric attempt count is not evidence of "never attempted", so it must
// not buy the row a pass.
test('a dead letter with an unusable attempt_count is treated as attempted', async () => {
  const result = await deadLetterProbe([{ last_error: 'unexplained' }]);

  assert.equal(result.status, 'fail');
  assert.equal(result.measured?.['true_failure_count'], 1);
});

// ── stale processing rows: claimable vs unclaimable ──────────────────────────
//
// The defect these cover: this probe used to count every stale `processing` row
// and fail a blocking dimension on the total. 32 of them sit on
// `utv2-1497-canary-*` targets that no worker polls, claims or reaps, so the
// dimension could never pass and a real stuck row changed nothing anyone saw.

/** One stale processing row, shaped as `selectRows` returns it. */
function staleProcessingRow(target: unknown): Record<string, unknown> {
  return { id: 'row', target, updated_at: minutesAgo(60) };
}

function healthyHeartbeat() {
  return { system_runs: { status: 'success', started_at: minutesAgo(1) } };
}

async function outboxProbe(selected: Record<string, unknown>[]) {
  return probeWorkerOutboxHealth(
    context({
      dbUnavailableReason: null,
      db: stubDb({ rows: healthyHeartbeat(), selected }),
    }),
  );
}

test('a governed target is claimable and an ungoverned one is not', () => {
  const buckets = bucketStaleProcessingRows([
    staleProcessingRow('official-picks'),
    staleProcessingRow('best-bets'),
    staleProcessingRow('utv2-1497-canary-a'),
    staleProcessingRow('utv2-1497-canary-b'),
    staleProcessingRow('utv2-1497-canary-a'),
  ]);

  assert.equal(buckets.claimable, 2);
  assert.equal(buckets.unclaimable, 3);
  assert.deepEqual(buckets.unclaimableTargets, ['utv2-1497-canary-a', 'utv2-1497-canary-b']);
});

// Fail-closed: an unreadable target is not evidence that nothing owns the row.
test('a row with a missing or non-string target counts as claimable', () => {
  const buckets = bucketStaleProcessingRows([
    staleProcessingRow(undefined),
    staleProcessingRow(null),
    staleProcessingRow(42),
    {},
  ]);

  assert.equal(buckets.claimable, 4);
  assert.equal(buckets.unclaimable, 0);
});

test('worker/outbox health passes when every stale row is on an ungoverned target', async () => {
  const result = await outboxProbe([
    staleProcessingRow('utv2-1497-canary-a'),
    staleProcessingRow('utv2-1497-canary-b'),
  ]);

  assert.equal(result.status, 'pass');
  assert.equal(result.measured?.['stale_unknown_count'], 2);
  assert.equal(result.measured?.['stale_unknown_claimable_count'], 0);
  assert.equal(result.measured?.['stale_unknown_unclaimable_count'], 2);
});

// The whole point of the repair is that this direction still fails. A probe that
// stopped failing on a real stuck row would be the same defect with the sign flipped.
test('worker/outbox health still fails on one stale row on a governed target', async () => {
  const result = await outboxProbe([
    staleProcessingRow('official-picks'),
    staleProcessingRow('utv2-1497-canary-a'),
  ]);

  assert.equal(result.status, 'fail');
  assert.match(result.evidence, /1 claimable bucket:stale_unknown/);
  assert.equal(result.measured?.['stale_unknown_claimable_count'], 1);
});

test('the unclaimable rows are never hidden — the evidence names their targets', async () => {
  const result = await outboxProbe([staleProcessingRow('utv2-1497-canary-a')]);

  assert.match(result.evidence, /unclaimable=1/);
  assert.match(result.evidence, /utv2-1497-canary-a/);
  assert.deepEqual(result.measured?.['stale_unknown_unclaimable_targets'], ['utv2-1497-canary-a']);
});

test('a stale-processing read that hits its row limit fails rather than partitioning a partial set', async () => {
  const rows = Array.from({ length: STALE_PROCESSING_READ_LIMIT }, () =>
    staleProcessingRow('utv2-1497-canary-a'),
  );
  const result = await outboxProbe(rows);

  assert.equal(result.status, 'fail');
  assert.match(result.evidence, /partition is incomplete/);
});

test('worker/outbox health fails on a stale heartbeat even with an empty queue', async () => {
  const result = await probeWorkerOutboxHealth(
    context({
      dbUnavailableReason: null,
      db: stubDb({ rows: { system_runs: { status: 'success', started_at: minutesAgo(400) } } }),
    }),
  );
  assert.equal(result.status, 'fail');
  assert.match(result.evidence, /worker\.heartbeat/);
});

test('deploy alignment compares the deployed SHA to main HEAD', async () => {
  const aligned = await probeDeploySha(
    context({
      githubUnavailableReason: null,
      github: stubGithub({
        async headSha() {
          return 'c'.repeat(40);
        },
        async latestRun() {
          return run({ head_sha: 'c'.repeat(40) });
        },
      }),
    }),
  );
  assert.equal(aligned.status, 'pass');

  const drifted = await probeDeploySha(
    context({
      githubUnavailableReason: null,
      github: stubGithub({
        async latestRun() {
          return run({ head_sha: 'd'.repeat(40) });
        },
        async commitsBetween() {
          return 285;
        },
      }),
    }),
  );
  assert.equal(drifted.status, 'fail');
  assert.match(drifted.evidence, /285 commits ahead/);
});

test('a tripwire observer that could not run is unknown, never a passing dimension', async () => {
  const result = await probeDbTripwires(
    context({
      githubUnavailableReason: null,
      github: stubGithub({
        async latestRun() {
          return run({ conclusion: 'failure' });
        },
        async failedSteps() {
          return ['Select live DB connection URL (prefer pooler)'];
        },
      }),
    }),
  );
  assert.equal(result.status, 'unknown');
  assert.match(result.unreadable_reason ?? '', /Select live DB connection URL/);
});

test('a red tripwire observer records the failed steps and stays unknown', async () => {
  const result = await probeDbTripwires(
    context({
      githubUnavailableReason: null,
      github: stubGithub({
        async latestRun() {
          return run({ conclusion: 'failure' });
        },
        // Reads like a fired tripwire; the real run behind this case exited 127
        // before executing a single check. Neither reading is provable from here.
        async failedSteps() {
          return ['Run DB health checks'];
        },
      }),
    }),
  );
  assert.equal(result.status, 'unknown');
  assert.match(result.unreadable_reason ?? '', /Run DB health checks/);
  assert.match(result.unreadable_reason ?? '', /cannot distinguish/);
});

test('a run that failed only at the verdict step is a measured tripwire failure, not unknown', async () => {
  const result = await probeDbTripwires(
    context({
      githubUnavailableReason: null,
      github: stubGithub({
        async latestRun() {
          return run({ conclusion: 'failure' });
        },
        async failedSteps() {
          return [DB_TRIPWIRE_VERDICT_STEP];
        },
      }),
    }),
  );
  assert.equal(result.status, 'fail');
  assert.equal(result.unreadable_reason, null);
  assert.match(result.evidence, /executed its checks/);
  assert.match(result.evidence, /Report DB health verdict/);
  assert.deepEqual(result.measured?.failed_steps, [DB_TRIPWIRE_VERDICT_STEP]);
});

test('the verdict step failing alongside another step stays unknown', async () => {
  for (const steps of [
    ['Prove the checks executed', DB_TRIPWIRE_VERDICT_STEP],
    ['Run DB health checks', DB_TRIPWIRE_VERDICT_STEP],
    [],
  ]) {
    const result = await probeDbTripwires(
      context({
        githubUnavailableReason: null,
        github: stubGithub({
          async latestRun() {
            return run({ conclusion: 'failure' });
          },
          async failedSteps() {
            return steps;
          },
        }),
      }),
    );
    assert.equal(result.status, 'unknown', `failed steps ${JSON.stringify(steps)}`);
  }
});

test('the verdict step exists in db-health-tripwire.yml, unconditioned, after the harness and proof steps', () => {
  // The classification above is sound only while this step runs solely after
  // every earlier step succeeded. A rename or an added `if:` must fail here.
  const workflow = fs.readFileSync(
    path.join(process.cwd(), '.github/workflows/db-health-tripwire.yml'),
    'utf8',
  );
  const steps = workflow.split(/\n\s*- name: /).slice(1).map((block) => {
    const [name = '', ...rest] = block.split('\n');
    return { name: name.trim(), body: rest.join('\n') };
  });
  const names = steps.map((step) => step.name);
  const verdictIndex = names.indexOf(DB_TRIPWIRE_VERDICT_STEP);
  assert.ok(verdictIndex >= 0, `no step named "${DB_TRIPWIRE_VERDICT_STEP}" in db-health-tripwire.yml`);
  assert.ok(verdictIndex > names.indexOf('Run DB health checks'), 'verdict step must follow the harness step');
  assert.ok(verdictIndex > names.indexOf('Prove the checks executed'), 'verdict step must follow the proof step');
  assert.ok(names.indexOf('Run DB health checks') >= 0 && names.indexOf('Prove the checks executed') >= 0);
  const verdictBody = steps[verdictIndex]!.body.split(/\n\s*- (?:name|uses):/)[0]!;
  assert.doesNotMatch(verdictBody, /^\s*if:/m, 'verdict step must not carry an if: condition');
});

test('a tripwire observer that has not run recently cannot prove anything', async () => {
  const result = await probeDbTripwires(
    context({
      githubUnavailableReason: null,
      github: stubGithub({
        async latestRun() {
          return run({ conclusion: 'success', updated_at: minutesAgo(60 * 40) });
        },
      }),
    }),
  );
  assert.equal(result.status, 'unknown');
  assert.match(result.unreadable_reason ?? '', /not current/);
});

test('constitutional convergence is recorded unknown rather than reproducing a hand-entered number', async () => {
  const result = await probeConstitutionConvergence(context());
  assert.equal(result.status, 'unknown');
  assert.equal(result.method.kind, 'not_measurable');
  assert.match(result.unreadable_reason ?? '', /no generator/);
});

// ── Ledger assembly ──────────────────────────────────────────────────────────

test('a ledger with no readers at all is UNKNOWN and degraded, never GREEN', async () => {
  const ledger = await collectLedger(context(), { gitHeadSha: 'e'.repeat(40), runUrl: null });
  assert.equal(ledger.verdict, 'UNKNOWN');
  assert.equal(ledger.observability, 'degraded');
  assert.equal(ledger.target.production_target_confirmed, false);
  assert.ok(ledger.unreadable.length > 0);
  for (const entry of ledger.dimensions) {
    assert.ok(entry.observed_at, `${entry.id} must record when it was observed`);
    assert.ok(entry.method.query.length > 0, `${entry.id} must record how it was measured`);
  }
});

test('the ledger carries a per-run generator receipt and freshness contract', async () => {
  const ledger = await collectLedger(context(), { gitHeadSha: 'f'.repeat(40), runUrl: 'https://run' });
  assert.equal(ledger.generator.git_head_sha, 'f'.repeat(40));
  assert.equal(ledger.generator.run_url, 'https://run');
  assert.equal(ledger.freshness.max_age_hours, 24);
  assert.equal(ledger.freshness.hard_stale_hours, 48);
  assert.ok(new Date(ledger.observation_window.started_at).getTime() <= new Date(ledger.generated_at).getTime());
});

// ── Production targeting ─────────────────────────────────────────────────────

test('a staging or unidentified database target yields no handle, so nothing is measured against it', () => {
  assert.equal(resolveProductionDb({}).db, null);
  assert.match(resolveProductionDb({}).reason ?? '', /not present/);

  const staging = resolveProductionDb({
    SUPABASE_URL: 'https://xskgrzbteyqdufktjrjx.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'not-a-real-key',
  });
  assert.equal(staging.db, null);
  assert.match(staging.reason ?? '', /not canonical production/);

  const custom = resolveProductionDb({
    SUPABASE_URL: 'https://db.internal.example.com',
    SUPABASE_SERVICE_ROLE_KEY: 'not-a-real-key',
  });
  assert.equal(custom.db, null);
});

// ── Read-only guarantee ──────────────────────────────────────────────────────

test('the generator source contains no database mutation path', () => {
  const source = fs.readFileSync(new URL('./readiness-refresh.ts', import.meta.url), 'utf8');
  for (const mutation of ['.insert(', '.update(', '.upsert(', '.delete(', '.rpc(']) {
    assert.equal(
      source.includes(mutation),
      false,
      `readiness-refresh.ts must stay read-only against production; found ${mutation}`,
    );
  }
});

test('the read-only wrapper issues select reads and surfaces errors instead of returning empties', async () => {
  const calls: string[] = [];
  const builder = {
    eq(column: string, value: string | number) {
      calls.push(`eq:${column}=${value}`);
      return builder;
    },
    neq() {
      return builder;
    },
    gt(column: string, value: string | number) {
      calls.push(`gt:${column}=${value}`);
      return builder;
    },
    gte() {
      return builder;
    },
    lt() {
      return builder;
    },
    order(column: string) {
      calls.push(`order:${column}`);
      return builder;
    },
    limit(count: number) {
      calls.push(`limit:${count}`);
      return builder;
    },
    then<R>(resolve: (value: { data: Record<string, unknown>[] | null; error: null; count: number }) => R): R {
      return resolve({ data: [{ started_at: 'now' }], error: null, count: 7 });
    },
  };
  const client = {
    from(table: string) {
      calls.push(`from:${table}`);
      return {
        select(columns: string) {
          calls.push(`select:${columns}`);
          return builder;
        },
      };
    },
  };

  const db = wrapReadOnlyClient(client as never, 'zfzdnfwdarxucxtaojxm');
  const row = await db.latestRow('system_runs', 'started_at', [{ column: 'run_type', op: 'eq', value: 'x' }], 'started_at');
  assert.deepEqual(row, { started_at: 'now' });
  assert.deepEqual(calls, ['from:system_runs', 'select:started_at', 'eq:run_type=x', 'order:started_at', 'limit:1']);

  const failing = {
    from() {
      return {
        select() {
          return {
            eq() {
              return this;
            },
            order() {
              return this;
            },
            limit() {
              return this;
            },
            then<R>(resolve: (value: { data: null; error: { message: string } }) => R): R {
              return resolve({ data: null, error: { message: 'permission denied' } });
            },
          };
        },
      };
    },
  };
  await assert.rejects(
    () => wrapReadOnlyClient(failing as never, 'zfzdnfwdarxucxtaojxm').latestRow('picks', 'id', [], 'id'),
    /permission denied/,
  );
});

/**
 * A PostgREST stand-in that behaves like the real one where it matters: every
 * response is capped at `maxRows` whatever `.limit()` asks for, `range` is
 * inclusive, a `head` count reports the whole filtered population, and an
 * unordered read comes back in no stable order (here: rotated per request), as
 * Postgres promises nothing about row order without `ORDER BY`.
 */
function cappedClient(
  population: Record<string, unknown>[],
  options: { maxRows?: number; failOnPage?: number } = {},
) {
  const maxRows = options.maxRows ?? 1000;
  const reads: string[] = [];
  const client = {
    from() {
      return {
        select(_columns: string, selectOptions?: { count?: 'exact'; head?: boolean }) {
          let rows = [...population];
          let window: [number, number] | null = null;
          let limit: number | null = null;
          let ordered = false;
          const builder = {
            eq(column: string, value: string | number) {
              rows = rows.filter((row) => row[column] === value);
              return builder;
            },
            neq() { return builder; },
            gt() { return builder; },
            gte() { return builder; },
            lt() { return builder; },
            order(column: string) {
              rows.sort((a, b) => String(a[column]).localeCompare(String(b[column])));
              ordered = true;
              return builder;
            },
            limit(count: number) {
              limit = count;
              return builder;
            },
            range(from: number, to: number) {
              window = [from, to];
              return builder;
            },
            then<R>(resolve: (value: { data: Record<string, unknown>[] | null; error: { message: string } | null; count: number | null }) => R): R {
              if (selectOptions?.head) return resolve({ data: null, error: null, count: rows.length });
              reads.push(window ? `range:${window[0]}-${window[1]}` : `limit:${limit}`);
              if (options.failOnPage !== undefined && reads.length === options.failOnPage) {
                return resolve({ data: null, error: { message: 'statement timeout' }, count: null });
              }
              const [from, to] = window ?? [0, (limit ?? rows.length) - 1];
              const shift = ordered ? 0 : (reads.length * 337) % Math.max(rows.length, 1);
              const served = [...rows.slice(shift), ...rows.slice(0, shift)];
              return resolve({ data: served.slice(from, Math.min(to + 1, from + maxRows)), error: null, count: null });
            },
          };
          return builder;
        },
      };
    },
  };
  return { client, reads };
}

function deadLetters(count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `dl-${String(index).padStart(5, '0')}`,
    status: 'dead_letter',
    attempt_count: 0,
    last_error: 'stale_pending_operator_review',
  }));
}

// Production on 2026-09-23 held 1954 dead letters and the ledger recorded
// "read 1000 of 1954": one `.limit(20000)` read, silently capped at max-rows.
test('selectRows reads a population larger than the PostgREST row cap in full', async () => {
  const population = deadLetters(1954);
  const { client, reads } = cappedClient(population);
  const db = wrapReadOnlyClient(client as never, 'zfzdnfwdarxucxtaojxm');

  const rows = await db.selectRows('distribution_outbox', 'id', [{ column: 'status', op: 'eq', value: 'dead_letter' }], 20000);

  assert.equal(SELECT_PAGE_SIZE, 1000);
  assert.equal(rows.length, 1954);
  assert.equal(new Set(rows.map((row) => row['id'])).size, 1954, 'no row is read twice');
  assert.deepEqual(reads, ['range:0-999', 'range:1000-1999', 'range:1954-2953']);
});

test('selectRows still reads everything when the server cap is smaller than a page', async () => {
  const { client } = cappedClient(deadLetters(1954), { maxRows: 300 });
  const db = wrapReadOnlyClient(client as never, 'zfzdnfwdarxucxtaojxm');

  const rows = await db.selectRows('distribution_outbox', 'id', [], 20000);

  assert.equal(rows.length, 1954);
  assert.equal(new Set(rows.map((row) => row['id'])).size, 1954);
});

test('selectRows honours its limit exactly', async () => {
  const { client, reads } = cappedClient(deadLetters(1954));
  const db = wrapReadOnlyClient(client as never, 'zfzdnfwdarxucxtaojxm');

  const rows = await db.selectRows('distribution_outbox', 'id', [], 1500);

  assert.equal(rows.length, 1500);
  assert.deepEqual(reads, ['range:0-999', 'range:1000-1499']);
});

test('a failed page rejects the whole read rather than returning the pages before it', async () => {
  const { client } = cappedClient(deadLetters(1954), { failOnPage: 2 });
  const db = wrapReadOnlyClient(client as never, 'zfzdnfwdarxucxtaojxm');

  await assert.rejects(() => db.selectRows('distribution_outbox', 'id', [], 20000), /statement timeout/);
});

test('the dead-letter dimension issues a verdict over a queue larger than the row cap', async () => {
  const { client } = cappedClient(deadLetters(1954));
  const result = await probeDeadLetterCount(
    context({ dbUnavailableReason: null, db: wrapReadOnlyClient(client as never, 'zfzdnfwdarxucxtaojxm') }),
  );

  assert.equal(result.status, 'pass');
  assert.equal(result.unreadable_reason, null);
  assert.equal(result.measured?.['dead_letter_total'], 1954);
});

// ── Repo-scanned dimension ───────────────────────────────────────────────────

test('proof coverage counts only lanes closed inside the window and needs a merge SHA', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'utv2-1626-'));
  const lanes = path.join(root, 'docs', '06_status', 'lanes');
  fs.mkdirSync(lanes, { recursive: true });
  const write = (id: string, status: string, closedAt: string) =>
    fs.writeFileSync(
      path.join(lanes, `${id}.json`),
      JSON.stringify({ issue_id: id, status, closed_at: closedAt }),
    );

  write('UTV2-1', 'done', minutesAgo(60));
  write('UTV2-2', 'done', minutesAgo(60));
  write('UTV2-3', 'done', new Date(NOW.getTime() - 90 * 86_400_000).toISOString());
  write('UTV2-4', 'in_progress', minutesAgo(60));

  const proofDir = path.join(root, 'docs', '06_status', 'proof', 'UTV2-1');
  fs.mkdirSync(proofDir, { recursive: true });
  fs.writeFileSync(path.join(proofDir, 'verification.md'), '## Verification\nMerge SHA: 1234567890abcdef\n');

  const coverage = measureProofCoverage(root, NOW);
  assert.deepEqual(coverage.considered.sort(), ['UTV2-1', 'UTV2-2']);
  assert.deepEqual(coverage.bound, ['UTV2-1']);
  assert.deepEqual(coverage.unbound, ['UTV2-2']);
});

test('the canonical ledger path is the one the gate reads', () => {
  assert.equal(CANONICAL_LEDGER_PATH, 'docs/06_status/readiness/readiness-score.json');
});

// ── WORK-2026120602: "main HEAD" means the newest non-ledger commit ──────────

const CODE_SHA = 'c'.repeat(40);
const LEDGER_SHA_1 = '1'.repeat(40);
const LEDGER_SHA_2 = '2'.repeat(40);

function ledgerCommit(sha: string): BranchCommit {
  return { sha, message: 'ops(readiness): refresh ledger [skip ci]', author_email: LEDGER_BOT_EMAIL };
}

/** main = CODE_SHA, then two bot ledger commits on top (tip = LEDGER_SHA_2). */
function ledgerTopped(overrides: Partial<GithubReader> = {}, files: Record<string, string[]> = {}): GithubReader {
  return stubGithub({
    async headSha() {
      return LEDGER_SHA_2;
    },
    async recentCommits() {
      return [
        ledgerCommit(LEDGER_SHA_2),
        ledgerCommit(LEDGER_SHA_1),
        { sha: CODE_SHA, message: 'feat: merged PR (#1)', author_email: 'dev@example.invalid' },
      ];
    },
    async commitFiles(sha) {
      return files[sha] ?? [CANONICAL_LEDGER_PATH];
    },
    ...overrides,
  });
}

test('effective main head skips bot ledger-only commits and keeps the raw tip on record', async () => {
  const head = await resolveEffectiveMainHead(ledgerTopped());
  assert.equal(head.tip_sha, LEDGER_SHA_2);
  assert.equal(head.effective_sha, CODE_SHA);
  assert.deepEqual(head.skipped_ledger_commits, [LEDGER_SHA_2, LEDGER_SHA_1]);
  assert.deepEqual(head.equivalent_shas, [CODE_SHA, LEDGER_SHA_2, LEDGER_SHA_1]);
});

test('effective main head is fail-closed: a ledger-titled commit touching any other file is not skipped', async () => {
  const head = await resolveEffectiveMainHead(
    ledgerTopped({}, { [LEDGER_SHA_1]: [CANONICAL_LEDGER_PATH, 'apps/api/src/server.ts'] }),
  );
  assert.equal(head.effective_sha, LEDGER_SHA_1);
  assert.deepEqual(head.skipped_ledger_commits, [LEDGER_SHA_2]);
});

test('effective main head is fail-closed: a ledger-titled commit from a non-bot author is not skipped', async () => {
  const head = await resolveEffectiveMainHead(
    ledgerTopped({
      async recentCommits() {
        return [{ ...ledgerCommit(LEDGER_SHA_2), author_email: 'someone@example.invalid' }, ledgerCommit(LEDGER_SHA_1)];
      },
    }),
  );
  assert.equal(head.effective_sha, LEDGER_SHA_2);
  assert.deepEqual(head.skipped_ledger_commits, []);
});

test('effective main head falls back to the raw tip when commits cannot be listed or the listing raced', async () => {
  const noListing = await resolveEffectiveMainHead(stubGithub());
  assert.equal(noListing.effective_sha, 'a'.repeat(40));
  const raced = await resolveEffectiveMainHead(
    ledgerTopped({
      async headSha() {
        return 'f'.repeat(40);
      },
    }),
  );
  assert.equal(raced.effective_sha, 'f'.repeat(40));
});

test('effective main head refuses to guess when the scan window is all ledger commits', async () => {
  await assert.rejects(
    resolveEffectiveMainHead(
      ledgerTopped({
        async recentCommits() {
          return [ledgerCommit(LEDGER_SHA_2), ledgerCommit(LEDGER_SHA_1)];
        },
      }),
    ),
    /beyond the scan window/,
  );
});

test('CI verify passes when green CI ran on the code commit beneath ledger-only commits', async () => {
  const result = await probeCiVerify(
    context({
      githubUnavailableReason: null,
      github: ledgerTopped({
        async latestRun() {
          return run({ head_sha: CODE_SHA, status: 'completed', conclusion: 'success' });
        },
      }),
    }),
  );
  assert.equal(result.status, 'pass');
  assert.equal(result.measured?.['main_sha'], CODE_SHA);
  assert.equal(result.measured?.['main_tip_sha'], LEDGER_SHA_2);
  assert.match(result.evidence, /2 ledger-only refresh commit\(s\)/);
});

test('CI verify still fails when the latest green run is older than the effective head', async () => {
  const result = await probeCiVerify(
    context({
      githubUnavailableReason: null,
      github: ledgerTopped({
        async latestRun() {
          return run({ head_sha: 'e'.repeat(40), status: 'completed', conclusion: 'success' });
        },
      }),
    }),
  );
  assert.equal(result.status, 'fail');
});

test('deploy alignment treats a deploy of the code commit (or a ledger commit above it) as main HEAD', async () => {
  for (const deployed of [CODE_SHA, LEDGER_SHA_1]) {
    const result = await probeDeploySha(
      context({
        githubUnavailableReason: null,
        github: ledgerTopped({
          async latestRun() {
            return run({ head_sha: deployed });
          },
        }),
      }),
    );
    assert.equal(result.status, 'pass', `deploy of ${deployed} should align`);
  }
  const drifted = await probeDeploySha(
    context({
      githubUnavailableReason: null,
      github: ledgerTopped({
        async latestRun() {
          return run({ head_sha: 'e'.repeat(40) });
        },
        async commitsBetween(base, headSha) {
          assert.equal(headSha, CODE_SHA, 'distance is measured to the effective head');
          return 3;
        },
      }),
    }),
  );
  assert.equal(drifted.status, 'fail');
  assert.match(drifted.evidence, /3 commits ahead/);
});
