import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, readBoundSha, resolveEvidencePath, resolveLaneIdForBranch } from './bundle-sha-check.js';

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
    { branch: 'claude/work-1-x', expectedSha: 'abc', tier: 'T1', bundlePath: 'b.json' },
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

test('a branch with no lane, or a lane with no scoped evidence, falls back to the shared bundle', () => {
  const root = fixtureRoot();
  assert.equal(
    resolveEvidencePath({ branch: 'claude/other', bundlePath: 'shared.json' }, root).source,
    'shared',
  );
  fs.rmSync(path.join(root, 'docs/06_status/proof/WORK-1/evidence.json'));
  assert.deepEqual(resolveEvidencePath({ branch: 'claude/work-1-x', bundlePath: 'shared.json' }, root), {
    path: 'shared.json',
    source: 'shared',
    laneId: 'WORK-1',
  });
  assert.equal(resolveEvidencePath({ branch: 'claude/work-1-x' }, root).source, 'none');
});

test('two manifests naming the same branch never pick a lane', () => {
  const root = fixtureRoot();
  fs.writeFileSync(
    path.join(root, 'docs/06_status/lanes/WORK-2.json'),
    JSON.stringify({ issue_id: 'WORK-2', branch: 'claude/work-1-x' }),
  );
  assert.equal(resolveLaneIdForBranch('claude/work-1-x', root), null);
});

test('readBoundSha prefers schema-v2 sha_binding and still reads legacy fields', () => {
  const sha = '825195b361a107072b5b2402e8e6a37ddb7e5df4';
  assert.equal(readBoundSha({ sha_binding: { merge_sha: null, verified_source_sha: sha } }), sha);
  assert.equal(readBoundSha({ sha_binding: { merge_sha: 'abcdef1', verified_source_sha: sha } }), 'abcdef1');
  assert.equal(readBoundSha({ merge_sha: 'b959bca' }), 'b959bca');
  assert.equal(readBoundSha({ mergeSha: 'b959bca' }), 'b959bca');
  assert.equal(readBoundSha({ sha_binding: { merge_sha: 'set-by-ci', verified_source_sha: null } }), undefined);
});
