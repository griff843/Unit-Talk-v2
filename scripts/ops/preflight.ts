import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnvironment } from '@unit-talk/config';
import { requireDelegationActive } from './delegation-state.js';
import { readAllLeases } from './lease-registry.js';
import { classifyMechanicalMinimum, maxTier } from './tier-classifier.js';
import { readMergeLock } from './merge-mutex.js';
import {
  type CheckResult,
  type LaneTier,
  type PreflightBaselineCache,
  type PreflightResult,
  type PreflightToken,
  type PreflightWaiver,
  type CanonicalLaneType,
  type LaneExecutor,
  EVIDENCE_BUNDLE_SCHEMA_PATH,
  LANE_MANIFEST_SCHEMA_PATH,
  PREFLIGHT_BASELINE_CACHE_PATH,
  ROOT,
  TRUTH_CHECK_RESULT_SCHEMA_PATH,
  T1_LIVE_DB_PRECONDITION_DEFERRED,
  branchExists,
  currentHeadSha,
  getFlag,
  getFlags,
  git,
  normalizeRepoRelativePath,
  parseArgs,
  preflightResultPathForBranch,
  preflightTokenPathForBranch,
  readAllManifests,
  readPreflightBaselineCache,
  relativeToRoot,
  removeFileIfExists,
  requireIssueId,
  validateBranchName,
  validatePreflightSchemaDependencies,
  validateTier,
  worktreeExists,
  worktreePathForBranch,
  writeJsonFile,
  writePreflightBaselineCache,
} from './shared.js';
import {
  DEFAULT_HARD_DEADLINE_MS,
  DEFAULT_VERIFY_SEMAPHORE_DIR,
  acquireVerifySlot,
  type AcquireVerifySlotOptions,
  type VerifySlotHandle,
} from './verify-semaphore.js';
import { runBoundedCommand, type BoundedRunResult } from './process-tree.js';
import { assertSingleIssueArgs } from './cli-args-guard.js';

type PreflightVerdict = PreflightResult['verdict'];
type LinearIssueRecord = {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  state?: { name: string } | null;
  labels?: { nodes: Array<{ name: string }> } | null;
};

const CONTINUATION_ELIGIBLE_STATES = new Set([
  'In Claude',
  'In Codex',
  'In Claude Review',
  'In Codex Review',
  'In Progress',
]);

const TERMINAL_LINEAR_STATES = new Set([
  'Done',
  'Canceled',
  'Cancelled',
  'Failed',
  'Duplicate',
]);

export interface ExistingBranchReadmissionContext {
  mode: 'existing-branch-readmission';
  branch_head_sha: string;
  origin_main_sha: string;
  open_pr_number: number;
  open_pr_url: string;
  open_pr_base_ref: string;
  ahead_count: number;
  behind_count: number;
  requested_lane_type: CanonicalLaneType;
  executor: LaneExecutor;
  file_scope: string[];
  previous_lane_type: string | null;
  no_worktree: true;
  no_active_lease: true;
  no_active_merge_mutex: true;
}

type ExistingBranchReadmissionToken = PreflightToken & ExistingBranchReadmissionContext;

interface ExistingBranchMetadata {
  issue_id?: string;
  branch?: string;
  lane_type?: string;
}

interface OpenPullRequest {
  number: number;
  html_url: string;
  title: string;
  body: string;
  state: string;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } | null };
}

const CANONICAL_READMISSION_LANE_TYPES = new Set<CanonicalLaneType>([
  'runtime',
  'modeling',
  'verification',
  'hygiene',
  'migration',
  'governance',
  'delivery-ui',
  'data-canonical',
]);

const READMISSION_EXECUTORS = new Set<LaneExecutor>(['claude', 'codex-cli', 'codex-cloud']);

export function branchContainsExactIssue(branch: string, issueId: string): boolean {
  const escaped = issueId.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[/_-])${escaped}(?:$|[/_-])`).test(branch.toLowerCase());
}

export function isContinuationEligibleLinearState(state: string): boolean {
  return CONTINUATION_ELIGIBLE_STATES.has(state);
}

export function isTerminalLinearState(state: string): boolean {
  return TERMINAL_LINEAR_STATES.has(state);
}

export function parseAheadBehind(value: string): { behind: number; ahead: number } | null {
  const [behindRaw, aheadRaw, ...rest] = value.trim().split(/\s+/);
  const behind = Number.parseInt(behindRaw ?? '', 10);
  const ahead = Number.parseInt(aheadRaw ?? '', 10);
  if (rest.length > 0 || !Number.isInteger(behind) || !Number.isInteger(ahead) || behind < 0 || ahead < 0) {
    return null;
  }
  return { behind, ahead };
}

// PE3 (GITHUB_TOKEN) is waivable across all tiers: the token is only needed at
// PR-creation time (ops:lane-link-pr), not during the coding/doc work itself.
// Teams using SSH-based gh auth or PAT-less local environments can waive PE3.
export const WAIVABLE_CHECKS: Record<LaneTier, Set<string>> = {
  T1: new Set(['PE3']),
  T2: new Set(['PE3', 'PL4']),
  T3: new Set(['PE3', 'PB2', 'PG3', 'PL4', 'PR7']),
};

// WORK-2026121007: what a waiver must be accompanied by, per tier and per
// waivable check. This is a policy HOOK, not a policy change: today every entry
// is 'bare_waiver', i.e. `--skip <ID> --waiver-reason "<text>"` alone is
// accepted exactly where WAIVABLE_CHECKS accepts it now, and nowhere else.
// A later slice may introduce a rule that requires substitute evidence (for
// example CI evidence for PB2 at T3); until that slice also wires the evidence
// in, any rule other than 'bare_waiver' is refused by resolveWaivers (fail
// closed). The key set of each tier must equal WAIVABLE_CHECKS[tier] -- this
// map can never make a check waivable on its own, and a test pins the equality.
export type SubstituteEvidenceRule = 'bare_waiver';
export const SUBSTITUTE_EVIDENCE: Record<LaneTier, Readonly<Record<string, SubstituteEvidenceRule>>> = {
  T1: { PE3: 'bare_waiver' },
  T2: { PE3: 'bare_waiver', PL4: 'bare_waiver' },
  T3: {
    PE3: 'bare_waiver',
    PB2: 'bare_waiver',
    PG3: 'bare_waiver',
    PL4: 'bare_waiver',
    PR7: 'bare_waiver',
  },
};

// UTV2-1516: throttle concurrent `pnpm type-check && pnpm test` runs during
// full verify so WSL2 hosts with limited RAM don't get pushed into swap by
// several lanes running a full baseline at once.
// `pnpm test` emits far more than spawnSync's 1 MiB default maxBuffer, which
// aborts the child with ENOBUFS and reports PB2 as a baseline FAILURE even
// though the suite itself was green. That turns a passing tree into a preflight
// INFRA/FAIL verdict and blocks lane start for a reason that has nothing to do
// with the code under test (UTV2-1594). Declared here, above the module-level
// `main()` invocation, because `runCommand` is reached synchronously from that
// call and a const declared further down the file is still in its temporal
// dead zone at that point.
const RUN_COMMAND_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

// WORK-2026121006: policy ceilings for the bounded baseline commands. A hung
// run used to hold its verify slot forever. The --pb1-timeout-minutes /
// --pb2-timeout-minutes flags may lower these, never raise them; raising them
// is a policy change to these constants. A timeout records `infra_error`
// (verdict INFRA), never `pass`, and waiverAbsorbs never absorbs it.
export const DEFAULT_PB1_TIMEOUT_MINUTES = 15;
export const DEFAULT_PB2_TIMEOUT_MINUTES = 45;

// Read by runRepoOwnedWorkChecks, which `main()` reaches synchronously -- there is
// no `await` before runLinearChecks. Declared here, above the module-level
// `main()` invocation, for the reason given for RUN_COMMAND_MAX_BUFFER_BYTES:
// declared below it they were still in their temporal dead zone, and every
// WORK-### preflight crashed with a ReferenceError that no import-based unit
// test can observe. The structural test in preflight.test.ts pins the rule.
const WORK_ORDER_TIER_PATTERN = /^Tier:\s*(T[123])\b/mu;
const TERMINAL_MANIFEST_STATUSES = new Set(['done', 'superseded', 'cancelled', 'failed']);

// Slot ownership, liveness, reclaim and the operator view all live in
// scripts/ops/verify-semaphore.ts (UTV2-1594). Preflight is a consumer of that
// module, not a second implementation of it: the original inline version could
// only reclaim on a 6-hour wall clock, which let a dead owner block every other
// lane for hours while a genuinely slow verify was equally at risk of being
// cleared. Re-exported here so existing importers keep one import site.
export const FULL_VERIFY_THROTTLE_DIR = DEFAULT_VERIFY_SEMAPHORE_DIR;
export const FULL_VERIFY_THROTTLE_STALE_MS = DEFAULT_HARD_DEADLINE_MS;
export { configuredVerifyConcurrency as configuredFullVerifyConcurrency } from './verify-semaphore.js';

async function main(): Promise<number> {
  const { positionals, flags, bools } = parseArgs(process.argv.slice(2));
  const issueId = requireIssueId(positionals[0] ?? '');
  const tierFlag = getFlag(flags, 'tier');
  const branch = getFlag(flags, 'branch');
  const json = bools.has('json');

  if (!tierFlag || !branch) {
    const result = minimalFailureResult(issueId, branch ?? '', tierFlag ?? 'T3', 'FAIL', [
      {
        id: 'ARGS',
        status: 'fail',
        detail: !tierFlag ? 'Missing required --tier' : 'Missing required --branch',
      },
    ]);
    writeOutput(result, json);
    return 1;
  }

  try {
    assertSingleIssueArgs(positionals, flags);
  } catch (error) {
    const result = minimalFailureResult(issueId, branch, tierFlag, 'FAIL', [
      { id: 'ARGS', status: 'fail', detail: error instanceof Error ? error.message : String(error) },
    ]);
    writeOutput(result, json);
    return 1;
  }

  const tier = validateTier(tierFlag);
  validateBranchName(branch);
  const explain = bools.has('explain');
  const dryRun = bools.has('dry-run');
  const refresh = bools.has('refresh');
  const fast = bools.has('fast');
  const docsOnlyFastPath = bools.has('docs-only-fast-path') || flags.has('docs-only-fast-path');
  const readmitExistingBranch =
    bools.has('readmit-existing-branch') || flags.has('readmit-existing-branch');
  const waiverReason = getFlag(flags, 'waiver-reason');
  const requestedSkips = [...new Set(getFlags(flags, 'skip'))];
  const requireDocs = getFlags(flags, 'require-doc').map((docPath) =>
    normalizeRepoRelativePath(docPath),
  );
  const candidateFiles = getFlags(flags, 'files');
  const normalizedCandidateFiles = candidateFiles.map((filePath) => normalizeRepoRelativePath(filePath));
  const requestedLaneType = getFlag(flags, 'lane-type');
  const requestedExecutor = getFlag(flags, 'executor');
  const tokenPath = preflightTokenPathForBranch(branch);
  const resultPath = preflightResultPathForBranch(branch);
  const runAt = new Date().toISOString();
  const headSha = currentHeadSha();
  const checks: CheckResult[] = [];
  const waivers: PreflightWaiver[] = [];
  // WORK-2026121007: populated once the requested waivers are resolved, which
  // happens before any check runs. A waived check is recorded up front as
  // `waived` and is not executed; see resolveWaivers.
  let waivedChecks: ReadonlySet<string> = new Set();

  // UTV2-1546: delegation kill switch. This must run before every other check
  // below -- including validatePreflightSchemaDependencies(), which is cheap
  // but is still the first real work this function does -- and long before any
  // Linear call, baseline verify/test run, or token write. A suspended (or
  // missing/malformed) delegation state fails preflight closed here,
  // unconditionally, regardless of tier or any --skip/--waiver-reason
  // combination (delegation is not a WAIVABLE_CHECKS entry and never will be).
  // This is a governance brake against runaway automation, not a security
  // boundary -- see delegation-state.ts's doc comment.
  const delegationCheck = requireDelegationActive('preflight');
  if (!delegationCheck.ok) {
    const result = minimalFailureResult(issueId, branch, tier, 'FAIL', [
      { id: 'PK1', status: 'fail', detail: delegationCheck.message },
    ]);
    writeSidecar(resultPath, result);
    removeFileIfExists(tokenPath);
    writeOutput(result, json);
    return 1;
  }

  const addCheck = createCheckRecorder(checks, () => waivedChecks, explain);

  try {
    validatePreflightSchemaDependencies();
  } catch (error) {
    const result = minimalFailureResult(issueId, branch, tier, 'INFRA', [
      {
        id: 'PS0',
        status: 'infra_error',
        detail: error instanceof Error ? error.message : String(error),
      },
    ]);
    writeSidecar(resultPath, result);
    writeOutput(result, json);
    return 3;
  }

  if (readmitExistingBranch) {
    if (docsOnlyFastPath) {
      const result = minimalFailureResult(issueId, branch, tier, 'FAIL', [
        {
          id: 'PRA0',
          status: 'fail',
          detail: '--readmit-existing-branch cannot be combined with --docs-only-fast-path',
        },
      ]);
      writeSidecar(resultPath, result);
      removeFileIfExists(tokenPath);
      writeOutput(result, json);
      return 1;
    }
    const missingReadmissionArgs = [
      ...(!requestedLaneType ? ['--lane-type'] : []),
      ...(!requestedExecutor ? ['--executor'] : []),
      ...(normalizedCandidateFiles.length === 0 ? ['--files'] : []),
    ];
    if (missingReadmissionArgs.length > 0) {
      const result = minimalFailureResult(issueId, branch, tier, 'FAIL', [
        {
          id: 'PRA0',
          status: 'fail',
          detail:
            `--readmit-existing-branch requires explicit ${missingReadmissionArgs.join(', ')}; ` +
            'readmission never inherits prior authority metadata',
        },
      ]);
      writeSidecar(resultPath, result);
      removeFileIfExists(tokenPath);
      writeOutput(result, json);
      return 1;
    }
  }

  if (requestedSkips.length > 0 && !waiverReason) {
    const result = minimalFailureResult(issueId, branch, tier, 'FAIL', [
      {
        id: 'PS1',
        status: 'fail',
        detail: '--skip requires --waiver-reason "<text>"',
      },
    ]);
    writeSidecar(resultPath, result);
    removeFileIfExists(tokenPath);
    writeOutput(result, json);
    return 1;
  }

  const invalidSkips = findNonWaivableSkips(tier, requestedSkips);
  if (invalidSkips.length > 0) {
    const result = minimalFailureResult(issueId, branch, tier, 'FAIL', [
      {
        id: 'PS2',
        status: 'fail',
        detail: `Non-waivable checks requested for ${tier}: ${invalidSkips.join(', ')}`,
      },
    ]);
    writeSidecar(resultPath, result);
    removeFileIfExists(tokenPath);
    writeOutput(result, json);
    return 1;
  }

  const pb1Timeout = parseBaselineTimeoutMinutes(
    'pb1-timeout-minutes',
    getFlag(flags, 'pb1-timeout-minutes'),
    DEFAULT_PB1_TIMEOUT_MINUTES,
  );
  const pb2Timeout = parseBaselineTimeoutMinutes(
    'pb2-timeout-minutes',
    getFlag(flags, 'pb2-timeout-minutes'),
    DEFAULT_PB2_TIMEOUT_MINUTES,
  );
  if (!pb1Timeout.ok || !pb2Timeout.ok) {
    const result = minimalFailureResult(issueId, branch, tier, 'FAIL', [
      {
        id: 'ARGS',
        status: 'fail',
        detail: [pb1Timeout, pb2Timeout]
          .flatMap((parsed) => (parsed.ok ? [] : [parsed.error]))
          .join('; '),
      },
    ]);
    writeSidecar(resultPath, result);
    removeFileIfExists(tokenPath);
    writeOutput(result, json);
    return 1;
  }

  // WORK-2026121007: resolve waivers BEFORE any check executes. A waived check
  // is recorded here as `waived` with its reason and is then not executed.
  const resolvedWaivers = resolveWaivers(tier, requestedSkips, waiverReason, runAt);
  if (resolvedWaivers.refused.length > 0) {
    const result = minimalFailureResult(issueId, branch, tier, 'FAIL', [
      {
        id: 'PS4',
        status: 'fail',
        detail: `Waiver refused by SUBSTITUTE_EVIDENCE policy for ${tier}: ${resolvedWaivers.refused.join(', ')}`,
      },
    ]);
    writeSidecar(resultPath, result);
    removeFileIfExists(tokenPath);
    writeOutput(result, json);
    return 1;
  }
  for (const check of resolvedWaivers.checks) {
    checks.push(check);
    if (explain) {
      process.stderr.write(`[WAIVED] ${check.id} ${check.detail}\n`);
    }
  }
  waivers.push(...resolvedWaivers.waivers);
  waivedChecks = resolvedWaivers.waived;

  if (fs.existsSync(tokenPath) && !refresh && !dryRun) {
    try {
      const existing = JSON.parse(fs.readFileSync(tokenPath, 'utf8')) as PreflightToken;
      if (
        existing.status === 'pass' &&
        existing.issue_id === issueId &&
        existing.branch === branch &&
        existing.head_sha === headSha &&
        Date.parse(existing.expires_at) > Date.now()
      ) {
        const result = minimalFailureResult(issueId, branch, tier, 'FAIL', [
          {
            id: 'PS3',
            status: 'fail',
            detail: 'Non-expired token already exists; rerun with --refresh to overwrite',
          },
        ]);
        writeSidecar(resultPath, result);
        removeFileIfExists(tokenPath);
        writeOutput(result, json);
        return 1;
      }
    } catch {
      // ignore malformed token and continue with fresh evaluation
    }
  }

  const envFilePath = fs.existsSync(path.join(ROOT, 'local.env'))
    ? path.join(ROOT, 'local.env')
    : path.join(ROOT, '.env');
  const env = runEnvCheck(envFilePath, tier, addCheck, waivedChecks);
  const readmissionContext = readmitExistingBranch
    ? runExistingBranchReadmissionChecks({
        issueId,
        tier,
        branch,
        requestedLaneType: requestedLaneType!,
        requestedExecutor: requestedExecutor!,
        fileScope: normalizedCandidateFiles,
        addCheck,
      })
    : null;
  runRepoChecks(issueId, branch, addCheck, readmitExistingBranch, readmissionContext, waivedChecks);
  runDependencyChecks(addCheck);
  validateDocsOnlyFastPath(tier, docsOnlyFastPath, normalizedCandidateFiles, addCheck);
  const linearState = await runLinearChecks(
    issueId,
    tier,
    env,
    normalizedCandidateFiles,
    refresh,
    addCheck,
    readmitExistingBranch,
    branch,
    workOrderReaderFor(issueId, readmissionContext),
    waivedChecks,
  );
  runRequiredDocChecks(tier, linearState.labels, requireDocs, addCheck, waivedChecks);
  runGateEquivalentChecks(issueId, tier, branch, headSha, addCheck);
  if (tier === 'T1') {
    await runT1Checks(env, addCheck);
  }

  const baseline = await runBaselineChecks(
    issueId,
    branch,
    tier,
    fast,
    docsOnlyFastPath,
    headSha,
    readPreflightBaselineCache(),
    linearState.labels,
    addCheck,
    waivedChecks,
    {
      pb1TimeoutMs: pb1Timeout.minutes * 60_000,
      pb2TimeoutMs: pb2Timeout.minutes * 60_000,
    },
    {
      checks,
      repoLaneType: linearState.repoLaneType,
      laneFlags: bools.has('lane-type') ? [''] : getFlags(flags, 'lane-type'),
    },
  );

  const result: PreflightResult = {
    schema_version: 1,
    issue_id: issueId,
    tier,
    branch,
    head_sha: headSha,
    verdict: resolveVerdict(checks),
    run_at: runAt,
    checks,
    waivers,
    token_path: relativeToRoot(tokenPath),
  };

  writeSidecar(resultPath, result);

  const code = finishPreflight(
    result, tokenPath, dryRun, readmitExistingBranch,
    () => {
      // WORK-2026121006: the token's generated_at/expires_at are stamped when
      // the verdict is issued, not at run start, so a baseline that runs longer
      // than the TTL cannot yield an already-expired token. run_at and waiver
      // timestamps keep runAt.
      const verdictIssuedAt = new Date().toISOString();
      writeJsonFile(
        tokenPath,
        createToken(
          issueId,
          tier,
          branch,
          headSha,
          verdictIssuedAt,
          waivers,
          baseline.cacheHit,
          collectCheckedDocs(requireDocs, tier, linearState.labels),
          readmissionContext,
          checks.some(
            (check) => check.id === 'PT1' && check.status === 'blocked_by_containment',
          ),
        ),
      );
      if (baseline.updatedCache) {
        writePreflightBaselineCache(baseline.updatedCache);
      }
    },
  );
  writeOutput(result, json);
  return code;
}

export function finishPreflight(
  result: Pick<PreflightResult, 'issue_id' | 'tier' | 'checks' | 'verdict'>,
  tokenPath: string, dryRun: boolean, readmitExistingBranch: boolean, savePass: () => void,
): number {
  if (result.verdict === 'PASS') {
    if (!dryRun) savePass();
    return 0;
  }

  if (result.verdict === 'FAIL') {
    if (!dryRun) {
      removeFileIfExists(tokenPath);
    }
    return 1;
  }

  // Invalidate stale authority on readmission and on repo T2 environment failures.
  if (readmitExistingBranch && !dryRun) {
    removeFileIfExists(tokenPath);
  } else if (!dryRun && baselineBlockers(result.issue_id, result.tier, result.checks).length) {
    removeFileIfExists(tokenPath);
  }
  return result.verdict === 'NOT_APPLICABLE' ? 2 : 3;
}

function minimalFailureResult(
  issueId: string,
  branch: string,
  tier: string,
  verdict: PreflightVerdict,
  checks: CheckResult[],
): PreflightResult {
  return {
    schema_version: 1,
    issue_id: issueId,
    tier: (tier === 'T1' || tier === 'T2' || tier === 'T3' ? tier : 'T3') as LaneTier,
    branch,
    head_sha: '',
    verdict,
    run_at: new Date().toISOString(),
    checks,
    waivers: [],
    token_path: branch ? relativeToRoot(preflightTokenPathForBranch(branch)) : '',
  };
}

// UTV2-1516: guarded so this module is safe to import (e.g. from unit tests
// that exercise the throttle functions below) without re-running a full,
// real preflight check as an import side effect. Matches the same pattern
// scripts/ci/file-scope-guard.ts already uses for the same reason.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exitCode = 3;
    });
}

export function runEnvCheck(
  envFilePath: string,
  tier: LaneTier,
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
  waivedChecks: ReadonlySet<string> = new Set(),
): ReturnType<typeof loadEnvironment> | null {
  if (!fs.existsSync(envFilePath)) {
    addCheck('PE1', 'infra_error', 'Neither local.env nor .env exists at repo root');
    return null;
  }

  try {
    const env = loadEnvironment();
    addCheck('PE1', 'pass', `${path.basename(envFilePath)} is present and parseable`);
    addCheck(
      'PE5',
      credentialQuotesLookSuspicious(
        `${readOptionalFile(path.join(ROOT, '.env.example'))}\n${readOptionalFile(path.join(ROOT, '.env'))}\n${readOptionalFile(path.join(ROOT, 'local.env'))}`,
      )
        ? 'fail'
        : 'pass',
      credentialQuotesLookSuspicious(
        `${readOptionalFile(path.join(ROOT, '.env.example'))}\n${readOptionalFile(path.join(ROOT, '.env'))}\n${readOptionalFile(path.join(ROOT, 'local.env'))}`,
      )
        ? 'credential-shaped env value appears wrapped in literal quotes'
        : 'no suspicious quoted credential values detected',
    );

    // WORK-2026121007: a PE3 waived before execution is not evaluated.
    if (!waivedChecks.has('PE3')) {
      const githubToken = process.env.GITHUB_TOKEN?.trim() || readConfiguredEnvValue('GITHUB_TOKEN')?.trim();
      if (!githubToken) {
        addCheck('PE3', 'fail', 'GITHUB_TOKEN must be present and non-empty');
      } else {
        addCheck('PE3', 'pass', 'GitHub credential present');
      }
    }

    if (env.LINEAR_API_TOKEN?.trim() || process.env.LINEAR_API_KEY?.trim()) {
      addCheck('PE2', 'pass', 'Linear credential present');
    }

    if (tier === 'T3') {
      addCheck('PE4', 'skip', 'PE4 skipped for T3');
    } else if (env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
      addCheck('PE4', 'pass', 'Supabase service role credential present');
    } else {
      addCheck('PE4', 'fail', 'SUPABASE_SERVICE_ROLE_KEY must be present for T1/T2');
    }

    return env;
  } catch (error) {
    addCheck('PE1', 'infra_error', error instanceof Error ? error.message : String(error));
    return null;
  }
}

function runExistingBranchReadmissionChecks(input: {
  issueId: string;
  tier: LaneTier;
  branch: string;
  requestedLaneType: string;
  requestedExecutor: string;
  fileScope: string[];
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void;
}): ExistingBranchReadmissionContext | null {
  const { issueId, branch, requestedLaneType, requestedExecutor, fileScope, addCheck } = input;
  let failed = false;
  const check = (id: string, ok: boolean, pass: string, fail: string): void => {
    addCheck(id, ok ? 'pass' : 'fail', ok ? pass : fail);
    failed ||= !ok;
  };

  const laneTypeValid = CANONICAL_READMISSION_LANE_TYPES.has(requestedLaneType as CanonicalLaneType);
  check(
    'PRA1',
    laneTypeValid,
    `requested lane type is explicit: ${requestedLaneType}`,
    `invalid readmission --lane-type ${requestedLaneType}`,
  );
  const executorValid = READMISSION_EXECUTORS.has(requestedExecutor as LaneExecutor);
  check(
    'PRA2',
    executorValid,
    `requested executor is explicit: ${requestedExecutor}`,
    `invalid readmission --executor ${requestedExecutor}`,
  );
  check(
    'PRA3',
    fileScope.length > 0,
    `requested file scope recorded (${fileScope.length} paths)`,
    'readmission requires a non-empty explicit file scope',
  );
  check(
    'PRA4',
    branchContainsExactIssue(branch, issueId),
    `branch contains exact issue identifier ${issueId}`,
    `branch ${branch} does not contain exact issue identifier ${issueId}`,
  );

  const currentBranch = git(['branch', '--show-current']);
  check(
    'PRA5',
    currentBranch.ok && currentBranch.stdout === 'main',
    'invoking checkout is exactly main',
    `readmission must run from main, got ${currentBranch.stdout || currentBranch.stderr || '(detached)'}`,
  );

  const status = git(['status', '--porcelain=v1', '--untracked-files=all']);
  const dirtyPaths = status.ok ? parsePorcelainPaths(status.stdout) : [];
  const unsafeDirtyPaths = dirtyPaths.filter((entry) => !isLaneRegistryPath(entry));
  check(
    'PRA6',
    status.ok && unsafeDirtyPaths.length === 0,
    dirtyPaths.length === 0
      ? 'main control checkout is clean'
      : `main control checkout has only permitted registry state (${dirtyPaths.length} paths)`,
    status.ok
      ? `main control checkout has non-registry changes: ${unsafeDirtyPaths.join(', ')}`
      : `git status failed: ${status.stderr}`,
  );

  const fetchMain = git(['fetch', 'origin', 'main']);
  const mainSha = git(['rev-parse', 'main']);
  const originMainSha = git(['rev-parse', 'origin/main']);
  check(
    'PRA7',
    fetchMain.ok &&
      mainSha.ok &&
      originMainSha.ok &&
      mainSha.stdout === originMainSha.stdout &&
      currentHeadSha() === mainSha.stdout,
    `local main exactly matches origin/main at ${originMainSha.stdout}`,
    'local main, current HEAD, and origin/main must resolve to the same commit',
  );

  // Fetch the named branch without creating or checking out a local branch.
  git(['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  const localRef = git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok
    ? `refs/heads/${branch}`
    : null;
  const remoteRef = git(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`]).ok
    ? `refs/remotes/origin/${branch}`
    : null;
  const targetRef = localRef ?? remoteRef;
  check(
    'PRA8',
    targetRef !== null,
    `target branch exists at ${targetRef ?? ''}`,
    `target branch ${branch} does not exist locally or on origin`,
  );

  const worktreeList = git(['worktree', 'list', '--porcelain']);
  const branchWorktreePresent =
    worktreeList.ok &&
    worktreeList.stdout
      .split(/\n\n+/)
      .some((block) => block.split(/\r?\n/).includes(`branch refs/heads/${branch}`));
  check(
    'PRA9',
    worktreeList.ok && !branchWorktreePresent && !worktreeExists(worktreePathForBranch(branch)),
    'no worktree exists for the target branch',
    `a worktree already exists for ${branch}`,
  );

  let noActiveLease = false;
  try {
    const conflictingLease = readAllLeases().find(
      (lease) =>
        (lease.issue_id === issueId || lease.branch === branch) &&
        (lease.status === 'active' || lease.status === 'stale_reclaim_required'),
    );
    noActiveLease = !conflictingLease;
    check(
      'PRA10',
      noActiveLease,
      'no active lease exists for the issue or branch',
      `active lease exists for ${conflictingLease?.issue_id ?? issueId}`,
    );
  } catch (error) {
    check(
      'PRA10',
      false,
      '',
      `lease registry could not be validated: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const mergeLock = readMergeLock();
  const sameIssueActiveMergeLock =
    mergeLock.ok && mergeLock.lock.issue_id === issueId && mergeLock.lock.status !== 'released';
  check(
    'PRA11',
    mergeLock.code === 'merge_lock_missing' ||
      (mergeLock.ok && !sameIssueActiveMergeLock) ||
      (!mergeLock.ok && mergeLock.code === 'merge_lock_missing'),
    'no active merge mutex is owned by the issue',
    sameIssueActiveMergeLock
      ? `active merge mutex is owned by ${issueId}`
      : `merge mutex state could not be validated: ${mergeLock.message}`,
  );

  let branchHeadSha = '';
  let behindCount = -1;
  let aheadCount = -1;
  if (targetRef) {
    const head = git(['rev-parse', targetRef]);
    branchHeadSha = head.ok ? head.stdout : '';
    const mergeBase = git(['merge-base', 'origin/main', targetRef]);
    check(
      'PRA12',
      head.ok && mergeBase.ok && Boolean(mergeBase.stdout),
      `target branch has merge base ${mergeBase.stdout} with current main`,
      `target branch ${branch} has unrelated or invalid history`,
    );
    const relation = git(['rev-list', '--left-right', '--count', `origin/main...${targetRef}`]);
    const parsedRelation = relation.ok ? parseAheadBehind(relation.stdout) : null;
    if (parsedRelation) {
      behindCount = parsedRelation.behind;
      aheadCount = parsedRelation.ahead;
    }
    check(
      'PRA13',
      parsedRelation !== null,
      `target divergence recorded exactly: ahead=${aheadCount}, behind=${behindCount}`,
      `could not calculate target divergence: ${relation.stderr || relation.stdout}`,
    );
  } else {
    check('PRA12', false, '', 'target branch history is unavailable');
    check('PRA13', false, '', 'target branch divergence is unavailable');
  }

  const repository = readCurrentRepository();
  const pullRequests = repository ? readOpenPullRequests(repository, branch) : [];
  const pullRequest = pullRequests.length === 1 ? pullRequests[0]! : null;
  check(
    'PRA14',
    Boolean(
      pullRequest &&
        pullRequest.state === 'open' &&
        pullRequest.head.ref === branch &&
        pullRequest.head.sha === branchHeadSha,
    ),
    `open PR #${pullRequest?.number ?? 0} exactly matches ${branch}@${branchHeadSha}`,
    pullRequests.length === 0
      ? `no open PR exactly matches branch ${branch}`
      : pullRequests.length > 1
        ? `multiple open PRs match branch ${branch}`
        : `open PR head does not match ${branch}@${branchHeadSha}`,
  );
  check(
    'PRA15',
    Boolean(
      repository &&
        pullRequest?.head.repo?.full_name === repository &&
        pullRequest?.base.repo?.full_name === repository,
    ),
    `PR head, PR base, and branch resolve to ${repository}`,
    'PR and branch do not resolve to the same repository',
  );
  const observedBaseRef = pullRequest?.base.ref ?? null;
  check(
    'PRA17',
    Boolean(pullRequest && observedBaseRef === 'main'),
    'PR base ref is main',
    `PR base ref is ${observedBaseRef ?? 'unknown'}, expected main`,
  );

  const branchMetadata = targetRef ? readExistingBranchMetadata(targetRef, issueId) : null;
  const controlMetadata = readAllManifests().find((manifest) => manifest.issue_id === issueId) ?? null;
  const metadata = branchMetadata ?? controlMetadata;
  const metadataMatches =
    metadata === null || (metadata.issue_id === issueId && metadata.branch === branch);
  check(
    'PRA16',
    metadataMatches,
    metadata
      ? `existing metadata matches ${issueId} on ${branch}; previous lane type=${metadata.lane_type ?? 'unknown'}`
      : 'no prior branch metadata was found',
    `existing branch metadata belongs to ${metadata?.issue_id ?? 'unknown'} on ${metadata?.branch ?? 'unknown'}`,
  );

  if (
    failed ||
    !laneTypeValid ||
    !executorValid ||
    !targetRef ||
    !pullRequest ||
    !repository ||
    !noActiveLease ||
    !branchHeadSha ||
    behindCount < 0 ||
    aheadCount < 0
  ) {
    return null;
  }

  return {
    mode: 'existing-branch-readmission',
    branch_head_sha: branchHeadSha,
    origin_main_sha: originMainSha.stdout,
    open_pr_number: pullRequest.number,
    open_pr_url: pullRequest.html_url,
    open_pr_base_ref: pullRequest.base.ref,
    ahead_count: aheadCount,
    behind_count: behindCount,
    requested_lane_type: requestedLaneType as CanonicalLaneType,
    executor: requestedExecutor as LaneExecutor,
    file_scope: [...fileScope].sort(),
    previous_lane_type: metadata?.lane_type ?? null,
    no_worktree: true,
    no_active_lease: true,
    no_active_merge_mutex: true,
  };
}

/**
 * WORK-2026122207: the owner/name of a github.com remote URL (https, ssh or
 * scp form), or null for anything else. Read from the local origin so the PR
 * lookup needs no GraphQL: `gh repo view` is GraphQL, which cloud sessions
 * refuse, while the lookup itself is REST.
 */
export function repositoryFromRemoteUrl(url: string): string | null {
  const match = url
    .trim()
    .match(/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/u);
  return match ? `${match[1]}/${match[2]}` : null;
}

export function readCurrentRepository(
  readOrigin: () => string | null = () => {
    const result = git(['remote', 'get-url', 'origin']);
    return result.ok ? result.stdout : null;
  },
  viewRepository: () => string | null = () => {
    const result = spawnSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
  },
  canonicalRepository: (repository: string) => string | null = (repository) => {
    // REST, so cloud sessions can use it. GitHub matches owner/name case-insensitively
    // and returns the canonical full_name that PRA15 compares exactly.
    const result = spawnSync('gh', ['api', `repos/${repository}`, '--jq', '.full_name'], {
      cwd: ROOT, encoding: 'utf8', stdio: 'pipe',
    });
    return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
  },
): string | null {
  const origin = readOrigin();
  const fromOrigin = origin ? repositoryFromRemoteUrl(origin) : null;
  if (!fromOrigin) return viewRepository();
  // Canonical name when GitHub resolves it. Otherwise the origin's spelling, which
  // PRA15 still compares exactly, so a case difference refuses rather than admits.
  const canonical = canonicalRepository(fromOrigin);
  return canonical && canonical.toLowerCase() === fromOrigin.toLowerCase() ? canonical : fromOrigin;
}

function readOpenPullRequests(repository: string, branch: string): OpenPullRequest[] {
  const owner = repository.split('/')[0] ?? '';
  const result = spawnSync(
    'gh',
    [
      'api',
      '--method',
      'GET',
      `repos/${repository}/pulls`,
      '-f',
      'state=open',
      '-f',
      `head=${owner}:${branch}`,
    ],
    { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' },
  );
  if (result.status !== 0) {
    return [];
  }
  try {
    return JSON.parse(result.stdout) as OpenPullRequest[];
  } catch {
    return [];
  }
}

function readExistingBranchMetadata(targetRef: string, issueId: string): ExistingBranchMetadata | null {
  const result = git(['show', `${targetRef}:docs/06_status/lanes/${issueId}.json`]);
  if (!result.ok) {
    return null;
  }
  try {
    return JSON.parse(result.stdout) as ExistingBranchMetadata;
  } catch {
    return { issue_id: '__malformed__', branch: '__malformed__', lane_type: '__malformed__' };
  }
}

export function runRepoChecks(
  issueId: string,
  branch: string,
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
  readmitExistingBranch = false,
  readmissionContext: ExistingBranchReadmissionContext | null = null,
  waivedChecks: ReadonlySet<string> = new Set(),
  // Test seam (WORK-2026121007): lets a test observe that a waived PG3 never
  // runs `git fetch origin main`. Production always uses the real `git`.
  runGit: typeof git = git,
): void {
  addCheck('PG1', 'pass', 'git repo root resolved');

  const status = runGit(['status', '--porcelain=v1', '--untracked-files=all']);
  if (!status.ok) {
    addCheck('PG2', 'infra_error', status.stderr || 'git status failed');
  } else if (status.stdout.trim().length > 0) {
    const dirtyPaths = parsePorcelainPaths(status.stdout);
    const nonRegistryDirtyPaths = dirtyPaths.filter((dirtyPath) => !isLaneRegistryPath(dirtyPath));
    if (nonRegistryDirtyPaths.length > 0) {
      addCheck('PG2', 'fail', `working tree is not clean: ${nonRegistryDirtyPaths.slice(0, 5).join(', ')}${nonRegistryDirtyPaths.length > 5 ? ` +${nonRegistryDirtyPaths.length - 5} more` : ''}`);
    } else {
      addCheck('PG2', 'pass', `working tree has only lane registry changes (${dirtyPaths.length})`);
    }
  } else {
    addCheck('PG2', 'pass', 'working tree is clean');
  }

  // WORK-2026121007: a PG3 waived before execution does not fetch or compare.
  // The fetch below feeds only PG3; readmission does its own fetch earlier.
  const fetchMain = waivedChecks.has('PG3') ? null : runGit(['fetch', 'origin', 'main']);
  if (fetchMain === null) {
    // PG3 waived: not executed.
  } else if (!fetchMain.ok) {
    addCheck('PG3', 'fail', `failed to fetch origin/main: ${fetchMain.stderr || 'unknown error'}`);
  } else {
    const compare = runGit(['rev-list', '--left-right', '--count', 'main...origin/main']);
    if (!compare.ok || !compare.stdout) {
      addCheck('PG3', 'fail', `failed to compare main with origin/main: ${compare.stderr || 'unknown error'}`);
    } else {
      const [ahead, behind] = compare.stdout.split(/\s+/).map((value) => Number.parseInt(value, 10));
      if ((behind || 0) > 0) {
        addCheck('PG3', 'fail', `local main is ${behind} commits behind origin/main`);
      } else {
        addCheck('PG3', 'pass', `local main is up to date with origin/main${(ahead || 0) > 0 ? ` and ahead by ${ahead}` : ''}`);
      }
    }
  }

  if (readmitExistingBranch) {
    const currentBranch = runGit(['branch', '--show-current']);
    if (!currentBranch.ok) {
      addCheck('PG4', 'fail', `failed to determine current branch: ${currentBranch.stderr || 'unknown error'}`);
    } else if (currentBranch.stdout !== 'main') {
      addCheck('PG4', 'fail', `existing-branch readmission must run from main, got ${currentBranch.stdout || '(detached)'}`);
    } else {
      addCheck('PG4', 'pass', 'existing-branch readmission is running from the main control checkout');
    }
  } else if (!branchExists(branch)) {
    addCheck('PG4', 'pass', `branch ${branch} does not yet exist locally`);
  } else {
    const currentBranch = runGit(['branch', '--show-current']);
    if (!currentBranch.ok) {
      addCheck('PG4', 'fail', `failed to determine current branch: ${currentBranch.stderr || 'unknown error'}`);
    } else if (currentBranch.stdout !== branch) {
      addCheck('PG4', 'fail', `current branch ${currentBranch.stdout || '(detached)'} does not match requested branch ${branch}`);
    } else {
      addCheck('PG4', 'pass', `current branch matches requested branch ${branch}`);
    }
  }

  if (readmitExistingBranch) {
    if (readmissionContext) {
      addCheck(
        'PG5',
        'pass',
        `existing branch divergence recorded: ahead=${readmissionContext.ahead_count}, behind=${readmissionContext.behind_count}`,
      );
    } else {
      addCheck('PG5', 'fail', 'existing branch divergence could not be validated');
    }
  } else if (!branchExists(branch)) {
    addCheck('PG5', 'pass', `branch ${branch} does not exist locally yet`);
  } else {
    const relation = runGit(['rev-list', '--left-right', '--count', `main...${branch}`]);
    if (!relation.ok || !relation.stdout) {
      addCheck('PG5', 'fail', `failed to compare ${branch} with main: ${relation.stderr || 'unknown error'}`);
    } else {
      const [aheadOnMain] = relation.stdout.split(/\s+/).map((value) => Number.parseInt(value, 10));
      if ((aheadOnMain || 0) > 0) {
        addCheck('PG5', 'fail', `branch ${branch} diverges from main by ${aheadOnMain} commits on main side`);
      } else {
        addCheck('PG5', 'pass', `branch ${branch} is ancestor-clean relative to main`);
      }
    }
  }

  const activeMarkers = [
    '.git/rebase-apply',
    '.git/rebase-merge',
    '.git/MERGE_HEAD',
    '.git/BISECT_LOG',
    '.git/CHERRY_PICK_HEAD',
  ].filter((relativePath) => fs.existsSync(path.join(ROOT, relativePath)));
  if (activeMarkers.length > 0) {
    addCheck('PG6', 'fail', `git operation in progress: ${activeMarkers.join(', ')}`);
  } else {
    addCheck('PG6', 'pass', 'no active rebase, merge, bisect, or cherry-pick');
  }

  const worktreePath = worktreePathForBranch(branch);
  if (!worktreeExists(worktreePath)) {
    addCheck('PG7', 'pass', `no worktree exists at ${relativeToRoot(worktreePath)}`);
  } else {
    const matchingManifest = readAllManifests().find(
      (manifest) =>
        manifest.issue_id === issueId &&
        manifest.branch === branch &&
        manifest.worktree_path === worktreePath &&
        ['started', 'in_progress', 'blocked', 'reopened'].includes(manifest.status),
    );
    if (matchingManifest) {
      addCheck('PG7', 'pass', 'existing worktree is a sanctioned resume');
    } else {
      addCheck('PG7', 'fail', `unsanctioned worktree already exists at ${relativeToRoot(worktreePath)}`);
    }
  }

  const hooksPath = runGit(['config', '--get', 'core.hooksPath']);
  const configuredHooksPath = hooksPath.stdout.trim();
  const hookRoot = configuredHooksPath
    ? path.isAbsolute(configuredHooksPath)
      ? configuredHooksPath
      : path.join(ROOT, configuredHooksPath)
    : path.join(ROOT, '.git', 'hooks');
  const preCommitPath = path.join(hookRoot, 'pre-commit');
  if (/noop|null/i.test(configuredHooksPath)) {
    addCheck('PG8', 'fail', `core.hooksPath points to suspicious location ${configuredHooksPath}`);
  } else if (fs.existsSync(preCommitPath)) {
    try {
      fs.accessSync(preCommitPath, fs.constants.X_OK);
      addCheck('PG8', 'pass', 'git hooks are active and pre-commit is executable');
    } catch {
      addCheck('PG8', 'fail', 'pre-commit hook exists but is not executable');
    }
  } else {
    addCheck('PG8', 'pass', 'no pre-commit hook present and hooks path is not bypassed');
  }

  const userName = runGit(['config', '--get', 'user.name']);
  const userEmail = runGit(['config', '--get', 'user.email']);
  if (!userName.ok || !userName.stdout || !userEmail.ok || !userEmail.stdout) {
    addCheck('PG9', 'fail', 'git config user.name and user.email must both be set');
  } else {
    addCheck('PG9', 'pass', 'git config user.name and user.email are set');
  }
}

function runDependencyChecks(
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
): void {
  const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    engines?: { node?: string; pnpm?: string };
  };
  const nodeVersion = runCommand('node', ['--version']);
  if (!nodeVersion.ok) {
    addCheck('PD1', 'fail', nodeVersion.detail);
  } else if (!matchesEngine(nodeVersion.stdout.replace(/^v/, ''), packageJson.engines?.node ?? '')) {
    addCheck('PD1', 'fail', `node ${nodeVersion.stdout} does not satisfy ${packageJson.engines?.node ?? '(unspecified)'}`);
  } else {
    addCheck('PD1', 'pass', `node ${nodeVersion.stdout} satisfies ${packageJson.engines?.node}`);
  }

  const pnpmVersion = runCommand('pnpm', ['--version']);
  if (!pnpmVersion.ok) {
    addCheck('PD2', 'fail', pnpmVersion.detail);
  } else if (!matchesEngine(pnpmVersion.stdout, packageJson.engines?.pnpm ?? '')) {
    addCheck('PD2', 'fail', `pnpm ${pnpmVersion.stdout} does not satisfy ${packageJson.engines?.pnpm ?? '(unspecified)'}`);
  } else {
    addCheck('PD2', 'pass', `pnpm ${pnpmVersion.stdout} satisfies ${packageJson.engines?.pnpm}`);
  }

  if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
    addCheck('PD3', 'fail', 'node_modules is missing');
  } else {
    const pnpmList = runCommand('pnpm', ['list', '--depth', '0']);
    addCheck('PD3', pnpmList.ok ? 'pass' : 'fail', pnpmList.ok ? 'node_modules present and pnpm dependency resolution succeeded' : pnpmList.detail);
  }

  const tsConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8')) as {
    references?: Array<{ path?: string }>;
  };
  const missingRefs = (tsConfig.references ?? [])
    .map((reference) => reference.path)
    .filter((entry): entry is string => Boolean(entry))
    .filter((referencePath) => !fs.existsSync(path.join(ROOT, referencePath)));
  if (missingRefs.length > 0) {
    addCheck('PD4', 'fail', `missing referenced TypeScript projects: ${missingRefs.join(', ')}`);
  } else {
    addCheck('PD4', 'pass', 'TypeScript project references resolve on disk');
  }

  const lockfilePath = path.join(ROOT, 'pnpm-lock.yaml');
  const lockfileText = fs.existsSync(lockfilePath) ? fs.readFileSync(lockfilePath, 'utf8') : '';
  if (lockfileText.includes('<<<<<<<') || lockfileText.includes('=======') || lockfileText.includes('>>>>>>>')) {
    addCheck('PD5', 'fail', 'lockfile conflict markers found in pnpm-lock.yaml');
  } else {
    addCheck('PD5', 'pass', 'no lockfile conflict markers found');
  }
}

function runGateEquivalentChecks(
  issueId: string,
  tier: LaneTier,
  branch: string,
  headSha: string,
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
): void {
  const verifyQuick = runCommand('pnpm', ['verify:quick']);
  addCheck(
    'PX1',
    verifyQuick.ok ? 'pass' : 'fail',
    verifyQuick.ok ? 'pnpm verify:quick passed' : verifyQuick.detail,
  );

  const commits = git(['log', '--format=%s', 'main..HEAD']);
  const branchDiscipline = runCommand('pnpm', [
    'ops:branch-discipline',
    '--',
    '--branch',
    branch,
    '--title',
    issueId,
    '--commits',
    commits.ok ? commits.stdout : '',
  ]);
  addCheck(
    'PX2',
    branchDiscipline.ok ? 'pass' : 'fail',
    branchDiscipline.ok
      ? 'branch and commit issue references are disciplined'
      : branchDiscipline.detail,
  );

  // PX3 (proof-auditor-gate), PX4 (runtime-verifier-gate), and PX5 (T1 proof
  // dir existence) were removed here (UTV2-1492). Proof/runtime evidence
  // content validation belongs exclusively to later lifecycle phases —
  // proof-gate.yml (CI on pull_request, after a real diff exists) and
  // truth-check-lib.ts's runTruthCheck (invoked by ops:lane-close, gated
  // behind manifest.status ∈ {merged, done}). Preflight runs before a lane
  // or implementation exists, so it must never require implementation
  // evidence — see docs/05_operations/EXECUTION_TRUTH_MODEL.md's lifecycle
  // invariant: "every gate belongs to exactly one lifecycle phase."
  // Declared-proof-path validation for T1 (formerly PX5) now happens in
  // lane-start.ts immediately after manifest creation, where a manifest
  // (and therefore expected_proof_paths) actually exists to validate.
  void tier;
  void headSha;
}

/** Repo-minted work identity: no tracker issue exists by this name. */
export function isRepoOwnedWorkId(issueId: string): boolean {
  return /^WORK-\d+$/.test(issueId);
}

/**
 * A work-order read. A bare string is the text committed at control-main HEAD;
 * `null` means it is not committed there. A reader that resolves the work order
 * somewhere else names that `source`, and a reader that must fail closed returns
 * `refused` with the reason, which PL1 reports verbatim.
 */
export type WorkOrderRead = string | null | { text: string; source: string } | { refused: string };

/** Returns the work order's committed text, or `null` when it is not committed. */
export type WorkOrderReader = (issueId: string) => WorkOrderRead;

/** A file's blob id and text at a revision, or `null` when the revision lacks it. */
export type RevisionFileReader = (rev: string, filePath: string) => { blob: string; text: string } | null;

function readFileAtRevision(rev: string, filePath: string): { blob: string; text: string } | null {
  const blob = git(['rev-parse', '--verify', '--quiet', `${rev}:${filePath}`]);
  const text = git(['show', `${rev}:${filePath}`]);
  return blob.ok && text.ok && blob.stdout ? { blob: blob.stdout, text: text.stdout } : null;
}

/**
 * WORK-2026121253: a readmitted WORK- lane's work order may exist only on its
 * own branch. Requiring it at control-main HEAD could never pass alongside PRA7
 * (main == HEAD == origin), and no other lane can carry it to origin while the
 * lane's manifest locks it. So on readmission PL1 reads it from the readmitted
 * branch head -- the same root lane-start's readmission resolves the task
 * contract from -- and fails closed when the branch lacks it, or when origin/main
 * holds a different copy (origin is the shared record; a branch never overrides it).
 */
export function readmissionWorkOrderReader(
  branchHeadSha: string,
  originMainSha: string,
  readAt: RevisionFileReader = readFileAtRevision,
): WorkOrderReader {
  return (issueId) => {
    const workPath = `.ops/work/${issueId}.md`;
    const branchHead = branchHeadSha.slice(0, 9);
    const branchCopy = readAt(branchHeadSha, workPath);
    if (branchCopy === null) {
      return {
        refused:
          `repo-owned work order ${workPath} is not committed at the readmitted branch head ${branchHead}; ` +
          'a WORK-### identity is valid only with a committed work order',
      };
    }
    const originCopy = readAt(originMainSha, workPath);
    if (originCopy !== null && originCopy.blob !== branchCopy.blob) {
      return {
        refused:
          `${workPath} at the readmitted branch head ${branchHead} (blob ${branchCopy.blob.slice(0, 12)}) differs from ` +
          `origin/main ${originMainSha.slice(0, 9)} (blob ${originCopy.blob.slice(0, 12)}); reconcile the work order before readmission`,
      };
    }
    return { text: branchCopy.text, source: `the readmitted branch head ${branchHead}` };
  };
}

/**
 * PL1's reader. Only a repo-owned WORK- identity in existing-branch readmission
 * with a resolved readmission context reads from the branch; every other path
 * (fresh lane-start, tracker identities, an unresolved readmission, which its
 * own PRA checks already fail) keeps reading control-main HEAD.
 */
export function workOrderReaderFor(
  issueId: string,
  readmissionContext: Pick<ExistingBranchReadmissionContext, 'branch_head_sha' | 'origin_main_sha'> | null,
  readAt: RevisionFileReader = readFileAtRevision,
): WorkOrderReader {
  if (readmissionContext === null || !isRepoOwnedWorkId(issueId)) return readCommittedWorkOrder;
  return readmissionWorkOrderReader(readmissionContext.branch_head_sha, readmissionContext.origin_main_sha, readAt);
}

/**
 * The work order as committed at HEAD -- never the working copy. An untracked
 * or uncommitted file is a local draft, not a repo-owned contract.
 */
export function readCommittedWorkOrder(issueId: string): string | null {
  const result = git(['show', `HEAD:.ops/work/${issueId}.md`]);
  return result.ok ? result.stdout : null;
}

function acceptanceCriteriaBody(workOrder: string): string {
  const match = workOrder.match(/^## Acceptance Criteria[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/mu);
  return match ? match[1] : '';
}

/**
 * PE2's mechanical floor, shared by every path that has no tracker tier label
 * to read. The floor can refuse a declared tier; it never sets or lowers one.
 */
function checkMechanicalFloor(
  tier: LaneTier,
  candidateFiles: string[],
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
  context: string,
): LaneTier {
  const { mechanicalMinimum, matches } = classifyMechanicalMinimum(candidateFiles);
  if (maxTier(tier, mechanicalMinimum) !== tier) {
    const offending = matches
      .map((match) => match.path)
      .slice(0, 5)
      .join(', ');
    addCheck(
      'PE2',
      'fail',
      `${context}, and declared --tier ${tier} is below the mechanical floor ` +
        `${mechanicalMinimum} implied by the declared file scope (${offending}). ` +
        'A tier is never lowered to avoid tracker bookkeeping.',
    );
  } else {
    addCheck(
      'PE2',
      'skip',
      `${context}; tracker checks are optional and non-blocking. ` +
        `Declared --tier ${tier} satisfies the mechanical floor ${mechanicalMinimum}.`,
    );
  }
  return mechanicalMinimum;
}

/**
 * WORK-2026092622: the tracker checks' repo-owned equivalents. Each tracker
 * question has a repository answer, so none is skipped:
 * PL1 the contract exists and is committed; PL2 its tier equals --tier;
 * PL3 it is startable (or, on readmission, not terminal); PL4 it states
 * acceptance criteria; PL5/PL6 are the same manifest checks a tracker lane gets.
 */
export function runRepoOwnedWorkChecks(
  issueId: string,
  tier: LaneTier,
  candidateFiles: string[],
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
  readmitExistingBranch = false,
  branch = '',
  readWorkOrder: WorkOrderReader = readCommittedWorkOrder,
  waivedChecks: ReadonlySet<string> = new Set(),
): string | undefined {
  const workPath = `.ops/work/${issueId}.md`;
  const floor = checkMechanicalFloor(tier, candidateFiles, addCheck, `repo-owned identity ${issueId} has no tracker issue`);

  const read = readWorkOrder(issueId);
  const refusal = read !== null && typeof read === 'object' && 'refused' in read ? read.refused : null;
  const workOrder = read === null || refusal !== null ? null : typeof read === 'string' ? read : read.text;
  const source = read !== null && typeof read === 'object' && 'source' in read ? read.source : 'HEAD';
  const heading = workOrder?.match(/^#\s+(\S+)/mu)?.[1] ?? null;
  if (refusal !== null) {
    addCheck('PL1', 'fail', refusal);
  } else if (workOrder === null) {
    addCheck('PL1', 'fail', `repo-owned work order ${workPath} is not committed at HEAD; a WORK-### identity is valid only with a committed work order`);
  } else if (heading !== issueId) {
    addCheck('PL1', 'fail', `${workPath} title heading names ${heading ?? '(none)'}, not ${issueId}`);
  } else {
    addCheck('PL1', 'pass', `repo-owned work order ${workPath} is committed at ${source}`);
  }

  const declaredTier = workOrder?.match(WORK_ORDER_TIER_PATTERN)?.[1] ?? null;
  if (workOrder === null) {
    addCheck('PL2', 'skip', 'PL2 skipped because the work order could not be read');
  } else if (declaredTier === null) {
    addCheck('PL2', 'fail', `${workPath} declares no Tier: line`);
  } else if (declaredTier !== tier) {
    addCheck('PL2', 'fail', `${workPath} declares Tier: ${declaredTier}, which does not match --tier ${tier}`);
  } else {
    addCheck('PL2', 'pass', `work order tier matches ${tier} (mechanical floor ${floor})`);
  }

  const manifest = readAllManifests().find((entry) => entry.issue_id === issueId);
  if (readmitExistingBranch && manifest && TERMINAL_MANIFEST_STATUSES.has(manifest.status)) {
    addCheck('PL3', 'fail', `lane ${issueId} is ${manifest.status} and cannot be readmitted`);
  } else if (readmitExistingBranch) {
    addCheck('PL3', 'pass', `lane ${issueId} is not terminal (${manifest?.status ?? 'no manifest'})`);
  } else {
    addCheck('PL3', 'pass', 'repo-owned identity has no tracker state; lane ownership is checked by PL5');
  }

  if (waivedChecks.has('PL4')) {
    // WORK-2026121007: PL4 waived before execution; not evaluated.
  } else if (workOrder === null) {
    addCheck('PL4', 'skip', 'PL4 skipped because the work order could not be read');
  } else if (/^\s*[-*]\s+\S/mu.test(acceptanceCriteriaBody(workOrder))) {
    addCheck('PL4', 'pass', `${workPath} states acceptance criteria`);
  } else {
    addCheck('PL4', 'fail', `${workPath} has no non-empty ## Acceptance Criteria section`);
  }

  runManifestOwnershipChecks(issueId, candidateFiles, addCheck, readmitExistingBranch, branch);

  // Reuse only the committed bytes just checked. Flags can veto this hint, never supply it.
  if (tier !== 'T2' || source !== 'HEAD' || !workOrder || floor === 'T1' || !candidateFiles.length) return;
  const declarations = workOrder.match(/^[ \t]*Lane[ \t]+type[ \t]*:/gimu);
  if (declarations?.length !== 1) return;
  return workOrder.match(/^Lane type:[ \t]*([a-z-]+)[ \t]*$/mu)?.[1];
}

/** PL5 (active manifest owns the issue) and PL6 (file-scope overlap). */
function runManifestOwnershipChecks(
  issueId: string,
  candidateFiles: string[],
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
  readmitExistingBranch: boolean,
  branch: string,
): void {
  const conflictingManifest = readAllManifests().find(
    (manifest) => manifest.issue_id === issueId && manifest.status !== 'done',
  );
  if (
    readmitExistingBranch &&
    conflictingManifest &&
    conflictingManifest.branch === branch
  ) {
    addCheck(
      'PL5',
      'pass',
      `existing metadata matches readmission issue and branch (status ${conflictingManifest.status})`,
    );
  } else if (conflictingManifest) {
    addCheck('PL5', 'fail', `active manifest already exists with status ${conflictingManifest.status}`);
  } else {
    addCheck('PL5', 'pass', 'no active manifest owns this issue');
  }

  if (candidateFiles.length === 0) {
    addCheck('PL6', 'skip', 'PL6 skipped without candidate --files input');
  } else {
    const normalizedFiles = candidateFiles.map((filePath) => normalizeRepoRelativePath(filePath));
    const overlap = readAllManifests()
      .filter((manifest) => ['started', 'in_progress', 'in_review', 'blocked', 'reopened'].includes(manifest.status))
      .filter((manifest) => !readmitExistingBranch || manifest.issue_id !== issueId)
      .find((manifest) => normalizedFiles.some((filePath) => (manifest.file_scope_lock ?? []).includes(filePath)));
    if (overlap) {
      addCheck('PL6', 'fail', `candidate file scope overlaps with active manifest ${overlap.issue_id}`);
    } else {
      addCheck('PL6', 'pass', 'candidate file scope does not overlap any active manifest');
    }
  }
}

export async function runLinearChecks(
  issueId: string,
  tier: LaneTier,
  env: ReturnType<typeof loadEnvironment> | null,
  candidateFiles: string[],
  refresh: boolean,
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
  readmitExistingBranch = false,
  branch = '',
  readWorkOrder: WorkOrderReader = readCommittedWorkOrder,
  waivedChecks: ReadonlySet<string> = new Set(),
): Promise<{ labels: string[]; stateName: string; repoLaneType?: string }> {
  // WORK-2026092622: a repo-minted `WORK-###` names no tracker issue, so asking
  // the tracker about it can only answer "not found". That made PL1 fail for any
  // executor holding a Linear credential -- the credential-free path below was
  // the only way in. The identity is validated against its repo-owned contract
  // instead, and the decision does not depend on which credentials are present.
  if (isRepoOwnedWorkId(issueId)) {
    const repoLaneType = runRepoOwnedWorkChecks(issueId, tier, candidateFiles, addCheck, readmitExistingBranch, branch, readWorkOrder, waivedChecks);
    return { labels: [], stateName: '', ...(repoLaneType ? { repoLaneType } : {}) };
  }

  const token = env?.LINEAR_API_TOKEN?.trim() || process.env.LINEAR_API_KEY?.trim();
  if (!token) {
    // Tracker independence (ratified 2026-09-05, `docs/mission/intent.md`
    // "Execution must not depend on the tracker"). An absent tracker
    // credential is not an infrastructure failure and not a policy refusal --
    // it is the tracker being optional. Reporting it as `infra_error` made
    // `resolveVerdict` return INFRA, which wrote no token, which made
    // `ops:lane-start` fail with "validated preflight token is unavailable".
    // That cascade is the single hard block on the whole open->PR path.
    //
    // What must NOT be lost with the tracker is the tier decision PL2
    // otherwise carries. Without Linear there is no label to read, so the
    // declared `--tier` stands -- but only when it is at or above the
    // MECHANICAL FLOOR computed from the declared file scope. The floor is a
    // floor in both directions: it can raise a declared tier's requirement
    // and refuse, and it can never lower one. `classifyMechanicalMinimum` is
    // pure -- no Linear, no network, no git -- so it is computable in exactly
    // the situation this branch exists for.
    //
    // The floor is binary (T1 or T3) and blind to semantic risk, so it is
    // used ONLY to refuse a declared tier beneath it, never to set a tier.
    const mechanicalMinimum = checkMechanicalFloor(tier, candidateFiles, addCheck, 'no tracker credential');
    addCheck('PL1', 'skip', 'PL1 skipped: no tracker credential');
    addCheck('PL2', 'skip', `PL2 skipped: no tracker credential; --tier ${tier} stands above floor ${mechanicalMinimum}`);
    addCheck('PL3', 'skip', 'PL3 skipped: no tracker credential');
    addCheck('PL4', 'skip', 'PL4 skipped: no tracker credential');
    addCheck('PL5', 'skip', 'PL5 skipped: no tracker credential');
    addCheck('PL6', 'skip', 'PL6 skipped without issue context');
    return { labels: [], stateName: '' };
  }

  const issue = await fetchLinearIssue(issueId, token, addCheck);
  if (!issue) {
    addCheck('PL2', 'skip', 'PL2 skipped because the issue could not be resolved');
    addCheck('PL3', 'skip', 'PL3 skipped because the issue could not be resolved');
    addCheck('PL4', 'skip', 'PL4 skipped because the issue could not be resolved');
    addCheck('PL5', 'skip', 'PL5 skipped because the issue could not be resolved');
    addCheck('PL6', 'skip', 'PL6 skipped without issue context');
    return { labels: [], stateName: '' };
  }

  const labels = (issue.labels?.nodes ?? []).map((label) => label.name.toLowerCase());
  // Normalize labels: strip optional "tier:" prefix so both "t1" and "tier:t1" match
  const normalizeTierLabel = (l: string) => l.replace(/^tier:/, '');
  const tierLabels = [
    ...new Set(
      labels
        .map(normalizeTierLabel)
        .filter((label) => label === 't1' || label === 't2' || label === 't3'),
    ),
  ];
  if (tierLabels.length !== 1 || tierLabels[0] !== tier.toLowerCase()) {
    addCheck('PL2', 'fail', `issue tier labels ${tierLabels.join(', ') || '(none)'} do not match --tier ${tier}`);
  } else {
    addCheck('PL2', 'pass', `issue tier label matches ${tier}`);
  }

  const stateName = issue.state?.name ?? '';
  // Accept workflow-specific state names alongside generic "Ready" / "In Progress"
  const startableStates = new Set([
    'Ready',
    'In Progress',
    'Ready for Claude',
    'Ready for Codex',
    'In Claude Review',
    'In Codex Review',
    'Needs Standard',
  ]);
  if (readmitExistingBranch && isTerminalLinearState(stateName)) {
    addCheck('PL3', 'fail', `terminal issue state ${stateName} cannot be readmitted`);
  } else if (readmitExistingBranch && isContinuationEligibleLinearState(stateName)) {
    addCheck('PL3', 'pass', `issue state ${stateName} is explicitly continuation-eligible`);
  } else if (readmitExistingBranch) {
    addCheck('PL3', 'fail', `issue state ${stateName || 'Unknown'} is not continuation-eligible`);
  } else if (startableStates.has(stateName)) {
    addCheck('PL3', 'pass', `issue state ${stateName} is startable`);
  } else if (stateName === 'Backlog' && refresh) {
    addCheck('PL3', 'waived', 'issue state Backlog tolerated via --refresh');
  } else {
    addCheck('PL3', 'fail', `issue state ${stateName || 'Unknown'} is not startable`);
  }

  if (waivedChecks.has('PL4')) {
    // WORK-2026121007: PL4 waived before execution; not evaluated.
  } else if ((issue.description ?? '').trim().length > 0) {
    addCheck('PL4', 'pass', 'issue description is non-empty');
  } else {
    addCheck('PL4', 'fail', 'issue description is empty');
  }

  runManifestOwnershipChecks(issueId, candidateFiles, addCheck, readmitExistingBranch, branch);

  return { labels, stateName };
}

export function runRequiredDocChecks(
  tier: LaneTier,
  linearLabels: string[],
  requireDocs: string[],
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
  waivedChecks: ReadonlySet<string> = new Set(),
): void {
  checkDoc('PR1', 'docs/05_operations/EXECUTION_TRUTH_MODEL.md', addCheck);
  checkDoc('PR2', 'docs/05_operations/LANE_MANIFEST_SPEC.md', addCheck);
  checkDoc('PR3', 'docs/05_operations/TRUTH_CHECK_SPEC.md', addCheck);
  checkDoc('PR4', relativeToRoot(LANE_MANIFEST_SCHEMA_PATH), addCheck);
  checkDoc('PR5', relativeToRoot(TRUTH_CHECK_RESULT_SCHEMA_PATH), addCheck);

  if (tier === 'T1' || tier === 'T2') {
    checkDoc('PR6', relativeToRoot(EVIDENCE_BUNDLE_SCHEMA_PATH), addCheck);
  } else {
    addCheck('PR6', 'skip', 'PR6 skipped for T3');
  }

  const hasPhase2Label = linearLabels.some((label) => /phase ?2/i.test(label));
  if (waivedChecks.has('PR7')) {
    // WORK-2026121007: PR7 waived before execution; not evaluated.
  } else if (tier === 'T1' || hasPhase2Label) {
    checkDoc('PR7', 'docs/02_architecture/PHASE2_SCHEMA_CONTRACT.md', addCheck);
  } else {
    addCheck('PR7', 'skip', 'PR7 skipped because no active phase contract label was detected');
  }

  if (requireDocs.length === 0) {
    addCheck('PR8', 'skip', 'PR8 skipped with no --require-doc paths');
  } else {
    const missing = requireDocs.filter((docPath) => !fs.existsSync(path.join(ROOT, docPath)));
    if (missing.length > 0) {
      addCheck('PR8', 'fail', `required docs missing: ${missing.join(', ')}`);
    } else {
      addCheck('PR8', 'pass', `required docs present: ${requireDocs.join(', ')}`);
    }
  }
}

export async function runT1Checks(
  env: ReturnType<typeof loadEnvironment> | null,
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
): Promise<void> {
  if (!env?.SUPABASE_SERVICE_ROLE_KEY?.trim() || !env.SUPABASE_URL?.trim()) {
    addCheck('PT1', 'fail', 'SUPABASE_SERVICE_ROLE_KEY and SUPABASE_URL are required for T1 health ping');
  } else {
    const ping = await runSupabaseHealthPing(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
    if (ping.ok) {
      addCheck('PT1', 'pass', ping.detail);
    } else if (isContainmentPlaceholderSupabaseUrl(env.SUPABASE_URL)) {
      // UTV2-1845: same verdict as infra_error, different cause. This admits no lane that could
      // not open before -- whether it should is a PM decision, recorded in
      // docs/governance/PT1_CONTAINMENT_ADMISSION_DECISION.md and deliberately not taken here.
      addCheck(
        'PT1',
        'blocked_by_containment',
        'SUPABASE_URL resolves to the documented containment placeholder, so the T1 live-DB health '
          + 'ping cannot run. This is containment, not an infrastructure fault. Admitting a T1 lane '
          + 'on this outcome is a PM decision -- see docs/governance/PT1_CONTAINMENT_ADMISSION_DECISION.md',
      );
    } else {
      addCheck('PT1', 'infra_error', ping.detail);
    }
  }

  const generatorPath = path.join(ROOT, 'scripts', 'evidence-bundle', 'new-bundle.mjs');
  addCheck('PT2', fs.existsSync(generatorPath) ? 'pass' : 'fail', fs.existsSync(generatorPath)
    ? 'evidence bundle generator is present'
    : 'scripts/evidence-bundle/new-bundle.mjs is missing');

  const phaseContractPath = path.join(ROOT, 'docs', '02_architecture', 'PHASE2_SCHEMA_CONTRACT.md');
  addCheck('PT3', fs.existsSync(phaseContractPath) ? 'pass' : 'fail', fs.existsSync(phaseContractPath)
    ? 'active phase contract is present and readable'
    : 'active phase contract is missing');
}

/**
 * Injection seam for runBaselineChecks (WORK-2026121007, bounded by
 * WORK-2026121006). Production passes the real semaphore and the bounded
 * tree-killing runner; a test passes recorders so it can prove that a waived
 * PB2 never reaches the runner, and that a timeout releases the slot after the
 * tree kill.
 */
export interface BaselineExecutionDeps {
  acquireSlot: (
    options: AcquireVerifySlotOptions,
  ) => Pick<VerifySlotHandle, 'slot' | 'max_concurrent' | 'waited_ms' | 'reaped' | 'heartbeat' | 'release'>;
  runBounded: (command: string, args: string[], timeoutMs: number) => Promise<BoundedRunResult>;
  pb1TimeoutMs: number;
  pb2TimeoutMs: number;
}

function defaultBaselineExecutionDeps(): BaselineExecutionDeps {
  return {
    acquireSlot: (options) => acquireVerifySlot(options),
    runBounded: (command, args, timeoutMs) =>
      runBoundedCommand(command, args, {
        cwd: ROOT,
        timeoutMs,
        maxBufferBytes: RUN_COMMAND_MAX_BUFFER_BYTES,
      }),
    pb1TimeoutMs: DEFAULT_PB1_TIMEOUT_MINUTES * 60_000,
    pb2TimeoutMs: DEFAULT_PB2_TIMEOUT_MINUTES * 60_000,
  };
}

/**
 * WORK-2026121006: a baseline timeout may only be lowered by flag. A value
 * above the policy default, or anything that is not a positive number, is
 * refused rather than clamped, so an operator can never silently widen it.
 */
export function parseBaselineTimeoutMinutes(
  flagName: string,
  raw: string | undefined,
  defaultMinutes: number,
): { ok: true; minutes: number } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, minutes: defaultMinutes };
  }
  const minutes = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(minutes) || minutes <= 0) {
    return { ok: false, error: `--${flagName} must be a positive number of minutes, got ${JSON.stringify(raw)}` };
  }
  if (minutes > defaultMinutes) {
    return {
      ok: false,
      error: `--${flagName} ${minutes} exceeds the policy default of ${defaultMinutes}; the flag may only lower the limit`,
    };
  }
  return { ok: true, minutes };
}

export async function runBaselineChecks(
  issueId: string,
  branch: string,
  tier: LaneTier,
  fast: boolean,
  docsOnlyFastPath: boolean,
  headSha: string,
  cache: PreflightBaselineCache | null,
  linearLabels: string[],
  emitCheck: (id: string, status: CheckResult['status'], detail: string) => void,
  waivedChecks: ReadonlySet<string> = new Set(),
  depsOverride: Partial<BaselineExecutionDeps> = {},
  context: BaselineContext = { checks: [] },
): Promise<{ cacheHit: boolean; updatedCache: PreflightBaselineCache | null }> {
  const deps: BaselineExecutionDeps = { ...defaultBaselineExecutionDeps(), ...depsOverride };
  let updatedCache: PreflightBaselineCache | null = null;
  let cacheHit = false;
  // WORK-2026121007: a PB2 waived before execution already has its `waived`
  // record. `pnpm test` is then not run at all, no PB2 result is emitted, and
  // no test-pass time is written to the baseline cache. PB1 is unaffected.
  const pb2Waived = waivedChecks.has('PB2');
  const addCheck = (id: string, status: CheckResult['status'], detail: string): void => {
    if (id === 'PB2' && waiverAbsorbs(id, status, waivedChecks)) {
      return;
    }
    emitCheck(id, status, detail);
  };

  if (docsOnlyFastPath && tier === 'T3') {
    addCheck('PB1', 'skip', 'PB1 skipped via T3 docs-only fast path; CI/pnpm verify remains required before PR');
    addCheck('PB2', 'skip', 'PB2 skipped via T3 docs-only fast path; CI/pnpm verify remains required before PR');
    return { cacheHit, updatedCache };
  }

  const blockers = baselineBlockers(issueId, tier, context.checks);
  if (blockers.length) {
    for (const id of ['PB1', 'PB2']) {
      addCheck(id, 'skip', `${id} skipped because of ${blockers.join(', ')}`);
    }
    return { cacheHit, updatedCache };
  }

  if (fast && fastBaselineAllowed(issueId, tier, linearLabels, context, waivedChecks)) {
    // A waived PB2 is not executed, so it needs no cached test pass: a cache
    // entry for this HEAD with a type-check pass alone satisfies PB1. Without
    // the waiver both passes are still required.
    if (
      cache?.head_sha === headSha &&
      cache.type_check_passed_at &&
      (pb2Waived || cache.tests_passed_at)
    ) {
      cacheHit = true;
      addCheck('PB1', 'skip', `PB1 skipped via --fast using trusted cache ${relativeToRoot(PREFLIGHT_BASELINE_CACHE_PATH)}`);
      addCheck('PB2', 'skip', `PB2 skipped via --fast using trusted cache ${relativeToRoot(PREFLIGHT_BASELINE_CACHE_PATH)}`);
      return { cacheHit, updatedCache: cache };
    }
    addCheck('PB1', 'fail', '--fast requested but no trusted type-check cache exists for current HEAD');
    addCheck('PB2', 'fail', '--fast requested but no trusted test cache exists for current HEAD');
    return { cacheHit, updatedCache };
  }

  const slot = deps.acquireSlot({
    issueId,
    branch,
    reason: pb2Waived ? 'preflight PB1 baseline (PB2 waived, not executed)' : 'preflight PB1/PB2 full baseline',
    // A queued preflight prints who it is behind instead of looking hung, and
    // announces any corpse it reclaims so the reclaim is never silent.
    onWait: (progress) => process.stderr.write(`[preflight] ${progress.message}\n`),
    onReap: (record) =>
      process.stderr.write(
        `[preflight] reclaimed full-verify slot ${record.slot} (${record.state}): ${record.reason}\n`,
      ),
  });
  const throttleDetail =
    `full-verify slot ${slot.slot + 1}/${slot.max_concurrent}` +
    (slot.waited_ms >= 1_000 ? ` after waiting ${Math.round(slot.waited_ms / 1000)}s` : '') +
    (slot.reaped.length > 0 ? `; reclaimed ${slot.reaped.length} dead slot(s)` : '');
  let testRun: BoundedRunResult = {
    ok: false,
    timedOut: false,
    stdout: '',
    detail: 'pnpm test did not run because preflight baseline failed before test execution',
    exitCode: null,
  };
  let typeCheckTimedOut = false;
  try {
    // WORK-2026121006: each baseline command is bounded. On timeout the runner
    // has already killed the whole process tree by the time it resolves; the
    // finally below then releases the slot, and release() stops the heartbeat
    // worker before it removes the slot: kill tree, stop heartbeat, release.
    const typeCheck = await deps.runBounded('pnpm', ['type-check'], deps.pb1TimeoutMs);
    if (typeCheck.timedOut) {
      typeCheckTimedOut = true;
      addCheck('PB1', 'infra_error', `INFRA: ${typeCheck.detail}; no type-check evidence was produced`);
    } else {
      addCheck('PB1', typeCheck.ok ? 'pass' : 'fail', typeCheck.ok ? 'pnpm type-check passed' : typeCheck.detail);
    }
    if (typeCheck.ok) {
      updatedCache = {
        ...(cache ?? {}),
        head_sha: headSha,
        type_check_passed_at: new Date().toISOString(),
      };
    }

    // A waived PB2 is not executed (WORK-2026121007); after a PB1 timeout PB2
    // is not executed either (WORK-2026121006).
    if (!pb2Waived && !typeCheckTimedOut) {
      // The heartbeat runs on a worker thread, so it keeps beating while the
      // baseline commands run and the slot never looks stale to a contender
      // while this verify is genuinely running.
      slot.heartbeat();
      testRun = await deps.runBounded('pnpm', ['test'], deps.pb2TimeoutMs);
    }
  } finally {
    slot.release();
  }
  if (pb2Waived) {
    // PB2 already has its single `waived` record and was not executed, so no
    // PB2 result is emitted here -- not even after a PB1 timeout, whose own
    // PB1 infra_error already resolves the verdict to INFRA.
    // A test pass recorded for another HEAD must not be carried onto this one:
    // no test ran here, so a later --fast must not find a test pass for it.
    if (updatedCache && cache?.head_sha !== headSha) {
      updatedCache = { ...updatedCache };
      delete updatedCache.tests_passed_at;
    }
    return { cacheHit, updatedCache };
  }
  // A timeout is infra_error, which waiverAbsorbs never absorbs, so it reaches
  // the verdict as INFRA whatever waivers were requested.
  if (typeCheckTimedOut) {
    addCheck('PB2', 'infra_error', 'INFRA: pnpm test did not run because pnpm type-check timed out');
  } else if (testRun.timedOut) {
    addCheck('PB2', 'infra_error', `INFRA: ${testRun.detail}; no test evidence was produced`);
  } else {
    addCheck(
      'PB2',
      testRun.ok ? 'pass' : 'fail',
      testRun.ok ? `pnpm test passed after ${throttleDetail}` : testRun.detail,
    );
  }
  if (testRun.ok) {
    updatedCache = {
      ...(updatedCache ?? cache ?? {}),
      head_sha: headSha,
      tests_passed_at: new Date().toISOString(),
    };
  }

  return { cacheHit, updatedCache };
}


/**
 * WORK-2026121007: does a waiver absorb this result? Only for a check waived
 * before execution, and never for `infra_error` or `blocked_by_containment`:
 * a waiver never neutralised those, and they still fail closed.
 */
export function waiverAbsorbs(
  id: string,
  status: CheckResult['status'],
  waivedChecks: ReadonlySet<string>,
): boolean {
  return waivedChecks.has(id) && status !== 'infra_error' && status !== 'blocked_by_containment';
}

/**
 * The preflight check recorder. A check waived before execution already has
 * its single `waived` record, so any later result for it (a skip line, or a
 * site that is not gated) is dropped -- unless waiverAbsorbs refuses to.
 */
export function createCheckRecorder(
  checks: CheckResult[],
  waivedChecks: () => ReadonlySet<string>,
  explain = false,
): (id: string, status: CheckResult['status'], detail: string) => void {
  return (id, status, detail) => {
    if (waiverAbsorbs(id, status, waivedChecks())) {
      if (explain) {
        process.stderr.write(`[WAIVED] ${id} result not recorded: waived before execution\n`);
      }
      return;
    }
    checks.push({ id, status, detail });
    if (explain) {
      process.stderr.write(`[${status.toUpperCase()}] ${id} ${detail}\n`);
    }
  };
}

/** Requested `--skip` IDs that are not waivable at this tier (PS2 refuses them). */
export function findNonWaivableSkips(tier: LaneTier, requestedSkips: string[]): string[] {
  return requestedSkips.filter((checkId) => !WAIVABLE_CHECKS[tier].has(checkId));
}

/**
 * A waiver resolved before execution. `executed: false` states that the waived
 * check was not run; it is never a converted result of a run that happened.
 */
export interface ResolvedWaiver extends PreflightWaiver {
  executed: false;
}

export interface WaiverResolution {
  /** IDs of checks waived up front; they must not be executed. */
  waived: ReadonlySet<string>;
  /** One `waived` record per waived check, recorded before any check runs. */
  checks: CheckResult[];
  waivers: ResolvedWaiver[];
  /** Requested waivers that policy refuses; the caller must fail closed. */
  refused: string[];
}

/**
 * WORK-2026121007: resolve requested waivers BEFORE any check runs.
 *
 * Before this, waivers were applied after every check had executed and only
 * turned a finished `fail` into `waived` -- so a T3 `--skip PB2` still ran the
 * whole `pnpm test` and threw the result away. Now a validly requested waiver
 * (the check is in WAIVABLE_CHECKS[tier], a reason is present, and
 * SUBSTITUTE_EVIDENCE[tier] accepts a bare waiver for it) is recorded here, and
 * the waived check is not executed.
 *
 * Which checks are waivable is unchanged. Non-waivable requests are refused
 * earlier by PS2 and are refused here too (defence in depth); a request whose
 * SUBSTITUTE_EVIDENCE rule is anything but 'bare_waiver' is refused, because no
 * substitute evidence is wired in yet.
 */
export function resolveWaivers(
  tier: LaneTier,
  requestedSkips: string[],
  waiverReason: string | undefined,
  runAt: string,
): WaiverResolution {
  const waived = new Set<string>();
  const checks: CheckResult[] = [];
  const waivers: ResolvedWaiver[] = [];
  const refused: string[] = [];
  const reason = waiverReason;
  if (!reason) {
    // PS1 already refuses --skip without --waiver-reason; nothing is waived.
    return { waived, checks, waivers, refused: [...requestedSkips] };
  }

  for (const checkId of new Set(requestedSkips)) {
    if (!WAIVABLE_CHECKS[tier].has(checkId) || SUBSTITUTE_EVIDENCE[tier][checkId] !== 'bare_waiver') {
      refused.push(checkId);
      continue;
    }
    waived.add(checkId);
    checks.push({
      id: checkId,
      status: 'waived',
      detail: `${checkId} not executed: waived before execution (waived: ${reason})`,
    });
    waivers.push({ check_id: checkId, reason, waived_at: runAt, executed: false });
  }

  return { waived, checks, waivers, refused };
}

export function resolveVerdict(checks: CheckResult[]): PreflightVerdict {
  if (checks.some((check) => check.status === 'infra_error')) {
    return 'INFRA';
  }
  // UTV2-1851 (route B, ratified 2026-09-06). PT1's `blocked_by_containment` no longer forces
  // INFRA: a T1 lane opened from a deliberately contained workstation is admitted, and the
  // live-DB obligation MOVES to closeout rather than being waived. It is recorded on the token
  // by `createToken` below, copied to the manifest, and enforced at closeout by G6, which
  // refuses unless the merge SHA carries a green `verify` and a green
  // `Writable DB proof (staging only)`. See docs/governance/PT1_CONTAINMENT_ADMISSION_DECISION.md.
  //
  // Scope is deliberately narrow in two ways:
  //   - Only PT1 is admitted. Any OTHER check reporting `blocked_by_containment` still returns
  //     INFRA, so a future emitter cannot inherit this admission without its own review.
  //   - Nothing else is relaxed. The `fail` handling below is untouched, so every other
  //     applicable preflight check must still pass for this to reach PASS.
  const containmentBlocked = checks.filter((check) => check.status === 'blocked_by_containment');
  if (containmentBlocked.some((check) => check.id !== 'PT1')) {
    return 'INFRA';
  }
  if (
    checks.some(
      (check) =>
        (check.id === 'PL2' || check.id === 'PL3') &&
        check.status === 'fail',
    )
  ) {
    return 'NOT_APPLICABLE';
  }
  if (checks.some((check) => check.status === 'fail')) {
    return 'FAIL';
  }
  return 'PASS';
}

export function createToken(
  issueId: string,
  tier: LaneTier,
  branch: string,
  headSha: string,
  generatedAt: string,
  waivers: PreflightWaiver[],
  baselineCacheHit: boolean,
  requiredDocsChecked: string[],
  readmissionContext: ExistingBranchReadmissionContext | null = null,
  t1LiveDbPreconditionDeferred = false,
): PreflightToken | ExistingBranchReadmissionToken {
  const ttlMinutes = tier === 'T1' ? 15 : 30;
  const token: PreflightToken = {
    schema_version: 1,
    branch,
    head_sha: headSha,
    tier,
    issue_id: issueId,
    generated_at: generatedAt,
    expires_at: new Date(Date.parse(generatedAt) + ttlMinutes * 60_000).toISOString(),
    checks: {
      git: 'pass',
      env: 'pass',
      deps: 'pass',
    },
    status: 'pass',
    waivers,
    baseline_cache_hit: baselineCacheHit,
    preflight_run_id: crypto.randomUUID(),
    required_docs_checked: requiredDocsChecked,
    // UTV2-1851: recorded when and only when PT1 was admitted on
    // `blocked_by_containment`. The token is the origin of the obligation;
    // `validateManifest` refuses any manifest that disagrees with it.
    ...(t1LiveDbPreconditionDeferred
      ? { t1_live_db_precondition: T1_LIVE_DB_PRECONDITION_DEFERRED }
      : {}),
  };
  return readmissionContext ? { ...token, ...readmissionContext } : token;
}

function collectCheckedDocs(
  requireDocs: string[],
  tier: LaneTier,
  linearLabels: string[],
): string[] {
  const docs = [
    'docs/05_operations/EXECUTION_TRUTH_MODEL.md',
    'docs/05_operations/LANE_MANIFEST_SPEC.md',
    'docs/05_operations/TRUTH_CHECK_SPEC.md',
    relativeToRoot(LANE_MANIFEST_SCHEMA_PATH),
    relativeToRoot(TRUTH_CHECK_RESULT_SCHEMA_PATH),
  ];
  if (tier === 'T1' || tier === 'T2') {
    docs.push(relativeToRoot(EVIDENCE_BUNDLE_SCHEMA_PATH));
  }
  if (tier === 'T1' || linearLabels.some((label) => /phase ?2/i.test(label))) {
    docs.push('docs/02_architecture/PHASE2_SCHEMA_CONTRACT.md');
  }
  docs.push(...requireDocs);
  return [...new Set(docs)];
}

function checkDoc(
  checkId: string,
  repoRelativePath: string,
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
): void {
  addCheck(
    checkId,
    fs.existsSync(path.join(ROOT, repoRelativePath)) ? 'pass' : 'fail',
    fs.existsSync(path.join(ROOT, repoRelativePath))
      ? `${repoRelativePath} exists`
      : `${repoRelativePath} is missing`,
  );
}

function writeSidecar(resultPath: string, result: PreflightResult): void {
  writeJsonFile(resultPath, result);
}

function writeOutput(result: PreflightResult, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  for (const check of result.checks) {
    console.log(`[${check.status.toUpperCase()}] ${check.id} - ${check.detail}`);
  }
  console.log('');
  console.log('Preflight summary');
  console.log('| Check | Status | Detail |');
  console.log('| --- | --- | --- |');
  for (const check of result.checks) {
    console.log(`| ${check.id} | ${check.status.toUpperCase()} | ${formatTableCell(check.detail)} |`);
  }
  console.log(`VERDICT: ${result.verdict} (${result.checks.length} checks)`);
}

function formatTableCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

function readOptionalFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function readConfiguredEnvValue(key: string): string | undefined {
  let value: string | undefined;
  for (const fileName of ['.env.example', '.env', 'local.env']) {
    const filePath = path.join(ROOT, fileName);
    if (!fs.existsSync(filePath)) {
      continue;
    }
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      const separatorIndex = trimmed.indexOf('=');
      if (separatorIndex === -1) {
        continue;
      }
      const entryKey = trimmed.slice(0, separatorIndex).trim();
      if (entryKey === key) {
        value = trimmed.slice(separatorIndex + 1).trim();
      }
    }
  }
  return value;
}

function parsePorcelainPaths(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const rawPath = line.slice(3).trim();
      const renameTarget = rawPath.split(' -> ').at(-1) ?? rawPath;
      return renameTarget.replace(/^"|"$/g, '');
    });
}

// WORK-2026092622: a repo-minted `WORK-###` lane writes the same two registry
// files as a `UTV2-###` lane, so both namespaces are control-plane dirt. A work
// order under `.ops/work/` is deliberately NOT: it is the lane's contract and
// belongs in the repository, so an untracked one still fails PG2.
export function isLaneRegistryPath(repoRelativePath: string): boolean {
  return (
    /^\.ops\/sync\/(?:UTV2|WORK)-\d+\.yml$/.test(repoRelativePath) ||
    /^docs\/06_status\/lanes\/(?:UTV2|WORK)-\d+\.json$/.test(repoRelativePath)
  );
}

interface BaselineContext {
  checks: CheckResult[];
  repoLaneType?: string | undefined;
  laneFlags?: string[];
}

function baselineBlockers(issueId: string, tier: LaneTier, checks: CheckResult[]): string[] {
  if (tier !== 'T2' || !isRepoOwnedWorkId(issueId)) return [];
  return checks.filter(({ id, status }) =>
    (id === 'PE1' && status === 'infra_error') ||
    ((id === 'PE3' || id === 'PE4') && status === 'fail'),
  ).map(({ id }) => id);
}

function fastBaselineAllowed(
  issueId: string, tier: LaneTier, linearLabels: string[],
  { checks, repoLaneType, laneFlags = [] }: BaselineContext, waived: ReadonlySet<string>,
): boolean {
  if (tier === 'T3') {
    return true;
  }
  if (tier !== 'T2') {
    return false;
  }
  if (isRepoOwnedWorkId(issueId)) {
    return !!repoLaneType && ['governance', 'hygiene', 'verification', 'delivery-ui'].includes(repoLaneType)
      && (!laneFlags.length || (laneFlags.length === 1 && laneFlags[0] === repoLaneType))
      && ['PL1', 'PL2', 'PL4'].every((id) => !waived.has(id)
        && checks.some((check) => check.id === id && check.status === 'pass'));
  }
  const normalizedLabels = linearLabels.map((label) => label.toLowerCase().replace(/^area:/, '').replace(/^kind:/, '').replace(/^lane:/, ''));
  return normalizedLabels.some((label) =>
    ['governance', 'tooling', 'hygiene', 'verification', 'delivery-ui', 'delivery/ui', 'proof'].includes(label),
  );
}

export function validateDocsOnlyFastPath(
  tier: LaneTier,
  docsOnlyFastPath: boolean,
  candidateFiles: string[],
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
): void {
  if (!docsOnlyFastPath) {
    addCheck('PF1', 'skip', 'T3 docs-only fast path not requested');
    return;
  }

  if (tier !== 'T3') {
    addCheck('PF1', 'fail', '--docs-only-fast-path is restricted to T3 lanes');
    return;
  }

  if (candidateFiles.length === 0) {
    addCheck('PF1', 'fail', '--docs-only-fast-path requires at least one --files path');
    return;
  }

  const nonDocsFiles = candidateFiles.filter((filePath) => !isDocsOnlyFastPathFile(filePath));
  if (nonDocsFiles.length > 0) {
    addCheck(
      'PF1',
      'fail',
      `--docs-only-fast-path allows only docs/status paths; rejected: ${nonDocsFiles.join(', ')}`,
    );
    return;
  }

  addCheck('PF1', 'pass', 'T3 docs-only fast path scope is limited to docs/status paths');
}

// UTV2-1884: `docs/03_product/**` carries product intent and brand assets.
// CLAUDE.md states that product intent docs "add no check, no approval artifact
// and no lane type", so running the full local type-check and test suite before
// such a lane may open duplicates work CI performs anyway. `docs/05_operations/`
// and `docs/mission/` are deliberately NOT admitted: intent.md requires that
// "a document that changes security or approval policy still requires
// substantive review", and proportionality cuts both ways.
export function isDocsOnlyFastPathFile(repoRelativePath: string): boolean {
  const normalized = normalizeRepoRelativePath(repoRelativePath);
  return (
    normalized.startsWith('docs/06_status/') ||
    normalized.startsWith('docs/03_product/') ||
    (normalized.startsWith('.claude/commands/') && normalized.endsWith('.md'))
  );
}

function credentialQuotesLookSuspicious(raw: string): boolean {
  return raw
    .split(/\r?\n/)
    .some((line) => /(?:TOKEN|KEY|SECRET)=['"][^'"]+['"]$/.test(line.trim()));
}

function matchesEngine(version: string, range: string): boolean {
  if (!range.startsWith('>=')) {
    return version.length > 0;
  }
  return compareVersions(version, range.slice(2)) >= 0;
}

function compareVersions(left: string, right: string): number {
  const leftParts = left.split('.').map((entry) => Number.parseInt(entry, 10) || 0);
  const rightParts = right.split('.').map((entry) => Number.parseInt(entry, 10) || 0);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (delta !== 0) {
      return delta;
    }
  }
  return 0;
}

async function fetchLinearIssue(
  issueId: string,
  token: string,
  addCheck: (id: string, status: CheckResult['status'], detail: string) => void,
): Promise<LinearIssueRecord | null> {
  try {
    const payload = await fetchJson<{
      data?: { issue: LinearIssueRecord | null };
      errors?: Array<{ message?: string }>;
    }>('https://api.linear.app/graphql', {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: `
          query PreflightIssue($id: String!) {
            issue(id: $id) {
              id
              identifier
              title
              description
              state { name }
              labels(first: 20) { nodes { name } }
            }
          }
        `,
        variables: { id: issueId },
      }),
    });
    if (payload.errors?.length) {
      const message = payload.errors.map((entry) => entry.message ?? 'Unknown Linear error').join('; ');
      if (/entity not found|not found/i.test(message)) {
        addCheck('PL1', 'fail', `Linear issue not found: ${issueId}`);
        return null;
      }
      throw new Error(message);
    }
    if (!payload.data?.issue) {
      addCheck('PL1', 'fail', `Linear issue not found: ${issueId}`);
      return null;
    }
    addCheck('PL1', 'pass', `Linear issue ${issueId} exists`);
    return payload.data.issue;
  } catch (error) {
    addCheck('PL1', 'infra_error', error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * UTV2-1845: distinguishes the documented containment placeholder from a real Supabase host.
 *
 * `local.env` declares itself `# CONTAINMENT PLACEHOLDER -- NOT production credentials` and sets
 * `SUPABASE_URL=http://127.0.0.1:1`, deliberately pointing every client at an unroutable address so
 * no local run can reach a real database. PT1's ping is therefore *designed* to fail here, and
 * reporting that as `infra_error` reports a policy state as a broken dependency.
 *
 * The test is exact, not heuristic: it matches only loopback and unspecified hosts, which no
 * Supabase project URL can be. A real host that happens to be unreachable still fails the ping and
 * is still reported as `infra_error`, which is the inversion this predicate must not break.
 */
export function isContainmentPlaceholderSupabaseUrl(supabaseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(supabaseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }

  // URL() preserves the brackets on an IPv6 literal.
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;

  if (bare === 'localhost' || bare === '::1' || bare === '::' || bare === '0.0.0.0') {
    return true;
  }

  return /^127(?:\.\d{1,3}){3}$/.test(bare);
}

async function runSupabaseHealthPing(
  supabaseUrl: string,
  serviceRoleKey: string,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const response = await fetchJson<unknown>(`${supabaseUrl}/rest/v1/picks?select=id&limit=1`, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
    });
    return {
      ok: Array.isArray(response),
      detail: 'Supabase service role credential validated via read health ping',
    };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

async function fetchJson<T>(url: string, init: RequestInit): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(url, {
        ...init,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }
      return (await response.json()) as T;
    } catch (error) {
      lastError = error;
      if (attempt === 1) {
        break;
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error(`Request failed for ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

function runCommand(command: string, args: string[]): {
  ok: boolean;
  stdout: string;
  detail: string;
} {
  const child = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', command, ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: 'pipe',
        maxBuffer: RUN_COMMAND_MAX_BUFFER_BYTES,
      })
    : spawnSync(command, args, {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: 'pipe',
        maxBuffer: RUN_COMMAND_MAX_BUFFER_BYTES,
      });
  if (child.error) {
    return {
      ok: false,
      stdout: '',
      detail: child.error.message,
    };
  }
  return {
    ok: child.status === 0,
    stdout: (child.stdout ?? '').trim(),
    detail: child.status === 0
      ? `${command} ${args.join(' ')} passed`
      : `${command} ${args.join(' ')} failed: ${(child.stderr ?? '').trim() || (child.stdout ?? '').trim() || 'unknown error'}`,
  };
}
