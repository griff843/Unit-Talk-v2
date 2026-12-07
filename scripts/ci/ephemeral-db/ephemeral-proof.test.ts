import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assessPopulation, cancellationEvidence, cancelledOfferPredicate, drillLatencyImport, classifySuite, drillVerdict, gate, liveSuiteFiles, parseNodeTestSummary, type Baseline, type SuiteResult } from './ephemeral-proof.js';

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
  assert.equal(baseline.must_pass.length, 34);
  assert.deepEqual(baseline.known_gaps, {});
  assert.deepEqual(baseline.populated_known_gaps ?? {}, {});
  for (const f of Object.keys(baseline.population_exempt ?? {})) assert.ok(baseline.must_pass.includes(f), `${f} must be in must_pass`);
});
