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
