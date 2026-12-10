import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  checkCanonicalPreMergeProof,
  isCanonicalSchemaV2Evidence,
  selectProofSourceMode,
  type GitHubPullRequestMetadata,
} from './proof-check-canonical.js';

const ISSUE_ID = 'WORK-2026121001';
const PR_NUMBER = 1899;
const BRANCH = 'codex/work-2026121001-fresh-setup';
const REPOSITORY_URL = 'https://github.com/griff843/Unit-Talk-v2';

interface FixtureOptions {
  laneOverrides?: Record<string, unknown>;
  evidenceOverrides?: Record<string, unknown>;
  includeSourceChangeAfterAnchor?: boolean;
  omitEvidence?: boolean;
  omitVerification?: boolean;
  malformedEvidence?: boolean;
  useUnrelatedSource?: boolean;
  verificationPrUrl?: string;
  pullRequestOverrides?: {
    state?: string;
    headRef?: string;
    headSha?: string;
    headRepository?: string | null;
    baseRef?: string;
    baseRepository?: string | null;
  };
}

interface ProofFixture {
  root: string;
  sourceSha: string;
  headSha: string;
  cleanup: () => void;
  markShallow: () => void;
  pullRequestMetadata: GitHubPullRequestMetadata;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

function commit(root: string, message: string): string {
  git(root, 'add', '--all');
  git(root, 'commit', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

function createFixture(options: FixtureOptions = {}): ProofFixture {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'canonical-proof-check-'));
  const root = path.join(parent, 'repo');
  const remote = path.join(parent, 'remote.git');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '--bare', remote], { encoding: 'utf8', stdio: 'ignore' });
  execFileSync('git', ['init', '--initial-branch=main', root], { encoding: 'utf8', stdio: 'ignore' });
  git(root, 'config', 'user.name', 'Proof Check Test');
  git(root, 'config', 'user.email', 'proof-check@example.invalid');
  git(root, 'config', 'remote.origin.url', `${REPOSITORY_URL}.git`);
  git(root, 'config', `url.${pathToFileURL(remote).href}.insteadOf`, `${REPOSITORY_URL}.git`);
  write(root, 'source.ts', 'export const implementation = true;\n');
  commit(root, 'implementation');

  const lane = {
    schema_version: 2,
    issue_id: ISSUE_ID,
    lane_type: 'governance',
    executor: 'codex-cli',
    tier: 'T1',
    branch: BRANCH,
    base_branch: 'main',
    pr_url: `${REPOSITORY_URL}/pull/${PR_NUMBER}`,
    status: 'in_review',
    ...options.laneOverrides,
  };
  write(root, `docs/06_status/lanes/${ISSUE_ID}.json`, `${JSON.stringify(lane, null, 2)}\n`);
  commit(root, 'admitted lane');

  git(root, 'commit', '--allow-empty', '-m', 'verified implementation source');
  const sourceSha = git(root, 'rev-parse', 'HEAD');
  const unrelatedSourceSha = git(root, 'commit-tree', git(root, 'rev-parse', 'HEAD^{tree}'), '-m', 'unrelated source');
  const evidenceSourceSha = options.useUnrelatedSource ? unrelatedSourceSha : sourceSha;
  const evidence = {
    schema_version: 2,
    issue_id: ISSUE_ID,
    proof_profile: 'static',
    sha_binding: {
      merge_sha: null,
      verified_source_sha: evidenceSourceSha,
      evidence_commit_sha: 'set-by-ci',
      current_pr_head_sha: 'set-by-ci',
    },
    static_proof: { type_check: { status: 'PASS' } },
    ...options.evidenceOverrides,
  };
  if (!options.omitEvidence) {
    write(root, `docs/06_status/proof/${ISSUE_ID}/evidence.json`, options.malformedEvidence
      ? '{not-json}\n'
      : `${JSON.stringify(evidence, null, 2)}\n`);
  }
  if (!options.omitVerification) {
    write(root, `docs/06_status/proof/${ISSUE_ID}/verification.md`, [
      'MERGE_SHA: pending merge',
      '',
      '## Assertions',
      '- [x] Source and proof identity are checked.',
      '',
      '## Evidence',
      '```text',
      'verified test fixture',
      '```',
      '',
      '## Merge SHA Binding',
      `Merge SHA: pending merge`,
      'PR: ' + (options.verificationPrUrl ?? (REPOSITORY_URL + '/pull/' + PR_NUMBER)),
      '',
    ].join('\n'));
  }
  if (options.includeSourceChangeAfterAnchor) {
    write(root, 'source-after-anchor.ts', 'export const changed = true;\n');
  }
  const headSha = commit(root, 'proof-only evidence');
  const laneBranch = typeof lane['branch'] === 'string' ? lane['branch'] : BRANCH;
  const baseBranch = typeof lane['base_branch'] === 'string' ? lane['base_branch'] : 'main';
  git(root, 'push', 'origin', 'HEAD:refs/heads/' + laneBranch);
  git(root, 'push', 'origin', 'HEAD:refs/pull/' + PR_NUMBER + '/head');
  const metadataOverrides = options.pullRequestOverrides ?? {};
  const pullRequestMetadata: GitHubPullRequestMetadata = {
    state: metadataOverrides.state ?? 'open',
    head: {
      ref: metadataOverrides.headRef ?? laneBranch,
      sha: metadataOverrides.headSha ?? headSha,
      repository: metadataOverrides.headRepository === undefined
        ? 'griff843/Unit-Talk-v2'
        : metadataOverrides.headRepository,
    },
    base: {
      ref: metadataOverrides.baseRef ?? baseBranch,
      repository: metadataOverrides.baseRepository === undefined
        ? 'griff843/Unit-Talk-v2'
        : metadataOverrides.baseRepository,
    },
  };

  return {
    root,
    sourceSha,
    headSha,
    pullRequestMetadata,
    cleanup: () => fs.rmSync(parent, { recursive: true, force: true }),
    markShallow: () => fs.writeFileSync(path.join(root, '.git', 'shallow'), `${sourceSha}\n`),
  };
}

function check(
  fixture: ProofFixture,
  overrides: Partial<Parameters<typeof checkCanonicalPreMergeProof>[0]> = {},
  lookup: () => GitHubPullRequestMetadata | null = () => fixture.pullRequestMetadata,
) {
  return checkCanonicalPreMergeProof({
    repoRoot: fixture.root,
    issueId: ISSUE_ID,
    prNumber: PR_NUMBER,
    headSha: fixture.headSha,
    ...overrides,
  }, lookup);
}

test('canonical v2 classifier requires the canonical binding field', () => {
  assert.equal(isCanonicalSchemaV2Evidence({ schema_version: 2, sha_binding: {} }), true);
  assert.equal(isCanonicalSchemaV2Evidence({ schema_version: 2 }), false);
  assert.equal(isCanonicalSchemaV2Evidence({ schema_version: '2', sha_binding: {} }), false);
  assert.equal(isCanonicalSchemaV2Evidence(null), false);
});

test('accepts a canonical governance T1 proof from the exact same-repository PR head', t => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  const result = check(fixture);
  assert.deepEqual(result.failures, []);
  assert.equal(result.sourceSha, fixture.sourceSha);
});

test('rejects a lane URL for a different repository or PR number', t => {
  const fixture = createFixture({ laneOverrides: { pr_url: 'https://github.com/attacker/other/pull/1900' } });
  t.after(fixture.cleanup);
  const result = check(fixture);
  assert.equal(result.sourceSha, null);
  assert.match(result.failures.join('\n'), /identify this open governance T1 PR/);
});

test('rejects an admitted branch that does not resolve to the exact PR head', t => {
  const fixture = createFixture({ laneOverrides: { branch: 'codex/other-branch' } });
  t.after(fixture.cleanup);
  const result = check(fixture, {}, () => ({
    ...fixture.pullRequestMetadata,
    head: { ...fixture.pullRequestMetadata.head, ref: BRANCH },
  }));
  assert.equal(result.sourceSha, null);
  assert.match(result.failures.join('\n'), /GitHub PR must be open/);
});

test('refuses an explicit pre-merge PR when its exact head is unavailable instead of selecting local proof', () => {
  assert.equal(selectProofSourceMode({ prNumber: PR_NUMBER, postMerge: false, exactPrHeadKnown: false }), 'refuse');
  assert.equal(selectProofSourceMode({ prNumber: PR_NUMBER, postMerge: false, exactPrHeadKnown: true }), 'exact-pr-head');
  assert.equal(selectProofSourceMode({ prNumber: null, postMerge: false, exactPrHeadKnown: false }), 'local');
  assert.equal(selectProofSourceMode({ prNumber: PR_NUMBER, postMerge: true, exactPrHeadKnown: false }), 'local');
});

test('refuses unavailable GitHub metadata and same-SHA PRs with a different head branch, fork, base, state, or SHA', t => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  assert.match(check(fixture, {}, () => null).failures.join('\\n'), /metadata is unavailable/);
  const mutations = [
    { headRef: 'codex/same-sha-other-branch' },
    { headRepository: 'attacker/Unit-Talk-v2' },
    { baseRef: 'release' },
    { baseRepository: 'attacker/Unit-Talk-v2' },
    { state: 'closed' },
    { headSha: 'a'.repeat(40) },
  ];
  for (const mutation of mutations) {
    const result = check(fixture, {}, () => ({
      ...fixture.pullRequestMetadata,
      head: {
        ...fixture.pullRequestMetadata.head,
        ...('headRef' in mutation ? { ref: mutation.headRef } : {}),
        ...('headRepository' in mutation ? { repository: mutation.headRepository } : {}),
        ...('headSha' in mutation ? { sha: mutation.headSha } : {}),
      },
      base: {
        ...fixture.pullRequestMetadata.base,
        ...('baseRef' in mutation ? { ref: mutation.baseRef } : {}),
        ...('baseRepository' in mutation ? { repository: mutation.baseRepository } : {}),
      },
      ...('state' in mutation ? { state: mutation.state } : {}),
    }));
    assert.equal(result.sourceSha, null);
    assert.match(result.failures.join('\\n'), /GitHub PR must be open/);
  }
});

test('rejects a verification markdown binding that names a different PR', t => {
  const fixture = createFixture({ verificationPrUrl: REPOSITORY_URL + '/pull/1900' });
  t.after(fixture.cleanup);
  const result = check(fixture);
  assert.equal(result.sourceSha, null);
  assert.match(result.failures.join('\\n'), /markdown PR binding/);
});

test('rejects non-governance, non-T1, and non-static proof profiles', () => {
  const cases: FixtureOptions[] = [
    { laneOverrides: { lane_type: 'runtime' } },
    { laneOverrides: { tier: 'T2' } },
    { evidenceOverrides: { proof_profile: 'app-runtime' } },
  ];
  for (const options of cases) {
    const fixture = createFixture(options);
    try {
      const result = check(fixture);
      assert.equal(result.sourceSha, null);
      assert.match(result.failures.join('\n'), /identify this open governance T1 PR|proof_profile app-runtime conflicts/);
    } finally {
      fixture.cleanup();
    }
  }
});

test('rejects missing or malformed committed evidence and verification', () => {
  const cases: FixtureOptions[] = [
    { omitEvidence: true },
    { malformedEvidence: true },
    { omitVerification: true },
  ];
  for (const options of cases) {
    const fixture = createFixture(options);
    try {
      const result = check(fixture);
      assert.equal(result.sourceSha, null);
      assert.ok(result.failures.length > 0);
    } finally {
      fixture.cleanup();
    }
  }
});

test('rejects a verified source commit that is not an ancestor of the exact PR head', t => {
  const fixture = createFixture({ useUnrelatedSource: true });
  t.after(fixture.cleanup);
  const result = check(fixture);
  assert.equal(result.sourceSha, null);
  assert.match(result.failures.join('\n'), /Verified source/);
});

test('rejects unrelated source changes after the verified source SHA', t => {
  const fixture = createFixture({ includeSourceChangeAfterAnchor: true });
  t.after(fixture.cleanup);
  const result = check(fixture);
  assert.equal(result.sourceSha, null);
  assert.match(result.failures.join('\n'), /outside this proof directory/);
});

test('refuses shallow or incomplete commit history', t => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  fixture.markShallow();
  const result = check(fixture);
  assert.equal(result.sourceSha, null);
  assert.match(result.failures.join('\n'), /Complete Git history/);
});

