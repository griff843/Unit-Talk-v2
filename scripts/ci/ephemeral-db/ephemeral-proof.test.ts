import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifySuite, liveSuiteFiles, parseNodeTestSummary } from './ephemeral-proof.js';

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

import { checkReceipt, enforceCoverage, loadGaps, RECEIPT_SCHEMA } from './ephemeral-proof.js';

const files = ['a.test.ts', 'b.test.ts', 'c.test.ts'];

test('coverage: every non-gap suite must pass; gaps are reported, not enforced', () => {
  const r = enforceCoverage(
    [{ file: 'a.test.ts', outcome: 'pass', pass: 3 }, { file: 'b.test.ts', outcome: 'pass', pass: 1 }, { file: 'c.test.ts', outcome: 'fail', pass: 0 }],
    [{ file: 'c.test.ts', reason: 'pinned' }],
    files,
  );
  assert.equal(r.ok, true);
  assert.equal(r.enforced, 2);
});

test('coverage: an enforced suite that fails, skips everything, or is missing fails the proof', () => {
  for (const outcome of ['fail', 'skipped-all', 'error'] as const) {
    const r = enforceCoverage([{ file: 'a.test.ts', outcome, pass: 0 }, { file: 'b.test.ts', outcome: 'pass', pass: 1 }, { file: 'c.test.ts', outcome: 'pass', pass: 1 }], [], files);
    assert.equal(r.ok, false, outcome);
  }
  assert.equal(enforceCoverage([{ file: 'a.test.ts', outcome: 'pass', pass: 1 }], [], files).ok, false);
});

test('coverage ratchet: a listed gap that now passes fails until it is removed', () => {
  const r = enforceCoverage(
    files.map((file) => ({ file, outcome: 'pass' as const, pass: 1 })),
    [{ file: 'c.test.ts', reason: 'pinned' }],
    files,
  );
  assert.equal(r.ok, false);
  assert.match(r.problems.join(' '), /remove it from coverage-gaps\.json/);
});

test('coverage: a gap naming a suite outside the live list is refused', () => {
  const r = enforceCoverage(files.map((file) => ({ file, outcome: 'pass' as const, pass: 1 })), [{ file: 'zzz.test.ts', reason: 'x' }], files);
  assert.equal(r.ok, false);
});

test('the committed gap list is well-formed and every gap is a live suite', () => {
  const gaps = loadGaps('scripts/ci/ephemeral-db/coverage-gaps.json');
  const live = liveSuiteFiles(JSON.parse(readFileSync('package.json', 'utf8')));
  for (const g of gaps) assert.ok(live.includes(g.file), g.file);
  assert.ok(gaps.length < live.length, 'the proof must enforce at least one suite');
});

test('receipt check binds schema, SHA, run, attempt, target, verdict and gap list', () => {
  const good = { schema: RECEIPT_SCHEMA, sha: 's', run_id: '1', run_attempt: '2', target: 'loopback-ephemeral', verdict: 'pass', gaps: ['c'], suites_covered: 4 };
  const exp = { sha: 's', runId: '1', runAttempt: '2', gaps: ['c'] };
  assert.deepEqual(checkReceipt(good, exp), []);
  for (const [k, v] of [['sha', 'x'], ['run_id', '9'], ['run_attempt', '1'], ['target', 'staging'], ['verdict', 'fail'], ['schema', 'v0'], ['suites_covered', 0]] as const) {
    assert.ok(checkReceipt({ ...good, [k]: v }, exp).length > 0, k);
  }
  assert.ok(checkReceipt({ ...good, gaps: [] }, exp).length > 0, 'a receipt cannot drop or add gaps');
});
