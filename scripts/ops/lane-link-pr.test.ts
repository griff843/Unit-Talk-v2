import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  type LaneManifest,
  ROOT,
  issueToManifestPath,
  preflightTokenPathForBranch,
} from './shared.js';
import { LEGACY_READMISSION_COMMITS, readImmutablePreflightEvidence, recoverMissingPreflightToken } from './lane-link-pr.js';
import {
  buildLaneFinalizePlan,
  resolveLaneFinalizeInput,
  runLaneFinalizePlan,
  type LaneFinalizeRunner,
} from './lane-finalize.js';

function runLaneLinkPr(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      'scripts/ops/lane-link-pr.ts',
      ...args,
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: 'pipe',
      env,
    },
  );
}

function withManifest(
  issueId: string,
  status: LaneManifest['status'],
  laneType: 'codex-cli' | 'claude' | 'codex-cloud' = 'codex-cli',
  mutate?: (manifest: Record<string, unknown>) => void,
): string {
  const preflightToken = `.out/ops/preflight/${issueId.toLowerCase()}-token.json`;
  const preflightTokenPath = path.join(ROOT, preflightToken);
  fs.mkdirSync(path.dirname(preflightTokenPath), { recursive: true });
  fs.writeFileSync(preflightTokenPath, '{}\n', 'utf8');

  const manifest = {
    schema_version: 1,
    issue_id: issueId,
    lane_type: laneType,
    tier: 'T2',
    worktree_path: path.join(
      ROOT,
      '.out',
      'worktrees',
      `codex__${issueId.toLowerCase()}-receive`,
    ),
    branch: `codex/${issueId.toLowerCase()}-receive`,
    base_branch: 'main',
    commit_sha: null,
    pr_url: null,
    files_changed: [],
    file_scope_lock: ['scripts/codex-receive.ts'],
    expected_proof_paths: ['docs/06_status/proof/placeholder.md'],
    status,
    started_at: '2026-04-11T00:00:00.000Z',
    heartbeat_at: '2026-04-11T00:00:00.000Z',
    closed_at: null,
    blocked_by: [],
    preflight_token: preflightToken,
    created_by: laneType === 'claude' ? 'claude' : 'codex-cli',
    truth_check_history: [],
    reopen_history: [],
  };
  if (mutate) {
    mutate(manifest);
  }
  const filePath = issueToManifestPath(issueId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return filePath;
}

function cleanup(issueId: string): void {
  fs.rmSync(issueToManifestPath(issueId), { force: true });
  fs.rmSync(
    path.join(
      ROOT,
      '.out',
      'ops',
      'preflight',
      `${issueId.toLowerCase()}-token.json`,
    ),
    {
      force: true,
    },
  );
}

function recoveryManifest(issueId: string): LaneManifest {
  const branch = `codex/${issueId.toLowerCase()}-recovery`;
  return {
    schema_version: 1,
    issue_id: issueId,
    lane_type: 'governance',
    executor: 'codex-cli',
    tier: 'T1',
    worktree_path: ROOT,
    branch,
    base_branch: 'main',
    commit_sha: null,
    pr_url: null,
    files_changed: [],
    file_scope_lock: ['scripts/ops/lane-link-pr.ts'],
    expected_proof_paths: [],
    status: 'started',
    started_at: '2026-08-08T00:00:00.000Z',
    heartbeat_at: '2026-08-08T00:00:00.000Z',
    closed_at: null,
    blocked_by: [],
    preflight_token: `.out/ops/preflight/${branch}.json`,
    created_by: 'codex-cli',
    truth_check_history: [],
    reopen_history: [],
  };
}

function immutablePreflightEvidenceRunner(
  manifest: LaneManifest,
  options: {
    historicalDeferral?: 'deferred_to_ci';
    introductions?: string[];
    mutateEvidence?: (evidence: Record<string, unknown>) => void;
  } = {},
) {
  const sourceCommit = '1'.repeat(40);
  const evidence = {
    ...manifest,
    status: 'started',
    pr_url: null,
    commit_sha: null,
    files_changed: [],
    blocked_by: [],
    truth_check_history: [],
    reopen_history: [],
    heartbeat_at: manifest.started_at,
  } as Record<string, unknown>;
  if (options.historicalDeferral) {
    evidence['t1_live_db_precondition'] = options.historicalDeferral;
  } else {
    delete evidence['t1_live_db_precondition'];
  }
  options.mutateEvidence?.(evidence);

  return (args: string[]) => {
    if (args[0] === 'log') {
      return {
        ok: true,
        stdout: (options.introductions ?? [sourceCommit]).join('\n'),
        stderr: '',
      };
    }
    if (args[0] === 'merge-base') {
      return { ok: true, stdout: '', stderr: '' };
    }
    if (args[0] === 'diff-tree') {
      return {
        ok: true,
        stdout: `A\tdocs/06_status/lanes/${manifest.issue_id}.json`,
        stderr: '',
      };
    }
    if (args[0] === 'show') {
      return { ok: true, stdout: JSON.stringify(evidence), stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') {
      return { ok: true, stdout: 'false', stderr: '' };
    }
    return {
      ok: false,
      stdout: '',
      stderr: `unexpected git command: ${args.join(' ')}`,
    };
  };
}

test('missing-token recovery re-proves ownership, PR binding, dependencies, and scope', () => {
  const manifest = recoveryManifest('UTV2-99110');
  const tokenPath = preflightTokenPathForBranch(manifest.branch);
  fs.rmSync(tokenPath, { force: true });
  let writtenToken: Record<string, unknown> | undefined;
  try {
    recoverMissingPreflightToken(
      manifest,
      manifest.branch,
      'https://github.com/example/unit-talk/pull/130',
      {
        cwd: ROOT,
        currentBranch: () => manifest.branch,
        currentHead: () => 'a'.repeat(40),
        isClean: () => true,
        dependenciesReady: () => true,
        readPullRequest: () => ({
          url: 'https://github.com/example/unit-talk/pull/130',
          headRefName: manifest.branch,
          headRefOid: 'a'.repeat(40),
          baseRefName: 'main',
          state: 'OPEN',
        }),
        activeManifests: () => [manifest],
        gitRunner: immutablePreflightEvidenceRunner(manifest),
        now: () => new Date('2026-08-08T12:00:00.000Z'),
        randomUUID: () => 'recovery-run-id',
        writeToken: (_path, token) => {
          writtenToken = token as unknown as Record<string, unknown>;
        },
      },
    );
    assert.strictEqual(writtenToken?.['head_sha'], 'a'.repeat(40));
    assert.strictEqual(writtenToken?.['status'], 'pass');
    assert.strictEqual(writtenToken?.['preflight_run_id'], 'recovery-run-id');
  } finally {
    fs.rmSync(tokenPath, { force: true });
  }
});

test('missing-token recovery derives T1 live-DB deferral from immutable lane-start evidence', () => {
  const manifest = recoveryManifest('UTV2-99118');
  manifest.t1_live_db_precondition = 'deferred_to_ci';
  const tokenPath = preflightTokenPathForBranch(manifest.branch);
  fs.rmSync(tokenPath, { force: true });
  let writtenToken: Record<string, unknown> | undefined;
  try {
    recoverMissingPreflightToken(
      manifest,
      manifest.branch,
      'https://github.com/example/unit-talk/pull/137',
      {
        cwd: ROOT,
        currentBranch: () => manifest.branch,
        currentHead: () => 'c'.repeat(40),
        isClean: () => true,
        dependenciesReady: () => true,
        readPullRequest: () => ({
          url: 'https://github.com/example/unit-talk/pull/137',
          headRefName: manifest.branch,
          headRefOid: 'c'.repeat(40),
          baseRefName: 'main',
          state: 'OPEN',
        }),
        activeManifests: () => [manifest],
        gitRunner: immutablePreflightEvidenceRunner(manifest, {
          historicalDeferral: 'deferred_to_ci',
        }),
        writeToken: (_path, token) => {
          writtenToken = token as unknown as Record<string, unknown>;
        },
      },
    );
    assert.strictEqual(
      writtenToken?.['t1_live_db_precondition'],
      'deferred_to_ci',
    );

    delete manifest.t1_live_db_precondition;
    writtenToken = undefined;
    recoverMissingPreflightToken(
      manifest,
      manifest.branch,
      'https://github.com/example/unit-talk/pull/137',
      {
        cwd: ROOT,
        currentBranch: () => manifest.branch,
        currentHead: () => 'c'.repeat(40),
        isClean: () => true,
        dependenciesReady: () => true,
        readPullRequest: () => ({
          url: 'https://github.com/example/unit-talk/pull/137',
          headRefName: manifest.branch,
          headRefOid: 'c'.repeat(40),
          baseRefName: 'main',
          state: 'OPEN',
        }),
        activeManifests: () => [manifest],
        gitRunner: immutablePreflightEvidenceRunner(manifest),
        writeToken: (_path, token) => {
          writtenToken = token as unknown as Record<string, unknown>;
        },
      },
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        writtenToken,
        't1_live_db_precondition',
      ),
      false,
    );
  } finally {
    fs.rmSync(tokenPath, { force: true });
  }
});

test('missing-token recovery refuses a manifest-manufactured T1 live-DB deferral', () => {
  const manifest = recoveryManifest('UTV2-99119');
  manifest.t1_live_db_precondition = 'deferred_to_ci';
  const tokenPath = preflightTokenPathForBranch(manifest.branch);
  fs.rmSync(tokenPath, { force: true });
  let tokenWritten = false;
  try {
    assert.throws(
      () =>
        recoverMissingPreflightToken(
          manifest,
          manifest.branch,
          'https://github.com/example/unit-talk/pull/138',
          {
            cwd: ROOT,
            currentBranch: () => manifest.branch,
            currentHead: () => 'd'.repeat(40),
            isClean: () => true,
            dependenciesReady: () => true,
            readPullRequest: () => ({
              url: 'https://github.com/example/unit-talk/pull/138',
              headRefName: manifest.branch,
              headRefOid: 'd'.repeat(40),
              baseRefName: 'main',
              state: 'OPEN',
            }),
            activeManifests: () => [manifest],
            gitRunner: immutablePreflightEvidenceRunner(manifest),
            writeToken: () => {
              tokenWritten = true;
            },
          },
        ),
      /does not match immutable preflight evidence/,
    );
    assert.equal(tokenWritten, false);
  } finally {
    fs.rmSync(tokenPath, { force: true });
  }
});

test('missing-token recovery refuses missing, ambiguous, or incomplete immutable evidence', () => {
  const manifest = recoveryManifest('UTV2-99120');
  manifest.t1_live_db_precondition = 'deferred_to_ci';
  const commonDeps = {
    cwd: ROOT,
    currentBranch: () => manifest.branch,
    currentHead: () => 'e'.repeat(40),
    isClean: () => true,
    dependenciesReady: () => true,
    readPullRequest: () => ({
      url: 'https://github.com/example/unit-talk/pull/139',
      headRefName: manifest.branch,
      headRefOid: 'e'.repeat(40),
      baseRefName: 'main',
      state: 'OPEN',
    }),
    activeManifests: () => [manifest],
    writeToken: () => assert.fail('token must not be written'),
  };

  assert.throws(
    () =>
      recoverMissingPreflightToken(
        manifest,
        manifest.branch,
        'https://github.com/example/unit-talk/pull/139',
        {
          ...commonDeps,
          gitRunner: immutablePreflightEvidenceRunner(manifest, {
            historicalDeferral: 'deferred_to_ci',
            introductions: [],
          }),
        },
      ),
    /Immutable preflight evidence is missing/,
  );
  assert.throws(
    () =>
      recoverMissingPreflightToken(
        manifest,
        manifest.branch,
        'https://github.com/example/unit-talk/pull/139',
        {
          ...commonDeps,
          gitRunner: immutablePreflightEvidenceRunner(manifest, {
            historicalDeferral: 'deferred_to_ci',
            introductions: ['1'.repeat(40), '2'.repeat(40)],
          }),
        },
      ),
    /Immutable preflight evidence is ambiguous/,
  );
  assert.throws(
    () =>
      recoverMissingPreflightToken(
        manifest,
        manifest.branch,
        'https://github.com/example/unit-talk/pull/139',
        {
          ...commonDeps,
          gitRunner: immutablePreflightEvidenceRunner(manifest, {
            historicalDeferral: 'deferred_to_ci',
            mutateEvidence: (evidence) => {
              evidence['status'] = 'in_review';
            },
          }),
        },
      ),
    /manifest introduction is not a pristine lane-start record/,
  );
});

test('missing-token recovery refuses when shallow history cannot be deepened to immutable evidence', () => {
  const manifest = recoveryManifest('UTV2-99121');
  manifest.t1_live_db_precondition = 'deferred_to_ci';
  const commands: string[][] = [];

  assert.throws(
    () =>
      recoverMissingPreflightToken(
        manifest,
        manifest.branch,
        'https://github.com/example/unit-talk/pull/140',
        {
          cwd: ROOT,
          currentBranch: () => manifest.branch,
          currentHead: () => 'f'.repeat(40),
          isClean: () => true,
          dependenciesReady: () => true,
          readPullRequest: () => ({
            url: 'https://github.com/example/unit-talk/pull/140',
            headRefName: manifest.branch,
            headRefOid: 'f'.repeat(40),
            baseRefName: 'main',
            state: 'OPEN',
          }),
          activeManifests: () => [manifest],
          gitRunner: (args) => {
            commands.push(args);
            if (args[0] === 'rev-parse') {
              return { ok: true, stdout: 'true', stderr: '' };
            }
            if (args[0] === 'fetch') {
              return {
                ok: false,
                stdout: '',
                stderr: 'authoritative history unavailable',
              };
            }
            return {
              ok: false,
              stdout: '',
              stderr: `unexpected git command: ${args.join(' ')}`,
            };
          },
          writeToken: () => assert.fail('token must not be written'),
        },
      ),
    /authoritative branch history could not be deepened/,
  );
  assert.deepEqual(
    commands.map((args) => args[0]),
    ['rev-parse', 'fetch'],
  );
});

test('missing-token recovery fails closed when only the PR head ref differs', () => {
  const manifest = recoveryManifest('UTV2-99117');
  const tokenPath = preflightTokenPathForBranch(manifest.branch);
  fs.rmSync(tokenPath, { force: true });
  let tokenWritten = false;
  try {
    assert.throws(
      () =>
        recoverMissingPreflightToken(
          manifest,
          manifest.branch,
          'https://github.com/example/unit-talk/pull/136',
          {
            cwd: ROOT,
            currentBranch: () => manifest.branch,
            currentHead: () => 'a'.repeat(40),
            isClean: () => true,
            dependenciesReady: () => true,
            readPullRequest: () => ({
              url: 'https://github.com/example/unit-talk/pull/136',
              headRefName: 'codex/utv2-99117-other-ref',
              headRefOid: 'a'.repeat(40),
              baseRefName: 'main',
              state: 'OPEN',
            }),
            activeManifests: () => [manifest],
            writeToken: () => {
              tokenWritten = true;
            },
          },
        ),
      /does not match the open lane branch, base, and current HEAD/,
    );
    assert.equal(tokenWritten, false);
  } finally {
    fs.rmSync(tokenPath, { force: true });
  }
});

test('missing-token recovery fails closed on a foreign active scope collision', () => {
  const manifest = recoveryManifest('UTV2-99111');
  const foreign = {
    ...recoveryManifest('UTV2-99112'),
    file_scope_lock: [...manifest.file_scope_lock],
  };
  assert.throws(
    () =>
      recoverMissingPreflightToken(
        manifest,
        manifest.branch,
        'https://github.com/example/unit-talk/pull/131',
        {
          cwd: ROOT,
          currentBranch: () => manifest.branch,
          currentHead: () => 'b'.repeat(40),
          isClean: () => true,
          dependenciesReady: () => true,
          readPullRequest: () => ({
            url: 'https://github.com/example/unit-talk/pull/131',
            headRefName: manifest.branch,
            headRefOid: 'b'.repeat(40),
            baseRefName: 'main',
            state: 'OPEN',
          }),
          activeManifests: () => [manifest, foreign],
          writeToken: () => assert.fail('token must not be written'),
        },
      ),
    /scope overlaps active UTV2-99112/,
  );
});

test('lane-link-pr transitions a codex-cli lane to in_review', () => {
  const issueId = 'UTV2-99101';
  try {
    withManifest(issueId, 'started');
    const result = runLaneLinkPr([
      issueId,
      '--branch',
      `codex/${issueId.toLowerCase()}-receive`,
      '--pr',
      'https://github.com/example/unit-talk/pull/123',
    ]);
    assert.strictEqual(result.status, 0);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      code: string;
      status: string;
      pr_url: string;
    };
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.code, 'lane_linked');
    assert.strictEqual(payload.status, 'in_review');
    assert.strictEqual(
      payload.pr_url,
      'https://github.com/example/unit-talk/pull/123',
    );
  } finally {
    cleanup(issueId);
  }
});

test('lane-link-pr fails branch_mismatch from manifest truth', () => {
  const issueId = 'UTV2-99102';
  try {
    withManifest(issueId, 'started');
    const result = runLaneLinkPr([
      issueId,
      '--branch',
      'codex/utv2-99102-other',
      '--pr',
      'https://github.com/example/unit-talk/pull/124',
    ]);
    assert.strictEqual(result.status, 1);
    const payload = JSON.parse(result.stdout) as { code: string };
    assert.strictEqual(payload.code, 'branch_mismatch');
  } finally {
    cleanup(issueId);
  }
});

test('lane-link-pr is idempotent when already in_review with the same PR URL', () => {
  const issueId = 'UTV2-99103';
  try {
    withManifest(issueId, 'in_review', 'codex-cli', (manifest) => {
      manifest.pr_url = 'https://github.com/example/unit-talk/pull/125';
    });
    const result = runLaneLinkPr([
      issueId,
      '--branch',
      `codex/${issueId.toLowerCase()}-receive`,
      '--pr',
      'https://github.com/example/unit-talk/pull/125',
    ]);
    assert.strictEqual(result.status, 0);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      code: string;
      status: string;
      pr_url: string;
    };
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.code, 'lane_link_pr_noop');
    assert.strictEqual(payload.status, 'in_review');
    assert.strictEqual(
      payload.pr_url,
      'https://github.com/example/unit-talk/pull/125',
    );
  } finally {
    cleanup(issueId);
  }
});

test('lane-link-pr rejects conflicting PR URL for already in_review lanes', () => {
  const issueId = 'UTV2-99107';
  try {
    withManifest(issueId, 'in_review', 'codex-cli', (manifest) => {
      manifest.pr_url = 'https://github.com/example/unit-talk/pull/125';
    });
    const result = runLaneLinkPr([
      issueId,
      '--branch',
      `codex/${issueId.toLowerCase()}-receive`,
      '--pr',
      'https://github.com/example/unit-talk/pull/999',
    ]);
    assert.strictEqual(result.status, 1);
    const payload = JSON.parse(result.stdout) as { code: string };
    assert.strictEqual(payload.code, 'pr_url_mismatch');
  } finally {
    cleanup(issueId);
  }
});

test('lane-link-pr is a no-op for merged or done lanes when PR URL matches manifest truth', () => {
  for (const [issueId, status] of [
    ['UTV2-99108', 'merged'],
    ['UTV2-99109', 'done'],
  ] as const) {
    try {
      withManifest(issueId, status, 'codex-cli', (manifest) => {
        manifest.pr_url = 'https://github.com/example/unit-talk/pull/128';
      });
      const result = runLaneLinkPr([
        issueId,
        '--branch',
        `codex/${issueId.toLowerCase()}-receive`,
        '--pr',
        'https://github.com/example/unit-talk/pull/128',
      ]);
      assert.strictEqual(result.status, 0);
      const payload = JSON.parse(result.stdout) as {
        ok: boolean;
        code: string;
        status: string;
      };
      assert.strictEqual(payload.ok, true);
      assert.strictEqual(payload.code, 'lane_link_pr_noop');
      assert.strictEqual(payload.status, status);
    } finally {
      cleanup(issueId);
    }
  }
});

test('lane-link-pr rejects non-transitionable blocked status', () => {
  const issueId = 'UTV2-99104';
  try {
    withManifest(issueId, 'blocked');
    const result = runLaneLinkPr([
      issueId,
      '--branch',
      `codex/${issueId.toLowerCase()}-receive`,
      '--pr',
      'https://github.com/example/unit-talk/pull/126',
    ]);
    assert.strictEqual(result.status, 1);
    const payload = JSON.parse(result.stdout) as { code: string };
    assert.strictEqual(payload.code, 'status_not_transitionable');
  } finally {
    cleanup(issueId);
  }
});

test('lane-link-pr rejects invalid pr urls', () => {
  const issueId = 'UTV2-99105';
  try {
    withManifest(issueId, 'started');
    const result = runLaneLinkPr([
      issueId,
      '--branch',
      `codex/${issueId.toLowerCase()}-receive`,
      '--pr',
      'not-a-pr-url',
    ]);
    assert.strictEqual(result.status, 1);
    const payload = JSON.parse(result.stdout) as { code: string };
    assert.strictEqual(payload.code, 'pr_url_invalid');
  } finally {
    cleanup(issueId);
  }
});

test('lane-link-pr binds a Claude lane and resolves its issue from the branch name', () => {
  const issueId = 'UTV2-99106';
  try {
    withManifest(issueId, 'started', 'claude', (manifest) => {
      manifest['branch'] = `claude/${issueId.toLowerCase()}-receive`;
    });
    const result = runLaneLinkPr([
      '--branch',
      `claude/${issueId.toLowerCase()}-receive`,
      '--pr',
      'https://github.com/example/unit-talk/pull/127',
    ]);
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      code: string;
      status: string;
      pr_url: string;
    };
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.code, 'lane_linked');
    assert.strictEqual(payload.status, 'in_review');
    assert.strictEqual(
      payload.pr_url,
      'https://github.com/example/unit-talk/pull/127',
    );
  } finally {
    cleanup(issueId);
  }
});

test('PR binding feeds merge closeout without manual metadata repair', () => {
  const issueId = 'UTV2-99113';
  try {
    const manifestPath = withManifest(
      issueId,
      'started',
      'claude',
      (manifest) => {
        manifest['branch'] = `claude/${issueId.toLowerCase()}-lifecycle`;
      },
    );
    const link = runLaneLinkPr([
      '--branch',
      `claude/${issueId.toLowerCase()}-lifecycle`,
      '--pr',
      'https://github.com/example/unit-talk/pull/132',
    ]);
    assert.strictEqual(link.status, 0, link.stderr || link.stdout);

    const linkedManifest = JSON.parse(
      fs.readFileSync(manifestPath, 'utf8'),
    ) as LaneManifest;
    const resolved = resolveLaneFinalizeInput({ manifest: linkedManifest });
    assert.deepStrictEqual(resolved, { issueId, pr: '132' });

    const result = runLaneFinalizePlan(
      buildLaneFinalizePlan({ manifest: linkedManifest, pr: resolved.pr }),
      {
        runner: (() => ({
          status: 0,
          stdout: '',
          stderr: '',
        })) as LaneFinalizeRunner,
      },
    );
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(
      result.steps.map((step) => step.id),
      [
        'record_merge',
        'apply_tier_label',
        'apply_linear_tier_label',
        'generate_proof',
        'reconcile_current',
        'close_lane',
      ],
    );
    assert.strictEqual(
      result.steps.every((step) => step.status === 'passed'),
      true,
    );
  } finally {
    cleanup(issueId);
  }
});

test('GitHub pull_request binding does not depend on an ephemeral preflight token', () => {
  const issueId = 'UTV2-99114';
  try {
    withManifest(issueId, 'started', 'claude', (manifest) => {
      manifest['branch'] = `claude/${issueId.toLowerCase()}-event-binding`;
    });
    fs.rmSync(
      path.join(
        ROOT,
        '.out',
        'ops',
        'preflight',
        `${issueId.toLowerCase()}-token.json`,
      ),
      {
        force: true,
      },
    );

    const result = runLaneLinkPr(
      [
        '--branch',
        `claude/${issueId.toLowerCase()}-event-binding`,
        '--base',
        'main',
        '--pr',
        'https://github.com/example/unit-talk/pull/133',
        '--github-event',
      ],
      {
        ...process.env,
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request_target',
      },
    );
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout) as {
      ok: boolean;
      code: string;
      preflight_recovered: boolean;
    };
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.code, 'lane_linked');
    assert.strictEqual(payload.preflight_recovered, false);
  } finally {
    cleanup(issueId);
  }
});

test('GitHub event binding fails closed when the PR base differs from manifest truth', () => {
  const issueId = 'UTV2-99115';
  try {
    withManifest(issueId, 'started', 'codex-cli');
    const result = runLaneLinkPr(
      [
        '--branch',
        `codex/${issueId.toLowerCase()}-receive`,
        '--base',
        'release-candidate',
        '--pr',
        'https://github.com/example/unit-talk/pull/134',
        '--github-event',
      ],
      {
        ...process.env,
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request_target',
      },
    );
    assert.strictEqual(result.status, 1);
    const payload = JSON.parse(result.stdout) as { code: string };
    assert.strictEqual(payload.code, 'base_branch_mismatch');
  } finally {
    cleanup(issueId);
  }
});

test('retargeting a bound PR invalidates lifecycle truth and blocks wrong-base closeout', () => {
  const issueId = 'UTV2-99118';
  const branch = `codex/${issueId.toLowerCase()}-receive`;
  const prUrl = 'https://github.com/example/unit-talk/pull/136';
  try {
    const manifestPath = withManifest(issueId, 'started', 'codex-cli');
    const githubEventEnv = {
      ...process.env,
      GITHUB_ACTIONS: 'true',
      GITHUB_EVENT_NAME: 'pull_request_target',
    };

    const bound = runLaneLinkPr(
      [
        '--branch',
        branch,
        '--base',
        'main',
        '--pr',
        prUrl,
        '--github-event',
      ],
      githubEventEnv,
    );
    assert.strictEqual(bound.status, 0, bound.stderr || bound.stdout);

    // GitHub emits an edited event when the already-bound PR is retargeted.
    // Treat the later wrong-base merge as external truth: the durable lane
    // binding must already be gone before finalize is attempted.
    const retargeted = runLaneLinkPr(
      [
        '--branch',
        branch,
        '--base',
        'release-candidate',
        '--pr',
        prUrl,
        '--github-event',
      ],
      githubEventEnv,
    );
    assert.strictEqual(retargeted.status, 0, retargeted.stderr || retargeted.stdout);
    const retargetedPayload = JSON.parse(retargeted.stdout) as {
      ok: boolean;
      code: string;
      status: string;
    };
    assert.strictEqual(retargetedPayload.ok, true);
    assert.strictEqual(retargetedPayload.code, 'pr_binding_invalidated');
    assert.strictEqual(retargetedPayload.status, 'blocked');

    const invalidated = JSON.parse(
      fs.readFileSync(manifestPath, 'utf8'),
    ) as LaneManifest;
    assert.strictEqual(invalidated.pr_url, null);
    assert.strictEqual(invalidated.status, 'blocked');
    assert.deepStrictEqual(invalidated.blocked_by, ['pr-base-mismatch']);

    const finalize = spawnSync(
      process.execPath,
      [
        path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
        'scripts/ops/lane-finalize.ts',
        '--issue',
        issueId,
        '--pr',
        prUrl,
        '--dry-run',
        '--json',
      ],
      { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' },
    );
    assert.strictEqual(finalize.status, 1, finalize.stderr || finalize.stdout);
    const finalizePayload = JSON.parse(finalize.stdout) as {
      ok: boolean;
      code: string;
      message: string;
    };
    assert.strictEqual(finalizePayload.ok, false);
    assert.strictEqual(finalizePayload.code, 'lane_finalize_failed');
    assert.match(finalizePayload.message, /base-branch mismatch.*refusing finalization/);

    const afterFinalize = JSON.parse(
      fs.readFileSync(manifestPath, 'utf8'),
    ) as LaneManifest;
    assert.strictEqual(afterFinalize.status, 'blocked');
    assert.strictEqual(afterFinalize.commit_sha, null);
    assert.strictEqual(afterFinalize.closed_at, null);
  } finally {
    cleanup(issueId);
  }
});

test('retargeting invalidates a bound PR while preserving unrelated lane blockers', () => {
  const issueId = 'UTV2-99119';
  const branch = `codex/${issueId.toLowerCase()}-receive`;
  const prUrl = 'https://github.com/example/unit-talk/pull/137';
  try {
    const manifestPath = withManifest(
      issueId,
      'blocked',
      'codex-cli',
      (manifest) => {
        manifest['pr_url'] = prUrl;
        manifest['blocked_by'] = ['dependency-UTV2-8888'];
      },
    );

    const retargeted = runLaneLinkPr(
      [
        '--branch',
        branch,
        '--base',
        'release-candidate',
        '--pr',
        prUrl,
        '--github-event',
      ],
      {
        ...process.env,
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request_target',
      },
    );
    assert.strictEqual(
      retargeted.status,
      0,
      retargeted.stderr || retargeted.stdout,
    );
    const payload = JSON.parse(retargeted.stdout) as {
      ok: boolean;
      code: string;
      status: string;
    };
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.code, 'pr_binding_invalidated');
    assert.strictEqual(payload.status, 'blocked');

    const invalidated = JSON.parse(
      fs.readFileSync(manifestPath, 'utf8'),
    ) as LaneManifest;
    assert.strictEqual(invalidated.pr_url, null);
    assert.strictEqual(invalidated.status, 'blocked');
    assert.deepStrictEqual(invalidated.blocked_by, [
      'dependency-UTV2-8888',
      'pr-base-mismatch',
    ]);

    const finalize = spawnSync(
      process.execPath,
      [
        path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
        'scripts/ops/lane-finalize.ts',
        '--issue',
        issueId,
        '--pr',
        prUrl,
        '--dry-run',
        '--json',
      ],
      { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' },
    );
    assert.strictEqual(finalize.status, 1, finalize.stderr || finalize.stdout);
    const finalizePayload = JSON.parse(finalize.stdout) as {
      ok: boolean;
      code: string;
      message: string;
    };
    assert.strictEqual(finalizePayload.ok, false);
    assert.strictEqual(finalizePayload.code, 'lane_finalize_failed');
    assert.match(
      finalizePayload.message,
      /base-branch mismatch.*refusing finalization/,
    );
  } finally {
    cleanup(issueId);
  }
});

test('retargeting preserves terminal PR bindings and never rewrites terminal lifecycle truth', () => {
  // A terminal lane records what shipped. Clearing `pr_url` on it would leave an
  // unbound terminal manifest that closeout and reconcile read as a ghost lane --
  // the exact failure this issue exists to prevent -- so a retarget must not
  // mutate a terminal lane at all. It is refused, not invalidated.
  const terminalStatuses: LaneManifest['status'][] = [
    'failed',
    'superseded',
    'cancelled',
    'merged',
    'done',
  ];
  const githubEventEnv = {
    ...process.env,
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'pull_request_target',
  };

  for (const [index, terminalStatus] of terminalStatuses.entries()) {
    const issueId = `UTV2-${99120 + index}`;
    const branch = `codex/${issueId.toLowerCase()}-receive`;
    const prUrl = `https://github.com/example/unit-talk/pull/${140 + index}`;
    try {
      const manifestPath = withManifest(
        issueId,
        terminalStatus,
        'codex-cli',
        (manifest) => {
          manifest['pr_url'] = prUrl;
          manifest['blocked_by'] = ['postmortem-recorded'];
        },
      );

      const retargeted = runLaneLinkPr(
        [
          '--branch',
          branch,
          '--base',
          'release-candidate',
          '--pr',
          prUrl,
          '--github-event',
        ],
        githubEventEnv,
      );
      assert.notStrictEqual(
        retargeted.status,
        0,
        `${terminalStatus}: a terminal lane must be refused, not invalidated`,
      );
      const payload = JSON.parse(retargeted.stdout) as {
        ok: boolean;
        code: string;
      };
      assert.strictEqual(payload.ok, false);
      assert.notStrictEqual(
        payload.code,
        'pr_binding_invalidated',
        `${terminalStatus}: terminal lanes must never report an invalidation`,
      );

      const preserved = JSON.parse(
        fs.readFileSync(manifestPath, 'utf8'),
      ) as LaneManifest;
      assert.strictEqual(
        preserved.pr_url,
        prUrl,
        `${terminalStatus}: historical binding must survive a retarget`,
      );
      assert.strictEqual(preserved.status, terminalStatus);
      assert.deepStrictEqual(
        preserved.blocked_by,
        ['postmortem-recorded'],
        `${terminalStatus}: unrelated blockers must be untouched`,
      );

      // The finalize consequence previously asserted here tested the effect of
      // INVALIDATION (`base-branch mismatch ... refusing finalization`). A
      // terminal lane is no longer invalidated, so that premise no longer
      // holds. What matters for this contract is that the retarget left the
      // terminal manifest byte-identical, which is asserted above.
    } finally {
      cleanup(issueId);
    }
  }
});

test('GitHub event binding requires an explicit PR base', () => {
  const issueId = 'UTV2-99116';
  try {
    withManifest(issueId, 'started', 'codex-cli');
    const result = runLaneLinkPr(
      [
        '--branch',
        `codex/${issueId.toLowerCase()}-receive`,
        '--pr',
        'https://github.com/example/unit-talk/pull/135',
        '--github-event',
      ],
      {
        ...process.env,
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request_target',
      },
    );
    assert.strictEqual(result.status, 1);
    const payload = JSON.parse(result.stdout) as { code: string };
    assert.strictEqual(payload.code, 'base_branch_required');
  } finally {
    cleanup(issueId);
  }
});

test('pull request workflow binds and revalidates lane PRs automatically', () => {
  const workflow = fs.readFileSync(
    path.join(ROOT, '.github', 'workflows', 'lane-pr-binding.yml'),
    'utf8',
  );
  assert.match(
    workflow,
    /pull_request_target:\s*\n\s*types:\s*\[opened, reopened, edited\]/,
  );
  assert.match(workflow, /id: lane/);
  assert.match(
    workflow,
    /BRANCH: \$\{\{ github\.event\.pull_request\.head\.ref \}\}/,
  );
  assert.match(
    workflow,
    /PR_URL: \$\{\{ github\.event\.pull_request\.html_url \}\}/,
  );
  assert.match(
    workflow,
    /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/,
  );
  assert.doesNotMatch(
    workflow,
    /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/,
  );
  assert.match(workflow, /working-directory: lane/);
  assert.match(workflow, /--base "\$BASE_BRANCH"/);
  assert.match(workflow, /--ignore-scripts/);
  assert.match(workflow, /for attempt in 1 2 3/);
  assert.match(workflow, /git rebase "origin\/\$BRANCH"/);
  assert.doesNotMatch(workflow, /working-directory: lane[\s\S]*?pnpm install/);
});

// The workflow's "Resolve lane from branch" step, executed as the runner would
// execute it: a WORK-### lane used to fall through `utv2-[0-9]+`, so its PR was
// never bound and its post-merge closeout failed on a missing pr_url.
function runResolveLaneStep(branch: string, manifests: Record<string, { branch: string }>) {
  // Normalize CRLF: a Windows checkout must not hand bash a script with trailing \r.
  const workflow = fs
    .readFileSync(path.join(ROOT, '.github', 'workflows', 'lane-pr-binding.yml'), 'utf8')
    .replace(/\r\n/g, '\n');
  const step = workflow.slice(
    workflow.indexOf('- name: Resolve lane from branch'),
    workflow.indexOf('- name: Setup pnpm'),
  );
  const runBlock = step.slice(step.indexOf('run: |') + 'run: |'.length);
  const script = runBlock
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => line.replace(/^ {10}/, ''))
    .join('\n');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-pr-binding-'));
  try {
    const lanesDir = path.join(workspace, 'lane', 'docs', '06_status', 'lanes');
    fs.mkdirSync(lanesDir, { recursive: true });
    for (const [issueId, manifest] of Object.entries(manifests)) {
      fs.writeFileSync(path.join(lanesDir, `${issueId}.json`), JSON.stringify(manifest));
    }
    const outputPath = path.join(workspace, 'github-output');
    fs.writeFileSync(outputPath, '');
    const result = spawnSync('bash', ['-e', '-c', script], {
      encoding: 'utf8',
      env: { ...process.env, BRANCH: branch, GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: outputPath },
    });
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    return Object.fromEntries(
      fs
        .readFileSync(outputPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split('=') as [string, string]),
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

test('lane PR binding resolves WORK-### lanes as well as UTV2-### lanes from the branch', () => {
  const workBranch = 'claude/work-2026102903-work-lane-pr-binding';
  assert.deepStrictEqual(runResolveLaneStep(workBranch, { 'WORK-2026102903': { branch: workBranch } }), {
    bind: 'true',
    issue_id: 'WORK-2026102903',
  });
  const utv2Branch = 'codex/utv2-1977-delivery-ui-supporting-paths';
  assert.deepStrictEqual(runResolveLaneStep(utv2Branch, { 'UTV2-1977': { branch: utv2Branch } }), {
    bind: 'true',
    issue_id: 'UTV2-1977',
  });
  assert.deepStrictEqual(runResolveLaneStep('codex/website-primary-logo-owner-source', {}), { bind: 'false' });
  assert.deepStrictEqual(runResolveLaneStep(workBranch, {}), { bind: 'false', issue_id: 'WORK-2026102903' });
  assert.deepStrictEqual(
    runResolveLaneStep(workBranch, { 'WORK-2026102903': { branch: 'claude/work-2026102903-other-slug' } }),
    { bind: 'false', issue_id: 'WORK-2026102903' },
  );
});

test('the binding workflow hands the resolved issue id to the trusted binder', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'lane-pr-binding.yml'), 'utf8');
  assert.match(workflow, /ISSUE_ID: \$\{\{ steps\.lane\.outputs\.issue_id \}\}/);
  assert.match(workflow, /lane-link-pr\.ts"\s*\n\s*--issue "\$ISSUE_ID"/);
});

test('GitHub event binding links a WORK-### lane named by --issue', () => {
  const issueId = 'WORK-99990001';
  const branch = `claude/${issueId.toLowerCase()}-event-binding`;
  try {
    withManifest(issueId, 'started', 'claude', (manifest) => {
      manifest['branch'] = branch;
    });
    const result = runLaneLinkPr(
      ['--issue', issueId, '--branch', branch, '--base', 'main', '--pr', 'https://github.com/example/unit-talk/pull/134', '--github-event'],
      { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request_target' },
    );
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout) as { ok: boolean; code: string; status: string; pr_url: string };
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.code, 'lane_linked');
    assert.strictEqual(payload.status, 'in_review');
    assert.strictEqual(payload.pr_url, 'https://github.com/example/unit-talk/pull/134');
    const written = JSON.parse(fs.readFileSync(issueToManifestPath(issueId), 'utf8')) as LaneManifest;
    assert.strictEqual(written.pr_url, 'https://github.com/example/unit-talk/pull/134');
    assert.strictEqual(written.status, 'in_review');
  } finally {
    cleanup(issueId);
  }
});

// Each scenario commits real manifest blobs. No trust is inferred from the caller's copy.
function readmissionRepo(t: import('node:test').TestContext, deferred = false, commitDate = '2001-01-01T00:00:00Z') {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-identity-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const run = (...args: string[]) => {
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: commitDate,
        GIT_COMMITTER_DATE: commitDate,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  run('init', '-q', '-b', 'main');
  const initial = recoveryManifest('WORK-2026120601');
  if (deferred) initial.t1_live_db_precondition = 'deferred_to_ci';
  const file = path.join(cwd, 'docs/06_status/lanes', initial.issue_id + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const commit = (manifest: LaneManifest | string, subject = 'ordinary edit') => {
    fs.writeFileSync(file, typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
    run('add', '--', file);
    run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', subject);
    return run('rev-parse', 'HEAD');
  };
  const sourceCommit = commit(initial, 'lane start');
  const subject = 'chore(lanes): ' + initial.issue_id + ' existing branch readmission metadata';
  function next(previous: LaneManifest, parent: string, recorded = true) {
    const started = new Date(Date.parse(previous.started_at) + 60000).toISOString();
    const entry = {
      readmitted_at: started,
      previous_worktree_path: previous.worktree_path,
      previous_started_at: previous.started_at,
      worktree_path: previous.worktree_path + '-moved',
      started_at: started,
      preserved_head: parent,
      open_pr: 1899,
    };
    return {
      ...previous,
      status: 'started' as const,
      started_at: started,
      heartbeat_at: started,
      worktree_path: entry.worktree_path,
      notes: 'existing-branch readmission; previous_lane_type=governance; new_lane_type=governance; ' +
        'preserved_head=' + parent + '; open_pr=1899',
      ...(recorded ? { readmission_history: [...(previous.readmission_history ?? []), entry] } : {}),
    };
  }
  const read = (manifest: LaneManifest, head: string, pins: string[] = []) =>
    readImmutablePreflightEvidence(manifest, head, cwd, undefined, new Set(pins));
  return { initial, sourceCommit, commit, next, read, subject };
}

test('readmission production cutoff includes the known full immutable receipts', () => {
  for (const id of [
    '6439ba8941d3d909fe84f4d1036044a5152bc5d0',
    '8abdcef59426de1370e6f473e90e775a9ff8c39d',
    'ea19378c21b61e3500b5eda0248cc8542334ee37',
    'baa8b224751a474328bdef192ba4c749b46e2e0c',
  ]) assert.ok(LEGACY_READMISSION_COMMITS.has(id), id);
  for (const id of LEGACY_READMISSION_COMMITS) assert.match(id, /^[0-9a-f]{40}$/u);
});

test('readmission accepts two continuous recorded transitions followed by ordinary PR binding', t => {
  const r = readmissionRepo(t);
  const first = r.next(r.initial, r.sourceCommit);
  const second = r.next(first, r.commit(first, r.subject));
  r.commit(second, r.subject);
  const bound: LaneManifest = {
    ...second, status: 'in_review', pr_url: 'https://github.com/griff843/Unit-Talk-v2/pull/1899',
  };
  assert.deepEqual(r.read(bound, r.commit(bound)), { sourceCommit: r.sourceCommit });
});

for (const field of ['started_at', 'worktree_path'] as const) {
  test('readmission accepts recorded drift limited to ' + field, t => {
    const r = readmissionRepo(t);
    const m = r.next(r.initial, r.sourceCommit);
    const fixed = field === 'started_at' ? 'worktree_path' : 'started_at';
    m[fixed] = r.initial[fixed];
    m.heartbeat_at = m.started_at;
    m.readmission_history![0]![fixed] = m[fixed];
    m.readmission_history![0]!.readmitted_at = m.started_at;
    assert.equal(r.read(m, r.commit(m, r.subject)).sourceCommit, r.sourceCommit);
  });

  test('readmission refuses unexplained ' + field, t => {
    const r = readmissionRepo(t);
    const m = { ...r.initial, [field]: r.next(r.initial, r.sourceCommit)[field] };
    const head = r.commit(m);
    assert.throws(() => r.read(m, head), new RegExp(field, 'u'));
  });
}

test('readmission accepts only the exact pinned legacy commit even with a backdated commit time', t => {
  const r = readmissionRepo(t);
  const legacy = r.next(r.initial, r.sourceCommit, false);
  const head = r.commit(legacy, r.subject);
  assert.equal(r.read(legacy, head, [head]).sourceCommit, r.sourceCommit);
  assert.throws(() => r.read(legacy, head), /worktree_path|started_at/u);
});

test('readmission refuses an unlisted exact legacy shape created after the frozen cutoff', t => {
  const r = readmissionRepo(t, false, '2026-12-16T00:00:00Z');
  const legacy = r.next(r.initial, r.sourceCommit, false);
  const head = r.commit(legacy, r.subject);
  assert.throws(() => r.read(legacy, head), /started_at.*unrecorded readmission/u);
});

test('readmission a later pinned lookalike cannot legitimize an earlier unpinned change', t => {
  const r = readmissionRepo(t);
  const legacy = r.next(r.initial, r.sourceCommit, false);
  const changed = r.commit(legacy, r.subject);
  const lookalike = { ...legacy, notes: legacy.notes.replace(r.sourceCommit, changed) };
  const head = r.commit(lookalike, r.subject);
  assert.throws(() => r.read(lookalike, head, [head]), /worktree_path|started_at/u);
});

for (const [name, patch] of [
  ['wrong status', { status: 'in_progress' }],
  ['bound PR', { pr_url: 'https://github.com/griff843/Unit-Talk-v2/pull/1899' }],
  ['nonempty commit', { commit_sha: 'a'.repeat(40) }],
  ['stale heartbeat', { heartbeat_at: '2026-08-08T00:00:00.000Z' }],
  ['changed files', { files_changed: ['scripts/ops/lane-link-pr.ts'] }],
  ['active blocker', { blocked_by: ['pending'] }],
] as const) {
  test('readmission rejects pinned metadata with ' + name, t => {
    const r = readmissionRepo(t);
    const m = { ...r.next(r.initial, r.sourceCommit, false), ...patch } as LaneManifest;
    const head = r.commit(m, r.subject);
    assert.throws(() => r.read(m, head, [head]), /worktree_path|started_at/u);
  });
}

for (const mode of ['other lane', 'wrong parent', 'duplicate parent', 'fake prefix', 'missing PR', 'zero PR'] as const) {
  test('readmission rejects pinned metadata with ' + mode, t => {
    const r = readmissionRepo(t);
    const m = r.next(r.initial, r.sourceCommit, false);
    let subject = r.subject;
    if (mode === 'other lane') subject = subject.replace(r.initial.issue_id, 'WORK-2026120602');
    if (mode === 'wrong parent') m.notes = m.notes.replace(r.sourceCommit, 'b'.repeat(40));
    if (mode === 'duplicate parent') m.notes += '; preserved_head=' + r.sourceCommit;
    if (mode === 'fake prefix') m.notes = m.notes.replace('readmission;', 'readmission-fake;');
    if (mode === 'missing PR') m.notes = m.notes.replace('; open_pr=1899', '');
    if (mode === 'zero PR') m.notes = m.notes.replace('open_pr=1899', 'open_pr=0');
    const head = r.commit(m, subject);
    assert.throws(() => r.read(m, head, [head]), /worktree_path|started_at/u);
  });
}

for (const key of ['issue_id', 'lane_type', 'executor', 'tier', 'branch', 'base_branch', 'preflight_token', 'created_by'] as const) {
  for (const recorded of [true, false]) {
    test('readmission cannot change ' + key + ' even with a valid ' + (recorded ? 'record' : 'legacy pin'), t => {
      const r = readmissionRepo(t);
      const m = r.next(r.initial, r.sourceCommit, recorded);
      const head = r.commit(m, r.subject);
      const changed = { ...m, [key]: key === 'issue_id' ? 'WORK-2026120602' : 'different' };
      if (key === 'issue_id') {
        // A different caller ID selects a different manifest path. Instead change the blob under the original path.
        const drift = r.commit(changed);
        assert.throws(() => r.read(m, drift, [head]), /issue_id/u);
      } else {
        assert.throws(() => r.read(changed, head, [head]), new RegExp(key, 'u'));
        r.commit(changed);
      }
      const restored = r.commit(m);
      assert.throws(() => r.read(m, restored, [head]), new RegExp(key, 'u'));
    });
  }
}

for (const mode of ['first path', 'first time', 'gap', 'lost prefix', 'altered prefix', 'last path', 'last time', 'wrong head', 'wrong PR', 'wrong readmission time'] as const) {
  test('readmission refuses broken recorded chain: ' + mode, t => {
    const r = readmissionRepo(t);
    const first = r.next(r.initial, r.sourceCommit);
    if (mode === 'first path') first.readmission_history![0]!.previous_worktree_path = '/unrelated';
    if (mode === 'first time') first.readmission_history![0]!.previous_started_at = '2025-01-01T00:00:00.000Z';
    const second = r.next(first, r.commit(first, r.subject));
    const entries = second.readmission_history!;
    const last = entries[1]!;
    if (mode === 'gap') last.previous_worktree_path = r.initial.worktree_path;
    if (mode === 'lost prefix') entries.shift();
    if (mode === 'altered prefix') entries[0]!.open_pr = 1900;
    if (mode === 'last path') last.worktree_path = '/not-current';
    if (mode === 'last time') last.started_at = last.readmitted_at = first.started_at;
    if (mode === 'wrong head') last.preserved_head = r.sourceCommit;
    if (mode === 'wrong PR') last.open_pr = 1900;
    if (mode === 'wrong readmission time') last.readmitted_at = first.started_at;
    const head = r.commit(second, r.subject);
    assert.throws(() => r.read(second, head), /worktree_path|started_at/u);
  });
}

test('readmission rejects later edits even when a subsequent commit reverses them', t => {
  const r = readmissionRepo(t);
  const m = r.next(r.initial, r.sourceCommit);
  const valid = r.commit(m, r.subject);
  const drift = { ...m, worktree_path: '/different' };
  assert.throws(() => r.read(drift, valid), /worktree_path/u);
  const bad = r.commit(drift);
  assert.throws(() => r.read(drift, bad), /worktree_path/u);
  const reverted = r.commit(m);
  assert.throws(() => r.read(m, reverted), /worktree_path/u);
});

test('readmission rejects a retroactive history change without an identity transition', t => {
  const r = readmissionRepo(t);
  const m = r.next(r.initial, r.sourceCommit);
  r.commit(m, r.subject);
  m.readmission_history![0]!.open_pr = 999;
  const changed = r.commit(m);
  assert.throws(() => r.read(m, changed), /readmission_history/u);
});

test('readmission refuses an unreadable intermediate manifest even if the final blob parses', t => {
  const r = readmissionRepo(t);
  const m = r.next(r.initial, r.sourceCommit);
  r.commit(m, r.subject);
  r.commit('{');
  const restored = r.commit(m);
  assert.throws(() => r.read(m, restored));
});

test('readmission a legacy pin never waives a removed T1 live-DB deferral', t => {
  const r = readmissionRepo(t, true);
  const legacy = r.next(r.initial, r.sourceCommit, false);
  delete legacy.t1_live_db_precondition;
  const head = r.commit(legacy, r.subject);
  assert.throws(() => r.read(legacy, head, [head]), /deferral|t1_live_db_precondition/u);
});

for (const recorded of [true, false]) {
  test('readmission refuses a complete identity reset after ' + (recorded ? 'recorded' : 'unpinned') + ' drift', t => {
    const r = readmissionRepo(t);
    r.commit(r.next(r.initial, r.sourceCommit, recorded), r.subject);
    const restored = r.commit(r.initial);
    assert.throws(() => r.read(r.initial, restored), /readmission_history/u);
  });
}
