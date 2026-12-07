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
 * This runs ALONGSIDE the required merge gate. It changes no required check.
 *
 * Subcommands:
 *   assert                          refuse unless the target is the loopback ephemeral DB
 *   seed                            upsert the synthetic reference fixtures (same rows as staging)
 *   suites --out <dir> --label <l> [--strict --gaps <file> --receipt <file>]
 *                                   run every live suite file, write results.json + summary.md;
 *                                   --strict enforces every suite not listed as a gap
 *   verify-receipt --receipt <file> --gaps <file>
 *                                   the required `verify` job's check of the same-run receipt
 *   inventory --since <iso> [--until <iso>] [--out <file>]
 *                                   rows per public table created in the window (direct SQL)
 *   cancel-drill --suite <file> --out <dir>
 *                                   cancellation-recovery acceptance drill (see below)
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrivilegedClient } from '@unit-talk/db/privileged-client-boundary';
import { collectEffectiveEnv } from '../required-db-smoke.js';
import { STAGING_FIXTURES } from '../seed-staging-fixtures.js';
import { assertEphemeralTarget } from './target.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SUITE_SCRIPTS = ['test:db', 'test:t1-proof:live'] as const;
const SUITE_TIMEOUT_MS = 20 * 60 * 1000;
const PARTITION_DAYS_BACK = 365;
const PARTITION_DAYS_AHEAD = 30;

export interface SuiteResult {
  file: string;
  exit_code: number | null;
  tests: number;
  pass: number;
  fail: number;
  skipped: number;
  cancelled: number;
  duration_ms: number;
  outcome: 'pass' | 'fail' | 'skipped-all' | 'error';
  /** Failure text that names the staging project or demands https/staging: pinned, not broken. */
  pinned_to_staging: boolean;
  first_failure: string | null;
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
  const outcome: SuiteResult['outcome'] = counts.tests === 0 && exitCode !== 0
    ? 'error'
    : failed
      ? 'fail'
      : counts.tests > 0 && counts.skipped === counts.tests
        ? 'skipped-all'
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
    `Suites: ${results.length} · pass ${results.filter((r) => r.outcome === 'pass').length} · fail ${results.filter((r) => r.outcome === 'fail' || r.outcome === 'error').length} (pinned to staging ${results.filter((r) => r.pinned_to_staging).length}) · all-skipped ${results.filter((r) => r.outcome === 'skipped-all').length}`,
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
  requireTarget();
  const out = flag(args, 'out') ?? '.out/ephemeral';
  const label = flag(args, 'label') ?? 'fresh';
  const only = flag(args, 'only');
  mkdirSync(path.join(ROOT, out, 'logs'), { recursive: true });
  const packageJson = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const files = liveSuiteFiles(packageJson).filter((f) => !only || f === only);
  const runId = `ephemeral-${label}-${process.env['GITHUB_RUN_ID'] ?? 'local'}-${process.env['GITHUB_RUN_ATTEMPT'] ?? '0'}`;
  const results: SuiteResult[] = [];
  for (const file of files) {
    const { code, output, ms } = await runSuite(file, runId);
    writeFileSync(path.join(ROOT, out, 'logs', `${path.basename(file)}.log`), output);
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
  const md = markdown(label, results);
  writeFileSync(path.join(ROOT, out, `summary-${label}.md`), md);
  if (process.env['GITHUB_STEP_SUMMARY']) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], md);

  if (!args.includes('--strict')) return;
  const gapsPath = flag(args, 'gaps');
  const receiptPath = flag(args, 'receipt');
  if (!gapsPath || !receiptPath) throw new Error('--strict needs --gaps and --receipt');
  const gaps = loadGaps(path.join(ROOT, gapsPath));
  const verdict = enforceCoverage(results, gaps, files);
  const receipt = buildReceipt(results, gaps, verdict);
  mkdirSync(path.dirname(path.join(ROOT, receiptPath)), { recursive: true });
  writeFileSync(path.join(ROOT, receiptPath), `${JSON.stringify(receipt, null, 2)}\n`);
  const gapMd = `\n### Coverage gaps (reported, not enforced)\n\n${gaps.map((g) => `- \`${g.file}\`: ${g.reason}`).join('\n')}\n`;
  if (process.env['GITHUB_STEP_SUMMARY']) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], gapMd);
  for (const problem of verdict.problems) console.error(`::error title=ephemeral DB proof::${problem}`);
  if (!verdict.ok) process.exit(1);
}

export interface CoverageGap { file: string; reason: string }

export function loadGaps(file: string): CoverageGap[] {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { schema?: string; gaps?: CoverageGap[] };
  if (parsed.schema !== 'ephemeral-db-coverage-gaps/v1' || !Array.isArray(parsed.gaps)) {
    throw new Error(`${file}: not an ephemeral-db-coverage-gaps/v1 document`);
  }
  for (const gap of parsed.gaps) {
    if (!gap.file || !gap.reason) throw new Error(`${file}: every gap needs a file and a reason`);
  }
  return parsed.gaps;
}

/**
 * Every suite not listed as a gap must pass with at least one test executed. A listed
 * gap that passes is also a failure (ratchet): the list can only shrink by evidence,
 * never silently hide a suite that already works. A gap naming a suite that is not in
 * the live list is refused, so the list cannot carry stale entries.
 */
export function enforceCoverage(
  results: Array<Pick<SuiteResult, 'file' | 'outcome' | 'pass'>>,
  gaps: CoverageGap[],
  suiteFiles: string[],
): { ok: boolean; problems: string[]; enforced: number; covered: number } {
  const problems: string[] = [];
  const gapFiles = new Set(gaps.map((g) => g.file));
  for (const gap of gaps) {
    if (!suiteFiles.includes(gap.file)) problems.push(`gap ${gap.file} is not in the live suite list; remove it`);
  }
  let enforced = 0;
  let covered = 0;
  for (const file of suiteFiles) {
    const r = results.find((x) => x.file === file);
    if (!r) { problems.push(`${file} produced no result`); continue; }
    if (gapFiles.has(file)) {
      if (r.outcome === 'pass') problems.push(`${file} now passes on the throwaway database; remove it from coverage-gaps.json`);
      continue;
    }
    enforced += 1;
    if (r.outcome === 'pass' && r.pass > 0) covered += 1;
    else problems.push(`${file} is enforced and did not pass (${r.outcome})`);
  }
  return { ok: problems.length === 0, problems, enforced, covered };
}

export const RECEIPT_SCHEMA = 'ephemeral-db-proof-receipt/v1';

function buildReceipt(results: SuiteResult[], gaps: CoverageGap[], verdict: ReturnType<typeof enforceCoverage>) {
  return {
    schema: RECEIPT_SCHEMA,
    verdict: verdict.ok ? 'pass' : 'fail',
    sha: process.env['GITHUB_SHA'] ?? null,
    run_id: process.env['GITHUB_RUN_ID'] ?? null,
    run_attempt: process.env['GITHUB_RUN_ATTEMPT'] ?? null,
    job: process.env['GITHUB_JOB'] ?? null,
    target: 'loopback-ephemeral',
    suites_enforced: verdict.enforced,
    suites_covered: verdict.covered,
    gaps: gaps.map((g) => g.file),
    problems: verdict.problems,
    results: results.map((r) => ({ file: r.file, outcome: r.outcome, tests: r.tests, pass: r.pass, fail: r.fail, skipped: r.skipped })),
  };
}

/** The required `verify` job's check: the receipt is this run's, for this SHA, and passing. */
export function checkReceipt(
  receipt: Record<string, unknown>,
  expected: { sha: string; runId: string; runAttempt: string; gaps: string[] },
): string[] {
  const problems: string[] = [];
  if (receipt['schema'] !== RECEIPT_SCHEMA) problems.push(`schema is ${String(receipt['schema'])}, expected ${RECEIPT_SCHEMA}`);
  if (receipt['sha'] !== expected.sha) problems.push(`receipt sha ${String(receipt['sha'])} is not ${expected.sha}`);
  if (receipt['run_id'] !== expected.runId) problems.push(`receipt run ${String(receipt['run_id'])} is not this run ${expected.runId}`);
  if (receipt['run_attempt'] !== expected.runAttempt) problems.push(`receipt attempt ${String(receipt['run_attempt'])} is not ${expected.runAttempt}`);
  if (receipt['target'] !== 'loopback-ephemeral') problems.push('receipt target is not the loopback throwaway database');
  if (receipt['verdict'] !== 'pass') problems.push(`receipt verdict is ${String(receipt['verdict'])}`);
  const gaps = Array.isArray(receipt['gaps']) ? (receipt['gaps'] as string[]) : null;
  if (!gaps || JSON.stringify([...gaps].sort()) !== JSON.stringify([...expected.gaps].sort())) {
    problems.push('receipt gap list differs from coverage-gaps.json at this SHA');
  }
  if (typeof receipt['suites_covered'] !== 'number' || (receipt['suites_covered'] as number) < 1) {
    problems.push('receipt covers no suite');
  }
  return problems;
}

function verifyReceipt(args: string[]): void {
  const receiptPath = flag(args, 'receipt');
  const gapsPath = flag(args, 'gaps');
  if (!receiptPath || !gapsPath) throw new Error('verify-receipt needs --receipt and --gaps');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
  const problems = checkReceipt(receipt, {
    sha: process.env['GITHUB_SHA'] ?? '',
    runId: process.env['GITHUB_RUN_ID'] ?? '',
    runAttempt: process.env['GITHUB_RUN_ATTEMPT'] ?? '',
    gaps: loadGaps(path.join(ROOT, gapsPath)).map((g) => g.file),
  });
  for (const p of problems) console.error(`::error title=throwaway DB receipt::${p}`);
  if (problems.length > 0) process.exit(1);
  console.log(`[ephemeral-proof] receipt ok: ${String(receipt['suites_covered'])} enforced suite(s) passed, ${(receipt['gaps'] as string[]).length} listed gap(s)`);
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
async function cancelDrill(args: string[]): Promise<void> {
  const e = requireTarget();
  const db = dbUrl(e);
  const suite = flag(args, 'suite');
  const out = flag(args, 'out') ?? '.out/ephemeral';
  if (!suite) throw new Error('--suite is required');
  mkdirSync(path.join(ROOT, out), { recursive: true });
  const report: Record<string, unknown> = { suite };

  const t0 = psql(db, 'select now()');
  const child = spawn('pnpm', ['exec', 'tsx', '--test', suite], {
    cwd: ROOT,
    env: { ...process.env, CI_FIXTURE_RUN_ID: `ephemeral-abandoned-${Date.now()}` },
    stdio: 'ignore',
    detached: true,
  });
  let wrote = false;
  for (let i = 0; i < 240 && !wrote; i++) {
    await new Promise((r) => setTimeout(r, 500));
    wrote = Object.keys(inventoryRows(db, t0, null)).length > 0;
  }
  try { process.kill(-(child.pid as number), 'SIGKILL'); } catch { /* already exited */ }
  await new Promise((r) => setTimeout(r, 1000));
  const t1 = psql(db, 'select now()');
  const abandoned = inventoryRows(db, t0, t1);
  report['abandoned_window'] = { since: t0, until: t1, wrote_before_kill: wrote, rows: abandoned };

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
  const pass = wrote && secondOutcome.outcome === 'pass';
  report['recovery'] = pass ? 'PASS' : 'FAIL';
  writeFileSync(path.join(ROOT, out, 'cancel-drill.json'), `${JSON.stringify(report, null, 2)}\n`);
  const md = `## Cancellation-recovery drill\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`;
  if (process.env['GITHUB_STEP_SUMMARY']) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], md);
  console.log(md);
  if (!pass) process.exit(1);
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === 'assert') { requireTarget(); return; }
  if (cmd === 'seed') return seed();
  if (cmd === 'suites') return suites(args);
  if (cmd === 'inventory') return inventory(args);
  if (cmd === 'cancel-drill') return cancelDrill(args);
  if (cmd === 'verify-receipt') return verifyReceipt(args);
  console.error('usage: ephemeral-proof.ts assert|seed|suites|inventory|cancel-drill');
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
