import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CheckResult, PreflightBaselineCache, PreflightToken } from './shared.js';
import type { BoundedRunResult } from './process-tree.js';
import {
  ROOT,
  PREFLIGHT_RESULT_SCHEMA_PATH,
  PREFLIGHT_TOKEN_SCHEMA_PATH,
  T1_LIVE_DB_PRECONDITION_DEFERRED,
  preflightResultPathForBranch,
  preflightTokenPathForBranch,
  validatePreflightSchemaDependencies,
} from './shared.js';
import {
  branchContainsExactIssue,
  createToken,
  isDocsOnlyFastPathFile,
  validateDocsOnlyFastPath,
  FULL_VERIFY_THROTTLE_DIR,
  FULL_VERIFY_THROTTLE_STALE_MS,
  configuredFullVerifyConcurrency,
  isContinuationEligibleLinearState,
  isTerminalLinearState,
  isContainmentPlaceholderSupabaseUrl,
  parseAheadBehind,
  readCurrentRepository,
  repositoryFromRemoteUrl,
  resolveVerdict,
  isLaneRegistryPath,
  isRepoOwnedWorkId,
  readCommittedWorkOrder,
  readmissionWorkOrderReader,
  workOrderReaderFor,
  type RevisionFileReader,
  type WorkOrderReader,
  runLinearChecks,
  runT1Checks,
  finishPreflight,
  runBaselineChecks,
  resolveWaivers,
  findNonWaivableSkips,
  WAIVABLE_CHECKS,
  SUBSTITUTE_EVIDENCE,
  runEnvCheck,
  runRepoChecks,
  runRequiredDocChecks,
  createCheckRecorder,
  waiverAbsorbs,
  parseBaselineTimeoutMinutes,
  DEFAULT_PB1_TIMEOUT_MINUTES,
  DEFAULT_PB2_TIMEOUT_MINUTES,
} from './preflight.js';
import type { BaselineExecutionDeps } from './preflight.js';
import { DEFAULT_HARD_DEADLINE_MS, DEFAULT_VERIFY_SEMAPHORE_DIR, acquireVerifySlot } from './verify-semaphore.js';

test('preflight schema dependencies exist', () => {
  assert.doesNotThrow(() => validatePreflightSchemaDependencies());
  assert.ok(fs.existsSync(PREFLIGHT_RESULT_SCHEMA_PATH));
  assert.ok(fs.existsSync(PREFLIGHT_TOKEN_SCHEMA_PATH));
});

test('preflight token and result paths share the canonical branch path', () => {
  const branch = 'codex/utv2-999-preflight';
  assert.strictEqual(
    preflightTokenPathForBranch(branch).endsWith(path.join('.out', 'ops', 'preflight', 'codex', 'utv2-999-preflight.json')),
    true,
  );
  assert.strictEqual(
    preflightResultPathForBranch(branch).endsWith(path.join('.out', 'ops', 'preflight', 'codex', 'utv2-999-preflight.result.json')),
    true,
  );
});

test('preflight fast path allows T2 safe-class baseline reuse', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(source, /fastBaselineAllowed/, 'preflight should centralize fast baseline eligibility');
  assert.match(source, /tier === 'T2'/, 'fast baseline eligibility must explicitly include T2');
  assert.match(source, /governance/, 'T2 governance lanes should be fast-baseline eligible');
  assert.match(source, /tooling/, 'T2 tooling lanes should be fast-baseline eligible');
});

test('preflight supports a fail-closed T3 docs-only fast path', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(source, /docs-only-fast-path/, 'preflight should expose an explicit docs-only fast-path flag');
  assert.match(source, /validateDocsOnlyFastPath/, 'preflight should validate docs-only fast-path eligibility centrally');
  assert.match(source, /tier !== 'T3'/, 'docs-only fast path must be restricted to T3 lanes');
  assert.match(source, /isDocsOnlyFastPathFile/, 'docs-only fast path must mechanically check file scope');
  assert.match(source, /normalized\.startsWith\('docs\/06_status\/'\)/, 'docs-only fast path should allow status docs');
  assert.match(source, /normalized\.startsWith\('\.claude\/commands\/'\)/, 'docs-only fast path should allow command docs');
  assert.match(source, /PB1 skipped via T3 docs-only fast path/, 'docs-only fast path should skip preflight type-check baseline');
  assert.match(source, /PB2 skipped via T3 docs-only fast path/, 'docs-only fast path should skip preflight test baseline');
});

test('preflight treats lane registry dirt as control-plane safe', () => {
  // WORK-2026092622: behavioural, not a match on the regex's source text -- a
  // source match is what let the UTV2-only pattern survive WORK-### minting.
  for (const id of ['UTV2-1837', 'WORK-2026092606']) {
    assert.equal(isLaneRegistryPath(`.ops/sync/${id}.yml`), true, `${id} sync file is lane registry dirt`);
    assert.equal(isLaneRegistryPath(`docs/06_status/lanes/${id}.json`), true, `${id} manifest is lane registry dirt`);
  }
  // A work order is the lane's contract: it belongs in the repository, so an
  // untracked one must still fail PG2.
  assert.equal(isLaneRegistryPath('.ops/work/WORK-2026092606.md'), false);
  assert.equal(isLaneRegistryPath('.ops/sync/WORK-2026092606.yml.bak'), false);
  assert.equal(isLaneRegistryPath('docs/06_status/lanes/NOTES-1.json'), false);
});

test('preflight reads GitHub token from repo env files', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(source, /readConfiguredEnvValue\('GITHUB_TOKEN'\)/, 'PE3 should honor repo env files, not just process.env');
});

// UTV2-1492: preflight must never require implementation evidence. PX3
// (proof-auditor-gate) and PX4 (runtime-verifier-gate) duplicated content
// validation that already belongs to proof-gate.yml (CI on pull_request)
// and truth-check-lib.ts (ops:lane-close, post-merge). PX5 required a T1
// proof directory to exist on disk before any lane/implementation existed,
// which made PX5 (must exist) and PX3/PX4 (must be populated once it
// exists) mutually unsatisfiable for a brand-new T1 lane. All three were
// removed from preflight; declared-proof-path validation for T1 moved to
// lane-start.ts, where a manifest actually exists to validate against.
test('preflight no longer runs proof-content gates (PX3/PX4/PX5 removed)', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.doesNotMatch(
    source,
    /'PX3'/,
    'PX3 must not exist in preflight — proof-auditor-gate validation belongs to proof-gate.yml/lane-close, not pre-lane-start preflight',
  );
  assert.doesNotMatch(
    source,
    /'PX4'/,
    'PX4 must not exist in preflight — runtime-verifier-gate validation belongs to proof-gate.yml/lane-close, not pre-lane-start preflight',
  );
  assert.doesNotMatch(
    source,
    /'PX5'/,
    'PX5 must not exist in preflight — T1 proof-path validation moved to lane-start.ts',
  );
  assert.doesNotMatch(
    source,
    /proof-auditor-gate\.ts/,
    'preflight must not shell out to proof-auditor-gate.ts',
  );
  assert.doesNotMatch(
    source,
    /runtime-verifier-gate\.ts/,
    'preflight must not shell out to runtime-verifier-gate.ts',
  );
});

test('preflight WAIVABLE_CHECKS no longer references removed PX3/PX4/PX5 checks', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  const waivableBlock = source.match(/const WAIVABLE_CHECKS[\s\S]*?\n};/);
  assert.ok(waivableBlock, 'WAIVABLE_CHECKS block should exist');
  assert.doesNotMatch(waivableBlock[0], /PX3|PX4|PX5/, 'removed checks must not linger in WAIVABLE_CHECKS');
});

// ── Full-verify semaphore delegation (UTV2-1516 policy, UTV2-1594 mechanism) ─

test('preflight delegates full-verify slot ownership to verify-semaphore.ts', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(source, /from '\.\/verify-semaphore\.js'/, 'preflight must consume the shared semaphore module');
  assert.match(source, /acquireVerifySlot\(/, 'preflight must acquire through the durable-ownership API');
  assert.match(source, /slot\.release\(\)/, 'preflight must release the slot');
  assert.doesNotMatch(
    source,
    /function acquireFullVerifyThrottle/,
    'the inline 6h-wall-clock throttle must not survive alongside the durable semaphore',
  );
  assert.doesNotMatch(
    source,
    /function releaseStaleThrottleSlot/,
    'stale-by-clock reclaim is replaced by proof-of-death reclaim in verify-semaphore.ts',
  );
});

test('preflight releases its full-verify slot in a finally block, not only on the happy path', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  const finallyBlock = source.match(/\} finally \{\s*[\s\S]{0,400}?slot\.release\(\);/);
  assert.ok(finallyBlock, 'the baseline runner must release the slot from a finally block');
});

test('preflight reports queue waits and reclaims instead of blocking silently', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(source, /onWait:/, 'a waiting preflight must emit progress');
  assert.match(source, /onReap:/, 'a reclaim must never be silent');
});

test('the full-verify throttle re-exports still resolve for existing importers', () => {
  assert.equal(typeof configuredFullVerifyConcurrency, 'function');
  assert.equal(FULL_VERIFY_THROTTLE_DIR, DEFAULT_VERIFY_SEMAPHORE_DIR);
  assert.equal(FULL_VERIFY_THROTTLE_STALE_MS, DEFAULT_HARD_DEADLINE_MS);
});

test('preflight raises the baseline spawn buffer so pnpm test output cannot ENOBUFS', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(source, /RUN_COMMAND_MAX_BUFFER_BYTES = 64 \* 1024 \* 1024/);
  const runCommandBody = source.slice(source.indexOf('function runCommand('));
  assert.equal(
    (runCommandBody.match(/maxBuffer: RUN_COMMAND_MAX_BUFFER_BYTES/g) ?? []).length,
    2,
    'both the win32 and posix spawn paths need the raised buffer',
  );
});

// UTV2-1546: delegation kill switch is the very first check preflight performs --
// before validatePreflightSchemaDependencies(), before any Linear call, and before
// any baseline verify/test run or preflight-token write. See delegation-state.ts's
// full behavioral coverage (delegation-state.test.ts) for missing/malformed/
// suspended/active state handling.
test('preflight checks delegation before validatePreflightSchemaDependencies and before any token write', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  const delegationCallIndex = source.indexOf("requireDelegationActive('preflight')");
  const schemaDepsCallIndex = source.indexOf('validatePreflightSchemaDependencies();');
  assert.ok(delegationCallIndex >= 0, 'preflight.ts must call requireDelegationActive');
  assert.ok(schemaDepsCallIndex >= 0, 'preflight.ts must still call validatePreflightSchemaDependencies');
  assert.ok(
    delegationCallIndex < schemaDepsCallIndex,
    'delegation kill switch must run before every other preflight check',
  );
});

test('readmission 01: fresh-branch admission keeps its original PG4 and PG5 paths', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(source, /branch \$\{branch\} does not yet exist locally/);
  assert.match(source, /branch \$\{branch\} does not exist locally yet/);
  assert.match(source, /if \(readmitExistingBranch\)[\s\S]*else if \(!branchExists\(branch\)\)/);
});

test('readmission 02: the explicit flag is parsed and never inferred from branch existence', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(
    source,
    /bools\.has\('readmit-existing-branch'\) \|\| flags\.has\('readmit-existing-branch'\)/,
  );
  assert.doesNotMatch(source, /readmitExistingBranch\s*=\s*branchExists/);
});

test('readmission 03: exact issue matching rejects adjacent or embedded identifiers', () => {
  assert.equal(branchContainsExactIssue('codex/utv2-1584-safe-readmission', 'UTV2-1584'), true);
  assert.equal(branchContainsExactIssue('codex/utv2-15840-safe-readmission', 'UTV2-1584'), false);
  assert.equal(branchContainsExactIssue('codex/xutv2-1584-safe-readmission', 'UTV2-1584'), false);
});

test('readmission 04: behind-main divergence is accepted and recorded without sign inversion', () => {
  assert.deepEqual(parseAheadBehind('7 3'), { behind: 7, ahead: 3 });
  assert.deepEqual(parseAheadBehind('0\t11'), { behind: 0, ahead: 11 });
  assert.equal(parseAheadBehind('unknown'), null);
  assert.equal(parseAheadBehind('-1 2'), null);
});

test('readmission 05: unrelated history and missing merge bases are fail-closed checks', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(source, /git\(\['merge-base', 'origin\/main', targetRef\]\)/);
  assert.match(source, /target branch \$\{branch\} has unrelated or invalid history/);
});

test('readmission 06: missing, duplicate, mismatched, or cross-repository PRs are rejected', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(source, /pullRequests\.length === 1/);
  assert.match(source, /pullRequest\.head\.ref === branch/);
  assert.match(source, /pullRequest\.head\.sha === branchHeadSha/);
  assert.match(source, /pullRequest\?\.head\.repo\?\.full_name === repository/);
  assert.match(source, /pullRequest\?\.base\.repo\?\.full_name === repository/);
});

test('readmission 21: PRA17 requires the open PR to target main and fails closed for any other base ref, including release or staging', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  const checkIndex = source.indexOf("'PRA17'");
  assert.notStrictEqual(checkIndex, -1, 'expected a dedicated PRA17 check for the PR base ref');
  const checkBlock = source.slice(checkIndex - 200, checkIndex + 400);
  assert.match(
    checkBlock,
    /observedBaseRef === 'main'/,
    'PRA17 must compare the live PR base ref exactly against main, not against branch-specific literals like release or staging',
  );
  assert.match(
    checkBlock,
    /PR base ref is \$\{observedBaseRef \?\? 'unknown'\}, expected main/,
    'PRA17 failure detail must explicitly state the observed base ref, e.g. "PR base ref is release, expected main"',
  );
  assert.match(
    source,
    /const observedBaseRef = pullRequest\?\.base\.ref \?\? null;/,
    'the observed base ref must be read directly off the live-fetched PR object, never inferred or hardcoded as main',
  );
});

test('readmission 22: the readmission context binds open_pr_base_ref from the live PR object, not a literal', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(
    source,
    /open_pr_base_ref: pullRequest\.base\.ref,/,
    'the token must bind whatever base ref the live PR actually reports',
  );
  assert.doesNotMatch(
    source,
    /open_pr_base_ref: 'main'/,
    'the token must never hardcode main for open_pr_base_ref -- PRA17 already fails closed before this point if it is not main',
  );
});

test('readmission 07: terminal Linear states are rejected', () => {
  for (const state of ['Done', 'Canceled', 'Cancelled', 'Failed', 'Duplicate']) {
    assert.equal(isTerminalLinearState(state), true, state);
    assert.equal(isContinuationEligibleLinearState(state), false, state);
  }
});

test('readmission 08: only explicit continuation states are eligible', () => {
  for (const state of ['In Claude', 'In Codex', 'In Claude Review', 'In Codex Review', 'In Progress']) {
    assert.equal(isContinuationEligibleLinearState(state), true, state);
  }
  for (const state of ['Backlog', 'Ready for Codex', 'Todo', 'Unknown']) {
    assert.equal(isContinuationEligibleLinearState(state), false, state);
  }
});

test('readmission 09: existing worktrees, active leases, and issue-owned merge locks are all checked', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(source, /git\(\['worktree', 'list', '--porcelain'\]\)/);
  assert.match(source, /lease\.status === 'active' \|\| lease\.status === 'stale_reclaim_required'/);
  assert.match(source, /mergeLock\.lock\.issue_id === issueId && mergeLock\.lock\.status !== 'released'/);
});

test('readmission 10: token captures immutable branch, main, PR, divergence, authority, and absence facts', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  for (const field of [
    'mode',
    'branch_head_sha',
    'origin_main_sha',
    'open_pr_number',
    'open_pr_base_ref',
    'ahead_count',
    'behind_count',
    'requested_lane_type',
    'executor',
    'file_scope',
    'previous_lane_type',
    'no_worktree',
    'no_active_lease',
    'no_active_merge_mutex',
  ]) {
    assert.match(source, new RegExp(`${field}:`), field);
  }
});

test('readmission invalidates a prior token after terminal or infrastructure preflight results', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  const nonPassReadmissionCleanup = source.indexOf(
    'if (readmitExistingBranch && !dryRun) {',
    source.indexOf("if (result.verdict === 'FAIL')"),
  );
  const cleanupCall = source.indexOf('removeFileIfExists(tokenPath);', nonPassReadmissionCleanup);
  const finalReturn = source.indexOf(
    "return result.verdict === 'NOT_APPLICABLE' ? 2 : 3;",
    nonPassReadmissionCleanup,
  );

  assert.ok(nonPassReadmissionCleanup >= 0, 'expected readmission-only non-PASS token cleanup');
  assert.ok(
    cleanupCall > nonPassReadmissionCleanup && cleanupCall < finalReturn,
    'a stale readmission token must be removed before NOT_APPLICABLE or INFRA returns',
  );
});

// ---------------------------------------------------------------------------
// UTV2-1837 — tracker independence. Ratified 2026-09-05, `docs/mission/intent.md`
// "Execution must not depend on the tracker".
//
// The measured cascade these tests pin: no credential -> PL1-PL5 `infra_error`
// -> `resolveVerdict` returns INFRA -> no preflight token is written -> every
// `ops:lane-start` fails with "validated preflight token is unavailable".
// Each step is asserted separately so a future regression names which link
// broke rather than only that the chain broke.
// ---------------------------------------------------------------------------

const collectChecks = (): {
  checks: CheckResult[];
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void;
  byId: (id: string) => CheckResult | undefined;
} => {
  const checks: CheckResult[] = [];
  return {
    checks,
    addCheck: (id, status, detail) => {
      checks.push({ id, status, detail });
    },
    byId: (id) => checks.find((check) => check.id === id),
  };
};

test('UTV2-1837 AC1: with no tracker credential, PL1-PL5 skip instead of infra_error', async () => {
  const sink = collectChecks();
  const previous = process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_KEY;
  try {
    const state = await runLinearChecks(
      'UTV2-1837',
      'T2',
      null,
      ['docs/06_status/CURRENT_STATE.md'],
      false,
      sink.addCheck,
    );
    assert.deepEqual(state, { labels: [], stateName: '' });
  } finally {
    if (previous !== undefined) process.env.LINEAR_API_KEY = previous;
  }

  for (const id of ['PL1', 'PL2', 'PL3', 'PL4', 'PL5', 'PL6']) {
    assert.equal(sink.byId(id)?.status, 'skip', `${id} must skip without a tracker credential`);
  }
  assert.equal(sink.byId('PE2')?.status, 'skip');
  assert.equal(
    sink.checks.some((check) => check.status === 'infra_error'),
    false,
    'an absent optional tracker is not an infrastructure error',
  );
});

test('UTV2-1837 AC1: those skips produce verdict PASS, which is what writes the token', async () => {
  const sink = collectChecks();
  const previous = process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_KEY;
  try {
    await runLinearChecks('UTV2-1837', 'T2', null, ['README.md'], false, sink.addCheck);
  } finally {
    if (previous !== undefined) process.env.LINEAR_API_KEY = previous;
  }
  assert.equal(resolveVerdict(sink.checks), 'PASS');
});

test('UTV2-1837 AC5: a declared tier BELOW the mechanical floor is refused, not skipped', async () => {
  const sink = collectChecks();
  const previous = process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_KEY;
  try {
    // packages/domain is a Tier C path: its mechanical minimum is T1, so a
    // declared T3 is below the floor and must fail rather than pass through.
    await runLinearChecks(
      'UTV2-1837',
      'T3',
      null,
      ['packages/domain/src/scoring.ts'],
      false,
      sink.addCheck,
    );
  } finally {
    if (previous !== undefined) process.env.LINEAR_API_KEY = previous;
  }
  const pe2 = sink.byId('PE2');
  assert.equal(pe2?.status, 'fail');
  assert.match(pe2?.detail ?? '', /below the mechanical floor T1/u);
  assert.equal(resolveVerdict(sink.checks), 'FAIL');
});

test('UTV2-1837 AC5: a declared tier AT OR ABOVE the floor is accepted', async () => {
  const sink = collectChecks();
  const previous = process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_KEY;
  try {
    await runLinearChecks(
      'UTV2-1837',
      'T1',
      null,
      ['packages/domain/src/scoring.ts'],
      false,
      sink.addCheck,
    );
  } finally {
    if (previous !== undefined) process.env.LINEAR_API_KEY = previous;
  }
  assert.equal(sink.byId('PE2')?.status, 'skip');
  assert.equal(resolveVerdict(sink.checks), 'PASS');
});

test('UTV2-1837 AC4 inversion: the skip is conditional on absence, never unconditional', async () => {
  const sink = collectChecks();
  // A present-but-invalid credential must NOT take the skip path. If it did,
  // supplying a token would silently disable every tracker check -- the exact
  // unconditional-skip failure mode acceptance criterion 4 exists to refuse.
  await runLinearChecks(
    'UTV2-1837',
    'T2',
    { LINEAR_API_TOKEN: 'lin_api_not_a_real_token' } as never,
    ['README.md'],
    false,
    sink.addCheck,
  );
  assert.notEqual(
    sink.byId('PL1')?.status,
    'skip',
    'PL1 must not skip when a credential IS present',
  );
});

// ---------------------------------------------------------------------------
// WORK-2026092622: a repo-owned WORK identity is admitted without Linear.
//
// Measured failure: Codex's governed preflight for WORK-2026092606 failed PL1
// `Linear issue not found`, because an executor holding a Linear credential sent
// the repo-minted identity to the tracker. The only Linear-free route was the
// no-credential branch. These tests pin that a WORK identity (a) never reaches
// the tracker, with or without a credential, and (b) is validated against its
// committed work order instead of being waved through.
// ---------------------------------------------------------------------------

const VALID_WORK_ORDER = [
  '# WORK-2026099901 — a fixture work order',
  '',
  'Tier: T2 · Lane type: governance · Executor: codex-cli',
  '',
  '## Acceptance Criteria',
  '',
  '- the thing is done',
  '',
  '## Exit Criteria',
  '',
  '- merged',
  '',
].join('\n');

const runWorkChecks = async (
  options: {
    workOrder?: string | null;
    tier?: 'T1' | 'T2' | 'T3';
    files?: string[];
    credential?: string | null;
    issueId?: string;
    reader?: WorkOrderReader;
    readmit?: boolean;
  } = {},
): Promise<{ sink: ReturnType<typeof collectChecks>; trackerCalls: number }> => {
  const sink = collectChecks();
  const issueId = options.issueId ?? 'WORK-2026099901';
  const workOrder = options.workOrder === undefined ? VALID_WORK_ORDER : options.workOrder;
  const previousKey = process.env.LINEAR_API_KEY;
  const previousFetch = globalThis.fetch;
  let trackerCalls = 0;
  globalThis.fetch = (async () => {
    trackerCalls += 1;
    return new Response(JSON.stringify({ errors: [{ message: 'Entity not found: Issue' }] }), { status: 200 });
  }) as typeof fetch;
  delete process.env.LINEAR_API_KEY;
  try {
    await runLinearChecks(
      issueId,
      options.tier ?? 'T2',
      options.credential ? ({ LINEAR_API_TOKEN: options.credential } as never) : null,
      options.files ?? ['README.md'],
      false,
      sink.addCheck,
      options.readmit ?? false,
      options.readmit ? 'codex/work-2026099901-fixture' : '',
      options.reader ?? ((id) => (id === issueId ? workOrder : null)),
    );
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey !== undefined) process.env.LINEAR_API_KEY = previousKey;
  }
  return { sink, trackerCalls };
};

test('preflight declares every module-level binding above its main() invocation', () => {
  // `main()` runs at module load and reaches runLinearChecks with no `await`
  // first, so a top-level const/let/class declared below the invocation is
  // still in its temporal dead zone when main() reads it. That shipped once:
  // every WORK-### preflight crashed with
  // `Cannot access 'WORK_ORDER_TIER_PATTERN' before initialization`, while
  // every import-based unit test passed, because importing never runs main().
  const lines = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8').split('\n');
  const guard = lines.findIndex((line) => line.startsWith('if (') && line.includes('import.meta.url === '));
  assert.ok(guard > 0, 'the module-level main() invocation guard must exist');
  const late = lines
    .map((line, index) => ({ line, number: index + 1 }))
    .slice(guard)
    .filter(({ line }) => /^(?:export\s+)?(?:const|let|class)\s/u.test(line));
  assert.deepEqual(
    late.map(({ line, number }) => `${number}: ${line.slice(0, 80)}`),
    [],
    'declare module-level bindings above the main() invocation',
  );
});

test('WORK-2026092622: isRepoOwnedWorkId names only the repo-minted namespace', () => {
  assert.equal(isRepoOwnedWorkId('WORK-2026092606'), true);
  for (const id of ['UTV2-1837', 'UNI-12', 'work-2026092606', 'WORK-', 'XWORK-1', 'WORK-1a']) {
    assert.equal(isRepoOwnedWorkId(id), false, id);
  }
});

test('WORK-2026092622 AC: a WORK identity with a credential present passes PL1 without calling the tracker', async () => {
  const { sink, trackerCalls } = await runWorkChecks({ credential: 'lin_api_present' });
  assert.equal(trackerCalls, 0, 'a repo-owned identity must never reach Linear');
  assert.equal(sink.byId('PL1')?.status, 'pass');
  assert.match(sink.byId('PL1')?.detail ?? '', /\.ops\/work\/WORK-2026099901\.md is committed at HEAD/u);
  assert.equal(sink.byId('PL2')?.status, 'pass');
  assert.equal(sink.byId('PL4')?.status, 'pass');
  assert.equal(resolveVerdict(sink.checks), 'PASS');
});

test('WORK-2026092622 AC: the verdict does not depend on which credentials are present', async () => {
  const withCredential = await runWorkChecks({ credential: 'lin_api_present' });
  const without = await runWorkChecks({ credential: null });
  const shape = (checks: CheckResult[]) => checks.map((check) => `${check.id}:${check.status}`).sort();
  assert.deepEqual(shape(withCredential.sink.checks), shape(without.sink.checks));
  assert.equal(without.trackerCalls, 0);
});

test('WORK-2026092622 AC: PL5 and PL6 still run for a WORK identity -- they are not skipped', async () => {
  const { sink } = await runWorkChecks({ credential: 'lin_api_present' });
  for (const id of ['PL5', 'PL6']) {
    assert.notEqual(sink.byId(id), undefined, `${id} must be evaluated`);
    assert.notEqual(sink.byId(id)?.status, 'skip', `${id} must not be skipped for a WORK identity`);
  }
});

test('WORK-2026092622 AC: a WORK identity with no committed work order FAILS PL1', async () => {
  const { sink, trackerCalls } = await runWorkChecks({ workOrder: null, credential: 'lin_api_present' });
  assert.equal(trackerCalls, 0, 'a missing work order must not fall back to the tracker');
  assert.equal(sink.byId('PL1')?.status, 'fail');
  assert.match(sink.byId('PL1')?.detail ?? '', /not committed at HEAD/u);
  assert.equal(resolveVerdict(sink.checks), 'FAIL');
});

test('WORK-2026092622 AC: a work order whose heading names another identity FAILS PL1', async () => {
  const { sink } = await runWorkChecks({ workOrder: VALID_WORK_ORDER.replace('# WORK-2026099901', '# WORK-2026099902') });
  assert.equal(sink.byId('PL1')?.status, 'fail');
  assert.match(sink.byId('PL1')?.detail ?? '', /names WORK-2026099902, not WORK-2026099901/u);
  assert.equal(resolveVerdict(sink.checks), 'FAIL');
});

test('WORK-2026092622 AC: PL2 requires the work order tier to equal --tier', async () => {
  const mismatch = await runWorkChecks({ tier: 'T3' });
  assert.equal(mismatch.sink.byId('PL2')?.status, 'fail');
  assert.match(mismatch.sink.byId('PL2')?.detail ?? '', /declares Tier: T2, which does not match --tier T3/u);
  // A PL2 failure is NOT_APPLICABLE, exactly as a tracker tier-label mismatch
  // is; only PASS writes a preflight token.
  assert.equal(resolveVerdict(mismatch.sink.checks), 'NOT_APPLICABLE');

  const absent = await runWorkChecks({ workOrder: VALID_WORK_ORDER.replace(/^Tier:.*$/mu, 'Lane type: governance') });
  assert.equal(absent.sink.byId('PL2')?.status, 'fail');
  assert.match(absent.sink.byId('PL2')?.detail ?? '', /declares no Tier: line/u);
});

test('WORK-2026092622 AC: the mechanical floor still refuses a WORK tier below it', async () => {
  // packages/domain is a Tier C path whose floor is T1. A work order that
  // itself says T3 must not carry a T3 declaration past the floor.
  const { sink } = await runWorkChecks({
    tier: 'T3',
    workOrder: VALID_WORK_ORDER.replace('Tier: T2', 'Tier: T3'),
    files: ['packages/domain/src/scoring.ts'],
  });
  assert.equal(sink.byId('PL2')?.status, 'pass', 'the work order agrees with --tier');
  assert.equal(sink.byId('PE2')?.status, 'fail');
  assert.match(sink.byId('PE2')?.detail ?? '', /below the mechanical floor T1/u);
  assert.equal(resolveVerdict(sink.checks), 'FAIL');
});

test('WORK-2026092622 AC: PL4 requires a non-empty Acceptance Criteria section', async () => {
  const empty = await runWorkChecks({
    workOrder: VALID_WORK_ORDER.replace('- the thing is done\n', ''),
  });
  assert.equal(empty.sink.byId('PL4')?.status, 'fail');
  assert.equal(resolveVerdict(empty.sink.checks), 'FAIL');

  const missing = await runWorkChecks({
    workOrder: VALID_WORK_ORDER.replace('## Acceptance Criteria', '## Notes'),
  });
  assert.equal(missing.sink.byId('PL4')?.status, 'fail');
});

test('WORK-2026092622 AC: a UTV2 identity with a credential still reaches the tracker', async () => {
  const { sink, trackerCalls } = await runWorkChecks({ issueId: 'UTV2-999973', credential: 'lin_api_present' });
  assert.ok(trackerCalls > 0, 'tracker identities are unchanged: they are looked up');
  assert.equal(sink.byId('PL1')?.status, 'fail');
  assert.match(sink.byId('PL1')?.detail ?? '', /Linear issue not found: UTV2-999973/u);
});

test('WORK-2026092622: readCommittedWorkOrder reads HEAD, never an absent file', () => {
  assert.equal(readCommittedWorkOrder('WORK-1'), null);
  const committed = readCommittedWorkOrder('WORK-2026092621');
  assert.ok(committed, 'a work order committed on main is readable');
  assert.match(committed ?? '', /^# WORK-2026092621\b/u);

  // An untracked draft on disk is not a repo-owned contract. This is exactly
  // the PG2 state that stranded WORK-2026092606, so it must not satisfy PL1.
  const draft = path.join(ROOT, '.ops', 'work', 'WORK-2026099909.md');
  fs.writeFileSync(draft, '# WORK-2026099909 — untracked draft\n\nTier: T2\n\n## Acceptance Criteria\n\n- x\n');
  try {
    assert.equal(readCommittedWorkOrder('WORK-2026099909'), null, 'an untracked work order must not be read');
  } finally {
    fs.rmSync(draft, { force: true });
  }
});


// ---------------------------------------------------------------------------
// WORK-2026121253: on existing-branch readmission of a WORK- lane, PL1 reads the
// work order from the readmitted branch head. Measured: #1776 (WORK-2026102205)
// failed PL1 at control main 2bf7188d0 because its work order existed only on its
// branch, and PRA7 forbids registering it on control main first.
// ---------------------------------------------------------------------------

const READMIT_BRANCH_SHA = 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1';
const READMIT_ORIGIN_SHA = '0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a';
const FIXTURE_WORK_PATH = '.ops/work/WORK-2026099901.md';

/** An in-memory revision store: rev -> path -> text. The blob id is derived from the text. */
const revisionStore = (copies: Record<string, string | null>): RevisionFileReader & { calls: string[] } => {
  const calls: string[] = [];
  const reader = ((rev: string, filePath: string) => {
    calls.push(`${rev}:${filePath}`);
    const text = filePath === FIXTURE_WORK_PATH ? (copies[rev] ?? null) : null;
    if (text === null) return null;
    let hash = 0;
    for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return { blob: hash.toString(16).padStart(12, '0'), text };
  }) as RevisionFileReader & { calls: string[] };
  reader.calls = calls;
  return reader;
};

test('WORK-2026121253 AC: a readmitted WORK- lane whose work order is only at its branch head passes PL1', async () => {
  const store = revisionStore({ [READMIT_BRANCH_SHA]: VALID_WORK_ORDER, [READMIT_ORIGIN_SHA]: null });
  const { sink, trackerCalls } = await runWorkChecks({
    credential: 'lin_api_present',
    readmit: true,
    reader: readmissionWorkOrderReader(READMIT_BRANCH_SHA, READMIT_ORIGIN_SHA, store),
  });
  assert.equal(trackerCalls, 0);
  assert.equal(sink.byId('PL1')?.status, 'pass', sink.byId('PL1')?.detail);
  assert.match(sink.byId('PL1')?.detail ?? '', /committed at the readmitted branch head b1b1b1b1b/u);
  assert.equal(sink.byId('PL2')?.status, 'pass', 'PL2 reads the text PL1 resolved');
  assert.equal(sink.byId('PL4')?.status, 'pass', 'PL4 reads the text PL1 resolved');
  assert.deepEqual(store.calls, [`${READMIT_BRANCH_SHA}:${FIXTURE_WORK_PATH}`, `${READMIT_ORIGIN_SHA}:${FIXTURE_WORK_PATH}`]);

  // An identical copy on origin/main is the same contract, not a conflict.
  const identical = await runWorkChecks({
    readmit: true,
    reader: readmissionWorkOrderReader(
      READMIT_BRANCH_SHA,
      READMIT_ORIGIN_SHA,
      revisionStore({ [READMIT_BRANCH_SHA]: VALID_WORK_ORDER, [READMIT_ORIGIN_SHA]: VALID_WORK_ORDER }),
    ),
  });
  assert.equal(identical.sink.byId('PL1')?.status, 'pass', identical.sink.byId('PL1')?.detail);
});

test('WORK-2026121253 AC: a readmitted WORK- lane whose branch head lacks the work order FAILS PL1', async () => {
  // origin/main holding a copy does not rescue a branch that has none: the branch
  // is what is being readmitted.
  const { sink } = await runWorkChecks({
    readmit: true,
    reader: readmissionWorkOrderReader(
      READMIT_BRANCH_SHA,
      READMIT_ORIGIN_SHA,
      revisionStore({ [READMIT_BRANCH_SHA]: null, [READMIT_ORIGIN_SHA]: VALID_WORK_ORDER }),
    ),
  });
  assert.equal(sink.byId('PL1')?.status, 'fail');
  assert.match(sink.byId('PL1')?.detail ?? '', /not committed at the readmitted branch head b1b1b1b1b/u);
  assert.equal(sink.byId('PL2')?.status, 'skip');
  assert.equal(resolveVerdict(sink.checks), 'FAIL');
});

test('WORK-2026121253 AC: a readmitted WORK- lane whose origin/main copy differs from its branch copy FAILS PL1', async () => {
  const { sink } = await runWorkChecks({
    readmit: true,
    reader: readmissionWorkOrderReader(
      READMIT_BRANCH_SHA,
      READMIT_ORIGIN_SHA,
      revisionStore({
        [READMIT_BRANCH_SHA]: VALID_WORK_ORDER,
        [READMIT_ORIGIN_SHA]: VALID_WORK_ORDER.replace('- the thing is done', '- a different thing is done'),
      }),
    ),
  });
  assert.equal(sink.byId('PL1')?.status, 'fail');
  assert.match(
    sink.byId('PL1')?.detail ?? '',
    /at the readmitted branch head b1b1b1b1b \(blob [0-9a-f]{12}\) differs from origin\/main 0a0a0a0a0 \(blob [0-9a-f]{12}\)/u,
  );
  assert.equal(resolveVerdict(sink.checks), 'FAIL');
});

test('WORK-2026121253 AC: only a WORK- readmission with a resolved context reads from the branch', async () => {
  const context = { branch_head_sha: READMIT_BRANCH_SHA, origin_main_sha: READMIT_ORIGIN_SHA };
  const store = revisionStore({ [READMIT_BRANCH_SHA]: VALID_WORK_ORDER });

  // A fresh lane-start (no readmission context) keeps reading control-main HEAD.
  assert.equal(workOrderReaderFor('WORK-2026099901', null, store), readCommittedWorkOrder);
  // A tracker identity on readmission is unchanged too.
  assert.equal(workOrderReaderFor('UTV2-999973', context, store), readCommittedWorkOrder);
  assert.equal(store.calls.length, 0, 'neither path consulted the branch');

  // A fresh WORK- lane whose work order exists only on some branch still fails
  // PL1: the HEAD reader cannot see it.
  const fresh = await runWorkChecks({ reader: workOrderReaderFor('WORK-2026099901', null, store) });
  assert.equal(fresh.sink.byId('PL1')?.status, 'fail');
  assert.match(fresh.sink.byId('PL1')?.detail ?? '', /not committed at HEAD/u);

  const readmitted = await runWorkChecks({ readmit: true, reader: workOrderReaderFor('WORK-2026099901', context, store) });
  assert.equal(readmitted.sink.byId('PL1')?.status, 'pass', readmitted.sink.byId('PL1')?.detail);
});

test('WORK-2026121253: the default reader resolves work orders and blobs from real git revisions', () => {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  assert.match(head, /^[0-9a-f]{40}$/u);
  const read = readmissionWorkOrderReader(head, head)('WORK-2026092621');
  assert.ok(read !== null && typeof read === 'object' && 'text' in read, JSON.stringify(read));
  assert.match(read.text, /^# WORK-2026092621\b/u);
  assert.equal(read.source, `the readmitted branch head ${head.slice(0, 9)}`);
  const absent = readmissionWorkOrderReader(head, head)('WORK-1');
  assert.ok(absent !== null && typeof absent === 'object' && 'refused' in absent, JSON.stringify(absent));
});

test('WORK-2026121253: preflight main() hands PL1 the readmission-aware reader', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  const call = source.indexOf('const linearState = await runLinearChecks(');
  assert.ok(call > 0, 'main() must call runLinearChecks');
  const args = source.slice(call, source.indexOf(');', call));
  assert.match(args, /workOrderReaderFor\(issueId, readmissionContext\)/u);
  assert.doesNotMatch(args, /^\s*readCommittedWorkOrder,\s*$/mu);
});

// UTV2-1845: PT1 pinged live Supabase and could only answer `pass` or `infra_error`. Under
// containment the ping is *designed* to fail -- `local.env` declares itself a containment
// placeholder and points SUPABASE_URL at an unroutable address -- so a deliberate policy state was
// reported as a broken database. resolveVerdict maps infra_error to INFRA, which writes no token,
// which makes ops:lane-start refuse. PT1 runs only at T1 and is waivable at no tier, so every T1
// lane was unopenable on a contained workstation. These tests lock the classification. They do NOT
// lock any admission change: `blocked_by_containment` still resolves to INFRA.

test('UTV2-1845: the containment placeholder is recognised exactly, not heuristically', () => {
  for (const url of [
    'http://127.0.0.1:1',
    'http://127.0.0.1:54321',
    'http://127.1.2.3:1',
    'http://localhost:54321',
    'http://[::1]:1',
    'http://0.0.0.0:1',
  ]) {
    assert.equal(isContainmentPlaceholderSupabaseUrl(url), true, url);
  }
});

test('UTV2-1845 inversion: a real host is never mistaken for the containment placeholder', () => {
  // If any of these returned true, a genuinely broken production or staging database would be
  // reported as containment -- the exact false negative this predicate must not introduce.
  for (const url of [
    'https://zfzdnfwdarxucxtaojxm.supabase.co',
    'https://xskgrzbteyqdufktjrjx.supabase.co',
    'https://db.example.com',
    'https://127.0.0.1.example.com',
    'not-a-url',
    '',
  ]) {
    assert.equal(isContainmentPlaceholderSupabaseUrl(url), false, url);
  }
});

test("UTV2-1845: the predicate agrees with an independent reading of the repo's own SUPABASE_URL", () => {
  // Binds the predicate to the actual value this repository runs with rather than to a value
  // invented here. It asserts agreement, not a fixed verdict: under local containment that value is
  // the loopback placeholder and the expected answer is true, while in CI `local.env` is written
  // from the staging-ci environment and the expected answer is false. An earlier version of this
  // test asserted `true` unconditionally and was red in CI for exactly that reason -- it had
  // encoded one environment's value as if it were the contract.
  const localEnvPath = path.join(ROOT, 'local.env');
  if (!fs.existsSync(localEnvPath)) {
    return;
  }
  const line = fs
    .readFileSync(localEnvPath, 'utf8')
    .split('\n')
    .find((entry) => entry.startsWith('SUPABASE_URL='));
  if (!line) {
    return;
  }
  const value = line.slice('SUPABASE_URL='.length).trim().replace(/^['"]|['"]$/g, '');

  // Computed here without calling the function under test, so the two can disagree.
  let expected = false;
  try {
    const host = new URL(value).hostname.toLowerCase();
    const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    expected =
      bare === 'localhost' ||
      bare === '::1' ||
      bare === '::' ||
      bare === '0.0.0.0' ||
      /^127(?:\.\d{1,3}){3}$/.test(bare);
  } catch {
    expected = false;
  }

  assert.equal(
    isContainmentPlaceholderSupabaseUrl(value),
    expected,
    `predicate disagrees with an independent loopback reading of local.env SUPABASE_URL (${value})`,
  );
});

test('UTV2-1845: PT1 reports blocked_by_containment for the placeholder host', async () => {
  const sink = collectChecks();
  await runT1Checks(
    { SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'placeholder-key' } as never,
    sink.addCheck,
  );
  assert.equal(sink.byId('PT1')?.status, 'blocked_by_containment');
});

test('UTV2-1845 inversion: a real but unreachable host still reports infra_error', async () => {
  // This is the control. The .invalid TLD never resolves, so the ping fails for the same reason
  // the placeholder ping fails -- and the outcome must still be infra_error, because the cause is
  // an unreachable database and not containment.
  const sink = collectChecks();
  await runT1Checks(
    {
      SUPABASE_URL: 'https://unreachable-host.invalid',
      SUPABASE_SERVICE_ROLE_KEY: 'placeholder-key',
    } as never,
    sink.addCheck,
  );
  assert.equal(sink.byId('PT1')?.status, 'infra_error');
});

test('UTV2-1845 inversion: an absent credential still fails, and is not containment', async () => {
  const sink = collectChecks();
  await runT1Checks({ SUPABASE_URL: 'http://127.0.0.1:1' } as never, sink.addCheck);
  assert.equal(sink.byId('PT1')?.status, 'fail');
});

// UTV2-1851 (route B, ratified by PM 2026-09-06). This test previously asserted the OPPOSITE --
// that PT1's `blocked_by_containment` still resolved to INFRA, admitting nothing. That was the
// correct assertion for UTV2-1845, which deliberately landed the classification without the
// admission. The admission is now ratified, so the assertion inverts; the surrounding controls do
// not, and they are what keep the change bounded.
test('UTV2-1851: PT1 containment is admitted, and nothing else is relaxed', () => {
  // The ratified change: PT1 containment alone no longer blocks a verdict.
  assert.equal(
    resolveVerdict([
      { id: 'PE1', status: 'pass', detail: '' },
      { id: 'PT1', status: 'blocked_by_containment', detail: '' },
    ]),
    'PASS',
  );

  // BINDING CONDITION -- "all other applicable preflight checks must still pass". A containment
  // admission does not carry an unrelated failure through with it.
  assert.equal(
    resolveVerdict([
      { id: 'PE1', status: 'fail', detail: '' },
      { id: 'PT1', status: 'blocked_by_containment', detail: '' },
    ]),
    'FAIL',
  );
  assert.equal(
    resolveVerdict([
      { id: 'PL2', status: 'fail', detail: '' },
      { id: 'PT1', status: 'blocked_by_containment', detail: '' },
    ]),
    'NOT_APPLICABLE',
  );

  // A genuine infrastructure fault is untouched: it still returns INFRA and writes no token.
  assert.equal(
    resolveVerdict([
      { id: 'PE1', status: 'pass', detail: '' },
      { id: 'PT1', status: 'infra_error', detail: '' },
    ]),
    'INFRA',
  );
  assert.equal(
    resolveVerdict([
      { id: 'PT1', status: 'blocked_by_containment', detail: '' },
      { id: 'PE2', status: 'infra_error', detail: '' },
    ]),
    'INFRA',
  );

  // SCOPE CONTROL: the admission is PT1's alone. `blocked_by_containment` from any other check
  // still returns INFRA, so a future emitter cannot inherit this admission without its own review.
  assert.equal(
    resolveVerdict([
      { id: 'PE1', status: 'blocked_by_containment', detail: '' },
      { id: 'PT1', status: 'pass', detail: '' },
    ]),
    'INFRA',
  );
});

test('UTV2-1851: the admitted token records the deferral, and an ordinary token does not', () => {
  const generatedAt = new Date().toISOString();
  const admitted = createToken(
    'UTV2-1851',
    'T1',
    'claude/utv2-1851-example',
    'a'.repeat(40),
    generatedAt,
    [],
    false,
    [],
    null,
    true,
  ) as PreflightToken;
  assert.equal(admitted.t1_live_db_precondition, T1_LIVE_DB_PRECONDITION_DEFERRED);

  // Control: the field is not written unconditionally. Every lane that did not hit containment
  // produces a token with no deferral at all, which is what keeps `validateManifest`'s bridge
  // silent for ordinary lanes.
  const ordinary = createToken(
    'UTV2-1851',
    'T1',
    'claude/utv2-1851-example',
    'a'.repeat(40),
    generatedAt,
    [],
    false,
    [],
    null,
    false,
  ) as PreflightToken;
  assert.equal('t1_live_db_precondition' in ordinary, false);
});


// --- UTV2-1884: the docs-only fast path admits product intent, not policy ---

function collectFastPathChecks(
  tier: 'T1' | 'T2' | 'T3',
  docsOnlyFastPath: boolean,
  candidateFiles: string[],
): CheckResult[] {
  const checks: CheckResult[] = [];
  validateDocsOnlyFastPath(tier, docsOnlyFastPath, candidateFiles, (id, status, detail) => {
    checks.push({ id, status, detail } as CheckResult);
  });
  return checks;
}

test('UTV2-1884: the docs-only fast path admits docs/03_product paths', () => {
  assert.strictEqual(isDocsOnlyFastPathFile('docs/03_product/brand/README.md'), true);
  assert.strictEqual(isDocsOnlyFastPathFile('docs/03_product/smart-form/intent.md'), true);
  // The paths it already admitted are unchanged.
  assert.strictEqual(isDocsOnlyFastPathFile('docs/06_status/CURRENT_STATE.md'), true);
  assert.strictEqual(isDocsOnlyFastPathFile('.claude/commands/dispatch.md'), true);
});

test('UTV2-1884: the docs-only fast path still excludes policy and code paths', () => {
  // intent.md: "A document that changes security or approval policy still
  // requires substantive review." These must stay out, or the fast path becomes
  // a way to land an approval-policy change without the local suite.
  assert.strictEqual(isDocsOnlyFastPathFile('docs/05_operations/STANDING_GUARDRAILS.md'), false);
  assert.strictEqual(isDocsOnlyFastPathFile('docs/mission/intent.md'), false);
  assert.strictEqual(isDocsOnlyFastPathFile('docs/governance/LANE_CONCURRENCY_POLICY.md'), false);
  assert.strictEqual(isDocsOnlyFastPathFile('.github/workflows/merge-gate.yml'), false);
  assert.strictEqual(isDocsOnlyFastPathFile('scripts/ops/shared.ts'), false);
  assert.strictEqual(isDocsOnlyFastPathFile('apps/api/src/grading-service.ts'), false);
  // A path that merely starts with the admitted prefix as a substring is not
  // admitted -- the separator is load-bearing.
  assert.strictEqual(isDocsOnlyFastPathFile('docs/03_product_policy/secret.md'), false);
});

test('UTV2-1884: the docs-only fast path remains opt-in', () => {
  const checks = collectFastPathChecks('T3', false, ['docs/03_product/brand/README.md']);
  assert.deepStrictEqual(
    checks.map((check) => [check.id, check.status]),
    [['PF1', 'skip']],
    'PF1 must skip when the flag is not passed, leaving PB1/PB2 to run',
  );
});

test('UTV2-1884: the docs-only fast path remains T3-only', () => {
  for (const tier of ['T1', 'T2'] as const) {
    const checks = collectFastPathChecks(tier, true, ['docs/03_product/brand/README.md']);
    assert.deepStrictEqual(checks.map((check) => [check.id, check.status]), [['PF1', 'fail']]);
    assert.match(checks[0]!.detail, /restricted to T3 lanes/);
  }
  const t3 = collectFastPathChecks('T3', true, ['docs/03_product/brand/README.md']);
  assert.deepStrictEqual(t3.map((check) => [check.id, check.status]), [['PF1', 'pass']]);
});

test('UTV2-1884: one non-admitted path fails the whole fast-path scope', () => {
  const checks = collectFastPathChecks('T3', true, [
    'docs/03_product/brand/README.md',
    'docs/mission/intent.md',
  ]);
  assert.deepStrictEqual(checks.map((check) => [check.id, check.status]), [['PF1', 'fail']]);
  assert.match(checks[0]!.detail, /docs\/mission\/intent\.md/);
});

test('UTV2-1884: the fast path only skips the local duplicate, never a CI obligation', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts/ops/preflight.ts'), 'utf8');
  assert.match(source, /PB1 skipped via T3 docs-only fast path; CI\/pnpm verify remains required before PR/);
  assert.match(source, /PB2 skipped via T3 docs-only fast path; CI\/pnpm verify remains required before PR/);
});

// ---------------------------------------------------------------------------
// WORK-2026121007: a waiver means the check is not executed.
// ---------------------------------------------------------------------------

type BaselineRun = {
  commands: string[];
  slotsAcquired: number;
  slotsReleased: number;
  sink: ReturnType<typeof collectChecks>;
  result: Awaited<ReturnType<typeof runBaselineChecks>>;
};

const runBaselineWith = async (
  waived: ReadonlySet<string>,
  cache: PreflightBaselineCache | null = null,
  fast = false,
  options: {
    issue?: string;
    tier?: 'T1' | 'T2' | 'T3';
    labels?: string[];
    sink?: ReturnType<typeof collectChecks>;
    laneFlags?: string[];
    repoLaneType?: string | undefined;
  } = {},
): Promise<BaselineRun> => {
  const sink = options.sink ?? collectChecks();
  const commands: string[] = [];
  let slotsAcquired = 0;
  let slotsReleased = 0;
  const deps: Partial<BaselineExecutionDeps> = {
    runBounded: async (command, args) => {
      commands.push([command, ...args].join(' '));
      return { ok: true, timedOut: false, stdout: '', detail: `${command} ${args.join(' ')} passed`, exitCode: 0 };
    },
    acquireSlot: () => {
      slotsAcquired += 1;
      return {
        slot: 0,
        max_concurrent: 1,
        waited_ms: 0,
        reaped: [],
        heartbeat: () => null,
        release: () => {
          slotsReleased += 1;
        },
      };
    },
  };
  const result = await runBaselineChecks(
    options.issue ?? 'WORK-2026121007',
    'claude/work-2026121007-test',
    options.tier ?? 'T3',
    fast,
    false,
    'a'.repeat(40),
    cache,
    options.labels ?? [],
    sink.addCheck,
    waived,
    deps,
    { checks: sink.checks, repoLaneType: options.repoLaneType, laneFlags: options.laneFlags ?? [] },
  );
  return { commands, slotsAcquired, slotsReleased, sink, result };
};

test('WORK-2026121007: a waived PB2 never invokes the test runner; PB1 still runs', async () => {
  const run = await runBaselineWith(new Set(['PB2']));
  assert.deepEqual(run.commands, ['pnpm type-check'], 'only the type-check may run when PB2 is waived');
  assert.equal(run.sink.byId('PB1')?.status, 'pass');
  assert.equal(run.sink.byId('PB2'), undefined, 'a waived PB2 emits no executed result');
  assert.equal(run.result.updatedCache?.tests_passed_at, undefined, 'no test-pass time is cached for a test that did not run');
  assert.ok(run.result.updatedCache?.type_check_passed_at, 'the PB1 pass is still cached');
  assert.equal(run.slotsReleased, run.slotsAcquired, 'the verify slot is still released');
});

test('WORK-2026121007: a waived PB2 never inherits a test pass cached for another HEAD', async () => {
  const run = await runBaselineWith(new Set(['PB2']), {
    head_sha: 'b'.repeat(40),
    type_check_passed_at: '2026-12-09T00:00:00.000Z',
    tests_passed_at: '2026-12-09T00:00:00.000Z',
  });
  assert.equal(run.result.updatedCache?.head_sha, 'a'.repeat(40));
  assert.equal(run.result.updatedCache?.tests_passed_at, undefined);
});

const PB1_ONLY_CACHE: PreflightBaselineCache = {
  head_sha: 'a'.repeat(40),
  type_check_passed_at: '2026-12-10T00:00:00.000Z',
};

test('WORK-2026121007: --fast with a waived PB2 accepts a PB1-only cache for this HEAD', async () => {
  const run = await runBaselineWith(new Set(['PB2']), PB1_ONLY_CACHE, true);
  assert.deepEqual(run.commands, [], '--fast runs nothing');
  assert.equal(run.slotsAcquired, 0);
  assert.equal(run.sink.byId('PB1')?.status, 'skip', 'PB1 is satisfied by the cached type-check pass');
  assert.equal(run.sink.byId('PB2'), undefined, 'PB2 keeps only its up-front waived record');
  assert.equal(run.result.cacheHit, true);
  assert.equal(run.result.updatedCache?.tests_passed_at, undefined, 'a waived run never writes a test pass');
  assert.equal(resolveVerdict(run.sink.checks), 'PASS');
});

test('WORK-2026121007: --fast without a PB2 waiver still refuses a PB1-only cache', async () => {
  const run = await runBaselineWith(new Set(), PB1_ONLY_CACHE, true);
  assert.deepEqual(run.commands, []);
  assert.equal(run.sink.byId('PB1')?.status, 'fail');
  assert.equal(run.sink.byId('PB2')?.status, 'fail');
  assert.equal(run.result.cacheHit, false);
  assert.equal(resolveVerdict(run.sink.checks), 'FAIL');
});

test('WORK-2026121007: --fast with a waived PB2 still refuses a cache for another HEAD', async () => {
  const run = await runBaselineWith(new Set(['PB2']), { ...PB1_ONLY_CACHE, head_sha: 'b'.repeat(40) }, true);
  assert.equal(run.sink.byId('PB1')?.status, 'fail');
  assert.equal(run.result.cacheHit, false);
});

test('WORK-2026121007 control: without a waiver the same seam does run pnpm test', async () => {
  const run = await runBaselineWith(new Set());
  assert.deepEqual(run.commands, ['pnpm type-check', 'pnpm test']);
  assert.equal(run.sink.byId('PB2')?.status, 'pass');
});

test('WORK-2026121007: a T3 PB2 waiver is recorded up front with its reason and executed:false', () => {
  const runAt = '2026-12-10T00:00:00.000Z';
  const resolution = resolveWaivers('T3', ['PB2'], 'CI verify is green on this base', runAt);
  assert.deepEqual(resolution.refused, []);
  assert.deepEqual([...resolution.waived], ['PB2']);
  assert.deepEqual(resolution.waivers, [
    { check_id: 'PB2', reason: 'CI verify is green on this base', waived_at: runAt, executed: false },
  ]);
  assert.equal(resolution.checks.length, 1);
  assert.equal(resolution.checks[0]!.id, 'PB2');
  assert.equal(resolution.checks[0]!.status, 'waived');
  assert.match(resolution.checks[0]!.detail, /not executed/);
  assert.match(resolution.checks[0]!.detail, /CI verify is green on this base/);
  assert.equal(resolveVerdict(resolution.checks), 'PASS', 'a waived record alone does not fail the verdict');
});

test('WORK-2026121007: T2 --skip PB2 is still rejected, and nothing is waived for it', () => {
  assert.deepEqual(findNonWaivableSkips('T2', ['PB2']), ['PB2']);
  assert.deepEqual(findNonWaivableSkips('T1', ['PB2', 'PL4', 'PE3']), ['PB2', 'PL4']);
  assert.deepEqual(findNonWaivableSkips('T3', ['PB2', 'PG3']), []);
  const resolution = resolveWaivers('T2', ['PB2'], 'reason', '2026-12-10T00:00:00.000Z');
  assert.deepEqual(resolution.refused, ['PB2']);
  assert.equal(resolution.waived.size, 0);
  assert.deepEqual(resolution.waivers, []);

  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(
    source,
    /const invalidSkips = findNonWaivableSkips\(tier, requestedSkips\);\s+if \(invalidSkips\.length > 0\) \{[\s\S]{0,200}?id: 'PS2'/,
    'PS2 must still refuse non-waivable skips with the same helper',
  );
});

test('WORK-2026121007: waivers are resolved before any check executes', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  const resolveAt = source.indexOf('const resolvedWaivers = resolveWaivers(');
  const firstCheckAt = source.indexOf('const env = runEnvCheck(');
  assert.ok(resolveAt > 0 && firstCheckAt > 0);
  assert.ok(resolveAt < firstCheckAt, 'resolveWaivers must run before the first check');
  assert.doesNotMatch(source, /function applyWaivers\(/, 'the after-the-fact fail-to-waived conversion is gone');
});

test('WORK-2026121007: the waivable sets and SUBSTITUTE_EVIDENCE encode exactly today\'s policy', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(WAIVABLE_CHECKS).map(([tier, ids]) => [tier, [...ids].sort()])),
    { T1: ['PE3'], T2: ['PE3', 'PL4'], T3: ['PB2', 'PE3', 'PG3', 'PL4', 'PR7'] },
    'no tier\'s waivable set may change in this slice',
  );
  for (const tier of ['T1', 'T2', 'T3'] as const) {
    assert.deepEqual(
      Object.keys(SUBSTITUTE_EVIDENCE[tier]).sort(),
      [...WAIVABLE_CHECKS[tier]].sort(),
      `${tier}: SUBSTITUTE_EVIDENCE must cover exactly the waivable checks`,
    );
    for (const rule of Object.values(SUBSTITUTE_EVIDENCE[tier])) {
      assert.equal(rule, 'bare_waiver', `${tier}: a bare waiver is accepted wherever it is accepted today`);
    }
  }
});

test('WORK-2026121007: a waived PL4 is not evaluated for a WORK identity', async () => {
  const sink = collectChecks();
  const issueId = 'WORK-2026099901';
  const emptyCriteria = VALID_WORK_ORDER.replace('- the thing is done\n', '');
  await runLinearChecks(
    issueId,
    'T2',
    null,
    ['README.md'],
    false,
    sink.addCheck,
    false,
    '',
    (id) => (id === issueId ? emptyCriteria : null),
    new Set(['PL4']),
  );
  assert.equal(sink.byId('PL4'), undefined, 'a waived PL4 emits no evaluated result');
  assert.equal(sink.byId('PL1')?.status, 'pass', 'the other PL checks still run');
});

// ---------------------------------------------------------------------------
// WORK-2026121007 review: every gate site has a test that fails if the gate is
// removed, and a waiver never absorbs infra_error / blocked_by_containment.
// ---------------------------------------------------------------------------

test('WORK-2026121007: a waived PE3 is not evaluated; unwaived it still is', () => {
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'ghp_present_for_test';
  try {
    const envFile = path.join(ROOT, '.env.example');
    const unwaived = collectChecks();
    runEnvCheck(envFile, 'T3', unwaived.addCheck);
    assert.equal(unwaived.byId('PE3')?.status, 'pass', 'control: PE3 is evaluated without a waiver');

    const waived = collectChecks();
    runEnvCheck(envFile, 'T3', waived.addCheck, new Set(['PE3']));
    assert.equal(waived.byId('PE3'), undefined, 'a waived PE3 emits no evaluated result');
    assert.equal(waived.byId('PE1')?.status, 'pass', 'the rest of the env check still runs');
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  }
});

const runRepoChecksWith = (waived: ReadonlySet<string>): { gitCalls: string[]; sink: ReturnType<typeof collectChecks> } => {
  const sink = collectChecks();
  const gitCalls: string[] = [];
  const fakeGit = (args: string[]): { ok: boolean; stdout: string; stderr: string } => {
    gitCalls.push(args.join(' '));
    if (args[0] === 'rev-list') return { ok: true, stdout: '0\t0', stderr: '' };
    return { ok: true, stdout: '', stderr: '' };
  };
  runRepoChecks(
    'WORK-2026121007',
    'claude/work-2026121007-no-such-branch-for-test',
    sink.addCheck,
    false,
    null,
    waived,
    fakeGit as Parameters<typeof runRepoChecks>[6],
  );
  return { gitCalls, sink };
};

test('WORK-2026121007: a waived PG3 never runs git fetch origin main or the compare', () => {
  const waived = runRepoChecksWith(new Set(['PG3']));
  assert.equal(waived.gitCalls.includes('fetch origin main'), false, 'no fetch of origin/main when PG3 is waived');
  assert.equal(
    waived.gitCalls.some((call) => call.includes('main...origin/main')),
    false,
    'no main/origin comparison when PG3 is waived',
  );
  assert.equal(waived.sink.byId('PG3'), undefined);
  assert.equal(waived.sink.byId('PG2')?.status, 'pass', 'the other repo checks still run');

  const control = runRepoChecksWith(new Set());
  assert.ok(control.gitCalls.includes('fetch origin main'), 'control: the fetch runs without a waiver');
  assert.equal(control.sink.byId('PG3')?.status, 'pass');
});

test('WORK-2026121007: a waived PL4 is not evaluated on the tracker path', async () => {
  const run = async (waived: ReadonlySet<string>): Promise<ReturnType<typeof collectChecks>> => {
    const sink = collectChecks();
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: {
            issue: {
              id: 'id-1',
              identifier: 'UTV2-999972',
              title: 'test issue',
              description: '',
              state: { name: 'Ready' },
              labels: { nodes: [{ name: 't2' }] },
            },
          },
        }),
        { status: 200 },
      )) as typeof fetch;
    try {
      await runLinearChecks(
        'UTV2-999972',
        'T2',
        { LINEAR_API_TOKEN: 'lin_api_present' } as never,
        ['README.md'],
        false,
        sink.addCheck,
        false,
        '',
        readCommittedWorkOrder,
        waived,
      );
    } finally {
      globalThis.fetch = previousFetch;
    }
    return sink;
  };

  const control = await run(new Set());
  assert.equal(control.byId('PL1')?.status, 'pass', 'the mocked tracker issue resolves');
  assert.equal(control.byId('PL4')?.status, 'fail', 'control: an empty description fails PL4 without a waiver');

  const waived = await run(new Set(['PL4']));
  assert.equal(waived.byId('PL4'), undefined, 'a waived PL4 emits no evaluated result');
  assert.equal(waived.byId('PL3')?.status, 'pass', 'the other tracker checks still run');
});

test('WORK-2026121007: a waived PR7 is not evaluated', () => {
  const control = collectChecks();
  runRequiredDocChecks('T3', ['phase 2'], [], control.addCheck);
  assert.ok(control.byId('PR7'), 'control: PR7 is evaluated without a waiver');

  const waived = collectChecks();
  runRequiredDocChecks('T3', ['phase 2'], [], waived.addCheck, new Set(['PR7']));
  assert.equal(waived.byId('PR7'), undefined, 'a waived PR7 emits no evaluated result');
  assert.ok(waived.byId('PR1'), 'the other doc checks still run');
});

test('WORK-2026121007: the check recorder never lets a waiver absorb infra_error or blocked_by_containment', () => {
  const checks: CheckResult[] = [];
  const record = createCheckRecorder(checks, () => new Set(['PG3', 'PE3']));
  record('PG3', 'fail', 'absorbed');
  record('PG3', 'pass', 'absorbed');
  record('PG3', 'skip', 'absorbed');
  record('PG3', 'infra_error', 'git unavailable');
  record('PE3', 'blocked_by_containment', 'withheld');
  record('PG2', 'fail', 'not waived');
  assert.deepEqual(
    checks.map((check) => [check.id, check.status]),
    [
      ['PG3', 'infra_error'],
      ['PE3', 'blocked_by_containment'],
      ['PG2', 'fail'],
    ],
  );
  assert.equal(resolveVerdict(checks), 'INFRA', 'an infra_error on a waived check still fails closed');
});

test('WORK-2026121007: a waived PB2 still surfaces infra_error and blocked_by_containment from the baseline', async () => {
  const sink = collectChecks();
  // --fast with no cache emits PB2 `fail`, which the waiver absorbs. To drive an
  // infra_error through the baseline wrapper, the emitter is observed directly.
  const emitted: Array<[string, string]> = [];
  const passThrough = (id: string, status: CheckResult['status'], detail: string): void => {
    emitted.push([id, status]);
    sink.addCheck(id, status, detail);
  };
  await runBaselineChecks(
    'WORK-2026121007',
    'claude/work-2026121007-test',
    'T3',
    true,
    false,
    'a'.repeat(40),
    null,
    [],
    passThrough,
    new Set(['PB2']),
  );
  assert.deepEqual(emitted, [['PB1', 'fail']], 'a waived PB2 `fail` is absorbed');
  for (const status of ['infra_error', 'blocked_by_containment'] as const) {
    assert.equal(waiverAbsorbs('PB2', status, new Set(['PB2'])), false, `${status} is never absorbed`);
  }
  assert.equal(waiverAbsorbs('PB2', 'fail', new Set(['PB2'])), true);
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  assert.match(
    source,
    /if \(id === 'PB2' && waiverAbsorbs\(id, status, waivedChecks\)\) \{/,
    'the baseline wrapper must defer to waiverAbsorbs, not drop every PB2 emission',
  );
});

// ── WORK-2026121006: bounded baseline execution and the INFRA verdict ───────

type BaselineEvent = string;

function fakeSlot(events: BaselineEvent[]) {
  return {
    slot: 0,
    max_concurrent: 1,
    waited_ms: 0,
    reaped: [],
    heartbeat: () => {
      events.push('heartbeat');
      return null;
    },
    release: () => {
      events.push('release');
    },
  };
}

function boundedResult(overrides: Partial<BoundedRunResult>): BoundedRunResult {
  return { ok: false, timedOut: false, stdout: '', detail: '', exitCode: null, ...overrides };
}

async function runInjectedBaseline(
  outcomes: Record<'type-check' | 'test', BoundedRunResult>,
  waivedChecks: ReadonlySet<string> = new Set(),
): Promise<{ checks: CheckResult[]; events: BaselineEvent[]; timeouts: number[] }> {
  const checks: CheckResult[] = [];
  const events: BaselineEvent[] = [];
  const timeouts: number[] = [];
  await runBaselineChecks(
    'WORK-2026121006',
    'claude/work-2026121006-test',
    'T3',
    false,
    false,
    'deadbeef',
    null,
    [],
    (id, status, detail) => checks.push({ id, status, detail }),
    waivedChecks,
    {
      acquireSlot: () => {
        events.push('acquire');
        return fakeSlot(events);
      },
      runBounded: async (_command, args, timeoutMs) => {
        const name = args[0] as 'type-check' | 'test';
        timeouts.push(timeoutMs);
        events.push(`run:${name}`);
        const outcome = outcomes[name];
        // The real runner has already killed the tree when it resolves a timeout.
        if (outcome.timedOut) events.push(`tree-killed:${name}`);
        return outcome;
      },
      pb1TimeoutMs: 111,
      pb2TimeoutMs: 222,
    },
  );
  return { checks, events, timeouts };
}

test('WORK-2026121006: a PB2 timeout records infra_error, releases the slot after the tree kill, and resolves INFRA', async () => {
  const { checks, events, timeouts } = await runInjectedBaseline({
    'type-check': boundedResult({ ok: true, exitCode: 0 }),
    test: boundedResult({ timedOut: true, detail: 'pnpm test timed out after 2700s; process tree killed' }),
  });
  assert.deepEqual(timeouts, [111, 222], 'each baseline command receives its own bound');
  assert.deepEqual(events, ['acquire', 'run:type-check', 'heartbeat', 'run:test', 'tree-killed:test', 'release']);
  const pb2 = checks.find((check) => check.id === 'PB2')!;
  assert.equal(pb2.status, 'infra_error');
  assert.match(pb2.detail, /^INFRA: .*timed out/);
  assert.equal(checks.find((check) => check.id === 'PB1')!.status, 'pass');
  assert.equal(resolveVerdict(checks), 'INFRA');
});

test('WORK-2026121006: a PB1 timeout does not run pnpm test, still releases the slot, and resolves INFRA', async () => {
  const { checks, events } = await runInjectedBaseline({
    'type-check': boundedResult({ timedOut: true, detail: 'pnpm type-check timed out after 900s; process tree killed' }),
    test: boundedResult({ ok: true, exitCode: 0 }),
  });
  assert.deepEqual(events, ['acquire', 'run:type-check', 'tree-killed:type-check', 'release']);
  assert.deepEqual(
    checks.map((check) => [check.id, check.status]),
    [
      ['PB1', 'infra_error'],
      ['PB2', 'infra_error'],
    ],
  );
  assert.equal(resolveVerdict(checks), 'INFRA');
});

test('WORK-2026121006: the slot is released even when the bounded runner throws', async () => {
  const events: BaselineEvent[] = [];
  await assert.rejects(
    runBaselineChecks('WORK-2026121006', 'b', 'T3', false, false, 'sha', null, [], () => {}, new Set(), {
      acquireSlot: () => fakeSlot(events),
      runBounded: async () => {
        throw new Error('spawn exploded');
      },
    }),
    /spawn exploded/,
  );
  assert.deepEqual(events, ['release']);
});

test('WORK-2026121006: an ordinary PB2 failure stays fail, not infra (red base is distinct from no evidence)', async () => {
  const { checks } = await runInjectedBaseline({
    'type-check': boundedResult({ ok: true, exitCode: 0 }),
    test: boundedResult({ exitCode: 1, detail: 'pnpm test failed: 1 failing' }),
  });
  assert.equal(checks.find((check) => check.id === 'PB2')!.status, 'fail');
  assert.equal(resolveVerdict(checks), 'FAIL');
});

test('WORK-2026121006: a PB2 timeout is infra_error that a PB2 waiver never absorbs, so the verdict is INFRA', () => {
  // PB2 is waivable at T3, but waiverAbsorbs never absorbs infra_error: a
  // timeout produced no evidence and still fails closed.
  const resolution = resolveWaivers('T3', ['PB2'], 'base is red on main', '2026-12-10T00:00:00.000Z');
  assert.deepEqual([...resolution.waived], ['PB2']);
  assert.equal(waiverAbsorbs('PB2', 'infra_error', resolution.waived), false);
  const checks: CheckResult[] = [...resolution.checks];
  const record = createCheckRecorder(checks, () => resolution.waived);
  record('PB1', 'pass', 'pnpm type-check passed');
  record('PB2', 'infra_error', 'INFRA: pnpm test timed out after 2700s; process tree killed');
  assert.deepEqual(
    checks.map((check) => [check.id, check.status]),
    [
      ['PB2', 'waived'],
      ['PB1', 'pass'],
      ['PB2', 'infra_error'],
    ],
  );
  assert.equal(resolveVerdict(checks), 'INFRA');
  assert.notEqual(resolveVerdict(checks), 'PASS');
});

test('WORK-2026121006 control: the same waiver does absorb an ordinary PB2 fail', () => {
  const resolution = resolveWaivers('T3', ['PB2'], 'base is red on main', '2026-12-10T00:00:00.000Z');
  const checks: CheckResult[] = [...resolution.checks];
  const record = createCheckRecorder(checks, () => resolution.waived);
  record('PB1', 'pass', 'pnpm type-check passed');
  record('PB2', 'fail', 'pnpm test failed');
  assert.deepEqual(
    checks.map((check) => [check.id, check.status]),
    [
      ['PB2', 'waived'],
      ['PB1', 'pass'],
    ],
  );
  assert.equal(resolveVerdict(checks), 'PASS');
});

test('WORK-2026121006: a waived PB2 is not executed by the bounded runner; PB1 is still bounded and the slot released', async () => {
  const { checks, events, timeouts } = await runInjectedBaseline(
    {
      'type-check': boundedResult({ ok: true, exitCode: 0 }),
      test: boundedResult({ timedOut: true, detail: 'must never run' }),
    },
    new Set(['PB2']),
  );
  assert.deepEqual(events, ['acquire', 'run:type-check', 'release'], 'pnpm test is never handed to runBounded');
  assert.deepEqual(timeouts, [111], 'only the PB1 bound is used');
  assert.deepEqual(
    checks.map((check) => [check.id, check.status]),
    [['PB1', 'pass']],
    'a waived PB2 emits no executed result',
  );
});

test('WORK-2026121006: a PB1 timeout with a waived PB2 still resolves INFRA and never runs pnpm test', async () => {
  const resolution = resolveWaivers('T3', ['PB2'], 'base is red on main', '2026-12-10T00:00:00.000Z');
  const { checks, events } = await runInjectedBaseline(
    {
      'type-check': boundedResult({ timedOut: true, detail: 'pnpm type-check timed out after 900s; process tree killed' }),
      test: boundedResult({ ok: true, exitCode: 0 }),
    },
    resolution.waived,
  );
  assert.deepEqual(events, ['acquire', 'run:type-check', 'tree-killed:type-check', 'release']);
  assert.deepEqual(
    checks.map((check) => [check.id, check.status]),
    [['PB1', 'infra_error']],
  );
  assert.equal(resolveVerdict([...resolution.checks, ...checks]), 'INFRA');
});

test('WORK-2026121006: baseline timeout flags may only lower the policy default', () => {
  assert.deepEqual(parseBaselineTimeoutMinutes('pb2-timeout-minutes', undefined, DEFAULT_PB2_TIMEOUT_MINUTES), {
    ok: true,
    minutes: 45,
  });
  assert.deepEqual(parseBaselineTimeoutMinutes('pb2-timeout-minutes', '10', DEFAULT_PB2_TIMEOUT_MINUTES), {
    ok: true,
    minutes: 10,
  });
  assert.deepEqual(parseBaselineTimeoutMinutes('pb1-timeout-minutes', '15', DEFAULT_PB1_TIMEOUT_MINUTES), {
    ok: true,
    minutes: 15,
  });
  for (const raw of ['16', '46', '0', '-1', 'abc', '', 'Infinity']) {
    const parsed = parseBaselineTimeoutMinutes('pb1-timeout-minutes', raw, DEFAULT_PB1_TIMEOUT_MINUTES);
    assert.equal(parsed.ok, false, `${JSON.stringify(raw)} must be refused for PB1`);
  }
  assert.equal(parseBaselineTimeoutMinutes('pb2-timeout-minutes', '46', DEFAULT_PB2_TIMEOUT_MINUTES).ok, false);
  assert.equal(DEFAULT_PB1_TIMEOUT_MINUTES, 15);
  assert.equal(DEFAULT_PB2_TIMEOUT_MINUTES, 45);
});

test('WORK-2026121006: the token is stamped at verdict time, not with the run-start timestamp', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'preflight.ts'), 'utf8');
  const call = source.match(/createToken\(\s*issueId,\s*tier,\s*branch,\s*headSha,\s*(\w+),/);
  assert.ok(call, 'main() must call createToken');
  assert.equal(call[1], 'verdictIssuedAt', 'generated_at must come from the verdict time');
  const verdictStamp = source.indexOf('const verdictIssuedAt = new Date().toISOString();');
  assert.ok(verdictStamp > source.indexOf('verdict: resolveVerdict(checks)'), 'stamped after the verdict resolves');

  const issued = '2026-12-10T12:00:00.000Z';
  const token = createToken('WORK-2026121006', 'T3', 'b', 'sha', issued, [], false, []);
  assert.equal(token.generated_at, issued);
  assert.equal(token.expires_at, '2026-12-10T12:30:00.000Z');
});

const HEARTBEAT_ADVANCE_DEADLINE_MS = 10_000;

test('WORK-2026121006: on a PB2 timeout the REAL verify slot is released and its live heartbeat stops writing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-slot-'));
  let handle: ReturnType<typeof acquireVerifySlot> | null = null;
  let heartbeatAdvanced = false;
  let slotPresentDuringRun = false;
  const checks: CheckResult[] = [];
  try {
    await runBaselineChecks(
      'WORK-2026121006',
      'claude/work-2026121006-test',
      'T3',
      false,
      false,
      'deadbeef',
      null,
      [],
      (id, status, detail) => checks.push({ id, status, detail }),
      new Set(),
      {
        acquireSlot: (options) => {
          handle = acquireVerifySlot({
            ...options,
            dir,
            maxConcurrent: 1,
            heartbeatIntervalMs: 50,
            installSignalHandlers: false,
          });
          return handle;
        },
        runBounded: async (_command, args) => {
          if (args[0] === 'type-check') {
            return boundedResult({ ok: true, exitCode: 0 });
          }
          const ownerPath = handle!.owner_path;
          const readHeartbeatAt = () =>
            Date.parse((JSON.parse(fs.readFileSync(ownerPath, 'utf8')) as { heartbeat_at: string }).heartbeat_at);
          const before = readHeartbeatAt();
          // WORK-2026121701: the first write comes from a real worker thread, whose
          // start-up takes from under 100 ms to over a second when `pnpm test` runs
          // test files in parallel. Wait until the heartbeat advances rather than for
          // a fixed 400 ms; the deadline only bounds the failure case, in which the
          // heartbeat never runs and the assertion below fails as before.
          const deadline = Date.now() + HEARTBEAT_ADVANCE_DEADLINE_MS;
          while (!heartbeatAdvanced && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            heartbeatAdvanced = readHeartbeatAt() > before;
          }
          slotPresentDuringRun = fs.existsSync(handle!.slot_path);
          return boundedResult({ timedOut: true, detail: 'pnpm test timed out after 2700s; process tree killed' });
        },
      },
    );
    assert.equal(slotPresentDuringRun, true, 'the slot was held while the bounded test ran');
    assert.equal(heartbeatAdvanced, true, 'the worker-thread heartbeat was live during the run');
    assert.equal(checks.find((check) => check.id === 'PB2')!.status, 'infra_error');
    assert.equal(fs.existsSync(handle!.slot_path), false, 'the slot is released after the timeout');
    // release() stops the heartbeat worker before removing the slot; several
    // heartbeat intervals later nothing has been written back.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(fs.existsSync(handle!.slot_path), false, 'no heartbeat recreated the slot');
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.startsWith('slot-')),
      [],
      'no slot directory remains',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const completeBaseline = { ...PB1_ONLY_CACHE, tests_passed_at: '2026-12-10T00:00:01.000Z' };
const hygieneOrder = VALID_WORK_ORDER.replace(/^Tier:.*$/mu, 'Tier: T2\nLane type: hygiene');

async function tryRepoBaseline(
  order: string | null = hygieneOrder, files = ['README.md'], laneFlags: string[] = [],
  waived = new Set<string>(), cache: PreflightBaselineCache | null = completeBaseline,
) {
  const sink = collectChecks();
  let reads = 0;
  const issue = 'WORK-2026099901';
  const state = await runLinearChecks(issue, 'T2', null, files, true, sink.addCheck, false, '',
    () => { reads += 1; return order; }, waived);
  assert.equal(reads, 1);
  return runBaselineWith(waived, cache, true, {
    issue, sink, tier: 'T2', repoLaneType: state.repoLaneType, laneFlags,
  });
}

test('WORK-2026121995: reuse a full baseline only for a safe committed T2 order', async () => {
  for (const type of ['governance', 'hygiene', 'verification', 'delivery-ui']) {
    const run = await tryRepoBaseline(hygieneOrder.replace('hygiene', type), ['README.md'], [type]);
    assert.equal(run.result.cacheHit, true);
    assert.equal(resolveVerdict(run.sink.checks), 'PASS');
    assert.equal(run.slotsAcquired, 0);
    assert.deepEqual(run.commands, []);
  }
  assert.equal((await tryRepoBaseline()).result.cacheHit, true);
  const full = ['pnpm type-check', 'pnpm test'];
  for (const order of [
    null, VALID_WORK_ORDER, hygieneOrder.replace('Lane type: hygiene', ''),
    hygieneOrder.replace('hygiene', 'unknown'), hygieneOrder.replace('hygiene', 'runtime'),
    hygieneOrder.replace('hygiene', 'hygiene\nLane type: hygiene'),
    hygieneOrder.replace('WORK-2026099901', 'WORK-2026099902'),
    hygieneOrder.replace('Tier: T2', 'Tier: T1'), hygieneOrder.replace('- the thing is done', ''),
  ]) {
    assert.deepEqual((await tryRepoBaseline(order, ['README.md'], ['hygiene'])).commands, full);
  }
  for (const flags of [[''], ['governance'], ['hygiene', 'hygiene']]) {
    assert.deepEqual((await tryRepoBaseline(hygieneOrder, ['README.md'], flags)).commands, full);
  }
  for (const files of [[], ['supabase/migrations/20261001000000_test.sql']]) {
    assert.deepEqual((await tryRepoBaseline(hygieneOrder, files)).commands, full);
  }
  for (const id of ['PL1', 'PL2', 'PL4']) {
    assert.deepEqual((await tryRepoBaseline(hygieneOrder, ['README.md'], [], new Set([id]))).commands, full);
  }
  for (const cache of [null, PB1_ONLY_CACHE, { ...completeBaseline, type_check_passed_at: '' },
    { ...completeBaseline, head_sha: 'b'.repeat(40) }]) {
    const run = await tryRepoBaseline(hygieneOrder, ['README.md'], [], new Set(), cache);
    assert.equal(run.result.cacheHit, false);
    for (const id of ['PB1', 'PB2']) assert.equal(run.sink.byId(id)?.status, 'fail');
  }
});

test('WORK-2026121995: only repo T2 stops on missing environment, before a slot or cache lookup', async () => {
  const issue = 'WORK-2026099901';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-env-'));
  const token = path.join(dir, 'token.json');
  try {
    for (const id of ['PE1', 'PE3', 'PE4', 'PX1']) {
      const sink = collectChecks();
      sink.addCheck(id, id === 'PE1' ? 'infra_error' : 'fail', 'blocked');
      sink.addCheck('PG2', 'pass', 'clean tree');
      const state = await runLinearChecks(issue, 'T2', null, ['README.md'], true, sink.addCheck,
        false, '', () => hygieneOrder);
      const run = await runBaselineWith(new Set(), completeBaseline, id !== 'PX1',
        { issue, tier: 'T2', sink, repoLaneType: state.repoLaneType });
      assert.equal(run.result.cacheHit, false);
      assert.equal(sink.byId('PG2')?.status, 'pass');
      assert.equal(sink.byId('PL4')?.status, 'pass');
      if (id === 'PX1') {
        assert.deepEqual(run.commands, ['pnpm type-check', 'pnpm test']);
      } else {
        assert.deepEqual(run.commands, []);
        assert.equal(run.slotsAcquired, 0);
        assert.equal(run.result.updatedCache, null);
        for (const pb of ['PB1', 'PB2']) {
          assert.equal(sink.byId(pb)?.status, 'skip');
          assert.ok(sink.byId(pb)?.detail.includes(id));
        }
      }
      const verdict = resolveVerdict(sink.checks);
      assert.equal(verdict, id === 'PE1' ? 'INFRA' : 'FAIL');
      fs.writeFileSync(token, 'old');
      for (const dry of [true, false]) {
        const code = finishPreflight({ issue_id: issue, tier: 'T2', verdict, checks: sink.checks },
          token, dry, false, () => assert.fail('no token or cache writes on failure'));
        assert.equal(code, id === 'PE1' ? 3 : 1);
        assert.equal(fs.existsSync(token), dry);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WORK-2026121995: T1, T3 and tracker-backed rules remain independent of repo T2', async () => {
  for (const [issue, tier, labels, hit] of [
    ['WORK-2026099901', 'T1', ['hygiene'], false],
    ['WORK-2026099901', 'T3', [], true],
    ['UTV2-1851', 'T2', ['area:tooling'], true],
    ['UTV2-1851', 'T2', [], false],
  ] as const) {
    const sink = collectChecks();
    sink.addCheck('PE1', 'infra_error', 'missing file');
    const options = { issue, tier, sink, labels: [...labels] };
    const full = await runBaselineWith(new Set(), completeBaseline, false, options);
    assert.deepEqual(full.commands, ['pnpm type-check', 'pnpm test']);
    const fast = await runBaselineWith(new Set(), completeBaseline, true, options);
    assert.equal(fast.result.cacheHit, hit);
    assert.deepEqual(fast.commands, hit ? [] : full.commands);
    assert.equal(resolveVerdict(sink.checks), 'INFRA');
  }
});

test('WORK-2026121995: prose naming a field is not a second declaration', async () => {
  const example = hygieneOrder + '\n- Read the Lane type: field from the committed order.\n';
  assert.equal((await tryRepoBaseline(example)).result.cacheHit, true);
  const duplicate = example + '  Lane type: runtime\n';
  assert.equal((await tryRepoBaseline(duplicate)).result.cacheHit, false);
});

// WORK-2026122207: cloud preflight lost PRA14/PRA15/PRA17 because `gh repo view`
// is GraphQL, which cloud sessions refuse. The repository now comes from origin.
test('WORK-2026122207: repositoryFromRemoteUrl accepts only github.com owner/name remotes', () => {
  for (const url of [
    'https://github.com/griff843/Unit-Talk-v2',
    'https://github.com/griff843/Unit-Talk-v2.git',
    'https://github.com/griff843/Unit-Talk-v2/',
    'git@github.com:griff843/Unit-Talk-v2.git',
    'ssh://git@github.com/griff843/Unit-Talk-v2.git',
    '  https://github.com/griff843/Unit-Talk-v2.git\n',
  ]) {
    assert.equal(repositoryFromRemoteUrl(url), 'griff843/Unit-Talk-v2', url);
  }
  for (const url of [
    '',
    'https://gitlab.com/griff843/Unit-Talk-v2.git',
    'https://github.com.evil.example/griff843/Unit-Talk-v2',
    'https://github.com/griff843',
    'https://github.com/griff843/Unit-Talk-v2/pulls',
    'http://127.0.0.1:8080/git/griff843/Unit-Talk-v2',
    '/srv/mirror/Unit-Talk-v2.git',
  ]) {
    assert.equal(repositoryFromRemoteUrl(url), null, url);
  }
});

test('WORK-2026122207: a cloud checkout whose gh refuses GraphQL still resolves the repository', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-repo-'));
  try {
    const run = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) =>
      spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env: env ?? process.env });
    assert.equal(run('git', ['init', '-q', '-b', 'main']).status, 0);
    assert.equal(run('git', ['remote', 'add', 'origin', 'https://github.com/griff843/Unit-Talk-v2.git']).status, 0);
    // A gh that refuses GraphQL exactly as the cloud proxy does.
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'gh'),
      '#!/bin/sh\necho "$*" >> "$(dirname "$0")/calls"\necho "HTTP 403: GitHub GraphQL is not available" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` };
    const readOrigin = () => {
      const result = run('git', ['remote', 'get-url', 'origin']);
      return result.status === 0 ? result.stdout : null;
    };
    const viewRepository = () => {
      const result = run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], env);
      return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
    };
    if (process.platform !== 'win32') {
      // Before: the GraphQL-only lookup resolves nothing, so PRA14/15/17 fail.
      assert.equal(viewRepository(), null);
    }
    // After: origin answers first. The real canonical lookup runs against the same fake
    // gh, which answers REST and refuses GraphQL; every call is recorded.
    fs.writeFileSync(
      path.join(bin, 'gh'),
      '#!/bin/sh\necho "$*" >> "$(dirname "$0")/calls"\n' +
        'if [ "$1" = "api" ] && [ "$2" = "repos/griff843/Unit-Talk-v2" ]; then echo griff843/Unit-Talk-v2; exit 0; fi\n' +
        'echo "HTTP 403: GitHub GraphQL is not available" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    fs.rmSync(path.join(bin, 'calls'), { force: true });
    if (process.platform !== 'win32') {
      const savedPath = process.env.PATH;
      process.env.PATH = env.PATH;
      try {
        assert.equal(readCurrentRepository(readOrigin, viewRepository), 'griff843/Unit-Talk-v2');
      } finally {
        process.env.PATH = savedPath;
      }
      const calls = fs.readFileSync(path.join(bin, 'calls'), 'utf8').trim().split('\n');
      assert.deepEqual(calls, ['api repos/griff843/Unit-Talk-v2 --jq .full_name'], 'one REST call, no GraphQL');
      assert.ok(calls.every((call) => !/^repo view|graphql/u.test(call)));
    }
    // A REST error leaves the origin's spelling.
    assert.equal(readCurrentRepository(readOrigin, viewRepository, () => null), 'griff843/Unit-Talk-v2');
    // A non-GitHub origin still falls back to gh, and fails closed when gh refuses.
    assert.equal(run('git', ['remote', 'set-url', 'origin', 'https://example.com/mirror.git']).status, 0);
    let fallbackCalls = 0;
    assert.equal(
      readCurrentRepository(
        readOrigin,
        () => {
          fallbackCalls += 1;
          return null;
        },
        () => {
          throw new Error('a non-GitHub origin is never canonicalized');
        },
      ),
      null,
    );
    assert.equal(fallbackCalls, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WORK-2026122207: the origin repository is canonicalized for PRA15, and fails closed when it cannot be', () => {
  const origin = () => 'https://github.com/griff843/unit-talk-v2.git';
  const noGraphQl = () => {
    throw new Error('gh repo view is not called for a github.com origin');
  };
  // GitHub's canonical full_name replaces the origin's spelling, so PRA15's exact
  // comparison with the REST PR's repo.full_name still matches.
  const asked: string[] = [];
  assert.equal(
    readCurrentRepository(origin, noGraphQl, (repository) => {
      asked.push(repository);
      return 'griff843/Unit-Talk-v2';
    }),
    'griff843/Unit-Talk-v2',
  );
  assert.deepEqual(asked, ['griff843/unit-talk-v2']);
  // No canonical answer: the origin's spelling stays, and PRA15 refuses a case mismatch.
  assert.equal(readCurrentRepository(origin, noGraphQl, () => null), 'griff843/unit-talk-v2');
  // A different repository (rename redirect, wrong answer) is never adopted.
  assert.equal(readCurrentRepository(origin, noGraphQl, () => 'someone-else/Unit-Talk-v2'), 'griff843/unit-talk-v2');
  assert.equal(readCurrentRepository(origin, noGraphQl, () => 'griff843/Unit-Talk-v3'), 'griff843/unit-talk-v2');
});
