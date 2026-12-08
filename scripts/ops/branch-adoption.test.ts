/**
 * WORK-2026120604 -- Stage 1 branch adoption (disabled proposal candidate).
 *
 * 1. Reproduces the readmission circularity against a real git repository:
 *    a work order that exists only on the content branch fails PL1.
 * 2. Proves the candidate resolves it only when explicitly enabled and asked.
 * 3. Proves every existing gate still rejects what it rejected before:
 *    PE2 mechanical floor, PL2 tier match, singleton paths, PL6/active-lane
 *    overlap, readmission scope existence, token binding, T1 proof paths.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  BRANCH_ADOPTION_ENABLED,
  BRANCH_ADOPTION_FLAG,
  adoptionTokenErrors,
  branchAdoptionRefusal,
  confirmRestRepository,
  evaluateBranchHeadWorkOrder,
  findMissingAdoptionScopePaths,
  parseNameStatus,
  readBranchHeadWorkOrderInput,
  repositoryFromRemoteUrl,
} from './branch-adoption.js';
import { runRepoOwnedWorkChecks, type WorkOrderReader } from './preflight.js';
import {
  findMissingReadmissionScopePaths,
  isSingletonPath,
  validateReadmissionTokenRequest,
  type ExistingBranchReadmissionToken,
} from './lane-start.js';
import { ROOT, activeManifestOverlap, defaultProofPaths, type LaneManifest } from './shared.js';
import { createTempWorkspace } from './temp-workspace.js';

// An identity no real manifest can own, so PL5/PL6 read only the empty set.
const WORK_ID = 'WORK-1999010101';
const OTHER_WORK_ID = 'WORK-1999010102';
const NEUTRAL_SCOPE = ['docs/99_branch_adoption_fixture/never-locked.md'];

function workOrder(id: string, tier = 'T2'): string {
  return [
    `# ${id} — fixture`,
    '',
    `Tier: ${tier} · Lane type: governance · Executor: claude`,
    '',
    '## Acceptance Criteria',
    '',
    '- a criterion',
    '',
  ].join('\n');
}

function sh(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function write(cwd: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), content, 'utf8');
}

/** main has one unrelated work order; the content branch is created from it. */
function fixtureRepo(): string {
  const repo = createTempWorkspace('branch-adoption-');
  sh(repo, ['init', '-q', '-b', 'main']);
  sh(repo, ['config', 'user.email', 'fixture@example.invalid']);
  sh(repo, ['config', 'user.name', 'fixture']);
  sh(repo, ['config', 'commit.gpgsign', 'false']);
  write(repo, `.ops/work/${OTHER_WORK_ID}.md`, workOrder(OTHER_WORK_ID));
  write(repo, 'apps/api/src/service.ts', 'export const x = 1;\n');
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'main']);
  sh(repo, ['checkout', '-q', '-b', `claude/${WORK_ID.toLowerCase()}-content`]);
  return repo;
}

function commitAll(repo: string, message: string): void {
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', message]);
}

const branchName = `claude/${WORK_ID.toLowerCase()}-content`;

function headReader(repo: string): WorkOrderReader {
  return (id) => {
    const result = spawnSync('git', ['show', `main:.ops/work/${id}.md`], { cwd: repo, encoding: 'utf8' });
    return result.status === 0 ? result.stdout : null;
  };
}

type Check = { id: string; status: string; detail: string };
function collect(): { checks: Check[]; add: (id: string, status: Check['status'], detail: string) => void } {
  const checks: Check[] = [];
  return { checks, add: (id, status, detail) => checks.push({ id, status, detail }) };
}
function status(checks: Check[], id: string): string | undefined {
  return checks.find((check) => check.id === id)?.status;
}

/** Build the adoption input as seen from main (the control checkout). */
function adoptionInputFromMain(repo: string) {
  sh(repo, ['checkout', '-q', 'main']);
  const input = readBranchHeadWorkOrderInput(WORK_ID, `refs/heads/${branchName}`, repo);
  assert.ok(!('error' in input), 'expected adoption input');
  return input;
}

// ── 1. Reproduction ──────────────────────────────────────────────────────────

test('repro: a work order committed only on the content branch fails PL1 on readmission from main', () => {
  const repo = fixtureRepo();
  write(repo, `.ops/work/${WORK_ID}.md`, workOrder(WORK_ID));
  commitAll(repo, 'content + work order');
  sh(repo, ['checkout', '-q', 'main']);

  const { checks, add } = collect();
  runRepoOwnedWorkChecks(WORK_ID, 'T2', NEUTRAL_SCOPE, add, true, branchName, headReader(repo));
  assert.equal(status(checks, 'PL1'), 'fail', 'circularity: the work order is not at main HEAD');
  assert.match(checks.find((c) => c.id === 'PL1')!.detail, /not committed at HEAD/);
});

// ── 2. The candidate, explicitly enabled ─────────────────────────────────────

test('adoption: the branch-head work order satisfies PL1/PL2/PL4 when the branch adds exactly that file', () => {
  const repo = fixtureRepo();
  write(repo, `.ops/work/${WORK_ID}.md`, workOrder(WORK_ID));
  write(repo, 'apps/api/src/service.ts', 'export const x = 2;\n');
  commitAll(repo, 'content + work order');
  const evaluation = evaluateBranchHeadWorkOrder(adoptionInputFromMain(repo));
  assert.equal(evaluation.ok, true);
  assert.equal(evaluation.ok && evaluation.source, 'branch-head');

  const { checks, add } = collect();
  const text = evaluation.ok ? evaluation.text : null;
  runRepoOwnedWorkChecks(WORK_ID, 'T2', NEUTRAL_SCOPE, add, true, branchName, (id) => (id === WORK_ID ? text : null));
  assert.equal(status(checks, 'PL1'), 'pass');
  assert.equal(status(checks, 'PL2'), 'pass');
  assert.equal(status(checks, 'PL4'), 'pass');
});

test('adoption: main HEAD wins when it already has the work order (no behaviour change)', () => {
  const evaluation = evaluateBranchHeadWorkOrder({
    issueId: WORK_ID,
    headWorkOrder: 'main copy',
    branchWorkOrder: 'branch copy',
    workOrderChanges: [],
  });
  assert.deepEqual(evaluation.ok && [evaluation.source, evaluation.text], ['main-head', 'main copy']);
});

test('adoption refuses a branch that modifies another lane work order', () => {
  const repo = fixtureRepo();
  write(repo, `.ops/work/${WORK_ID}.md`, workOrder(WORK_ID));
  write(repo, `.ops/work/${OTHER_WORK_ID}.md`, workOrder(OTHER_WORK_ID, 'T3'));
  commitAll(repo, 'touches another work order');
  const evaluation = evaluateBranchHeadWorkOrder(adoptionInputFromMain(repo));
  assert.equal(evaluation.ok, false);
  assert.match(!evaluation.ok ? evaluation.detail : '', new RegExp(`M \\.ops/work/${OTHER_WORK_ID}\\.md`));
});

test('adoption refuses a branch that deletes another lane work order', () => {
  const repo = fixtureRepo();
  write(repo, `.ops/work/${WORK_ID}.md`, workOrder(WORK_ID));
  fs.rmSync(path.join(repo, `.ops/work/${OTHER_WORK_ID}.md`));
  commitAll(repo, 'deletes another work order');
  const evaluation = evaluateBranchHeadWorkOrder(adoptionInputFromMain(repo));
  assert.equal(evaluation.ok, false);
  assert.match(!evaluation.ok ? evaluation.detail : '', /D \.ops\/work\//);
});

test('adoption refuses a branch that adds a second work order', () => {
  const repo = fixtureRepo();
  write(repo, `.ops/work/${WORK_ID}.md`, workOrder(WORK_ID));
  write(repo, '.ops/work/WORK-1999010103.md', workOrder('WORK-1999010103'));
  commitAll(repo, 'adds two work orders');
  assert.equal(evaluateBranchHeadWorkOrder(adoptionInputFromMain(repo)).ok, false);
});

test('adoption refuses when neither main nor the branch has the work order', () => {
  const repo = fixtureRepo();
  write(repo, 'apps/api/src/service.ts', 'export const x = 3;\n');
  commitAll(repo, 'no work order');
  const evaluation = evaluateBranchHeadWorkOrder(adoptionInputFromMain(repo));
  assert.equal(evaluation.ok, false);
  assert.match(!evaluation.ok ? evaluation.detail : '', /neither at main HEAD nor at the branch head/);
});

test('adoption refuses a branch-head work order the branch itself did not add', () => {
  const evaluation = evaluateBranchHeadWorkOrder({
    issueId: WORK_ID,
    headWorkOrder: null,
    branchWorkOrder: 'inherited',
    workOrderChanges: [],
  });
  assert.equal(evaluation.ok, false);
});

test('parseNameStatus reads git --name-status output', () => {
  assert.deepEqual(parseNameStatus('A\t.ops/work/WORK-1.md\nM\t.ops/work/WORK-2.md\n'), [
    { status: 'A', path: '.ops/work/WORK-1.md' },
    { status: 'M', path: '.ops/work/WORK-2.md' },
  ]);
});

// ── 3. Off by default ────────────────────────────────────────────────────────

test('off by default: the candidate is disabled and the flag is refused', () => {
  assert.equal(BRANCH_ADOPTION_ENABLED, false);
  assert.equal(BRANCH_ADOPTION_FLAG, 'adopt-branch-work-order');
  const refusal = branchAdoptionRefusal({ requested: true, readmitExistingBranch: true, issueId: WORK_ID });
  assert.match(refusal ?? '', /disabled proposal candidate/);
});

test('not requesting adoption is always a no-op', () => {
  assert.equal(branchAdoptionRefusal({ requested: false, readmitExistingBranch: false, issueId: 'UTV2-1' }), null);
  assert.equal(branchAdoptionRefusal({ requested: false, readmitExistingBranch: true, issueId: WORK_ID }), null);
});

test('even when enabled, adoption requires readmission and a WORK-### identity', () => {
  assert.match(
    branchAdoptionRefusal({ requested: true, readmitExistingBranch: false, issueId: WORK_ID, enabled: true }) ?? '',
    /only valid with --readmit-existing-branch/,
  );
  assert.match(
    branchAdoptionRefusal({ requested: true, readmitExistingBranch: true, issueId: 'UTV2-1584', enabled: true }) ?? '',
    /repo-owned WORK-### identity/,
  );
  assert.equal(
    branchAdoptionRefusal({ requested: true, readmitExistingBranch: true, issueId: WORK_ID, enabled: true }),
    null,
  );
});

test('preflight and lane-start both refuse the flag before any other work (wiring)', () => {
  const preflight = fs.readFileSync(path.join(ROOT, 'scripts/ops/preflight.ts'), 'utf8');
  const refusal = preflight.indexOf('const adoptionRefusal = branchAdoptionRefusal(');
  const firstEnvCheck = preflight.indexOf('const env = runEnvCheck(');
  assert.ok(refusal > 0 && refusal < firstEnvCheck, 'preflight refuses adoption before any check runs');

  const laneStart = fs.readFileSync(path.join(ROOT, 'scripts/ops/lane-start.ts'), 'utf8');
  const laneRefusal = laneStart.indexOf('const adoptionRefusal = branchAdoptionRefusal(');
  const substrate = laneStart.indexOf('const substrateReport = evaluateSubstrate(');
  const lease = laneStart.indexOf('reserveLease({');
  assert.ok(laneRefusal > 0 && laneRefusal < substrate && laneRefusal < lease, 'lane-start refuses before any lease or worktree');
});

// ── 4. Regression: existing gates still reject ──────────────────────────────

test('regression PE2: the mechanical tier floor still refuses a declared tier below it, with an adopted work order', () => {
  const { checks, add } = collect();
  runRepoOwnedWorkChecks(
    WORK_ID,
    'T3',
    ['.github/workflows/ci.yml'],
    add,
    true,
    branchName,
    () => workOrder(WORK_ID, 'T3'),
  );
  assert.equal(status(checks, 'PE2'), 'fail');
});

test('regression PL2: an adopted work order whose Tier differs from --tier still fails', () => {
  const { checks, add } = collect();
  runRepoOwnedWorkChecks(WORK_ID, 'T1', NEUTRAL_SCOPE, add, true, branchName, () => workOrder(WORK_ID, 'T2'));
  assert.equal(status(checks, 'PL2'), 'fail');
});

test('regression singleton: singleton-only paths are still singleton-only', () => {
  for (const singleton of [
    '.github/workflows/merge-gate.yml',
    'supabase/migrations/0001.sql',
    'packages/domain/src/x.ts',
    'apps/worker/src/x.ts',
    'package.json',
    'pnpm-lock.yaml',
  ]) {
    assert.equal(isSingletonPath(singleton), true, singleton);
  }
  assert.equal(isSingletonPath('apps/api/src/t1-proof-x.test.ts'), false);
  const laneStart = fs.readFileSync(path.join(ROOT, 'scripts/ops/lane-start.ts'), 'utf8');
  const block = laneStart.slice(
    laneStart.indexOf('const singletonPaths = normalizedFiles.filter(isSingletonPath);'),
    laneStart.indexOf("code: 'singleton_path_conflict'"),
  );
  assert.doesNotMatch(block, /adopt/i, 'the singleton gate has no adoption exception');
});

test('regression PL6: an active lane locking a declared path still conflicts (including an adopted test path)', () => {
  const manifest = {
    issue_id: 'WORK-1999010199',
    status: 'in_progress',
    file_scope_lock: ['apps/api/src/t1-proof-x.test.ts'],
  } as unknown as LaneManifest;
  const overlap = activeManifestOverlap(WORK_ID, ['apps/api/src/t1-proof-x.test.ts'], [manifest]);
  assert.equal(overlap?.issue_id, 'WORK-1999010199');
  const laneStart = fs.readFileSync(path.join(ROOT, 'scripts/ops/lane-start.ts'), 'utf8');
  const overlapCall = laneStart.indexOf('const overlap = activeManifestOverlap(issueId, normalizedFiles, activeManifests);\n    if (overlap) {\n      emitJson({\n        ok: false,\n        code: \'file_scope_conflict\'');
  const readmissionBlock = laneStart.indexOf('if (!branchContainsExactIssue(branch, issueId))');
  assert.ok(overlapCall > 0 && overlapCall < readmissionBlock, 'overlap runs before, and independent of, readmission');
});

test('regression scope: ordinary readmission still requires every declared path to exist on the branch', () => {
  const exists = (p: string) => p === 'apps/api/src' || p === 'apps/api/src/service.ts';
  const scope = ['apps/api/src/service.ts', 'apps/api/src/new-proof.test.ts', 'apps/api/src/new.ts'];
  assert.deepEqual(findMissingReadmissionScopePaths(scope, exists), [
    'apps/api/src/new-proof.test.ts',
    'apps/api/src/new.ts',
  ]);
  assert.deepEqual(findMissingAdoptionScopePaths(scope, exists, false), findMissingReadmissionScopePaths(scope, exists));
});

test('adoption scope: a not-yet-written *.test.ts under an existing directory may be declared; nothing else widens', () => {
  const exists = (p: string) => p === 'apps/api/src' || p === 'apps/api/src/service.ts';
  assert.deepEqual(
    findMissingAdoptionScopePaths(
      [
        'apps/api/src/service.ts',
        'apps/api/src/new-proof.test.ts',
        'apps/api/src/new.ts',
        'apps/missing/new.test.ts',
        'apps/api/src/new-dir/**',
      ],
      exists,
      true,
    ),
    ['apps/api/src/new.ts', 'apps/missing/new.test.ts', 'apps/api/src/new-dir/**'],
  );
});

test('regression T1 artifacts: default T1 proof paths are unchanged', () => {
  assert.deepEqual(defaultProofPaths(WORK_ID, 'T1'), [
    `docs/06_status/proof/${WORK_ID}/diff-summary.md`,
    `docs/06_status/proof/${WORK_ID}/evidence.json`,
    `docs/06_status/proof/${WORK_ID}/verification.md`,
  ]);
  assert.deepEqual(defaultProofPaths(WORK_ID, 'T3'), []);
});

// ── 5. Token binding ────────────────────────────────────────────────────────

function token(extra: Partial<ExistingBranchReadmissionToken> = {}): ExistingBranchReadmissionToken {
  return {
    schema_version: 1,
    issue_id: WORK_ID,
    tier: 'T2',
    branch: branchName,
    head_sha: 'main-sha',
    status: 'pass',
    generated_at: '2026-12-06T00:00:00.000Z',
    checks: { git: 'pass', env: 'pass', deps: 'pass' },
    expires_at: '2099-01-01T00:00:00.000Z',
    mode: 'existing-branch-readmission',
    branch_head_sha: 'branch-sha',
    origin_main_sha: 'main-sha',
    open_pr_number: 1,
    open_pr_url: 'https://example.invalid/pr/1',
    open_pr_base_ref: 'main',
    ahead_count: 1,
    behind_count: 0,
    requested_lane_type: 'governance',
    executor: 'claude',
    file_scope: NEUTRAL_SCOPE,
    previous_lane_type: null,
    no_worktree: true,
    no_active_lease: true,
    no_active_merge_mutex: true,
    ...extra,
  } as ExistingBranchReadmissionToken;
}

const request = {
  issueId: WORK_ID,
  branch: branchName,
  tier: 'T2',
  laneType: 'governance' as const,
  executor: 'claude' as const,
  fileScope: NEUTRAL_SCOPE,
  currentMainSha: 'main-sha',
  currentBranchSha: 'branch-sha',
  openPrNumber: 1,
  openPrBaseRef: 'main',
};

test('token: an ordinary readmission token and request stay valid (no new requirement)', () => {
  assert.deepEqual(validateReadmissionTokenRequest(token(), request), []);
});

test('token: an adoption token cannot be used without the flag, nor an ordinary token with it', () => {
  assert.match(
    validateReadmissionTokenRequest(token({ work_order_adoption: 'branch-head' }), request).join(';'),
    /must pass the same flag/,
  );
  assert.match(
    validateReadmissionTokenRequest(token(), { ...request, adoptBranchWorkOrder: true }).join(';'),
    /not minted in branch work-order adoption mode/,
  );
  assert.deepEqual(
    validateReadmissionTokenRequest(token({ work_order_adoption: 'branch-head' }), { ...request, adoptBranchWorkOrder: true }),
    [],
  );
  assert.deepEqual(adoptionTokenErrors({ work_order_adoption: 'elsewhere' as never }, true).length, 1);
});

test('token: adoption does not loosen branch-head, PR or main bindings', () => {
  const errors = validateReadmissionTokenRequest(token({ work_order_adoption: 'branch-head' }), {
    ...request,
    adoptBranchWorkOrder: true,
    currentBranchSha: 'moved',
    openPrNumber: 2,
    openPrBaseRef: 'staging',
    currentMainSha: 'moved-main',
  });
  assert.ok(errors.includes('branch head changed after preflight'));
  assert.ok(errors.includes('open PR identity changed after preflight'));
  assert.ok(errors.includes('open PR base ref changed after preflight'));
  assert.ok(errors.includes('main head changed after preflight'));
});

// ── 6. REST repository identity ─────────────────────────────────────────────

test('repository identity: origin URL forms parse, and REST must confirm the same repository', () => {
  assert.equal(repositoryFromRemoteUrl('https://github.com/griff843/Unit-Talk-v2'), 'griff843/Unit-Talk-v2');
  assert.equal(repositoryFromRemoteUrl('https://github.com/griff843/Unit-Talk-v2.git'), 'griff843/Unit-Talk-v2');
  assert.equal(repositoryFromRemoteUrl('git@github.com:griff843/Unit-Talk-v2.git'), 'griff843/Unit-Talk-v2');
  assert.equal(repositoryFromRemoteUrl('https://gitlab.com/a/b'), null);
  assert.equal(confirmRestRepository('griff843/Unit-Talk-v2', 'griff843/Unit-Talk-v2\n'), 'griff843/Unit-Talk-v2');
  assert.equal(confirmRestRepository('griff843/Unit-Talk-v2', 'someone/fork'), null);
  assert.equal(confirmRestRepository(null, 'griff843/Unit-Talk-v2'), null);
  assert.equal(confirmRestRepository('griff843/Unit-Talk-v2', null), null);
});

test('scope guard and override parser are untouched by adoption', () => {
  for (const file of ['scripts/ci/file-scope-guard.ts', 'scripts/ci/scope-override-comment-parser.ts', 'scripts/ops/tier-classifier.ts']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, file), 'utf8'), /branch-adoption|adopt-branch-work-order/, file);
  }
});
