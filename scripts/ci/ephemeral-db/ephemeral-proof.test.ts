import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assessPopulation, buildEphemeralReceipt, cancellationEvidence, cancelledOfferPredicate, drillLatencyImport, classifySuite, drillVerdict, gate, gateFails, liveSuiteFiles, parseNodeTestSummary, suiteLogPath, verifyEphemeralReceipt, type Baseline, type EphemeralReceipt, type SuiteResult } from './ephemeral-proof.js';
import { parse as parseYaml } from 'yaml';
import type { CiContext } from '../isolated-proof-attestation.js';

test('suite list is read from the same package.json scripts the staging job runs', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const files = liveSuiteFiles(pkg);
  assert.ok(files.includes('apps/api/src/database-smoke.test.ts'));
  assert.ok(files.length >= 30, `expected the full live suite list, got ${files.length}`);
  assert.equal(new Set(files).size, files.length);
});

test('summary parser reads TAP and spec reporters', () => {
  assert.deepEqual(parseNodeTestSummary('# tests 5\n# pass 4\n# fail 1\n# cancelled 0\n# skipped 0\n'), { tests: 5, pass: 4, fail: 1, skipped: 0, cancelled: 0 });
  assert.equal(parseNodeTestSummary('ℹ tests 3\nℹ pass 3\n').pass, 3);
});

test('a staging-pinned assertion is classified as pinned, a real failure is not', () => {
  const pinned = "not ok 1 - x\n  AssertionError: 'http:' !== 'https:'\n# tests 1\n# fail 1\n";
  const c1 = classifySuite(pinned, 1, parseNodeTestSummary(pinned));
  assert.equal(c1.outcome, 'fail');
  assert.equal(c1.pinned_to_staging, true);
  const real = 'not ok 1 - x\n  Error: duplicate key value violates unique constraint\n# tests 1\n# fail 1\n';
  const c2 = classifySuite(real, 1, parseNodeTestSummary(real));
  assert.equal(c2.pinned_to_staging, false);
});

test('a suite whose every test skipped is not counted as a pass', () => {
  const out = '# tests 2\n# pass 0\n# skipped 2\n# fail 0\n';
  assert.equal(classifySuite(out, 0, parseNodeTestSummary(out)).outcome, 'skipped-all');
});

function result(file: string, outcome: SuiteResult['outcome']): SuiteResult {
  return { file, exit_code: outcome === 'pass' ? 0 : 1, tests: 1, pass: outcome === 'pass' ? 1 : 0, fail: outcome === 'fail' ? 1 : 0, skipped: 0, cancelled: 0, duration_ms: 1, outcome, pinned_to_staging: false, first_failure: outcome === 'pass' ? null : 'boom' };
}

test('regression gate fails a baseline suite that stops passing, and a baseline suite that disappears', () => {
  const baseline: Baseline = { must_pass: ['a.test.ts', 'b.test.ts', 'c.test.ts'], known_gaps: { 'g.test.ts': 'pinned' } };
  const v = gate([result('a.test.ts', 'pass'), result('b.test.ts', 'fail'), result('g.test.ts', 'fail')], baseline);
  assert.deepEqual(v.regressions.map((r) => [r.file, r.outcome]), [['b.test.ts', 'fail'], ['c.test.ts', 'missing']]);
  assert.deepEqual(v.promotable, []);
  assert.deepEqual(v.unclassified, []);
});

test('regression gate passes when every baseline suite passes, and reports gaps that now pass and new suites', () => {
  const baseline: Baseline = { must_pass: ['a.test.ts'], known_gaps: { 'g.test.ts': 'pinned' } };
  const v = gate([result('a.test.ts', 'pass'), result('g.test.ts', 'pass'), result('new.test.ts', 'fail')], baseline);
  assert.deepEqual(v.regressions, []);
  assert.deepEqual(v.promotable, ['g.test.ts']);
  assert.deepEqual(v.unclassified, ['new.test.ts']);
});

test('a skipped-all baseline suite counts as a regression, not a pass', () => {
  const v = gate([result('a.test.ts', 'skipped-all')], { must_pass: ['a.test.ts'], known_gaps: {} });
  assert.equal(v.regressions.length, 1);
});

test('committed baseline classifies every live suite exactly once', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const baseline = JSON.parse(readFileSync('scripts/ci/ephemeral-db/baseline.json', 'utf8')) as Baseline;
  const files = liveSuiteFiles(pkg);
  for (const f of files) {
    const inPass = baseline.must_pass.includes(f);
    const inGap = f in baseline.known_gaps;
    assert.ok(inPass !== inGap, `${f} must be in exactly one of must_pass / known_gaps`);
  }
  for (const f of [...baseline.must_pass, ...Object.keys(baseline.known_gaps)]) {
    assert.ok(files.includes(f), `baseline names ${f}, which is not a live suite`);
  }
  assert.ok(baseline.must_pass.length >= 20, 'baseline must keep at least the 20+ suites proven on the pilot');
});

test('populated_known_gaps are excused on the upgrade leg only', () => {
  const baseline: Baseline = { must_pass: ['a.test.ts', 'p.test.ts'], known_gaps: {}, populated_known_gaps: { 'p.test.ts': 'population-sensitive' } };
  const results = [result('a.test.ts', 'pass'), result('p.test.ts', 'fail')];
  assert.deepEqual(gate(results, baseline).regressions.map((r) => r.file), ['p.test.ts']);
  assert.deepEqual(gate(results, baseline, { populated: true }).regressions, []);
});

test('committed populated_known_gaps are a subset of must_pass', () => {
  const baseline = JSON.parse(readFileSync('scripts/ci/ephemeral-db/baseline.json', 'utf8')) as Baseline;
  for (const f of Object.keys(baseline.populated_known_gaps ?? {})) assert.ok(baseline.must_pass.includes(f), `${f} must be in must_pass`);
});

test('cancellation drill fails when bounded cleanup FAILs, even if recovery passes', () => {
  const v = drillVerdict({ recovery: 'PASS', bounded_cleanup: 'FAIL' });
  assert.equal(v.pass, false);
  assert.match(v.reasons.join('\n'), /bounded_cleanup FAIL/u);
});

test('cancellation drill: recovery FAIL fails; PASS/PENDING cleanup with recovery PASS passes', () => {
  assert.equal(drillVerdict({ recovery: 'FAIL', bounded_cleanup: 'PASS' }).pass, false);
  assert.equal(drillVerdict({ recovery: 'PASS', bounded_cleanup: 'PASS' }).pass, true);
  assert.equal(drillVerdict({ recovery: 'PASS', bounded_cleanup: 'PENDING' }).pass, true);
});

test('offer cleanup requires an exact run identity and a half-open partition window', () => {
  const id = '123e4567-e89b-42d3-a456-426614174000';
  const start = '2026-12-06T00:00:00.000Z';
  const end = '2026-12-07T00:00:00.000Z';
  const predicate = cancelledOfferPredicate(id, start, end);
  assert.ok(predicate.includes(`provider_event_id = 'ephemeral-cancel-${id}'`));
  assert.ok(predicate.includes(`snapshot_at >= '${start}'::timestamptz`));
  assert.ok(predicate.includes(`snapshot_at < '${end}'::timestamptz`));
  assert.throws(() => cancelledOfferPredicate('', start, end));
  assert.throws(() => cancelledOfferPredicate(id, end, start));
  assert.throws(() => cancelledOfferPredicate(id, start, '2026-12-08T00:00:00.000Z'));
});

const popBaseline: Baseline = {
  must_pass: ['a.test.ts', 'p.test.ts', 'new-since-prod.test.ts'],
  known_gaps: {},
  populated_known_gaps: { 'p.test.ts': 'population-sensitive' },
  population: { min_rows: { picks: 60, settlement_records: 20 } },
};

test('population assertion fails on an absent population (no rows, no recorded suites)', () => {
  const v = assessPopulation({}, new Map(), ['a.test.ts'], popBaseline);
  assert.equal(v.ok, false);
  assert.match(v.problems.join('\n'), /picks: 0 row\(s\)/u);
  assert.match(v.problems.join('\n'), /no population results recorded/u);
  assert.match(v.problems.join('\n'), /a\.test\.ts did not run/u);
});

test('population assertion fails below a floor or when a gated suite failed on production code', () => {
  const good = new Map<string, 'pass' | 'fail'>([['a.test.ts', 'pass']]);
  assert.equal(assessPopulation({ picks: 59, settlement_records: 42 }, good, ['a.test.ts'], popBaseline).ok, false);
  const failed = new Map<string, 'pass' | 'fail'>([['a.test.ts', 'fail']]);
  assert.match(assessPopulation({ picks: 88, settlement_records: 42 }, failed, ['a.test.ts'], popBaseline).problems.join('\n'), /a\.test\.ts FAILED/u);
});

test('population assertion passes on representative data; excused and not-yet-in-production suites are skipped', () => {
  const results = new Map<string, 'pass' | 'fail'>([['a.test.ts', 'pass'], ['p.test.ts', 'fail']]);
  const v = assessPopulation({ picks: 88, settlement_records: 42 }, results, ['a.test.ts', 'p.test.ts'], popBaseline);
  assert.deepEqual(v.problems, []);
  assert.equal(v.ok, true);
});

test('population assertion fails closed when no floors are configured', () => {
  const v = assessPopulation({ picks: 88 }, new Map([['a.test.ts', 'pass' as const]]), ['a.test.ts'], { ...popBaseline, population: { min_rows: {} } });
  assert.equal(v.ok, false);
});

test('committed baseline configures population floors', () => {
  const baseline = JSON.parse(readFileSync('scripts/ci/ephemeral-db/baseline.json', 'utf8')) as Baseline;
  assert.ok(Object.keys(baseline.population?.min_rows ?? {}).length >= 5);
});

test('population assertion fails on partial results even when every row floor is met', () => {
  const partial = new Map<string, 'pass' | 'fail'>([['a.test.ts', 'pass']]);
  const v = assessPopulation({ picks: 91, settlement_records: 42 }, partial, ['a.test.ts', 'known-gap.test.ts'], popBaseline);
  assert.equal(v.ok, false);
  assert.match(v.problems.join('\n'), /no population result recorded for production suite known-gap\.test\.ts/u);
});

test('population assertion fails closed on an empty production-suite inventory', () => {
  const v = assessPopulation({ picks: 91, settlement_records: 42 }, new Map([['a.test.ts', 'pass' as const]]), [], popBaseline);
  assert.equal(v.ok, false);
  assert.match(v.problems.join('\n'), /inventory is empty/u);
});

test('cancellation evidence: only a suite killed mid-run by the drill after writing counts', () => {
  assert.equal(cancellationEvidence({ wrote: true, exitedBeforeKill: false, exitSignal: 'SIGKILL' }).interrupted, true);
  // Finished on its own (fixtures left behind by design are not evidence of interruption).
  assert.equal(cancellationEvidence({ wrote: true, exitedBeforeKill: true, exitSignal: null }).interrupted, false);
  // Never wrote anything before the window ended.
  assert.equal(cancellationEvidence({ wrote: false, exitedBeforeKill: false, exitSignal: 'SIGKILL' }).interrupted, false);
  // Exited after the kill was sent, but not because of it.
  assert.equal(cancellationEvidence({ wrote: true, exitedBeforeKill: false, exitSignal: null }).interrupted, false);
});

test('cancellation drill latency import is a single NODE_OPTIONS token that delays fetch', async () => {
  const flag = drillLatencyImport();
  assert.match(flag, /^--import data:text\/javascript,\S+$/u);
  const src = decodeURIComponent(flag.slice('--import data:text/javascript,'.length));
  assert.match(src, /globalThis\.fetch=/u);
  assert.match(src, /DRILL_FETCH_DELAY_MS/u);
});

test('a partly skipped suite or a suite that ran no tests is not a pass, and the gate fails on it', () => {
  const partly = '# tests 4\n# pass 3\n# skipped 1\n# fail 0\n# cancelled 0\n';
  assert.equal(classifySuite(partly, 0, parseNodeTestSummary(partly)).outcome, 'skipped-some');
  const empty = '# tests 0\n# pass 0\n# fail 0\n';
  assert.equal(classifySuite(empty, 0, parseNodeTestSummary(empty)).outcome, 'error');
  const full = '# tests 4\n# pass 4\n# skipped 0\n# fail 0\n# cancelled 0\n';
  assert.equal(classifySuite(full, 0, parseNodeTestSummary(full)).outcome, 'pass');
  const v = gate([result('a.test.ts', 'skipped-some'), result('b.test.ts', 'error')], { must_pass: ['a.test.ts', 'b.test.ts'], known_gaps: {} });
  assert.deepEqual(v.regressions.map((r) => r.file), ['a.test.ts', 'b.test.ts']);
});

test('population_exempt narrows only the population requirement, never the gate', () => {
  const b: Baseline = { ...popBaseline, populated_known_gaps: {}, population_exempt: { 'p.test.ts': 'production copy is staging-pinned' } };
  const results = new Map<string, 'pass' | 'fail'>([['a.test.ts', 'pass'], ['p.test.ts', 'fail']]);
  const v = assessPopulation({ picks: 88, settlement_records: 42 }, results, ['a.test.ts', 'p.test.ts'], b);
  assert.equal(v.ok, true);
  assert.deepEqual(v.notices, []);
  // The same suite failing on the PR head is still a regression on both legs.
  for (const populated of [false, true]) {
    const g = gate([result('a.test.ts', 'pass'), result('p.test.ts', 'fail'), result('new-since-prod.test.ts', 'pass')], b, { populated });
    assert.deepEqual(g.regressions.map((r) => r.file), ['p.test.ts']);
  }
  // A stale exemption is reported; an exemption outside must_pass is refused.
  const stale = assessPopulation({ picks: 88, settlement_records: 42 }, new Map([['a.test.ts', 'pass' as const], ['p.test.ts', 'pass' as const]]), ['a.test.ts', 'p.test.ts'], b);
  assert.match((stale.notices ?? []).join('\n'), /p\.test\.ts now passes on production code/u);
  const widened = assessPopulation({ picks: 88, settlement_records: 42 }, results, ['a.test.ts', 'p.test.ts'], { ...b, population_exempt: { 'x.test.ts': 'not gated' } });
  assert.equal(widened.ok, false);
  assert.match(widened.problems.join('\n'), /x\.test\.ts is not in must_pass/u);
});

test('committed baseline enforces every live suite on both legs with no excusal', () => {
  const baseline = JSON.parse(readFileSync('scripts/ci/ephemeral-db/baseline.json', 'utf8')) as Baseline;
  assert.equal(baseline.must_pass.length, 38);
  assert.deepEqual(baseline.known_gaps, {});
  assert.deepEqual(baseline.populated_known_gaps ?? {}, {});
  for (const f of Object.keys(baseline.population_exempt ?? {})) assert.ok(baseline.must_pass.includes(f), `${f} must be in must_pass`);
});

// ── WORK-2026121111: fatal unclassified suites ───────────────────────────────

test('the gate fails on an unclassified live suite, not only on a regression', () => {
  const baseline: Baseline = { must_pass: ['a.test.ts'], known_gaps: {} };
  assert.deepEqual(gateFails(gate([result('a.test.ts', 'pass')], baseline)), []);
  const unclassified = gateFails(gate([result('a.test.ts', 'pass'), result('new.test.ts', 'pass')], baseline));
  assert.equal(unclassified.length, 1);
  assert.match(unclassified[0] as string, /unclassified live suite: new\.test\.ts/u);
  assert.match(gateFails(gate([result('a.test.ts', 'fail')], baseline))[0] as string, /regression: a\.test\.ts/u);
});

// ── WORK-2026121111: the hash-sealed ephemeral receipt ───────────────────────

const PASS_LOG = 'ok 1 - works\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n';
const FAIL_LOG = 'not ok 1 - works\n  Error: boom\n# tests 1\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n';
const CI: CiContext = {
  repository: 'o/r', workflow: 'CI', workflowRef: 'o/r/.github/workflows/ci.yml@refs/pull/1/merge',
  runId: '100', runAttempt: '2', job: 'fresh', sha: 'abc123', refName: '1/merge',
};
const FILES = ['apps/x/a.test.ts', 'apps/x/b.test.ts'];
const RBASE: Baseline = { must_pass: FILES, known_gaps: {} };

function receiptFixture(logsByFile: Record<string, string> = { 'apps/x/a.test.ts': PASS_LOG, 'apps/x/b.test.ts': PASS_LOG }, over: Partial<CiContext> = {}, url = 'http://127.0.0.1:54321') {
  const logs = new Map(Object.entries(logsByFile));
  const results: SuiteResult[] = [...logs.entries()].map(([file, log]) => {
    const counts = parseNodeTestSummary(log);
    const code = counts.fail > 0 ? 1 : 0;
    return { file, exit_code: code, ...counts, duration_ms: 1, ...classifySuite(log, code, counts) };
  });
  const receipt = buildEphemeralReceipt({ label: 'fresh', supabaseUrl: url, results, logs, ci: { ...CI, ...over } });
  const byPath = new Map([...logs.entries()].map(([f, l]) => [suiteLogPath(f), l]));
  return { receipt, byPath };
}

function verifyFixture(receipt: EphemeralReceipt | string, byPath: Map<string, string>, opts: Partial<Parameters<typeof verifyEphemeralReceipt>[2]> = {}) {
  return verifyEphemeralReceipt(
    typeof receipt === 'string' ? receipt : JSON.stringify(receipt),
    (p) => byPath.get(p) ?? null,
    { label: 'fresh', expectedJob: 'fresh', expectedWorkflow: 'CI', expectedFiles: FILES, baseline: RBASE, ci: CI, ...opts },
  );
}

function reseal(r: EphemeralReceipt): EphemeralReceipt {
  const { receipt_sha256: _old, ...rest } = r;
  return { ...rest, receipt_sha256: createHash('sha256').update(JSON.stringify(rest), 'utf8').digest('hex') };
}

test('ephemeral receipt: a genuine run verifies', () => {
  const { receipt, byPath } = receiptFixture();
  const v = verifyFixture(receipt, byPath);
  assert.equal(v.ok, true, v.reason);
});

test('ephemeral receipt: any edit to a sealed field is refused', () => {
  const { receipt, byPath } = receiptFixture();
  const edited = { ...receipt, github_sha: 'other' };
  assert.match(verifyFixture(edited, byPath).reason, /modified receipt/u);
  assert.match(verifyFixture('{not json', byPath).reason, /not valid JSON/u);
  assert.match(verifyFixture({ ...receipt, schema: 'x' } as unknown as EphemeralReceipt, byPath).reason, /schema/u);
});

test('ephemeral receipt: a resealed receipt from another run, attempt, SHA, job, label or workflow is refused', () => {
  const { byPath } = receiptFixture();
  for (const [over, field] of [
    [{ runId: '99' }, 'github_run_id'],
    [{ runAttempt: '1' }, 'github_run_attempt'],
    [{ sha: 'deadbeef' }, 'github_sha'],
    [{ job: 'upgrade' }, 'github_job'],
    [{ workflow: 'Ephemeral DB proof' }, 'workflow'],
    [{ repository: 'evil/r' }, 'repository'],
  ] as const) {
    const { receipt } = receiptFixture(undefined, over);
    const v = verifyFixture(receipt, byPath);
    assert.equal(v.ok, false);
    assert.match(v.reason, new RegExp(field, 'u'));
  }
  const { receipt } = receiptFixture();
  assert.match(verifyFixture(receipt, byPath, { label: 'upgrade' }).reason, /label/u);
  assert.match(verifyFixture(receipt, byPath, { ci: { ...CI, runId: null } }).reason, /outside GitHub Actions/u);
});

test('ephemeral receipt: a hosted or unparseable target is refused, loopback forms are accepted', () => {
  for (const url of ['https://zfzdnfwdarxucxtaojxm.supabase.co', 'https://xskgrzbteyqdufktjrjx.supabase.co', 'http://10.0.0.5:54321', 'not a url']) {
    const { receipt, byPath } = receiptFixture(undefined, {}, url);
    assert.match(verifyFixture(receipt, byPath).reason, /not a literal loopback/u, url);
  }
  for (const url of ['http://localhost:54321', 'http://[::1]:54321']) {
    const { receipt, byPath } = receiptFixture(undefined, {}, url);
    assert.equal(verifyFixture(receipt, byPath).ok, true, url);
  }
});

test('ephemeral receipt: an edited, missing or relocated log is refused', () => {
  const { receipt, byPath } = receiptFixture();
  const edited = new Map(byPath);
  edited.set(suiteLogPath('apps/x/a.test.ts'), PASS_LOG.replace('works', 'w0rks'));
  assert.match(verifyFixture(receipt, edited).reason, /edited log/u);
  const missing = new Map(byPath);
  missing.delete(suiteLogPath('apps/x/b.test.ts'));
  assert.match(verifyFixture(receipt, missing).reason, /is missing/u);
  const moved = reseal({ ...receipt, suites: receipt.suites.map((s, i) => (i === 0 ? { ...s, log: '../../etc/passwd' } : s)) });
  assert.match(verifyFixture(moved, byPath).reason, /unexpected log path/u);
});

test('ephemeral receipt: the outcome is re-derived from the log, never trusted', () => {
  const { receipt, byPath } = receiptFixture({ 'apps/x/a.test.ts': PASS_LOG, 'apps/x/b.test.ts': FAIL_LOG });
  // Honest receipt of a failing suite: the re-derived gate refuses it.
  assert.match(verifyFixture(receipt, byPath).reason, /regression: apps\/x\/b\.test\.ts/u);
  // A resealed receipt that declares the failing suite passed is caught by the log.
  const lying = reseal({ ...receipt, suites: receipt.suites.map((s) => ({ ...s, outcome: 'pass' as const, exit_code: 0 })) });
  assert.match(verifyFixture(lying, byPath).reason, /declared outcome pass, but its log shows fail/u);
});

test('ephemeral receipt: suites with the same basename get distinct logs, and a shared log path is refused', () => {
  const api = 'apps/api/src/same-name.test.ts';
  const worker = 'apps/worker/src/same-name.test.ts';
  assert.notEqual(suiteLogPath(api), suiteLogPath(worker));
  assert.equal(suiteLogPath(api), 'logs/apps__api__src__same-name.test.ts.log');
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const live = liveSuiteFiles(pkg);
  assert.equal(new Set(live.map(suiteLogPath)).size, live.length, 'every committed live suite has its own log');
  const { receipt, byPath } = receiptFixture();
  const shared = reseal({ ...receipt, suites: receipt.suites.map((s) => ({ ...s, log: suiteLogPath(FILES[0]!) })) });
  assert.equal(verifyFixture(shared, byPath).ok, false);
});

test('ephemeral receipt: a missing, extra or duplicated suite is refused', () => {
  const { receipt, byPath } = receiptFixture({ 'apps/x/a.test.ts': PASS_LOG });
  assert.match(verifyFixture(receipt, byPath).reason, /missing: apps\/x\/b\.test\.ts/u);
  const full = receiptFixture();
  assert.match(verifyFixture(full.receipt, full.byPath, { expectedFiles: ['apps/x/a.test.ts'] }).reason, /unexpected: apps\/x\/b\.test\.ts/u);
  const dup = reseal({ ...full.receipt, suites: [...full.receipt.suites, full.receipt.suites[0]!] });
  assert.equal(verifyFixture(dup, full.byPath).ok, false);
  const empty = reseal({ ...full.receipt, suites: [] });
  assert.equal(verifyFixture(empty, full.byPath, { expectedFiles: [] }).ok, false);
});

// ── WORK-2026121111: verify's DB proof bindings, per event ───────────────────
//
// On pull_request, `verify` requires the ephemeral proof; on push to main it
// requires the shared staging proof. `dbProofBindingProblems` reads ci.yml; the
// mutation controls below remove each binding in turn and must fail.

type Job = { if?: string; uses?: string; needs?: string | string[]; permissions?: Record<string, string>; outputs?: Record<string, string>; steps?: Array<{ name?: string; id?: string; if?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> }> };

function dbProofBindingProblems(ciYaml: string, ephemeralYaml: string): string[] {
  const problems: string[] = [];
  const jobs = (parseYaml(ciYaml) as { jobs: Record<string, Job> }).jobs;
  const eph = jobs['ephemeral-db-proof'];
  const staging = jobs['staging-db-proof'];
  const verify = jobs['verify'];
  if (!eph || eph.uses !== './.github/workflows/ephemeral-db-proof.yml') problems.push('no ephemeral-db-proof job calling the ephemeral workflow');
  if (eph?.if !== "github.event_name == 'pull_request'") problems.push('ephemeral-db-proof is not bound to pull_request');
  if (eph?.permissions?.['actions'] !== 'read') problems.push('ephemeral-db-proof does not grant actions: read to the upgrade leg');
  // WORK-2026121532: a push runs the staging proof unless the lane-record check says skip.
  if (staging?.if !== "${{ !cancelled() && github.event_name == 'push' && needs.lane-record-push.outputs.skip != 'true' }}") problems.push('staging-db-proof is not bound to push');
  if (![staging?.needs ?? []].flat().includes('lane-record-push')) problems.push('staging-db-proof does not wait for the lane-record check');
  const laneCheck = jobs['lane-record-push'];
  const decide = laneCheck?.steps?.find((s) => s.id === 'check');
  if (laneCheck?.if !== "github.event_name == 'push'" || laneCheck.outputs?.['skip'] !== '${{ steps.check.outputs.skip }}') problems.push('the lane-record check does not decide the skip on push');
  if (decide?.run !== 'node scripts/ci/lane-record-push.mjs') problems.push('the lane-record check does not run its script');
  const needs = [verify?.needs ?? []].flat();
  if (!needs.includes('ephemeral-db-proof')) problems.push('verify does not need ephemeral-db-proof');
  if (!needs.includes('staging-db-proof')) problems.push('verify does not need staging-db-proof');
  if (verify?.if !== 'always()') problems.push('verify is not if: always() (a failed producer would skip it)');
  const steps = verify?.steps ?? [];
  const assertStep = steps[0];
  const script = assertStep?.run ?? '';
  if (assertStep?.env?.['EPHEMERAL'] !== '${{ needs.ephemeral-db-proof.result }}') problems.push('the first verify step does not read the ephemeral result');
  if (assertStep?.env?.['STAGING'] !== '${{ needs.staging-db-proof.result }}') problems.push('the first verify step does not read the staging result');
  if (!/pull_request\)\s+required="\$EPHEMERAL"/u.test(script)) problems.push('pull_request does not require the ephemeral result');
  if (!/push\)\s+required="\$STAGING"/u.test(script)) problems.push('push does not require the staging result');
  if (!/\*\)[^\n]*exit 1/u.test(script)) problems.push('an unknown event does not fail closed');
  if (!/"\$required" != "success"/u.test(script)) problems.push('the required result is not compared with success');
  const confirm = steps.find((s) => s.id === 'lane_records');
  if (assertStep && (assertStep as { id?: string }).id !== 'producer') problems.push('the first verify step does not publish its result');
  if (confirm?.if !== "steps.producer.outputs.staging_skipped == 'true'" || confirm.run !== 'node scripts/ci/lane-record-push.mjs --require') problems.push('verify does not confirm a skipped staging proof itself');
  for (const step of [decide, confirm]) {
    if (step?.env?.['PUSH_BEFORE'] !== '${{ github.event.before }}' || step.env['PUSH_AFTER'] !== '${{ github.sha }}' || step.env['PUSH_FORCED'] !== '${{ github.event.forced }}') problems.push('a lane-record step does not read the whole push');
    if (step?.env?.['GITHUB_TOKEN'] !== '${{ github.token }}') problems.push('a lane-record step cannot read the product commit checks');
  }
  const ephVerify = steps.find((s) => /verify-receipt/u.test(s.run ?? ''));
  if (!ephVerify || ephVerify.if !== "github.event_name == 'pull_request'") problems.push('no pull_request step runs verify-receipt');
  for (const leg of ['fresh', 'upgrade']) {
    const dl = steps.find((s) => s.with?.['name'] === `ephemeral-db-proof-${leg}-\${{ github.run_id }}-\${{ github.run_attempt }}`);
    if (!dl || dl.if !== "github.event_name == 'pull_request'") problems.push(`verify does not download this run's ${leg} artifact on pull_request`);
  }
  const stagingVerify = steps.find((s) => /verify-db-proof-receipt\.ts/u.test(s.run ?? ''));
  const stagingDownload = steps.find((s) => s.with?.['name']?.startsWith('utv2-1630-db-proof-receipt-'));
  for (const step of [stagingDownload, stagingVerify]) {
    if (!step || step.if !== "github.event_name == 'push' && steps.lane_records.outputs.skip != 'true'") problems.push('no push step verifies the staging receipt');
  }
  const ephOn = (parseYaml(ephemeralYaml) as { on: Record<string, unknown> }).on;
  if (!('workflow_call' in ephOn)) problems.push('the ephemeral workflow is not callable');
  if ('pull_request' in ephOn) problems.push('the ephemeral workflow also runs standalone on pull_request (a duplicate run)');
  return problems;
}

const CI_TEXT = readFileSync('.github/workflows/ci.yml', 'utf8');
const EPH_TEXT = readFileSync('.github/workflows/ephemeral-db-proof.yml', 'utf8');

test('verify binds pull requests to the ephemeral proof and main to the staging proof', () => {
  assert.deepEqual(dbProofBindingProblems(CI_TEXT, EPH_TEXT), []);
});

test('mutation: removing either binding, or loosening one, fails the binding check', () => {
  const mutants: Array<[string, string, string, RegExp]> = [
    ['drop ephemeral from needs', 'needs: [pr-static, staging-db-proof, ephemeral-db-proof]', 'needs: [pr-static, staging-db-proof]', /verify does not need ephemeral-db-proof/u],
    ['drop staging from needs', 'needs: [pr-static, staging-db-proof, ephemeral-db-proof]', 'needs: [pr-static, ephemeral-db-proof]', /verify does not need staging-db-proof/u],
    ['PR requires staging', 'pull_request) required="$EPHEMERAL"', 'pull_request) required="$STAGING"', /pull_request does not require the ephemeral result/u],
    ['push requires ephemeral', 'push)         required="$STAGING"', 'push)         required="$EPHEMERAL"', /push does not require the staging result/u],
    ['staging also on PRs', "!cancelled() && github.event_name == 'push' && needs", '!cancelled() && needs', /staging-db-proof is not bound to push/u],
    ['staging dropped when the lane check fails', '!cancelled() && github', 'github', /staging-db-proof is not bound to push/u],
    ['staging does not wait', '    needs: [lane-record-push]\n', '', /does not wait for the lane-record check/u],
    ['lane check always skips', 'skip: ${{ steps.check.outputs.skip }}', "skip: 'true'", /does not decide the skip/u],
    ['verify trusts the skip', 'lane-record-push.mjs --require', 'lane-record-push.mjs', /does not confirm a skipped staging proof itself/u],
    ['verify confirms nothing', "        if: steps.producer.outputs.staging_skipped == 'true'\n", '        if: false\n', /does not confirm a skipped staging proof itself/u],
    ['force push ignored', 'PUSH_FORCED: ${{ github.event.forced }}', "PUSH_FORCED: 'false'", /does not read the whole push/u],
    ['only the last commit', 'PUSH_BEFORE: ${{ github.event.before }}', 'PUSH_BEFORE: ${{ github.sha }}~1', /does not read the whole push/u],
    ['checks unreadable', '          GITHUB_TOKEN: ${{ github.token }}\n        run: node scripts/ci/lane-record-push.mjs --require', '        run: node scripts/ci/lane-record-push.mjs --require', /cannot read the product commit checks/u],
    ['receipt never checked', "Verify staging DB proof receipt\n        if: github.event_name == 'push' && steps.lane_records.outputs.skip != 'true'", 'Verify staging DB proof receipt\n        if: false', /no push step verifies the staging receipt/u],
    ['ephemeral not on PRs', "    if: github.event_name == 'pull_request'\n    permissions:", '    permissions:', /ephemeral-db-proof is not bound to pull_request/u],
    ['verify not always()', 'ephemeral-db-proof]\n    if: always()', 'ephemeral-db-proof]\n    if: success()', /if: always\(\)/u],
    ['no receipt re-check', 'ephemeral-proof.ts verify-receipt', 'ephemeral-proof.ts assert', /no pull_request step runs verify-receipt/u],
  ];
  for (const [label, from, to, expected] of mutants) {
    assert.ok(CI_TEXT.includes(from), `mutation "${label}" no longer matches ci.yml`);
    const problems = dbProofBindingProblems(CI_TEXT.replace(from, to), EPH_TEXT);
    assert.ok(problems.some((p) => expected.test(p)), `mutation "${label}" survived: ${problems.join('; ') || 'no problems'}`);
  }
  const dup = dbProofBindingProblems(CI_TEXT, EPH_TEXT.replace('on:\n  push:', 'on:\n  pull_request:\n  push:'));
  assert.ok(dup.some((p) => /duplicate run/u.test(p)));
});

// WORK-2026121993 draft trial only. Remove before review.
test('negative control for the first fresh DB attempt', () => {
  if (process.env.GITHUB_JOB === 'fresh' && process.env.GITHUB_RUN_ATTEMPT === '1') {
    assert.fail('WORK-2026121993 deliberate failure before disposable DB setup');
  }
});
