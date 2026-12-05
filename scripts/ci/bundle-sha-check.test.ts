import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import {
  checkEvidenceOwner,
  evaluateTie,
  parseArgs,
  readBoundSha,
  resolveEvidencePath,
  resolveLaneIdForBranch,
  type Ancestry,
} from './bundle-sha-check.js';

// WORK-2026120210: the T1 tie check read the shared docs/06_status/proof/bundle.json,
// so a lane with its own scoped evidence was compared against another lane's SHA.

function fixtureRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-sha-'));
  fs.mkdirSync(path.join(root, 'docs/06_status/lanes'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs/06_status/proof/WORK-1'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'docs/06_status/lanes/WORK-1.json'),
    JSON.stringify({ issue_id: 'WORK-1', branch: 'claude/work-1-x' }),
  );
  fs.writeFileSync(path.join(root, 'docs/06_status/proof/WORK-1/evidence.json'), '{}');
  return root;
}

test('parseArgs reads --branch alongside the existing flags', () => {
  assert.deepEqual(
    parseArgs(['node', 's', '--branch', 'claude/work-1-x', '--expected-sha=abc', '--tier', 'T1', '--bundle-path', 'b.json']),
    { branch: 'claude/work-1-x', expectedSha: 'abc', tier: 'T1', bundlePath: 'b.json', baseSha: undefined },
  );
});

test('the lane resolved from the PR branch uses its own scoped evidence, not the shared bundle', () => {
  const root = fixtureRoot();
  assert.equal(resolveLaneIdForBranch('claude/work-1-x', root), 'WORK-1');
  assert.deepEqual(
    resolveEvidencePath({ branch: 'claude/work-1-x', bundlePath: 'docs/06_status/proof/bundle.json' }, root),
    { path: 'docs/06_status/proof/WORK-1/evidence.json', source: 'lane', laneId: 'WORK-1' },
  );
});

// PM review at df106ed59: the shared bundle is bound to an old main commit
// (b959bcaf1), an ancestor of every later PR head, so as a fallback it would
// "verify" any PR. Missing or ambiguous branch-scoped evidence fails closed.
test('a branch no lane manifest names fails closed instead of falling back to the shared bundle', () => {
  const root = fixtureRoot();
  fs.writeFileSync(
    path.join(root, 'docs/06_status/proof/bundle.json'),
    JSON.stringify({ issue_id: 'UTV2-996', merge_sha: 'b959bcaf1da9803a5c18592ce41757c502354ffd' }),
  );
  const resolved = resolveEvidencePath({ branch: 'claude/other', bundlePath: 'docs/06_status/proof/bundle.json' }, root);
  assert.equal(resolved.path, null);
  assert.match(resolved.refusal ?? '', /no lane manifest names branch claude\/other/);
});

test('a lane without scoped evidence refuses an unrelated shared bundle, and accepts only its own', () => {
  const root = fixtureRoot();
  fs.rmSync(path.join(root, 'docs/06_status/proof/WORK-1/evidence.json'));
  const bundle = path.join(root, 'docs/06_status/proof/bundle.json');

  fs.writeFileSync(bundle, JSON.stringify({ issue_id: 'UTV2-996', merge_sha: 'b959bca' }));
  const unrelated = resolveEvidencePath({ branch: 'claude/work-1-x', bundlePath: 'docs/06_status/proof/bundle.json' }, root);
  assert.equal(unrelated.path, null);
  assert.match(unrelated.refusal ?? '', /shared bundle belongs to UTV2-996/);

  fs.writeFileSync(bundle, JSON.stringify({ issue_id: 'WORK-1', merge_sha: 'abcdef1' }));
  assert.deepEqual(
    resolveEvidencePath({ branch: 'claude/work-1-x', bundlePath: 'docs/06_status/proof/bundle.json' }, root),
    { path: 'docs/06_status/proof/bundle.json', source: 'shared', laneId: 'WORK-1' },
  );

  fs.rmSync(bundle);
  assert.match(
    resolveEvidencePath({ branch: 'claude/work-1-x', bundlePath: 'docs/06_status/proof/bundle.json' }, root).refusal ?? '',
    /lane WORK-1 has no evidence/,
  );
});

test('two manifests naming the same branch never pick a lane', () => {
  const root = fixtureRoot();
  fs.writeFileSync(
    path.join(root, 'docs/06_status/lanes/WORK-2.json'),
    JSON.stringify({ issue_id: 'WORK-2', branch: 'claude/work-1-x' }),
  );
  assert.equal(resolveLaneIdForBranch('claude/work-1-x', root), null);
  const resolved = resolveEvidencePath({ branch: 'claude/work-1-x', bundlePath: 'docs/06_status/proof/bundle.json' }, root);
  assert.equal(resolved.path, null);
  assert.match(resolved.refusal ?? '', /named by 2 lane manifests \(WORK-1, WORK-2\)/);
});

test('the CLI exits 1 for an unknown branch even though the shared bundle SHA is an ancestor of the head', () => {
  const head = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
  const run = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/ci/bundle-sha-check.ts', '--branch', 'claude/no-such-lane-branch',
      '--bundle-path', 'docs/06_status/proof/bundle.json', '--expected-sha', head, '--tier', 'T1'],
    { encoding: 'utf8' },
  );
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /refused \(fail closed\): no lane manifest names branch/);
});

test('readBoundSha prefers schema-v2 sha_binding and still reads legacy fields', () => {
  const sha = '825195b361a107072b5b2402e8e6a37ddb7e5df4';
  assert.equal(readBoundSha({ sha_binding: { merge_sha: null, verified_source_sha: sha } }), sha);
  assert.equal(readBoundSha({ sha_binding: { merge_sha: 'abcdef1', verified_source_sha: sha } }), 'abcdef1');
  assert.equal(readBoundSha({ merge_sha: 'b959bca' }), 'b959bca');
  assert.equal(readBoundSha({ mergeSha: 'b959bca' }), 'b959bca');
  assert.equal(readBoundSha({ sha_binding: { merge_sha: 'set-by-ci', verified_source_sha: null } }), undefined);
});

test('lane-resolved evidence must name that lane', () => {
  assert.equal(checkEvidenceOwner({ issue_id: 'WORK-1' }, 'WORK-1'), null);
  assert.match(checkEvidenceOwner({ issue_id: 'UTV2-996' }, 'WORK-1') ?? '', /UTV2-996, not lane WORK-1/);
  assert.match(checkEvidenceOwner({}, 'WORK-1') ?? '', /missing, not lane WORK-1/);
  assert.equal(checkEvidenceOwner({ issue_id: 'UTV2-996' }, null), null);
});

function ancestry(edges: Record<string, Ancestry>): (a: string, d: string) => Ancestry {
  return (a, d) => edges[`${a}>${d}`] ?? 'no';
}

test('lane evidence bound to a commit already on the base branch cannot satisfy the tie check', () => {
  const tie = evaluateTie(
    { boundSha: 'b959bcaf1', expectedSha: 'aa0057b10', baseSha: 'a6c561b5a' },
    ancestry({ 'b959bcaf1>aa0057b10': 'yes', 'b959bcaf1>a6c561b5a': 'yes' }),
  );
  assert.equal(tie.ok, false);
  assert.match(tie.detail, /already on the base branch/);
});

test("evidence bound to the PR's own commit passes; unreadable ancestry fails", () => {
  const own = ancestry({ '825195b36>aa0057b10': 'yes', '825195b36>a6c561b5a': 'no' });
  assert.equal(evaluateTie({ boundSha: '825195b36', expectedSha: 'aa0057b10', baseSha: 'a6c561b5a' }, own).ok, true);
  assert.equal(evaluateTie({ boundSha: 'aa0057b10', expectedSha: 'aa0057b10' }, ancestry({})).ok, true);
  assert.equal(evaluateTie({ boundSha: 'abc1234', expectedSha: 'aa0057b10' }, ancestry({})).ok, false);
  assert.equal(evaluateTie({ boundSha: '825195b36', expectedSha: 'aa0057b10' }, () => 'unknown').ok, false);
  assert.equal(
    evaluateTie(
      { boundSha: '825195b36', expectedSha: 'aa0057b10', baseSha: 'a6c561b5a' },
      ancestry({ '825195b36>aa0057b10': 'yes', '825195b36>a6c561b5a': 'unknown' }),
    ).ok,
    false,
  );
});

test('a non-hex legacy SHA field is never handed to git', () => {
  assert.equal(readBoundSha({ merge_sha: 'HEAD; echo injected' }), undefined);
  assert.equal(readBoundSha({ mergeSha: 'b959bca' }), 'b959bca');
});
