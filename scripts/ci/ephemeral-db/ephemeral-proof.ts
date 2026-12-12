/**
 * WORK-2026120704 — proof harness for the disposable per-PR database.
 *
 * Runs the SAME live proof suites the staging job runs (`test:db` and
 * `test:t1-proof:live`, read from package.json so the two lists can never drift)
 * against a Supabase stack started on the runner, and records per-suite
 * pass/fail/skip counts. The output is the evidence for the coverage-equivalence
 * question: which suites already prove the same thing on a disposable database,
 * and which are still pinned to the shared staging project.
 *
 * WORK-2026121111: on pull requests this is the required DB proof. `verify`
 * (ci.yml) needs the reusable workflow's jobs and re-checks each suite leg's
 * hash-sealed receipt with `verify-receipt`. Pushes to main keep the shared
 * staging proof.
 *
 * Subcommands:
 *   assert                          refuse unless the target is the loopback ephemeral DB
 *   seed                            upsert the synthetic reference fixtures (same rows as staging)
 *   suites --out <dir> --label <l> [--gate <baseline.json>]
 *                                   run every live suite file, write results.json + summary.md;
 *                                   with --gate, exit 1 when a suite the baseline says passes
 *                                   on a disposable DB no longer passes (a regression)
 *   inventory --since <iso> [--until <iso>] [--out <file>]
 *                                   rows per public table created in the window (direct SQL)
 *   cancel-drill --suite <file> --out <dir>
 *                                   cancellation-recovery acceptance drill (see below)
 *   verify-receipt --dir <d> --label <l> --expect-job <j> --expect-workflow <w> --gate <baseline.json>
 *                                   re-check one leg's receipt from its logs (no DB access)
 */
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrivilegedClient } from '@unit-talk/db/privileged-client-boundary';
import { isLoopbackTarget, readCiContext, sha256, type CiContext } from '../isolated-proof-attestation.js';
import { collectEffectiveEnv } from '../required-db-smoke.js';
import { STAGING_FIXTURES } from '../seed-staging-fixtures.js';
import { assertEphemeralTarget } from './target.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SUITE_SCRIPTS = ['test:db', 'test:t1-proof:live'] as const;
const SUITE_TIMEOUT_MS = 20 * 60 * 1000;
const PARTITION_DAYS_BACK = 365;
const PARTITION_DAYS_AHEAD = 30;
// One deterministic, labelled result fixture (see seed()).
export const RESULT_FIXTURE = {
  event: {
    id: '00000000-0000-4000-8000-000000001886',
    external_id: 'ephemeral-seed-result-fixture',
    event_name: 'Ephemeral seed result fixture (disposable DB only)',
    event_date: '2026-01-01',
    sport_id: 'NBA',
  },
  result: {
    id: '00000000-0000-4000-8000-000000011886',
    event_id: '00000000-0000-4000-8000-000000001886',
    market_key: 'ephemeral-seed-result',
    actual_value: 0,
    source: 'ephemeral-seed',
    sourced_at: '2026-01-01T00:00:00.000Z',
  },
} as const;

export interface SuiteResult {
  file: string;
  exit_code: number | null;
  tests: number;
  pass: number;
  fail: number;
  skipped: number;
  cancelled: number;
  duration_ms: number;
  /** pass = at least one test ran and every test passed: no skips, no failures, no cancellations. */
  outcome: 'pass' | 'fail' | 'skipped-all' | 'skipped-some' | 'error';
  /** Failure text that names the staging project or demands https/staging: pinned, not broken. */
  pinned_to_staging: boolean;
  first_failure: string | null;
}

export interface Baseline {
  /** Suites proven to pass on a disposable DB. Any of them not passing is a regression. */
  must_pass: string[];
  /** Suites known not to pass yet on a disposable DB, with the reason (coverage gaps). */
  known_gaps: Record<string, string>;
  /**
   * must_pass suites that pass on an empty DB but not yet on the populated
   * previous-release DB (upgrade leg), with the reason. Not gated on that leg only.
   */
  populated_known_gaps?: Record<string, string>;
  /** Fail-closed population floors for the upgrade leg. */
  population?: { min_rows: Record<string, number> };
  /**
   * must_pass suites whose copy AT THE PRODUCTION SHA cannot target the disposable
   * database (its target guard predates the change that re-pointed it), with the
   * reason. Exempts only the population requirement that the production copy pass
   * while seeding the upgrade leg. It never excuses the gate: the PR-head copy is
   * still gated on both legs. An exemption whose suite passes during population is
   * reported as stale, so it is removed once production catches up.
   */
  population_exempt?: Record<string, string>;
}

export interface PopulationVerdict { ok: boolean; problems: string[]; notices?: string[] }

/**
 * Fail-closed check that the upgrade leg's DB really holds representative data
 * written by production code, instead of trusting a population loop that swallows
 * suite failures. Pure, so the absent-population case is unit-tested.
 *   rows:              exact row counts per table after population
 *   populateResults:   per-suite outcome of the population run (file -> pass|fail)
 *   productionSuites:  live suite files that exist at the production SHA
 */
export function assessPopulation(
  rows: Record<string, number>,
  populateResults: Map<string, 'pass' | 'fail'>,
  productionSuites: string[],
  baseline: Baseline,
): PopulationVerdict {
  const problems: string[] = [];
  const floors = baseline.population?.min_rows ?? {};
  if (Object.keys(floors).length === 0) problems.push('baseline.population.min_rows is empty: nothing would prove population (fail-closed)');
  for (const [table, min] of Object.entries(floors)) {
    const n = rows[table] ?? 0;
    if (n < min) problems.push(`${table}: ${n} row(s) after population, floor is ${min}`);
  }
  if (populateResults.size === 0) problems.push('no population results recorded: the population step did not run any suite');
  if (productionSuites.length === 0) problems.push('production-suite inventory is empty: cannot prove every production suite ran (fail-closed)');
  for (const file of productionSuites) {
    if (!populateResults.has(file)) problems.push(`no population result recorded for production suite ${file} (partial results)`);
  }
  const excused = baseline.populated_known_gaps ?? {};
  const exempt = baseline.population_exempt ?? {};
  const notices: string[] = [];
  for (const file of Object.keys(exempt)) {
    if (!baseline.must_pass.includes(file)) problems.push(`population_exempt ${file} is not in must_pass (an exemption may only narrow population, never widen the gate)`);
  }
  for (const file of baseline.must_pass) {
    if (!productionSuites.includes(file) || file in excused) continue;
    const outcome = populateResults.get(file);
    if (file in exempt) {
      if (outcome === 'pass') notices.push(`population_exempt ${file} now passes on production code: remove the exemption`);
      continue;
    }
    if (outcome !== 'pass') problems.push(`population suite ${file} ${outcome === 'fail' ? 'FAILED (failed, skipped, or ran no tests)' : 'did not run'} on production code`);
  }
  return { ok: problems.length === 0, problems, notices };
}

export interface GateVerdict {
  regressions: Array<{ file: string; outcome: SuiteResult['outcome'] | 'missing'; first_failure: string | null }>;
  /** Suites outside the baseline that now pass: candidates to promote into must_pass. */
  promotable: string[];
  /** Live suites the baseline does not mention at all (new suites must be classified). */
  unclassified: string[];
}

export type CleanupStatus = 'PASS' | 'FAIL' | 'PENDING';

/**
 * Exit verdict of the cancellation drill. Both results stay visible in the report;
 * the drill fails when recovery fails OR bounded cleanup ran and failed. PENDING
 * (no cleanup command exists yet) is reported, never counted as PASS, and does not
 * fail the job on its own.
 */
export function drillVerdict(r: { recovery: 'PASS' | 'FAIL'; bounded_cleanup: CleanupStatus }): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (r.recovery !== 'PASS') reasons.push('recovery FAIL: the next run did not pass after the cancelled one');
  if (r.bounded_cleanup === 'FAIL') reasons.push('bounded_cleanup FAIL: run-scoped cleanup failed or touched rows outside the abandoned window');
  return { pass: reasons.length === 0, reasons };
}

/** Compare one run's results with the committed baseline. Pure, so it is unit-tested. */
export function gate(results: SuiteResult[], baseline: Baseline, opts: { populated?: boolean } = {}): GateVerdict {
  const byFile = new Map(results.map((r) => [r.file, r]));
  const known = new Set([...baseline.must_pass, ...Object.keys(baseline.known_gaps)]);
  const populatedGaps = opts.populated ? baseline.populated_known_gaps ?? {} : {};
  const regressions = baseline.must_pass
    .filter((file) => !(file in populatedGaps))
    .map((file) => ({ file, r: byFile.get(file) }))
    .filter(({ r }) => !r || r.outcome !== 'pass')
    .map(({ file, r }) => ({ file, outcome: r?.outcome ?? ('missing' as const), first_failure: r?.first_failure ?? null }));
  const promotable = results.filter((r) => r.outcome === 'pass' && !baseline.must_pass.includes(r.file)).map((r) => r.file);
  const unclassified = results.filter((r) => !known.has(r.file)).map((r) => r.file);
  return { regressions, promotable, unclassified };
}

/**
 * WORK-2026121111: the gate fails on a regression AND on an unclassified suite.
 * A suite added to `test:t1-proof:live` but to neither `must_pass` nor
 * `known_gaps` used to print a warning and pass, so a required DB proof could
 * silently stop gating a new suite. Now it must be classified first.
 */
export function gateFails(verdict: GateVerdict): string[] {
  return [
    ...verdict.regressions.map((r) => `regression: ${r.file} (${r.outcome})`),
    ...verdict.unclassified.map((f) => `unclassified live suite: ${f} (add it to must_pass or known_gaps in baseline.json)`),
  ];
}

// ── WORK-2026121111: hash-sealed, run-bound receipt for an ephemeral leg ──────
//
// The shared staging proof is re-checked by `verify` through
// ci-db-proof-receipt/v2 (scripts/ci/isolated-proof-attestation.ts). That
// verifier requires a positively identified staging project ref, which a
// loopback database cannot have by construction, so the ephemeral legs get
// their own receipt with the same guarantees, built from the same primitives:
//   - bound to the run id, attempt, SHA, repository, workflow and job;
//   - sealed by receipt_sha256 over every other field;
//   - every suite's log is hashed, and `verify` re-derives each outcome from the
//     log itself and re-runs the gate against baseline.json at its own checkout,
//     so nothing the producer declares (counts, outcomes, verdict) is trusted.

export const EPHEMERAL_RECEIPT_SCHEMA = 'ephemeral-db-proof-receipt/v1';

export interface EphemeralReceiptSuite {
  file: string;
  /** Relative to the receipt's directory: always `logs/<basename>.log`. */
  log: string;
  log_sha256: string;
  exit_code: number | null;
  outcome: SuiteResult['outcome'];
}

export interface EphemeralReceipt {
  schema: typeof EPHEMERAL_RECEIPT_SCHEMA;
  label: string;
  repository: string | null;
  workflow: string | null;
  workflow_ref: string | null;
  github_run_id: string | null;
  github_run_attempt: string | null;
  github_job: string | null;
  github_sha: string | null;
  observed_host: string | null;
  suites: EphemeralReceiptSuite[];
  receipt_sha256?: string;
}

/**
 * One log per suite, keyed on the FULL repo-relative path. Keying on the basename
 * collided: apps/api and apps/worker both carry
 * t1-proof-work-2026103007-human-capper-delivery-live.test.ts, so the second
 * suite overwrote the first one's log (found by verify-receipt on its first real
 * run, #1919).
 */
export function suiteLogPath(file: string): string {
  return `logs/${file.replace(/[\\/]/gu, '__')}.log`;
}

function hostOf(url: string | undefined): string | null {
  try {
    return url ? new URL(url).hostname : null;
  } catch {
    return null;
  }
}

export function buildEphemeralReceipt(input: {
  label: string;
  supabaseUrl: string | undefined;
  results: SuiteResult[];
  logs: Map<string, string>;
  ci?: CiContext;
}): EphemeralReceipt {
  const ci = input.ci ?? readCiContext();
  const receipt: EphemeralReceipt = {
    schema: EPHEMERAL_RECEIPT_SCHEMA,
    label: input.label,
    repository: ci.repository,
    workflow: ci.workflow,
    workflow_ref: ci.workflowRef,
    github_run_id: ci.runId,
    github_run_attempt: ci.runAttempt,
    github_job: ci.job,
    github_sha: ci.sha,
    observed_host: hostOf(input.supabaseUrl),
    suites: input.results.map((r) => ({
      file: r.file,
      log: suiteLogPath(r.file),
      log_sha256: sha256(input.logs.get(r.file) ?? ''),
      exit_code: r.exit_code,
      outcome: r.outcome,
    })),
  };
  receipt.receipt_sha256 = sha256(JSON.stringify(receipt));
  return receipt;
}

/**
 * Verify an ephemeral receipt in the job that consumes it. Pure; fails closed.
 *   raw:           the receipt text
 *   readLog:       reads a log by its receipt-relative path (null when absent)
 *   expectedFiles: the live suite list at the verifier's own checkout
 */
export function verifyEphemeralReceipt(
  raw: string,
  readLog: (relative: string) => string | null,
  opts: {
    label: string;
    expectedJob: string;
    expectedWorkflow: string;
    expectedFiles: string[];
    baseline: Baseline;
    ci?: CiContext;
  },
): { ok: boolean; reason: string } {
  const ci = opts.ci ?? readCiContext();
  if (!ci.runId || !ci.sha) {
    return { ok: false, reason: 'cannot verify an ephemeral DB proof outside GitHub Actions: no GITHUB_RUN_ID/GITHUB_SHA to bind against' };
  }
  let receipt: EphemeralReceipt;
  try {
    receipt = JSON.parse(raw) as EphemeralReceipt;
  } catch {
    return { ok: false, reason: 'receipt is not valid JSON' };
  }
  if (!receipt || receipt.schema !== EPHEMERAL_RECEIPT_SCHEMA) {
    return { ok: false, reason: `receipt schema is not ${EPHEMERAL_RECEIPT_SCHEMA}` };
  }
  const { receipt_sha256: declared, ...unsealed } = receipt;
  if (!declared || sha256(JSON.stringify(unsealed)) !== declared) {
    return { ok: false, reason: 'receipt_sha256 does not match the receipt contents (modified receipt)' };
  }

  const mismatches: string[] = [];
  if (receipt.label !== opts.label) mismatches.push('label');
  if (receipt.github_run_id !== ci.runId) mismatches.push('github_run_id');
  if (receipt.github_run_attempt !== ci.runAttempt) mismatches.push('github_run_attempt');
  if (receipt.github_sha !== ci.sha) mismatches.push('github_sha');
  if (ci.repository && receipt.repository !== ci.repository) mismatches.push('repository');
  if (receipt.workflow !== opts.expectedWorkflow) mismatches.push('workflow');
  if (receipt.github_job !== opts.expectedJob) mismatches.push('github_job');
  if (mismatches.length > 0) {
    return {
      ok: false,
      reason: `receipt is not bound to this run (mismatched: ${mismatches.join(', ')}). Expected ${opts.label}/${opts.expectedJob} in run ${ci.runId} attempt ${ci.runAttempt ?? '?'} @ ${ci.sha}`,
    };
  }

  // The target: a literal loopback database, never a hosted project.
  const host = receipt.observed_host;
  if (!host || !isLoopbackTarget(`http://${host.includes(':') ? `[${host.replace(/^\[|\]$/gu, '')}]` : host}`)) {
    return { ok: false, reason: `receipt target ${host ?? 'unknown'} is not a literal loopback database` };
  }

  // Every live suite at this checkout ran, exactly once, and no other.
  const recorded = (receipt.suites ?? []).map((s) => s.file);
  const missing = opts.expectedFiles.filter((f) => !recorded.includes(f));
  const extra = recorded.filter((f) => !opts.expectedFiles.includes(f));
  if (recorded.length === 0 || missing.length > 0 || extra.length > 0 || new Set(recorded).size !== recorded.length) {
    return { ok: false, reason: `receipt suite list does not match the live suites at this commit (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'})` };
  }

  const logPaths = receipt.suites.map((s) => s.log);
  if (new Set(logPaths).size !== logPaths.length) {
    return { ok: false, reason: 'two suites share one log path, so one log overwrote another' };
  }

  // Re-derive every outcome from its hashed log; never trust the declared one.
  const results: SuiteResult[] = [];
  for (const s of receipt.suites) {
    if (s.log !== suiteLogPath(s.file)) return { ok: false, reason: `suite ${s.file} names an unexpected log path ${s.log}` };
    const log = readLog(s.log);
    if (log === null) return { ok: false, reason: `log ${s.log} for ${s.file} is missing` };
    if (sha256(log) !== s.log_sha256) return { ok: false, reason: `log ${s.log} does not match its recorded hash (edited log)` };
    const counts = parseNodeTestSummary(log);
    const derived = classifySuite(log, s.exit_code, counts);
    if (derived.outcome !== s.outcome) {
      return { ok: false, reason: `${s.file}: declared outcome ${s.outcome}, but its log shows ${derived.outcome}` };
    }
    results.push({ file: s.file, exit_code: s.exit_code, ...counts, duration_ms: 0, ...derived });
  }

  const failures = gateFails(gate(results, opts.baseline, { populated: opts.label === 'upgrade' }));
  if (failures.length > 0) return { ok: false, reason: `gate re-derived from the logs fails: ${failures.join('; ')}` };
  return {
    ok: true,
    reason: `ephemeral ${opts.label} proof verified: run ${ci.runId} attempt ${ci.runAttempt ?? '1'} @ ${ci.sha}, loopback ${host}, ${results.length} suites re-derived from their logs, gate passes`,
  };
}

/** Live suite files in run order, read from the same package.json scripts staging runs. */
export function liveSuiteFiles(packageJson: { scripts?: Record<string, string> }): string[] {
  const files: string[] = [];
  for (const name of SUITE_SCRIPTS) {
    const script = packageJson.scripts?.[name] ?? '';
    for (const match of script.matchAll(/tsx --test (\S+)/gu)) {
      if (match[1] && !files.includes(match[1])) files.push(match[1]);
    }
  }
  return files;
}

const PIN_SIGNALS = [
  /xskgrzbteyqdufktjrjx/u,
  /approved staging/iu,
  /authorized staging/iu,
  /not the approved staging project/iu,
  /'https:'/u,
];

/** Parse node:test TAP/spec summary lines from one file's output. */
export function parseNodeTestSummary(output: string): Pick<SuiteResult, 'tests' | 'pass' | 'fail' | 'skipped' | 'cancelled'> {
  const read = (label: string): number => {
    const all = [...output.matchAll(new RegExp(`^(?:# |ℹ )${label} (\\d+)\\s*$`, 'gmu'))];
    const last = all.at(-1);
    return last ? Number(last[1]) : 0;
  };
  return { tests: read('tests'), pass: read('pass'), fail: read('fail'), skipped: read('skipped'), cancelled: read('cancelled') };
}

export function classifySuite(output: string, exitCode: number | null, counts: ReturnType<typeof parseNodeTestSummary>): Pick<SuiteResult, 'outcome' | 'pinned_to_staging' | 'first_failure'> {
  const failing = output.split('\n').find((line) => /^\s*not ok \d+/u.test(line)) ?? null;
  const errorLine =
    output.split('\n').find((line) => /AssertionError|Error:|error:/u.test(line))?.trim().slice(0, 300) ?? null;
  const failed = exitCode !== 0 || counts.fail > 0 || counts.cancelled > 0;
  // A gated suite passes only when it ran at least one test and every test passed.
  // An exit-zero run with no tests, or one that skipped any test, is not a pass.
  const outcome: SuiteResult['outcome'] = counts.tests === 0
    ? 'error'
    : failed
      ? 'fail'
      : counts.skipped === counts.tests
        ? 'skipped-all'
        : counts.skipped > 0 || counts.pass !== counts.tests
          ? 'skipped-some'
          : 'pass';
  const pinned = failed && PIN_SIGNALS.some((re) => re.test(output));
  return { outcome, pinned_to_staging: pinned, first_failure: failed ? (errorLine ?? failing?.trim() ?? null) : null };
}

function env(): Record<string, string | undefined> {
  return { ...collectEffectiveEnv(), ...process.env };
}

function requireTarget(): Record<string, string | undefined> {
  const e = env();
  const verdict = assertEphemeralTarget(e);
  console.log(`[ephemeral-proof] ${verdict.ok ? 'target ok' : 'REFUSED'}: ${verdict.reason}`);
  if (!verdict.ok) process.exit(1);
  return e;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

async function seed(): Promise<void> {
  const e = requireTarget();
  const client = createPrivilegedClient(e['SUPABASE_URL'] as string, e['SUPABASE_SERVICE_ROLE_KEY'] as string, {
    auth: { persistSession: false, autoRefreshToken: false },
  }, 'ephemeral reference seed');
  for (const { table, rows } of STAGING_FIXTURES) {
    const { error } = await client.from(table).upsert(rows, { onConflict: 'id' });
    if (error) throw new Error(`[ephemeral-proof] seed ${table}: ${error.message}`);
    console.log(`[ephemeral-proof] seed ${table}: ${rows.length} row(s)`);
  }
  // The settlement-batch freshness proof (UTV2-1605) refuses a vacuous run: it
  // needs at least one game_results row. On shared staging, earlier writers leave
  // some behind; a fresh disposable database has none, so that one case failed
  // for want of data rather than for a defect. Seed one deterministic, labelled
  // result instead of depending on suite order.
  for (const [table, row] of [['events', RESULT_FIXTURE.event], ['game_results', RESULT_FIXTURE.result]] as const) {
    const { error } = await client.from(table).upsert(row, { onConflict: 'id' });
    if (error) throw new Error(`[ephemeral-proof] seed ${table} result fixture: ${error.message}`);
  }
  console.log('[ephemeral-proof] seed game_results: 1 labelled result fixture');
  // provider_offer_history is partitioned by day. Staging and production get their
  // partitions from scheduled maintenance (staging carries a year of them); a fresh
  // database has none, so a write fails with "no partition ... found for row".
  // Create the same kind of window through the schema's own maintenance function.
  const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
  // The function creates tables, which the service role may not do; call it as the
  // local stack's own superuser over the loopback DB URL the guard already checked.
  const created = psql(
    dbUrl(e),
    `select count(*) from public.ensure_provider_offer_history_partitions('${day(-PARTITION_DAYS_BACK)}'::date, '${day(PARTITION_DAYS_AHEAD)}'::date)`,
  );
  console.log(`[ephemeral-proof] provider_offer_history partitions ensured: ${created} (${day(-PARTITION_DAYS_BACK)}..${day(PARTITION_DAYS_AHEAD)})`);
}

function runSuite(file: string, runId: string): Promise<{ code: number | null; output: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn('pnpm', ['exec', 'tsx', '--test', '--test-reporter=tap', file], {
      cwd: ROOT,
      env: { ...process.env, CI_FIXTURE_RUN_ID: runId },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => { output += String(d); });
    child.stderr.on('data', (d) => { output += String(d); });
    const timer = setTimeout(() => child.kill('SIGKILL'), SUITE_TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output, ms: Date.now() - started });
    });
  });
}

function markdown(label: string, results: SuiteResult[]): string {
  const sum = (k: 'tests' | 'pass' | 'fail' | 'skipped') => results.reduce((n, r) => n + r[k], 0);
  const lines = [
    `## Ephemeral DB proof — ${label}`,
    '',
    `Suites: ${results.length} · pass ${results.filter((r) => r.outcome === 'pass').length} · fail ${results.filter((r) => r.outcome === 'fail' || r.outcome === 'error').length} (pinned to staging ${results.filter((r) => r.pinned_to_staging).length}) · all-skipped ${results.filter((r) => r.outcome === 'skipped-all').length} · partly-skipped ${results.filter((r) => r.outcome === 'skipped-some').length}`,
    `Tests: ${sum('tests')} · pass ${sum('pass')} · fail ${sum('fail')} · skipped ${sum('skipped')}`,
    '',
    '| Suite | Outcome | Tests | Pass | Fail | Skip | Pinned | First failure |',
    '|---|---|---|---|---|---|---|---|',
    ...results.map((r) => `| \`${r.file}\` | ${r.outcome} | ${r.tests} | ${r.pass} | ${r.fail} | ${r.skipped} | ${r.pinned_to_staging ? 'yes' : ''} | ${(r.first_failure ?? '').replace(/\|/gu, '\\|')} |`),
    '',
  ];
  return lines.join('\n');
}

async function suites(args: string[]): Promise<void> {
  const targetEnv = requireTarget();
  const out = flag(args, 'out') ?? '.out/ephemeral';
  const label = flag(args, 'label') ?? 'fresh';
  const only = flag(args, 'only');
  mkdirSync(path.join(ROOT, out, 'logs'), { recursive: true });
  const packageJson = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const files = liveSuiteFiles(packageJson).filter((f) => !only || f === only);
  const runId = `ephemeral-${label}-${process.env['GITHUB_RUN_ID'] ?? 'local'}-${process.env['GITHUB_RUN_ATTEMPT'] ?? '0'}`;
  const results: SuiteResult[] = [];
  const logs = new Map<string, string>();
  for (const file of files) {
    const { code, output, ms } = await runSuite(file, runId);
    logs.set(file, output);
    writeFileSync(path.join(ROOT, out, suiteLogPath(file)), output);
    const counts = parseNodeTestSummary(output);
    const result: SuiteResult = { file, exit_code: code, ...counts, duration_ms: ms, ...classifySuite(output, code, counts) };
    results.push(result);
    console.log(`[ephemeral-proof] ${label} ${result.outcome.padEnd(11)} ${file} (${counts.pass}/${counts.tests}, ${Math.round(ms / 1000)}s)${result.pinned_to_staging ? ' [pinned to staging]' : ''}`);
    if (result.outcome === 'fail' || result.outcome === 'error') {
      // Artifacts are not always reachable by reviewers; the log carries the evidence too.
      const failing = output.split('\n').filter((line) => /not ok|Error|error:|expected|actual|!==|assert/u.test(line)).slice(0, 40);
      console.log(`::group::${file} failure detail`);
      console.log(failing.join('\n'));
      console.log('::endgroup::');
    }
  }
  writeFileSync(path.join(ROOT, out, `results-${label}.json`), `${JSON.stringify({ label, run_id: runId, sha: process.env['GITHUB_SHA'] ?? null, results }, null, 2)}\n`);
  // Written for every full run (gated or not), so `verify` can re-derive the verdict.
  if (!only) {
    const receipt = buildEphemeralReceipt({ label, supabaseUrl: targetEnv['SUPABASE_URL'], results, logs });
    writeFileSync(path.join(ROOT, out, `receipt-${label}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
  }
  const md = markdown(label, results);
  writeFileSync(path.join(ROOT, out, `summary-${label}.md`), md);
  if (process.env['GITHUB_STEP_SUMMARY']) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], md);

  const gatePath = flag(args, 'gate');
  if (!gatePath || only) return;
  const baseline = JSON.parse(readFileSync(path.join(ROOT, gatePath), 'utf8')) as Baseline;
  const verdict = gate(results, baseline, { populated: label === 'upgrade' });
  writeFileSync(path.join(ROOT, out, `gate-${label}.json`), `${JSON.stringify(verdict, null, 2)}\n`);
  const excused = label === 'upgrade' ? Object.keys(baseline.populated_known_gaps ?? {}).length : 0;
  const lines = [`### Regression gate (${label})`, ''];
  lines.push(verdict.regressions.length === 0
    ? `PASS: all ${baseline.must_pass.length - excused} gated baseline suites pass on the disposable database${excused ? ` (${excused} population-sensitive suite(s) not gated on this leg)` : ''}.`
    : `FAIL: ${verdict.regressions.length} baseline suite(s) regressed.`);
  for (const r of verdict.regressions) lines.push(`- REGRESSION \`${r.file}\` (${r.outcome}) ${r.first_failure ?? ''}`);
  for (const f of verdict.promotable) lines.push(`- now passes, not yet in baseline: \`${f}\``);
  for (const f of verdict.unclassified) lines.push(`- unclassified live suite (add to must_pass or known_gaps): \`${f}\``);
  const gateMd = `${lines.join('\n')}\n`;
  if (process.env['GITHUB_STEP_SUMMARY']) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], gateMd);
  console.log(gateMd);
  for (const r of verdict.regressions) console.log(`::error title=ephemeral-db regression (${label})::${r.file} ${r.outcome}`);
  for (const f of verdict.unclassified) console.log(`::error title=ephemeral-db unclassified suite (${label})::${f} is in no baseline list`);
  if (gateFails(verdict).length > 0) process.exit(1);
}

/**
 * WORK-2026121111: `verify` re-checks an ephemeral leg's receipt. Holds no
 * database credential: it reads the downloaded artifact, this checkout's
 * package.json and baseline.json, and the GITHUB_* values of its own run.
 */
function verifyReceiptCommand(args: string[]): void {
  const dir = flag(args, 'dir');
  const label = flag(args, 'label');
  const job = flag(args, 'expect-job');
  const workflow = flag(args, 'expect-workflow');
  const gatePath = flag(args, 'gate');
  if (!dir || !label || !job || !workflow || !gatePath) {
    throw new Error('verify-receipt needs --dir, --label, --expect-job, --expect-workflow and --gate');
  }
  const receiptPath = path.join(dir, `receipt-${label}.json`);
  if (!existsSync(receiptPath)) throw new Error(`receipt ${receiptPath} is missing (fail-closed)`);
  const packageJson = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const baseline = JSON.parse(readFileSync(path.join(ROOT, gatePath), 'utf8')) as Baseline;
  const verdict = verifyEphemeralReceipt(
    readFileSync(receiptPath, 'utf8'),
    (relative) => {
      const p = path.join(dir, relative);
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    },
    { label, expectedJob: job, expectedWorkflow: workflow, expectedFiles: liveSuiteFiles(packageJson), baseline },
  );
  console.log(`[ephemeral-proof] verify-receipt ${label}: ${verdict.ok ? 'PASS' : 'FAIL'}: ${verdict.reason}`);
  if (!verdict.ok) {
    console.log(`::error title=ephemeral DB proof receipt (${label})::${verdict.reason}`);
    process.exit(1);
  }
}

async function populationAssert(args: string[]): Promise<void> {
  const e = requireTarget();
  const db = dbUrl(e);
  const resultsPath = flag(args, 'results');
  const gatePath = flag(args, 'gate');
  const out = flag(args, 'out') ?? '.out/ephemeral';
  const suitesFrom = flag(args, 'production-suites');
  if (!resultsPath || !gatePath) throw new Error('--results and --gate are required');
  if (!existsSync(resultsPath)) throw new Error(`population results ${resultsPath} are missing (fail-closed)`);
  const baseline = JSON.parse(readFileSync(path.join(ROOT, gatePath), 'utf8')) as Baseline;
  const populateResults = new Map<string, 'pass' | 'fail'>();
  for (const line of readFileSync(resultsPath, 'utf8').split('\n')) {
    const m = /^(pass|fail) (\S+)$/u.exec(line.trim());
    if (m) populateResults.set(m[2] as string, m[1] as 'pass' | 'fail');
  }
  // The inventory is captured independently of the results (from the production
  // SHA's package.json) and is mandatory: never derived from the results file.
  if (!suitesFrom) throw new Error('--production-suites is required (fail-closed)');
  if (!existsSync(suitesFrom)) throw new Error(`production-suite inventory ${suitesFrom} is missing (fail-closed)`);
  const productionSuites = readFileSync(suitesFrom, 'utf8').split(/\s+/u).filter(Boolean);
  if (productionSuites.length === 0) throw new Error(`production-suite inventory ${suitesFrom} is empty (fail-closed)`);
  const rows: Record<string, number> = {};
  for (const table of Object.keys(baseline.population?.min_rows ?? {})) {
    if (!/^[a-z0-9_]+$/u.test(table)) throw new Error(`bad table name ${table}`);
    const exists = psql(db, `select to_regclass('public.${table}') is not null`) === 't';
    rows[table] = exists ? Number(psql(db, `select count(*) from public."${table}"`)) : 0;
  }
  const verdict = assessPopulation(rows, populateResults, productionSuites, baseline);
  mkdirSync(path.join(ROOT, out), { recursive: true });
  writeFileSync(path.join(ROOT, out, 'population.json'), `${JSON.stringify({ rows, populate_results: Object.fromEntries(populateResults), ...verdict }, null, 2)}\n`);
  const md = [`### Population assertion (upgrade leg)`, '', verdict.ok ? `PASS: production-code population meets every floor and every gated suite passed during population${Object.keys(baseline.population_exempt ?? {}).length ? ` (${Object.keys(baseline.population_exempt ?? {}).length} suite(s) exempt from population only, still gated on this leg from the PR head)` : ''}.` : `FAIL: ${verdict.problems.length} problem(s).`,
    ...verdict.problems.map((p) => `- ${p}`), ...(verdict.notices ?? []).map((n) => `- notice: ${n}`), '', '| table | rows | floor |', '|---|---:|---:|',
    ...Object.entries(baseline.population?.min_rows ?? {}).map(([t, min]) => `| ${t} | ${rows[t] ?? 0} | ${min} |`)].join('\n');
  if (process.env['GITHUB_STEP_SUMMARY']) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], `${md}\n`);
  console.log(md);
  for (const n of verdict.notices ?? []) console.log(`::notice title=ephemeral-db population::${n}`);
  if (!verdict.ok) {
    for (const p of verdict.problems) console.log(`::error title=ephemeral-db population::${p}`);
    process.exit(1);
  }
}

function psql(dbUrl: string, sql: string): string {
  const r = spawnSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-tA', '-c', sql], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr}`);
  return r.stdout.trim();
}

/** Rows created in [since, until) per public table that has created_at (partition children excluded). */
export function inventoryRows(dbUrl: string, since: string, until: string | null): Record<string, number> {
  const tables = psql(
    dbUrl,
    `select c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
     join pg_attribute a on a.attrelid=c.oid and a.attname='created_at' and not a.attisdropped
     where n.nspname='public' and c.relkind in ('r','p') and not c.relispartition order by 1`,
  ).split('\n').filter(Boolean);
  const counts: Record<string, number> = {};
  for (const t of tables) {
    if (!/^[a-z0-9_]+$/u.test(t)) continue;
    const bound = until ? ` and created_at < '${until}'::timestamptz` : '';
    const n = Number(psql(dbUrl, `select count(*) from public."${t}" where created_at >= '${since}'::timestamptz${bound}`));
    if (n > 0) counts[t] = n;
  }
  return counts;
}

function dbUrl(e: Record<string, string | undefined>): string {
  const url = e['SUPABASE_DB_URL'];
  if (!url) throw new Error('SUPABASE_DB_URL (loopback) is required');
  return url;
}

function inventory(args: string[]): void {
  const e = requireTarget();
  const since = flag(args, 'since');
  if (!since) throw new Error('--since is required');
  const counts = inventoryRows(dbUrl(e), since, flag(args, 'until') ?? null);
  const text = `${JSON.stringify(counts, null, 2)}\n`;
  const out = flag(args, 'out');
  if (out) writeFileSync(out, text);
  process.stdout.write(text);
}

/**
 * Cancellation-recovery acceptance drill (Griff, 2026-12-07):
 *  1. start a suite, wait until it has written rows, then SIGKILL it (no cleanup runs);
 *  2. record exactly what the abandoned run left behind (rows created in its window);
 *  3. run the suite again with a new run id: it must pass with no manual cleanup;
 *  4. if a run-scoped cleanup exists (EPHEMERAL_RUN_CLEANUP_CMD, built by
 *     WORK-2026120701 / Stage D), run it for the abandoned window and assert it
 *     removes only that window's rows and leaves the second run's rows intact.
 *     Until then step 4 reports PENDING and the drill says so; it never passes it.
 */
const DRILL_FETCH_DELAY_MS = 400;

/**
 * `--import` of an inline module that delays every global fetch by
 * DRILL_FETCH_DELAY_MS. Child test processes inherit NODE_OPTIONS, so the
 * Supabase client in the abandoned suite is slowed without editing the suite.
 */
export function drillLatencyImport(): string {
  const code =
    'const o=globalThis.fetch;const d=Number(process.env.DRILL_FETCH_DELAY_MS||0);' +
    'globalThis.fetch=async(...a)=>{await new Promise(r=>setTimeout(r,d));return o(...a)};';
  return `--import data:text/javascript,${encodeURIComponent(code)}`;
}

export interface CancellationEvidenceInput {
  wrote: boolean;
  exitedBeforeKill: boolean;
  exitSignal: string | null;
}

/**
 * The drill counts as a cancellation only if the writing suite had written rows,
 * was still running when the drill sent SIGKILL, and then died of that SIGKILL.
 */
export function cancellationEvidence(input: CancellationEvidenceInput): { interrupted: boolean; reason: string } {
  if (!input.wrote) return { interrupted: false, reason: 'the suite wrote no rows before the kill window ended' };
  if (input.exitedBeforeKill) return { interrupted: false, reason: 'the suite exited on its own before the drill killed it' };
  if (input.exitSignal !== 'SIGKILL') {
    return { interrupted: false, reason: `the suite did not die of the drill's SIGKILL (exit signal ${input.exitSignal ?? 'none'})` };
  }
  return { interrupted: true, reason: 'killed by the drill mid-run after writing rows' };
}

async function cancelDrill(args: string[]): Promise<void> {
  const e = requireTarget();
  const db = dbUrl(e);
  const suite = flag(args, 'suite');
  const out = flag(args, 'out') ?? '.out/ephemeral';
  if (!suite) throw new Error('--suite is required');
  mkdirSync(path.join(ROOT, out), { recursive: true });
  const report: Record<string, unknown> = { suite };

  const t0 = psql(db, 'select now()');
  // The abandoned run gets injected HTTP latency so it is reliably still running when
  // the drill kills it: unslowed, a short suite can finish before the row poll sees
  // its writes, which is not a cancellation. Its requests and writes are unchanged.
  const child = spawn('pnpm', ['exec', 'tsx', '--test', suite], {
    cwd: ROOT,
    env: {
      ...process.env,
      CI_FIXTURE_RUN_ID: `ephemeral-abandoned-${Date.now()}`,
      DRILL_FETCH_DELAY_MS: String(DRILL_FETCH_DELAY_MS),
      NODE_OPTIONS: `${process.env['NODE_OPTIONS'] ?? ''} ${drillLatencyImport()}`.trim(),
    },
    stdio: 'ignore',
    detached: true,
  });
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const exited = new Promise<void>((resolve) => {
    child.on('exit', (code, signal) => {
      exit = { code, signal };
      resolve();
    });
  });
  let wrote = false;
  for (let i = 0; i < 240 && !wrote && exit === null; i++) {
    await new Promise((r) => setTimeout(r, 500));
    wrote = Object.keys(inventoryRows(db, t0, null)).length > 0;
  }
  // Only a process that was still running when the drill killed it is evidence of
  // cancellation. A suite that finished on its own (some leave fixtures behind by
  // design) proves nothing about recovering from an interrupted run.
  const exitedBeforeKill = exit !== null;
  if (!exitedBeforeKill) {
    try { process.kill(-(child.pid as number), 'SIGKILL'); } catch { /* raced to exit */ }
  }
  await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
  const final = exit as { code: number | null; signal: NodeJS.Signals | null } | null;
  const interruption = cancellationEvidence({
    wrote,
    exitedBeforeKill,
    exitSignal: final?.signal ?? null,
  });
  const t1 = psql(db, 'select now()');
  const abandoned = inventoryRows(db, t0, t1);
  report['abandoned_window'] = {
    since: t0,
    until: t1,
    wrote_before_kill: wrote,
    exited_before_kill: exitedBeforeKill,
    exit_code: final?.code ?? null,
    exit_signal: final?.signal ?? null,
    interrupted_by_drill: interruption.interrupted,
    interruption_reason: interruption.reason,
    rows: abandoned,
  };

  const second = await runSuite(suite, `ephemeral-recovery-${Date.now()}`);
  const counts = parseNodeTestSummary(second.output);
  writeFileSync(path.join(ROOT, out, 'cancel-drill-second-run.log'), second.output);
  const secondOutcome = classifySuite(second.output, second.code, counts);
  report['second_run'] = { exit_code: second.code, ...counts, ...secondOutcome };
  const t2 = psql(db, 'select now()');
  const secondRows = inventoryRows(db, t1, t2);

  const cleanupCmd = process.env['EPHEMERAL_RUN_CLEANUP_CMD'];
  if (!cleanupCmd) {
    report['bounded_cleanup'] = { status: 'PENDING', reason: 'no run-scoped cleanup exists yet (WORK-2026120701 / Stage D)' };
  } else {
    const r = spawnSync('bash', ['-c', cleanupCmd], {
      cwd: ROOT,
      env: { ...process.env, ABANDONED_SINCE: t0, ABANDONED_UNTIL: t1 },
      encoding: 'utf8',
    });
    const abandonedAfter = inventoryRows(db, t0, t1);
    const secondAfter = inventoryRows(db, t1, t2);
    const ok = r.status === 0 && Object.keys(abandonedAfter).length === 0 &&
      JSON.stringify(secondAfter) === JSON.stringify(secondRows);
    report['bounded_cleanup'] = { status: ok ? 'PASS' : 'FAIL', exit_code: r.status, abandoned_after: abandonedAfter, second_before: secondRows, second_after: secondAfter };
  }
  report['second_run_rows'] = secondRows;
  const recovered = interruption.interrupted && secondOutcome.outcome === 'pass';
  report['recovery'] = recovered ? 'PASS' : 'FAIL';
  const verdict = drillVerdict({
    recovery: recovered ? 'PASS' : 'FAIL',
    bounded_cleanup: (report['bounded_cleanup'] as { status: CleanupStatus }).status,
  });
  report['verdict'] = verdict;
  const pass = verdict.pass;
  writeFileSync(path.join(ROOT, out, 'cancel-drill.json'), `${JSON.stringify(report, null, 2)}\n`);
  const md = `## Cancellation-recovery drill\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`;
  if (process.env['GITHUB_STEP_SUMMARY']) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], md);
  console.log(md);
  if (!pass) {
    for (const reason of verdict.reasons) console.log(`::error title=cancel-drill::${reason}`);
    process.exit(1);
  }
}

const OFFER_CLEANUP_TIMEOUT_MS = 8_000;
const OFFER_CLEANUP_PROVIDER = 'ephemeral-cancellation-provider';
const OFFER_CLEANUP_MARKET = 'ephemeral-cancellation-proof';

export function cancelledOfferPredicate(runId: string, since: string, until: string): string {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
  const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
  const start = Date.parse(since);
  const end = Date.parse(until);
  if (!uuid.test(runId) || !utc.test(since) || !utc.test(until) ||
      !Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 86_400_000) {
    throw new Error('Cleanup requires a fixture run UUID and a positive UTC window of at most one day');
  }
  return `provider_key = '${OFFER_CLEANUP_PROVIDER}'
    and provider_market_key = '${OFFER_CLEANUP_MARKET}'
    and provider_event_id = 'ephemeral-cancel-${runId}'
    and snapshot_at >= '${since}'::timestamptz
    and snapshot_at < '${until}'::timestamptz`;
}

async function offerCleanupDrill(args: string[]): Promise<void> {
  const db = dbUrl(requireTarget());
  const out = flag(args, 'out') ?? '.out/ephemeral';
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  const since = day.toISOString();
  const until = new Date(day.getTime() + 86_400_000).toISOString();
  const abandoned = randomUUID();
  const live = randomUUID();
  const reference = randomUUID();
  const marker = randomUUID();
  const condition = cancelledOfferPredicate(abandoned, since, until);
  const fixture = (id: string, runId: string, at: string, market: string) =>
    `('${id}', '${at}', 'ephemeral-cancel:${id}', '${OFFER_CLEANUP_PROVIDER}', 'ephemeral-cancel-${runId}', '${market}', 'PAIRED', 1.5, -110, -110, false, false)`;
  const insert = (values: string) => `insert into public.provider_offer_history
    (id, snapshot_at, idempotency_key, provider_key, provider_event_id, provider_market_key,
     devig_mode, line, over_odds, under_odds, is_opening, is_closing) values ${values}`;
  const owned = [randomUUID(), randomUUID()];
  const liveId = randomUUID();
  const referenceId = randomUUID();
  const outsideId = randomUUID();
  const rowIds = [marker, liveId, referenceId, outsideId, ...owned];
  const snapshot = () => psql(db, `select row_to_json(h)::text from public.provider_offer_history h
    where snapshot_at >= '${since}' and snapshot_at <= '${until}'
      and id in (${rowIds.map((id) => `'${id}'`).join(',')}) order by id`).split('\n').filter(Boolean);
  psql(db, `insert into public.sportsbooks (id, display_name)
    values ('${OFFER_CLEANUP_PROVIDER}', 'Ephemeral cancellation proof')
    on conflict (id) do nothing`);
  psql(db, insert([
    fixture(marker, abandoned, since, 'ephemeral-reference'),
    fixture(referenceId, reference, since, OFFER_CLEANUP_MARKET),
    fixture(outsideId, abandoned, until, OFFER_CLEANUP_MARKET),
  ].join(',')));
  const writer = spawn('psql', [db, '-v', 'ON_ERROR_STOP=1',
    '-c', insert(owned.map((id) => fixture(id, abandoned, since, OFFER_CLEANUP_MARKET)).join(',')),
    '-c', 'select pg_sleep(60)'], { stdio: 'ignore' });
  const exited = new Promise<void>((resolve, reject) => {
    writer.once('error', reject);
    writer.once('close', () => resolve());
  });
  // Attach the rejection handler before polling to avoid an unhandled spawn error.
  void exited.catch(() => {});
  try {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (psql(db, `select count(*) from public.provider_offer_history where ${condition}`) === '2') break;
      if (writer.exitCode !== null || attempt === 39) throw new Error('Cancelled writer did not commit its fixtures');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!writer.kill('SIGKILL')) throw new Error('Fixture writer exited before it could be cancelled');
  } finally {
    if (writer.exitCode === null && writer.signalCode === null) writer.kill('SIGKILL');
    await exited;
  }
  psql(db, insert(fixture(liveId, live, since, OFFER_CLEANUP_MARKET)));
  const liveCondition = cancelledOfferPredicate(live, since, until);
  const liveRows = psql(db, `select id from public.provider_offer_history where ${liveCondition}`);
  if (liveRows !== liveId) throw new Error('Recovery run saw rows it did not write');
  const before = snapshot();
  if (before.length !== rowIds.length) throw new Error('Cleanup proof fixtures are incomplete');
  const afterExpected = before.filter((row) => !owned.includes((JSON.parse(row) as { id: string }).id));
  const removed = psql(db, `begin;
    set local statement_timeout = '${OFFER_CLEANUP_TIMEOUT_MS}ms';
    with deleted as (
      delete from public.provider_offer_history where ${condition} returning id
    ) select id from deleted order by id;
    commit;`).split('\n').filter((line) => /^[0-9a-f-]{36}$/u.test(line));
  const after = snapshot();
  if (JSON.stringify(removed) !== JSON.stringify([...owned].sort()) ||
      JSON.stringify(after) !== JSON.stringify(afterExpected)) {
    throw new Error('Bounded cleanup removed an unexpected row or changed a protected fixture');
  }
  mkdirSync(path.join(ROOT, out), { recursive: true });
  const report = { status: 'PASS', run_id: abandoned, since, until, deleted: removed, preserved: after.length };
  writeFileSync(path.join(ROOT, out, 'offer-cleanup-drill.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'assert') { requireTarget(); return; }
  if (cmd === 'seed') return seed();
  if (cmd === 'suites') return suites(args);
  if (cmd === 'inventory') return inventory(args);
  if (cmd === 'population-assert') return populationAssert(args);
  if (cmd === 'cancel-drill') return cancelDrill(args);
  if (cmd === 'offer-cleanup-drill') return offerCleanupDrill(args);
  if (cmd === 'verify-receipt') return verifyReceiptCommand(args);
  console.error('usage: ephemeral-proof.ts assert|seed|suites|inventory|cancel-drill|offer-cleanup-drill|verify-receipt');
  process.exit(2);
}

function isCliEntrypoint(): boolean {
  const invoked = process.argv[1];
  return Boolean(invoked) && existsSync(invoked as string) &&
    path.resolve(invoked as string) === fileURLToPath(import.meta.url);
}

if (isCliEntrypoint()) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
