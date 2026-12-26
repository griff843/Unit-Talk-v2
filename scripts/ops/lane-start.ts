import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  prepareLaneExecutionDirectory,
  validateExecutionCwd,
} from './lane-execution.js';
import {
  defaultLeaseOwner,
  readAllLeases,
  releaseLease,
  reserveLease,
  sweepTerminalLaneLeases,
  SWEEPABLE_LANE_STATUSES,
  type LaneStatusReading,
  type TerminalLeaseSweepResult,
} from './lease-registry.js';
import { readMergeLock } from './merge-mutex.js';
import { evaluateSubstrate, gatherSubstrateFacts } from './substrate-guard.js';
import { requireDelegationActive } from './delegation-state.js';
import { assertSingleIssueArgs } from './cli-args-guard.js';
import {
  activeManifestOverlap,
  branchExists,
  createBranchAndWorktree,
  createManifest,
  currentHeadSha,
  defaultProofPaths,
  emitJson,
  git,
  issueToManifestPath,
  isReadmissionHistory,
  type LaneManifest,
  manifestExists,
  normalizeFileScope,
  normalizeRepoRelativePath,
  normalizeRepoRelativePaths,
  parseArgs,
  resolveActiveLaneManifests,
  type ActiveLaneDiscovery,
  readManifest,
  readManifestAtRef,
  readConfiguredEnvValue,
  resolveTrackerRef,
  relativeToRoot,
  requireIssueId,
  requireVerificationTarget,
  validateBranchName,
  validatePreflightToken,
  validateTier,
  worktreeExists,
  worktreePathForBranch,
  writeManifest,
  ROOT,
  type CanonicalLaneType,
  type LaneExecutor,
  type LaneManifestStatus,
  type LaneTier,
  type PreflightToken,
} from './shared.js';
import { getEffectiveConfig, loadConcurrencyConfig } from './concurrency-config.js';
import { resolveModelProfile, type ModelRoutingBlock } from './model-routing.js';
// checkConcurrencyLimits() is the real, fail-closed mechanical authority for lane
// admission -- it lives in concurrency-rules.ts (not here) so that lane-maximizer.ts's
// advisory wave planner can import and call the exact same implementation instead of
// carrying a second, textually-divergent copy of the same rules. Re-exported below so
// every existing caller of `./lane-start.js`'s checkConcurrencyLimits/ConcurrencyViolation/
// IncomingLaneScope (e.g. concurrency-simulation.test.ts) keeps working unchanged.
export { checkConcurrencyLimits } from './concurrency-rules.js';
export type { ConcurrencyViolation, IncomingLaneScope } from './concurrency-rules.js';
import { checkConcurrencyLimits } from './concurrency-rules.js';
import { coadmissionReceiptPath, resolveRuntimeCoadmission } from './runtime-coadmission.js';
import {
  persistTaskContractToRoots,
  resolveTaskContractAcrossRoots,
  TaskContractConflictError,
  type TaskContract,
} from './execution-packet.js';
export { captureOrReadTaskContract, fetchLinearTaskSource } from './execution-packet.js';
// One conflict rule for the whole system. lane-start and the dispatch packet
// path previously carried separate copies; only lane-start's refused.
export {
  readValidTaskContractAt,
  syncContentForDestination,
  TaskContractConflictError as LaneContractConflictError,
} from './execution-packet.js';
import {
  BOOTSTRAP_AUTHORIZATIONS_PATH,
  buildBootstrapAdmissionReceipt,
  evaluateBootstrapAuthorization,
  partitionViolations,
  readAuthorizationsFromMain,
  resolveAuthorizationSourceSha,
  type BootstrapAuthorization,
} from './bootstrap-authorization.js';

const CANONICAL_LANE_TYPES: CanonicalLaneType[] = [
  'runtime',
  'modeling',
  'verification',
  'hygiene',
  'migration',
  'governance',
  'delivery-ui',
  'data-canonical',
];

const LEGACY_EXECUTOR_MAP: Record<string, LaneExecutor> = {
  claude: 'claude',
  'codex-cli': 'codex-cli',
  'codex-cloud': 'codex-cloud',
  codex: 'codex-cli',
};

export interface ExistingBranchReadmissionToken extends PreflightToken {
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

export interface ReadmissionTokenRequest {
  issueId: string;
  branch: string;
  tier: string;
  laneType: CanonicalLaneType;
  executor: LaneExecutor;
  fileScope: string[];
  currentMainSha: string;
  currentBranchSha: string;
  openPrNumber: number;
  openPrBaseRef: string;
}

export function validateReadmissionTokenRequest(
  token: ExistingBranchReadmissionToken,
  request: ReadmissionTokenRequest,
): string[] {
  const errors: string[] = [];
  if (token.mode !== 'existing-branch-readmission') errors.push('token mode is not existing-branch readmission');
  if (token.issue_id !== request.issueId) errors.push('token issue does not match request');
  if (token.branch !== request.branch) errors.push('token branch does not match request');
  if (token.tier !== request.tier) errors.push('token tier does not match request');
  if (token.requested_lane_type !== request.laneType) errors.push('token lane type does not match request');
  if (token.executor !== request.executor) errors.push('token executor does not match request');
  if (!Array.isArray(token.file_scope) || !sameStrings(token.file_scope, request.fileScope)) {
    errors.push('token file scope does not match request');
  }
  if (token.origin_main_sha !== request.currentMainSha || token.head_sha !== request.currentMainSha) {
    errors.push('main head changed after preflight');
  }
  if (token.branch_head_sha !== request.currentBranchSha) {
    errors.push('branch head changed after preflight');
  }
  if (token.open_pr_number !== request.openPrNumber) errors.push('open PR identity changed after preflight');
  if (token.open_pr_base_ref !== request.openPrBaseRef || token.open_pr_base_ref !== 'main') {
    errors.push('open PR base ref changed after preflight');
  }
  if (
    token.no_worktree !== true ||
    token.no_active_lease !== true ||
    token.no_active_merge_mutex !== true
  ) {
    errors.push('token absence proofs are incomplete');
  }
  return errors;
}

function sameStrings(left: string[], right: string[]): boolean {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

// Paths that require serialized (singleton) execution — parallel dispatch is invalid
// unless --singleton-approved is explicitly passed.
const SINGLETON_ONLY_PREFIXES = [
  'supabase/migrations/',
  'packages/contracts/src/',
  'packages/domain/src/',
  'apps/worker/',
  '.github/workflows/',
];

const SINGLETON_ONLY_FILES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'packages/db/src/lifecycle.ts',
  'packages/db/src/repositories.ts',
  'packages/db/src/runtime-repositories.ts',
  'apps/api/src/distribution-service.ts',
  'apps/api/src/auth.ts',
  'packages/db/src/database.types.ts',
]);

export function isSingletonPath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  return (
    SINGLETON_ONLY_FILES.has(normalized) ||
    SINGLETON_ONLY_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

function isDocsOnlyFastPathFile(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  return (
    normalized.startsWith('docs/06_status/') ||
    (normalized.startsWith('.claude/commands/') && normalized.endsWith('.md'))
  );
}

/**
 * Exported so the token plumbing has a positive control. Every lane-start E2E
 * test is deliberately offline with both variables stripped, so nothing
 * otherwise proves this function can read a configured token at all -- a
 * mutation returning `''` unconditionally survived a 21-mutation battery.
 */
export function linearTaskToken(): string {
  return (
    readConfiguredEnvValue('LINEAR_API_TOKEN') ||
    readConfiguredEnvValue('LINEAR_API_KEY') ||
    ''
  );
}

// ── WORK-2026092608: a lane that can close the first time ────────────────────

/**
 * The proof files lane-start scaffolds. `evidence.json` is deliberately absent:
 * its generator is `ops:proof-generate` (buildEvidenceSkeleton), which needs the
 * lane's execution SHA -- a fact that does not exist until the work is done.
 */
export const SCAFFOLDED_PROOF_FILES = ['diff-summary.md', 'verification.md'] as const;
export type ScaffoldedProofFile = (typeof SCAFFOLDED_PROOF_FILES)[number];

/**
 * An honest, unfilled proof template.
 *
 * It carries the merge-SHA anchors the post-merge rebinder rewrites
 * (`MERGE_SHA:` / `Merge SHA:` / `## Merge SHA Binding`) and nothing else a gate
 * could mistake for evidence: no SHA, no command names, no checked assertion and
 * no fenced block. An unfilled scaffold therefore still fails the content gates
 * (P12-P14, the Executor Result Validation EVIDENCE fence check) until the
 * executor writes real results into it. It also avoids every token the proof
 * gates reject as unfinished text.
 */
export function buildProofScaffold(issueId: string, tier: LaneTier, file: ScaffoldedProofFile): string {
  if (file === 'diff-summary.md') {
    return [
      `# Diff summary: ${issueId}`,
      '',
      '> Scaffolded by `ops:lane-start`. Replace this note with the files this lane changed',
      '> and why. Until then this file records nothing.',
      '',
      '| File | Change |',
      '|---|---|',
      '',
      '## SHA Binding',
      '',
      'Merge SHA: pending merge',
      'PR: pending',
      '',
    ].join('\n');
  }
  return [
    `# PROOF: ${issueId}`,
    '',
    'MERGE_SHA: pending merge',
    '',
    '> Scaffolded by `ops:lane-start`. Nothing below has been run. Record each command',
    '> actually executed and its real result before review. `post-merge-lane-close.yml`',
    '> binds the merge SHA; never write one here by hand.',
    '',
    `Issue: ${issueId}`,
    `Tier: ${tier}`,
    'result: not_run',
    '',
    '## ASSERTIONS:',
    '',
    '- [ ] (state each behavior this lane proves, and the test that proves it)',
    '',
    '## EVIDENCE:',
    '',
    '(paste measured output here, in fenced blocks)',
    '',
    '## Verification',
    '',
    '(record every verification command run on the final code commit, with its real result)',
    '',
    '## Merge SHA Binding',
    '',
    'Merge SHA: pending merge',
    'PR: pending',
    '',
  ].join('\n');
}

/**
 * Writes the proof scaffolds a lane declares into `proofDir`. A file that
 * already exists is authored work and is never touched. Returns the
 * repo-relative paths it created, so the caller commits exactly those.
 */
export function scaffoldLaneProofFiles(input: {
  proofDir: string;
  issueId: string;
  tier: LaneTier;
  expectedProofPaths: string[];
}): string[] {
  const declared = new Set(input.expectedProofPaths.map((proofPath) => path.posix.basename(proofPath)));
  fs.mkdirSync(input.proofDir, { recursive: true });
  const created: string[] = [];
  for (const file of SCAFFOLDED_PROOF_FILES) {
    if (!declared.has(file)) continue;
    const absolutePath = path.join(input.proofDir, file);
    if (fs.existsSync(absolutePath)) continue;
    fs.writeFileSync(absolutePath, buildProofScaffold(input.issueId, input.tier, file), 'utf8');
    created.push(`docs/06_status/proof/${input.issueId}/${file}`);
  }
  return created;
}

export type TrackerTransitionResult =
  | { status: 'skipped'; reason: string }
  | { status: 'already_started'; tracker_ref: string; state: string }
  | { status: 'advanced'; tracker_ref: string; from: string; to: string }
  | { status: 'warning'; tracker_ref: string | null; reason: string };

/** The started-type workflow state lane-start moves a tracker issue into. */
export function trackerStartStateName(executor: LaneExecutor): string {
  return executor === 'claude' ? 'In Claude' : 'In Codex';
}

export type TrackerRunner = (
  command: string,
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding,
) => Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error'>;

function trackerGraphql(
  runner: TrackerRunner,
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Record<string, unknown> {
  if (/\r|\n/u.test(token)) {
    throw new Error('Linear API token contains an invalid newline');
  }
  const result = runner(
    'curl',
    [
      '--config',
      '-',
      '--fail-with-body',
      '--silent',
      '--show-error',
      '--request',
      'POST',
      'https://api.linear.app/graphql',
      '--header',
      'Content-Type: application/json',
      '--data-binary',
      JSON.stringify({ query, variables }),
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 15_000,
      input: `header = "Authorization: ${token.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"\n`,
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(result.error?.message ?? (String(result.stderr ?? '').trim() || `curl exit ${result.status}`));
  }
  const payload = JSON.parse(String(result.stdout ?? '{}')) as {
    data?: Record<string, unknown>;
    errors?: Array<{ message?: string }>;
  };
  if (payload.errors?.length) {
    throw new Error(payload.errors.map((entry) => entry.message ?? 'unknown Linear error').join('; '));
  }
  return payload.data ?? {};
}

/**
 * Best-effort: move a lane's tracker issue into its executor's started state.
 *
 * WHY. Closeout's L3 refuses a lane whose issue is still `unstarted`, and
 * nothing moved it -- only lane-close ever wrote the tracker, and only to Done.
 * A lane that forgot the manual transition failed closeout after merge
 * (UTV2-1954 needed two attempts).
 *
 * BOUNDS. Tracker sync is optional and non-blocking (intent.md, tracker
 * independence). This never throws: a lane with no tracker issue is skipped, and
 * a missing credential, network failure, or unexpected workflow is returned as a
 * warning. It only ever moves an issue OUT of an unstarted type (backlog,
 * unstarted, triage) and never touches one that is started, completed or
 * canceled. L3 itself is unchanged.
 */
export function advanceTrackerIssueOnStart(input: {
  manifest: { issue_id: string; tracker_ref?: string | null };
  executor: LaneExecutor;
  token: string;
  runner?: TrackerRunner;
}): TrackerTransitionResult {
  const trackerRef = resolveTrackerRef(input.manifest);
  if (!trackerRef) {
    return { status: 'skipped', reason: `${input.manifest.issue_id} has no tracker issue` };
  }
  if (!input.token.trim()) {
    return {
      status: 'warning',
      tracker_ref: trackerRef,
      reason: 'no Linear credential (LINEAR_API_TOKEN/LINEAR_API_KEY); tracker state left unchanged',
    };
  }
  const runner: TrackerRunner = input.runner ?? ((command, args, options) => spawnSync(command, args, options));
  const target = trackerStartStateName(input.executor);
  try {
    const issueData = trackerGraphql(
      runner,
      input.token,
      `query LaneStartIssue($id: String!) {
        issue(id: $id) {
          id
          identifier
          state { id name type }
          team { states { nodes { id name type } } }
        }
      }`,
      { id: trackerRef },
    );
    const issue = issueData['issue'] as
      | {
          id?: string;
          identifier?: string;
          state?: { name?: string; type?: string } | null;
          team?: { states?: { nodes?: Array<{ id?: string; name?: string; type?: string }> } } | null;
        }
      | null
      | undefined;
    if (!issue?.id || (issue.identifier ?? '').toUpperCase() !== trackerRef) {
      return { status: 'warning', tracker_ref: trackerRef, reason: 'tracker issue not found or identity mismatch' };
    }
    const currentName = issue.state?.name ?? 'Unknown';
    const currentType = (issue.state?.type ?? '').toLowerCase();
    if (currentType === 'started') {
      return { status: 'already_started', tracker_ref: trackerRef, state: currentName };
    }
    if (!['backlog', 'unstarted', 'triage'].includes(currentType)) {
      return {
        status: 'warning',
        tracker_ref: trackerRef,
        reason: `issue is in ${currentName} (type ${currentType || 'unknown'}); lane-start only advances an unstarted issue`,
      };
    }
    const targetState = (issue.team?.states?.nodes ?? []).find(
      (state) => state.name === target && (state.type ?? '').toLowerCase() === 'started',
    );
    if (!targetState?.id) {
      return {
        status: 'warning',
        tracker_ref: trackerRef,
        reason: `the issue's team has no started-type "${target}" state`,
      };
    }
    const updateData = trackerGraphql(
      runner,
      input.token,
      `mutation LaneStartIssueUpdate($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) { success }
      }`,
      { id: issue.id, input: { stateId: targetState.id } },
    );
    const update = updateData['issueUpdate'] as { success?: boolean } | undefined;
    if (!update?.success) {
      return { status: 'warning', tracker_ref: trackerRef, reason: 'Linear reported issueUpdate success=false' };
    }
    return { status: 'advanced', tracker_ref: trackerRef, from: currentName, to: target };
  } catch (error) {
    return {
      status: 'warning',
      tracker_ref: trackerRef,
      reason: `tracker transition failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Reads a lane's status for the lease sweep: `origin/main` first, because a
 * closeout that ran in CI is recorded there and not in this checkout, then the
 * local manifest. A local manifest that is still live (not `merged`, not
 * terminal) wins over a terminal one on main: a lane reopened here must keep its lease even though its previous
 * closeout reads `done` on main. Anything unreadable resolves to null, which
 * the sweep treats as "keep the lease".
 */
export function readLaneStatusForLeaseSweep(
  issueId: string,
  readers: {
    atMain?: (issueId: string) => LaneManifestStatus | null;
    local?: (issueId: string) => LaneManifestStatus | null;
  } = {},
): LaneStatusReading | null {
  const atMain =
    readers.atMain ?? ((id: string) => readManifestAtRef(id, 'origin/main')?.manifest.status ?? null);
  const local = readers.local ?? ((id: string) => (manifestExists(id) ? readManifest(id).status : null));

  let localStatus: LaneManifestStatus | null;
  try {
    localStatus = local(issueId);
  } catch {
    return null;
  }
  // `merged` is the state a CI closeout advances from, so a local `merged`
  // beside a terminal main is a stale copy, not a live lane.
  if (localStatus && localStatus !== 'merged' && !SWEEPABLE_LANE_STATUSES.has(localStatus)) {
    return { status: localStatus, source: 'local manifest' };
  }
  try {
    const mainStatus = atMain(issueId);
    if (mainStatus) {
      return { status: mainStatus, source: 'origin/main' };
    }
  } catch {
    // fall through to the local manifest
  }
  return localStatus ? { status: localStatus, source: 'local manifest' } : null;
}

function runLeaseSweep(): TerminalLeaseSweepResult {
  try {
    return sweepTerminalLaneLeases({
      readLaneStatus: readLaneStatusForLeaseSweep,
      actor: 'ops:lane-start',
    });
  } catch (error) {
    return {
      released: [],
      retained: [],
      warnings: [`lease sweep failed: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
}

function runTrackerStartTransition(
  manifest: { issue_id: string; tracker_ref?: string | null },
  executor: LaneExecutor,
): TrackerTransitionResult {
  const result = advanceTrackerIssueOnStart({ manifest, executor, token: linearTaskToken() });
  if (result.status === 'warning') {
    process.stderr.write(`[lane-start] warning: tracker not advanced: ${result.reason}\n`);
  }
  return result;
}

/**
 * Where a lane's contract came from. `linear-capture` is the only value that
 * means the network was touched.
 */
export interface LaneContractResolution {
  contract: TaskContract;
  fetched: boolean;
  source: 'lane-worktree' | 'control-checkout' | 'linear-capture';
}

/**
 * Roots to search for the lane's task contract, in precedence order.
 *
 * The lane's OWN copy must come first: it is the one the executor reads, and a
 * readmitted branch carries a contract the control checkout may not have (or
 * may have an older copy of). Reversing this silently serves main's contract to
 * a branch -- the second half of the finding-1 defect, and the half that had no
 * control until an independent review reversed the order and watched the suite
 * stay green.
 *
 * It is a named function so the ORDER itself can be asserted, rather than being
 * an inline ternary whose only witness is a fixture that seeds one root.
 */
export function laneContractRoots(worktreePath: string | null): string[] {
  return worktreePath && worktreePath !== ROOT ? [worktreePath, ROOT] : [ROOT];
}

/**
 * Resolve the lane's work order WITHOUT making Linear a dependency of every
 * resume. A lane that already holds a valid contract reuses it verbatim; only a
 * lane with no valid contract anywhere performs one bounded capture. That
 * capture is the sole network call, and it happens before any lease, worktree
 * or manifest mutation, so a Linear failure leaves lane state untouched.
 *
 * Delegates to the shared resolver so lane-start and the dispatch packet path
 * cannot drift apart on what counts as a conflict.
 */
export function resolveLaneTaskContract(
  issueId: string,
  worktreePath: string | null,
  token: string,
  runner: typeof spawnSync = spawnSync,
): LaneContractResolution {
  // The lane's own copy wins when both agree: it is the one the executor reads.
  const roots = laneContractRoots(worktreePath);
  const resolved = resolveTaskContractAcrossRoots(issueId, roots, token, runner);
  const source: LaneContractResolution['source'] = resolved.fetched
    ? 'linear-capture'
    : roots[resolved.rootIndex] === ROOT
      ? 'control-checkout'
      : 'lane-worktree';
  return { contract: resolved.contract, fetched: resolved.fetched, source };
}

/**
 * Whether to capture the lane's task contract BEFORE the worktree exists.
 *
 * A readmitted branch already carries its own contract, and the pre-checkout
 * pass cannot see it -- the worktree does not exist yet -- so that pass could
 * only reach the control checkout or the network. For a branch carrying its
 * own contract that is both wrong and, under containment with no token, fatal
 * (see the G3 inversion). Readmission therefore captures nothing here and
 * resolves once, after checkout.
 *
 * This lives in its own function so the rule can be asserted by CALLING it and
 * observing that no capture occurs, rather than by grepping this file for the
 * shape of a ternary -- a source-text assertion survives any reformatting and
 * proves nothing about behaviour.
 */
export function resolveReadmissionContract(
  readmitExistingBranch: boolean,
  issueId: string,
  token: string,
  resolve: (
    id: string,
    worktreePath: string | null,
    t: string,
  ) => LaneContractResolution = resolveLaneTaskContract,
): LaneContractResolution | null {
  if (readmitExistingBranch) return null;
  return resolve(issueId, null, token);
}

/** Persist one contract to every root, each merged against its own record. */
export function persistLaneTaskContract(
  issueId: string,
  contract: TaskContract,
  roots: string[],
): void {
  persistTaskContractToRoots(issueId, contract, roots);
}

export function buildPnpmStateEnv(cwd: string): NodeJS.ProcessEnv {
  const stateRoot = path.join(cwd, '.out', 'pnpm-state');
  const dirs = {
    home: path.join(stateRoot, 'home'),
    cache: path.join(stateRoot, 'cache'),
    state: path.join(stateRoot, 'state'),
    corepack: path.join(stateRoot, 'corepack'),
  };

  for (const dir of Object.values(dirs)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return {
    ...process.env,
    PNPM_HOME: dirs.home,
    COREPACK_HOME: dirs.corepack,
    NPM_CONFIG_CACHE: dirs.cache,
    NPM_CONFIG_STATE_DIR: dirs.state,
    npm_config_cache: dirs.cache,
    npm_config_state_dir: dirs.state,
  };
}

function prepareLaneWithIsolatedPnpm(worktreePath: string, fileScope: string[]) {
  return prepareLaneExecutionDirectory({
    cwd: worktreePath,
    fileScope,
    runner: (command, args, options) => spawnSync(command, args, {
      ...options,
      env: buildPnpmStateEnv(worktreePath),
    }),
  });
}

/**
 * Link env files from the main worktree into a newly-created lane worktree.
 * Non-fatal: if link-worktree-env.ts is missing or errors, we warn and continue
 * so that lane creation itself is not blocked.
 */
function linkWorktreeEnv(worktreePath: string): void {
  const scriptPath = path.join(ROOT, 'scripts', 'link-worktree-env.ts');
  if (!fs.existsSync(scriptPath)) {
    process.stderr.write(`[lane-start] warn: link-worktree-env.ts not found at ${scriptPath}; skipping env link\n`);
    return;
  }
  const result = spawnSync(
    'npx',
    ['tsx', scriptPath, worktreePath],
    { cwd: ROOT, stdio: 'pipe', encoding: 'utf8', shell: process.platform === 'win32' },
  );
  if (result.error) {
    process.stderr.write(`[lane-start] warn: link-worktree-env failed: ${result.error.message}\n`);
    return;
  }
  if (result.status !== 0) {
    process.stderr.write(`[lane-start] warn: link-worktree-env exited ${result.status ?? 1}:\n${result.stderr ?? ''}\n`);
    return;
  }
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
}

interface FileSnapshot {
  path: string;
  existed: boolean;
  content: string;
}

interface ExactOpenPr {
  number: number;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } | null };
}

function snapshotFile(filePath: string): FileSnapshot {
  return {
    path: filePath,
    existed: fs.existsSync(filePath),
    content: fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '',
  };
}

function restoreFile(snapshot: FileSnapshot): void {
  if (snapshot.existed) {
    fs.mkdirSync(path.dirname(snapshot.path), { recursive: true });
    fs.writeFileSync(snapshot.path, snapshot.content, 'utf8');
  } else if (fs.existsSync(snapshot.path)) {
    fs.rmSync(snapshot.path, { force: true });
  }
}

export function mirrorPreflightTokenToWorktree(
  sourceTokenPath: string,
  tokenRelativePath: string,
  worktreePath: string,
): string {
  if (!fs.existsSync(sourceTokenPath) || !fs.statSync(sourceTokenPath).isFile()) {
    throw new Error(`validated preflight token is unavailable: ${sourceTokenPath}`);
  }
  const normalizedTokenPath = normalizeRepoRelativePath(tokenRelativePath);
  if (normalizedTokenPath !== tokenRelativePath) {
    throw new Error(`preflight token path is not canonical: ${tokenRelativePath}`);
  }
  const destinationTokenPath = path.join(worktreePath, normalizedTokenPath);
  fs.mkdirSync(path.dirname(destinationTokenPath), { recursive: true });
  fs.copyFileSync(sourceTokenPath, destinationTokenPath);
  if (
    !fs.existsSync(destinationTokenPath) ||
    fs.readFileSync(destinationTokenPath, 'utf8') !== fs.readFileSync(sourceTokenPath, 'utf8')
  ) {
    throw new Error(`failed to mirror preflight token into reconstructed worktree: ${tokenRelativePath}`);
  }
  return destinationTokenPath;
}

function branchContainsExactIssue(branch: string, issueId: string): boolean {
  const escaped = issueId.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[/_-])${escaped}(?:$|[/_-])`).test(branch.toLowerCase());
}

type ReadmissionScopePathKind = 'file' | 'directory';

export function findMissingReadmissionScopePaths(
  fileScope: string[],
  existsAtTarget: (repoRelativePath: string, kind: ReadmissionScopePathKind) => boolean,
): string[] {
  return fileScope.filter((filePath) => {
    if (filePath.startsWith('docs/06_status/proof/')) {
      return false;
    }
    const directoryGlob = filePath.endsWith('/**');
    const targetPath = directoryGlob ? filePath.slice(0, -3) : filePath;
    return !existsAtTarget(targetPath, directoryGlob ? 'directory' : 'file');
  });
}

function assertReadmissionScopeExistsAtRef(sourceRef: string, fileScope: string[]): void {
  const missing = findMissingReadmissionScopePaths(fileScope, (repoRelativePath, kind) => {
    const object = git(['cat-file', '-t', `${sourceRef}:${repoRelativePath}`]);
    return object.ok && object.stdout === (kind === 'directory' ? 'tree' : 'blob');
  });
  if (missing.length > 0) {
    throw new Error(
      `Readmission file scope does not exist on ${sourceRef}: ${missing.join(', ')}`,
    );
  }
}

// Must accept exactly what preflight's isLaneRegistryPath accepts (UTV2- and
// WORK- lane registry state); lane-start.test.ts asserts the two agree.
export function isPermittedControlRegistryPath(filePath: string): boolean {
  const normalized = filePath.trim().replaceAll('\\', '/');
  return (
    /^\.ops\/sync\/(?:UTV2|WORK)-\d+\.yml$/.test(normalized) ||
    /^docs\/06_status\/lanes\/(?:UTV2|WORK)-\d+\.json$/.test(normalized)
  );
}

// Only the preserved branch is authoritative for prior identity. A missing
// path is legitimate, but an unreadable or ambiguous prior is not absence.
function appendReadmissionHistory(manifest: LaneManifest, head: string, openPr: number): void {
  const root = 'docs/06_status/lanes';
  const file = `${manifest.issue_id}.json`;
  const tree = git(['ls-tree', head, '--', `${root}/${file}`, `${root}/parked/${file}`]);
  if (!tree.ok) throw new Error(`Cannot inspect preserved manifest: ${tree.stderr}`);
  if (!tree.stdout) return;
  const blob = /^100(?:644|755) blob ([0-9a-f]{40})\t[^\n]+$/u.exec(tree.stdout);
  if (!blob) throw new Error('Ambiguous or invalid preserved lane manifest');
  const raw = git(['cat-file', 'blob', blob[1]!]);
  if (!raw.ok) throw new Error(`Cannot read preserved lane manifest: ${raw.stderr}`);
  const prior = JSON.parse(raw.stdout) as Partial<LaneManifest> | null;
  if (prior?.issue_id !== manifest.issue_id || prior.branch !== manifest.branch) {
    throw new Error('Preserved lane manifest belongs to another issue or branch');
  }
  const history = prior.readmission_history === undefined ? [] : prior.readmission_history;
  if (!isReadmissionHistory(history)) throw new Error('Invalid preserved readmission_history');
  const previous = history.at(-1);
  if (previous && (previous.worktree_path !== prior.worktree_path || previous.started_at !== prior.started_at)) {
    throw new Error('Preserved readmission_history does not match lane identity');
  }
  const next = [...history, {
    previous_worktree_path: prior.worktree_path,
    previous_started_at: prior.started_at,
    readmitted_at: manifest.started_at,
    worktree_path: manifest.worktree_path,
    started_at: manifest.started_at,
    preserved_head: head,
    open_pr: openPr,
  }];
  if (!isReadmissionHistory(next)) throw new Error('Invalid readmission identity on preserved branch');
  manifest.readmission_history = next;
}

function assertCleanMainControlCheckout(): string {
  const currentBranch = git(['branch', '--show-current']);
  if (!currentBranch.ok || currentBranch.stdout !== 'main') {
    throw new Error(`existing-branch readmission requires the control checkout on main, got ${currentBranch.stdout || '(detached)'}`);
  }
  const status = git(['status', '--porcelain=v1', '--untracked-files=all']);
  if (!status.ok) {
    throw new Error(`unable to validate main checkout cleanliness: ${status.stderr}`);
  }
  const unsafe = status.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.slice(3).replace(/^.* -> /, ''))
    .filter((filePath) => !isPermittedControlRegistryPath(filePath));
  if (unsafe.length > 0) {
    throw new Error(`main control checkout has non-registry changes: ${unsafe.join(', ')}`);
  }
  return currentHeadSha();
}

function resolveExistingBranchSha(branch: string): { sha: string; sourceRef: string; local: boolean } {
  const local = git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
  const sourceRef = local ? `refs/heads/${branch}` : `refs/remotes/origin/${branch}`;
  const result = git(['rev-parse', sourceRef]);
  if (!result.ok || !result.stdout) {
    throw new Error(`existing target branch ${branch} no longer exists locally or on origin`);
  }
  return { sha: result.stdout, sourceRef, local };
}

function branchHasWorktree(branch: string, canonicalPath: string): boolean {
  const worktrees = git(['worktree', 'list', '--porcelain']);
  if (!worktrees.ok) {
    throw new Error(`unable to inspect worktrees: ${worktrees.stderr}`);
  }
  return (
    worktreeExists(canonicalPath) ||
    worktrees.stdout
      .split(/\n\n+/)
      .some((block) => block.split(/\r?\n/).includes(`branch refs/heads/${branch}`))
  );
}

function currentRepository(): string {
  const result = spawnSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  if (result.status !== 0 || !result.stdout.trim()) {
    throw new Error(`unable to resolve current GitHub repository: ${result.stderr || 'unknown error'}`);
  }
  return result.stdout.trim();
}

function exactOpenPullRequest(repository: string, branch: string): ExactOpenPr {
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
    throw new Error(`unable to revalidate open PR: ${result.stderr || 'unknown error'}`);
  }
  const pullRequests = JSON.parse(result.stdout) as ExactOpenPr[];
  if (pullRequests.length !== 1) {
    throw new Error(`expected exactly one open PR for ${branch}, found ${pullRequests.length}`);
  }
  const pullRequest = pullRequests[0]!;
  if (
    pullRequest.head.ref !== branch ||
    pullRequest.head.repo?.full_name !== repository ||
    pullRequest.base.repo?.full_name !== repository
  ) {
    throw new Error('open PR identity or repository changed after preflight');
  }
  // Independent of anything the preflight token claims: a PR that was
  // retargeted away from main between preflight and lane-start must fail
  // closed here too, so a malformed or tampered token cannot substitute for
  // a live re-check of the actual PR.
  if (pullRequest.base.ref !== 'main') {
    throw new Error(`open PR base ref changed after preflight (now ${pullRequest.base.ref})`);
  }
  return pullRequest;
}

function assertNoReadmissionOwnershipState(issueId: string, branch: string, worktreePath: string): void {
  if (branchHasWorktree(branch, worktreePath)) {
    throw new Error(`a worktree appeared for ${branch} after preflight`);
  }
  const lease = readAllLeases().find(
    (candidate) =>
      (candidate.issue_id === issueId || candidate.branch === branch) &&
      (candidate.status === 'active' || candidate.status === 'stale_reclaim_required'),
  );
  if (lease) {
    throw new Error(`an active lease appeared for ${lease.issue_id} after preflight`);
  }
  const mergeLock = readMergeLock();
  if (!mergeLock.ok && mergeLock.code !== 'merge_lock_missing') {
    throw new Error(`merge mutex state is invalid: ${mergeLock.message}`);
  }
  if (
    mergeLock.ok &&
    mergeLock.lock.issue_id === issueId &&
    mergeLock.lock.status !== 'released'
  ) {
    throw new Error(`an active merge mutex appeared for ${issueId} after preflight`);
  }
}

function createWorktreeFromExistingBranch(
  branch: string,
  worktreePath: string,
  branchState: { sha: string; sourceRef: string; local: boolean },
): { localBranchCreated: boolean } {
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  let localBranchCreated = false;
  if (!branchState.local) {
    const createLocal = git(['branch', '--track', branch, branchState.sourceRef]);
    if (!createLocal.ok) {
      throw new Error(`failed to materialize local tracking ref for existing branch: ${createLocal.stderr}`);
    }
    localBranchCreated = true;
  }
  const add = git(['worktree', 'add', worktreePath, branch]);
  if (!add.ok) {
    if (localBranchCreated) {
      git(['branch', '-D', branch]);
    }
    throw new Error(`failed to reconstruct worktree from existing branch: ${add.stderr}`);
  }
  const reconstructedHead = currentHeadSha(worktreePath);
  if (reconstructedHead !== branchState.sha) {
    git(['worktree', 'remove', '--force', worktreePath]);
    if (localBranchCreated) {
      git(['branch', '-D', branch]);
    }
    throw new Error(`reconstructed worktree head mismatch: expected ${branchState.sha}, got ${reconstructedHead}`);
  }
  return { localBranchCreated };
}

function removeReadmissionWorktree(
  branch: string,
  worktreePath: string,
  localBranchCreated: boolean,
): void {
  if (worktreeExists(worktreePath)) {
    git(['worktree', 'remove', '--force', worktreePath]);
  }
  if (localBranchCreated && branchExists(branch)) {
    git(['branch', '-D', branch]);
  }
}

function main(): void {
  const { positionals, flags, bools } = parseArgs(process.argv.slice(2));
  const issueId = requireIssueId(positionals[0] ?? '');
  const tierInput = flags.get('tier')?.at(-1);
  const branch = flags.get('branch')?.at(-1);
  const laneType = flags.get('lane-type')?.at(-1);
  const fileArgs = flags.get('files') ?? [];
  const docsOnlyFastPath = bools.has('docs-only-fast-path') || flags.has('docs-only-fast-path');
  const readmitExistingBranch =
    bools.has('readmit-existing-branch') || flags.has('readmit-existing-branch');

  try {
    // UTV2-1546: delegation kill switch. Independent of, and prior to, every
    // other check in this function -- including argument validation -- so a
    // suspended (or missing/malformed) delegation state refuses a new lane
    // start even when the caller's flags are otherwise incomplete or invalid.
    // Nothing below this point has run yet: no lease reservation
    // (reserveLease), no worktree creation (createBranchAndWorktree), no
    // manifest write (createManifest/writeManifest). This is a governance
    // brake against runaway automation, not a security boundary -- see
    // delegation-state.ts's doc comment.
    const delegationCheck = requireDelegationActive('lane-start');
    if (!delegationCheck.ok) {
      emitJson({
        ok: false,
        code: 'delegation_suspended',
        message: delegationCheck.message,
      });
      process.exit(1);
    }

    // WORK-2026103010: refuse leftover positionals and comma-joined --files before
    // any lease or worktree, so a malformed scope is never pinned into the lock.
    assertSingleIssueArgs(positionals, flags);

    const missing: string[] = [];
    if (!tierInput) {
      missing.push('--tier');
    }
    if (!branch) {
      missing.push('--branch');
    }
    if (!laneType && !docsOnlyFastPath) {
      missing.push('--lane-type');
    }
    if (readmitExistingBranch && !flags.get('executor')?.at(-1)) {
      missing.push('--executor');
    }
    if (fileArgs.length === 0) {
      missing.push('--files (repeatable, at least one required)');
    }
    if (missing.length > 0) {
      throw new Error(
        `Missing required argument(s): ${missing.join(', ')}. ` +
          `Example: pnpm ops:lane-start ${issueId || 'UTV2-123'} --tier T2 --branch codex/utv2-123-example ` +
          `--lane-type <type> --files path/to/file.ts [--files path/to/other.ts]. ` +
          `Valid --lane-type values: ${CANONICAL_LANE_TYPES.join(', ')} (or legacy: ${Object.keys(LEGACY_EXECUTOR_MAP).join(', ')}).`,
      );
    }
    if (readmitExistingBranch && docsOnlyFastPath) {
      throw new Error('--readmit-existing-branch cannot be combined with --docs-only-fast-path');
    }

    // Fail closed on an unsafe lane substrate before reserving a lease or
    // creating a worktree (UTV2 SPRINT-OPS-LANE-SUBSTRATE-STABILIZATION-001).
    // Local checks only here (lease dir, merge-lock validity, active-lane
    // worktree integrity); board hard_fail + Linear drift are enforced by the
    // standalone `pnpm ops:substrate-guard` run in dispatch Phase 0. Break-glass
    // via --force-unsafe-substrate (logged in the failure payload).
    const forceUnsafeSubstrate = bools.has('force-unsafe-substrate') || flags.has('force-unsafe-substrate');
    const substrateReport = evaluateSubstrate(gatherSubstrateFacts({ includeMergeRisk: false }));
    const untoleratedSubstrateFindings = substrateReport.findings.filter(
      (finding) =>
        finding.severity === 'hard_fail' &&
        !(
          readmitExistingBranch &&
          finding.code === 'active_lane_missing_worktree' &&
          finding.lanes?.length === 1 &&
          finding.lanes[0] === issueId
        ),
    );
    if (untoleratedSubstrateFindings.length > 0 && !forceUnsafeSubstrate) {
      emitJson({
        ok: false,
        code: 'substrate_unsafe',
        message:
          'Lane substrate is unsafe; refusing to start lane. Run `pnpm ops:substrate-guard` for full detail, resolve the findings, or pass --force-unsafe-substrate to override.',
        findings: untoleratedSubstrateFindings,
      });
      process.exit(1);
    }

    const tier = validateTier(tierInput);
    validateBranchName(branch);
    // Existing implementation branches can introduce files/directories that do
    // not exist on main. Readmission therefore performs structural normalization
    // here and validates existence against the target branch below. Normal
    // admission/resume retains the original main-worktree existence check.
    const normalizedFiles = readmitExistingBranch
      ? normalizeRepoRelativePaths(fileArgs)
      : normalizeFileScope(fileArgs);

    // UTV2-1634: authoritative active-lane discovery runs HERE, before any
    // admission path branches -- including --docs-only-fast-path. No lane-start
    // mode may bypass remote active-lane scope enforcement: the fast path still
    // reserves real files against real concurrent lanes, so a local-only view
    // there is the same fail-open as anywhere else. Discovery failure refuses
    // both paths.
    let activeLaneDiscovery: ActiveLaneDiscovery;
    try {
      activeLaneDiscovery = resolveActiveLaneManifests();
    } catch (error) {
      emitJson({
        ok: false,
        code: 'active_lane_discovery_failed',
        message:
          error instanceof Error
            ? error.message
            : 'Could not resolve the active-lane set from open pull requests.',
        remediation:
          'Restore `gh` authentication and network access, then retry. An unknown board is never treated as an empty one.',
      });
      process.exit(1);
    }

    const activeManifests = activeLaneDiscovery.manifests.filter((m) => m.issue_id !== issueId);

    if (docsOnlyFastPath) {
      const nonDocsFiles = normalizedFiles.filter((filePath) => !isDocsOnlyFastPathFile(filePath));
      if (tier !== 'T3') {
        emitJson({
          ok: false,
          code: 'docs_only_fast_path_invalid_tier',
          message: '--docs-only-fast-path is restricted to T3 lanes.',
        });
        process.exit(1);
      }
      if (nonDocsFiles.length > 0) {
        emitJson({
          ok: false,
          code: 'docs_only_fast_path_scope_violation',
          message: `--docs-only-fast-path allows only docs/status paths; rejected: ${nonDocsFiles.join(', ')}`,
          rejected_files: nonDocsFiles,
        });
        process.exit(1);
      }

      const currentHead = currentHeadSha();
      const preflight = validatePreflightToken(issueId, branch, currentHead);

      // Do not trust the preflight token's PL6 overlap result alone: a
      // preflight token remains usable after generation, so another lane can
      // lock one of these same docs/status files in the window between
      // preflight and this lane-start invocation. Recheck overlap against
      // current manifest state immediately before emitting success so a
      // fast-path lane can never silently coexist with a conflicting active
      // lane on the same file.
      const overlap = activeManifestOverlap(issueId, normalizedFiles, activeManifests);
      if (overlap) {
        emitJson({
          ok: false,
          code: 'file_scope_conflict',
          message: `Requested file scope overlaps with active lane ${overlap.issue_id}`,
          conflicting_issue_id: overlap.issue_id,
          overlapping_files: overlap.overlapping_files,
        });
        process.exit(1);
      }

      emitJson({
        ok: true,
        code: 'docs_only_fast_path',
        issue_id: issueId,
        tier,
        branch,
        file_scope: normalizedFiles,
        preflight_token: preflight.tokenRelativePath,
        message:
          'T3 docs-only fast path validated; lane-start intentionally skipped worktree, manifest, lease, sync, and proof scaffolding.',
      });
      return;
    }

    let canonicalLaneType: CanonicalLaneType;
    let executor: LaneExecutor;

    if (CANONICAL_LANE_TYPES.includes(laneType as CanonicalLaneType)) {
      canonicalLaneType = laneType as CanonicalLaneType;
      const executorArg = flags.get('executor')?.at(-1);
      executor = (executorArg as LaneExecutor | undefined) ?? 'claude';
    } else if (laneType in LEGACY_EXECUTOR_MAP) {
      canonicalLaneType = 'runtime';
      executor = LEGACY_EXECUTOR_MAP[laneType]!;
    } else {
      throw new Error(
        `Invalid --lane-type: ${laneType}. Use a canonical type (${CANONICAL_LANE_TYPES.join(', ')}) with optional --executor (claude|codex-cli|codex-cloud).`,
      );
    }

    // Model-profile resolution/enforcement happens later, ONLY on the path that
    // actually calls createManifest (a genuinely new lane) -- see the comment at that
    // call site. A `pnpm ops:lane:resume` re-invocation of ops:lane-start for an
    // existing, blocked Codex lane must NOT be required to (re)specify --model-profile;
    // it takes the "already exists" branch below, which never calls createManifest and
    // simply preserves whatever model_routing the manifest already has (PM review
    // finding #1). Enforcing this check unconditionally here would have broken every
    // Codex lane resume.
    const isCodexExecutor = executor === 'codex-cli' || executor === 'codex-cloud';
    const modelProfileFlag = flags.get('model-profile')?.at(-1);
    if (!isCodexExecutor && modelProfileFlag) {
      emitJson({
        ok: false,
        code: 'model_profile_not_applicable',
        message: `--model-profile was supplied but executor "${executor}" is not Codex. model_routing is Codex-only.`,
      });
      process.exit(1);
    }

    // Same resume-vs-new-lane reasoning as model-profile above: only required/consumed
    // on the path that calls createManifest for a brand-new verification lane.
    const isVerificationLaneType = canonicalLaneType === 'verification';
    let verificationTargetFlag = flags.get('verification-target')?.at(-1);
    if (!isVerificationLaneType && verificationTargetFlag) {
      emitJson({
        ok: false,
        code: 'verification_target_not_applicable',
        message: `--verification-target was supplied but --lane-type is "${laneType}", not verification. verification_target is verification-lane-only.`,
      });
      process.exit(1);
    }
    // Codex review fix (PR #1213): validate format immediately, before createBranchAndWorktree
    // or reserveLease run below -- a malformed value must never leave orphaned branch/worktree/
    // lease state behind it. (createManifest's own validation is defense-in-depth, not the
    // first line of defense.)
    if (verificationTargetFlag) {
      try {
        // Codex review fix (PR #1215, round 5): reassign to the normalized return value so
        // every downstream consumer (checkConcurrencyLimits, createManifest, the
        // resume-backfill comparison) sees the same canonical form -- a discarded return
        // value previously let a lower-case input pass this check but still fail deep inside
        // createManifest(), after branch/worktree/lease side effects had already run.
        // Codex review fix (PR #1215, round 6): use requireVerificationTarget(), not the
        // general requireIssueId() -- the latter also accepts UNI-### (ISSUE_PATTERN), but
        // verification_target is documented UTV2-### only in the manifest schema and
        // LANE_MANIFEST_SPEC.md §16; accepting UNI-### here would silently disagree with
        // that documented contract.
        verificationTargetFlag = requireVerificationTarget(verificationTargetFlag);
      } catch {
        emitJson({
          ok: false,
          code: 'verification_target_malformed',
          message: `--verification-target must match UTV2-### (got "${verificationTargetFlag}").`,
        });
        process.exit(1);
      }
    }

    const singletonPaths = normalizedFiles.filter(isSingletonPath);
    const singletonApproved = flags.has('singleton-approved') || bools.has('singleton-approved');
    if (singletonPaths.length > 0 && !singletonApproved) {
      emitJson({
        ok: false,
        code: 'singleton_path_conflict',
        message: `File scope includes singleton-only paths that require serialized execution: ${singletonPaths.join(', ')}. Pass --singleton-approved to confirm PM/orchestrator approval for this singleton lane.`,
        singleton_paths: singletonPaths,
      });
      process.exit(1);
    }

    // Codex review fix (PR #1213): ops:lane:resume re-invokes ops:lane-start for an
    // existing blocked lane without re-supplying --verification-target (mirrors how it
    // doesn't re-supply --model-profile) -- backfill from the existing manifest so
    // resuming a verification lane doesn't spuriously fail the per-target cap's
    // "missing target" check. Also exclude the incoming issue's own active manifest from
    // the conflict-search set below: a lane must never be treated as conflicting with
    // itself on resume (this is a no-op for a genuinely new issue_id, since no manifest
    // with that id exists yet).
    const existingManifestForResume = manifestExists(issueId) ? readManifest(issueId) : null;
    const effectiveVerificationTarget = verificationTargetFlag ?? existingManifestForResume?.verification_target;

    const concurrencyConfig = getEffectiveConfig(loadConcurrencyConfig());
    const concurrencyViolations = checkConcurrencyLimits(
      activeManifests,
      canonicalLaneType,
      executor,
      concurrencyConfig,
      { fileScopeLock: normalizedFiles, verificationTarget: effectiveVerificationTarget },
    );
    // UTV2-1619 capability 18: a governance bootstrap authorization may admit one
    // named governance lane past the CAP violations only. It is not a flag and
    // cannot be asserted by this caller -- the grant is read from `origin/main`,
    // so issuing one requires landing a reviewed governance PR. Structural
    // violations (forbidden combinations, singleton conflicts, verification
    // target rules) are never suppressed; they are safety properties, not
    // capacity limits.
    // Conflict-aware runtime admission. Inert unless `runtime_coadmission.enabled`
    // is true in CONCURRENCY_CONFIG.json on `origin/main`: with the policy off this
    // returns `concurrencyViolations` unchanged. With it on, the blanket
    // runtime/runtime violations are dropped only when independence from every
    // active runtime lane is proven. Everything else still refuses below.
    const runtimeCoadmission = resolveRuntimeCoadmission({
      cwd: ROOT,
      violations: concurrencyViolations,
      incoming: {
        issue_id: issueId,
        lane_type: canonicalLaneType,
        status: 'started',
        executor,
        branch,
        heartbeat_at: new Date().toISOString(),
        file_scope_lock: normalizedFiles,
      },
      active: activeLaneDiscovery.lanes
        .filter((lane) => lane.manifest.issue_id !== issueId)
        .map((lane) => ({ ...lane.manifest, has_open_pr: lane.prNumber !== undefined })),
      config: concurrencyConfig,
    });
    const admissionViolations = runtimeCoadmission.violations;
    const runtimeCoadmissionReceipt = runtimeCoadmission.applied
      ? {
          schema: 'runtime-coadmission-receipt/v1',
          issue_id: issueId,
          branch,
          admitted_at: new Date().toISOString(),
          policy_source: `main:docs/governance/CONCURRENCY_CONFIG.json`,
          source_sha: runtimeCoadmission.source_sha,
          policy_version: runtimeCoadmission.policy_version,
          waived: runtimeCoadmission.waived,
          proofs: runtimeCoadmission.proofs,
        }
      : null;
    let bootstrapAuthorization: BootstrapAuthorization | null = null;
    let effectiveViolations = admissionViolations;
    if (admissionViolations.length > 0) {
      const { suppressible, blocking } = partitionViolations(admissionViolations);
      if (suppressible.length > 0) {
        const decision = evaluateBootstrapAuthorization({
          issueId,
          laneType: canonicalLaneType,
          authorizationsRaw: readAuthorizationsFromMain(ROOT),
        });
        if (decision.authorized) {
          bootstrapAuthorization = decision.authorization;
          effectiveViolations = blocking;
        }
      }
    }
    if (effectiveViolations.length > 0) {
      emitJson({
        ok: false,
        code: 'concurrency_limit_exceeded',
        message: effectiveViolations[0]!.message,
        violations: effectiveViolations,
        config_path: 'docs/governance/CONCURRENCY_CONFIG.json',
        // Present only when the conflict-aware policy is on for this start.
        ...(runtimeCoadmission.reason === 'policy_disabled'
          ? {}
          : {
              runtime_coadmission: {
                applied: runtimeCoadmission.applied,
                reason: runtimeCoadmission.reason,
                proofs: runtimeCoadmission.proofs,
              },
            }),
        // UTV2-1634: emit the exact board the decision was made against, so a
        // wrong refusal (or a wrong admission) is diagnosable after the fact
        // instead of requiring the state to be reconstructed by hand.
        active_lanes: activeLaneDiscovery.lanes.map((lane) => ({
          issue_id: lane.manifest.issue_id,
          lane_type: lane.manifest.lane_type,
          executor: lane.manifest.executor,
          status: lane.manifest.status,
          source: lane.source,
          ...(lane.prNumber === undefined ? {} : { pr_number: lane.prNumber }),
        })),
        skipped_pull_requests: activeLaneDiscovery.skippedPullRequests,
      });
      process.exit(1);
    }

    const overlap = activeManifestOverlap(issueId, normalizedFiles, activeManifests);
    if (overlap) {
      emitJson({
        ok: false,
        code: 'file_scope_conflict',
        message: `Requested file scope overlaps with active lane ${overlap.issue_id}`,
        conflicting_issue_id: overlap.issue_id,
        overlapping_files: overlap.overlapping_files,
      });
      process.exit(1);
    }

    const currentHead = currentHeadSha();
    const preflight = validatePreflightToken(issueId, branch, currentHead);
    // WORK-2026092608: release leases whose lane already closed BEFORE any lease
    // check below. CI closeout cannot see this checkout's gitignored registry,
    // so without this a finished lane's lease refuses the next start. Only a
    // lane whose manifest positively reads terminal is swept; failures are
    // warnings and never block the start.
    const leaseSweep = runLeaseSweep();
    for (const warning of leaseSweep.warnings) {
      process.stderr.write(`[lane-start] warning: ${warning}\n`);
    }
    const worktreePath = worktreePathForBranch(branch);
    const branchAlreadyExists = branchExists(branch);
    const worktreeAlreadyExists = worktreeExists(worktreePath);
    const manifestPath = issueToManifestPath(issueId);

    if (branchAlreadyExists && worktreeAlreadyExists) {
      if (readmitExistingBranch) {
        throw new Error('Existing-branch readmission requires the target branch to have no worktree');
      }
      if (!manifestExists(issueId)) {
        throw new Error('Branch and worktree already exist but no manifest exists for this issue');
      }

      const manifest = readManifest(issueId);
      const resumableStatuses = new Set(['started', 'in_progress', 'blocked', 'reopened']);
      if (
        manifest.branch !== branch ||
        manifest.worktree_path !== worktreePath ||
        !resumableStatuses.has(manifest.status)
      ) {
        throw new Error(
          'Existing branch/worktree may resume only when manifest matches issue, branch, worktree, and resumable status',
        );
      }
      const cwdErrors = validateExecutionCwd(worktreePath, manifest.execution_location?.cwd ?? worktreePath);
      if (cwdErrors.length > 0) {
        throw new Error(`Existing manifest execution cwd is incoherent: ${cwdErrors.join('; ')}`);
      }

      // Resume must not depend on Linear. The lane already holds its work order;
      // re-fetching it on every resume made a reachable Linear a precondition
      // for continuing existing work, and could swap in a different contract
      // hash while the executor was already acting on the old one.
      const contractResolution = resolveLaneTaskContract(
        issueId,
        worktreePath,
        linearTaskToken(),
      );

      const setup = prepareLaneWithIsolatedPnpm(worktreePath, normalizedFiles);
      const lease = reserveLease({
        issue_id: issueId,
        branch,
        executor,
        cwd: worktreePath,
        worktree_path: worktreePath,
        execution_location: { cwd: setup.execution_location.cwd },
        file_scope_lock: normalizedFiles,
        owner: defaultLeaseOwner(),
      });
      if (!lease.ok) {
        throw new Error(`Lane lease check failed: ${lease.code} ${lease.message}`);
      }
      manifest.heartbeat_at = new Date().toISOString();
      if (manifest.status === 'blocked') {
        manifest.status = 'in_progress';
        manifest.blocked_by = [];
      }
      manifest.execution_location = setup.execution_location;
      writeManifest(manifest);
      // Each destination merges against its OWN record, so the branch's
      // accumulated entities, findings, controls and proofs survive.
      persistLaneTaskContract(issueId, contractResolution.contract, [ROOT, worktreePath]);
      const trackerTransition = runTrackerStartTransition(manifest, executor);
      emitJson({
        ok: true,
        code: 'lane_resumed',
        issue_id: issueId,
        branch,
        worktree_path: worktreePath,
        cwd: setup.execution_location.cwd,
        execution_location: setup.execution_location,
        lease_code: lease.code,
        lease_path: lease.lease_path,
        manifest_path: relativeToRoot(manifestPath),
        // Which root the work order came from, and whether the network was
        // touched to get it. An operator reconciling a lane that is running on
        // an unexpected contract needs to know WHICH copy won, and an
        // automated caller needs `linear-capture` to be distinguishable from a
        // reuse. Emitting it is also what makes the root precedence in
        // `laneContractRoots` an observable property rather than a dead field.
        contract_source: contractResolution.source,
        contract_hash: contractResolution.contract.contract_hash,
        contract_fetched: contractResolution.fetched,
        status: manifest.status,
        lease_sweep: leaseSweep,
        tracker_transition: trackerTransition,
      });
      return;
    }

    if (readmitExistingBranch && worktreeAlreadyExists) {
      throw new Error('Existing-branch readmission requires the target branch to have no worktree');
    }
    if (!readmitExistingBranch && branchAlreadyExists && !worktreeAlreadyExists) {
      throw new Error('Branch exists but worktree does not exist; Phase 1 fails closed');
    }
    if (!readmitExistingBranch && !branchAlreadyExists && worktreeAlreadyExists) {
      throw new Error('Worktree exists but branch does not exist; Phase 1 fails closed');
    }

    // Model-profile resolution: only reached when genuinely creating a new lane (never
    // on a resume re-invocation, which returned above at the "already exists" branch).
    // Resolved before any branch/worktree/lease side effects so a bad profile fails
    // closed without leaving orphaned state behind.
    let modelRouting: ModelRoutingBlock | undefined;
    if (isCodexExecutor) {
      if (!modelProfileFlag) {
        emitJson({
          ok: false,
          code: 'model_profile_required',
          message: `Codex lane ${issueId} requires --model-profile <profile-name> (see docs/05_operations/policies/codex-model-routing.json for valid profiles).`,
        });
        process.exit(1);
      }
      // No --override-authorized-by/--override-reason flags: PM review finding #3 --
      // a caller-supplied override is not proof of PM authorization, so lane-start does
      // not accept one. requires_pm_authorization profiles are mechanically unavailable
      // until a trusted external mechanism exists (see codex-model-routing.json).
      const resolution = resolveModelProfile({ profileName: modelProfileFlag, tier });
      if (!resolution.ok) {
        emitJson({
          ok: false,
          code: `model_routing_${resolution.code.toLowerCase()}`,
          message: resolution.message,
        });
        process.exit(1);
      }
      modelRouting = resolution.model_routing!;
    }

    // One bounded capture, before any lease, worktree or manifest mutation, so a
    // Linear failure leaves lane state completely unchanged. A lane that already
    // holds a valid contract reuses it and touches no network.
    //
    // Readmission deliberately captures NOTHING here. The preserved branch may
    // carry its OWN authoritative contract, and that copy only becomes visible
    // once the worktree exists. Resolving now can see only the control
    // checkout, so on a branch whose contract control does not have it would
    // fetch a NEWER one from Linear and persist it to ROOT -- after which the
    // post-checkout resolution sees a contract at BOTH roots and, if they
    // differ, fails closed as lane_contract_conflict against the branch's own
    // valid record. It would also make readmission require the network for a
    // branch that already carries everything it needs. Fresh lanes keep the
    // early bounded capture unchanged.
    const contractResolution = resolveReadmissionContract(
      readmitExistingBranch,
      issueId,
      linearTaskToken(),
    );

    if (readmitExistingBranch) {
      if (!branchContainsExactIssue(branch, issueId)) {
        throw new Error(`Branch ${branch} does not contain exact issue identifier ${issueId}`);
      }

      const mainHead = assertCleanMainControlCheckout();
      const refreshMain = git(['fetch', 'origin', 'main']);
      if (!refreshMain.ok) {
        throw new Error(`unable to refresh origin/main during readmission: ${refreshMain.stderr}`);
      }
      const refreshBranch = git([
        'fetch',
        'origin',
        `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
      ]);
      if (!refreshBranch.ok) {
        throw new Error(`unable to refresh origin/${branch} during readmission: ${refreshBranch.stderr}`);
      }
      const originMain = git(['rev-parse', 'origin/main']);
      if (!originMain.ok || originMain.stdout !== mainHead) {
        throw new Error('main head changed or no longer matches origin/main after preflight');
      }

      const branchState = resolveExistingBranchSha(branch);
      assertReadmissionScopeExistsAtRef(branchState.sourceRef, normalizedFiles);
      const mergeBase = git(['merge-base', 'origin/main', branchState.sourceRef]);
      if (!mergeBase.ok || !mergeBase.stdout) {
        throw new Error(`existing branch ${branch} no longer has related history with origin/main`);
      }
      const relation = git([
        'rev-list',
        '--left-right',
        '--count',
        `origin/main...${branchState.sourceRef}`,
      ]);
      const [behindRaw, aheadRaw, ...extraRelationParts] = relation.stdout.split(/\s+/);
      const behind = Number.parseInt(behindRaw ?? '', 10);
      const ahead = Number.parseInt(aheadRaw ?? '', 10);
      if (
        !relation.ok ||
        extraRelationParts.length > 0 ||
        !Number.isInteger(behind) ||
        !Number.isInteger(ahead)
      ) {
        throw new Error(`unable to revalidate existing branch divergence: ${relation.stderr || relation.stdout}`);
      }

      const repository = currentRepository();
      const pullRequest = exactOpenPullRequest(repository, branch);
      if (pullRequest.head.sha !== branchState.sha) {
        throw new Error('open PR head and existing branch head no longer match');
      }

      assertNoReadmissionOwnershipState(issueId, branch, worktreePath);

      const token = preflight.token as ExistingBranchReadmissionToken;
      const tokenErrors = validateReadmissionTokenRequest(token, {
        issueId,
        branch,
        tier,
        laneType: canonicalLaneType,
        executor,
        fileScope: normalizedFiles,
        currentMainSha: mainHead,
        currentBranchSha: branchState.sha,
        openPrNumber: pullRequest.number,
        openPrBaseRef: pullRequest.base.ref,
      });
      if (token.ahead_count !== ahead || token.behind_count !== behind) {
        tokenErrors.push('branch divergence changed after preflight');
      }
      if (tokenErrors.length > 0) {
        throw new Error(`Readmission token is stale or mismatched: ${tokenErrors.join('; ')}`);
      }

      const priorManifest = manifestExists(issueId) ? readManifest(issueId) : null;
      if (priorManifest && priorManifest.branch !== branch) {
        throw new Error(
          `Existing manifest metadata belongs to ${priorManifest.branch}, not requested branch ${branch}`,
        );
      }

      const expectedProofPaths = defaultProofPaths(issueId, tier);
      if (isCodexExecutor) {
        expectedProofPaths.push(`docs/06_status/proof/${issueId}/model-routing.json`);
      }

      const syncPath = path.join(ROOT, '.ops', 'sync', `${issueId}.yml`);
      const manifestSnapshot = snapshotFile(manifestPath);
      const syncSnapshot = snapshotFile(syncPath);
      let localBranchCreated = false;
      let worktreeCreated = false;
      let leaseReserved = false;

      try {
        const worktree = createWorktreeFromExistingBranch(branch, worktreePath, branchState);
        localBranchCreated = worktree.localBranchCreated;
        worktreeCreated = true;
        mirrorPreflightTokenToWorktree(
          preflight.tokenPath,
          preflight.tokenRelativePath,
          worktreePath,
        );
        linkWorktreeEnv(worktreePath);

        const setup = prepareLaneWithIsolatedPnpm(worktreePath, normalizedFiles);
        const lease = reserveLease({
          issue_id: issueId,
          branch,
          executor,
          cwd: worktreePath,
          worktree_path: worktreePath,
          execution_location: { cwd: setup.execution_location.cwd },
          file_scope_lock: normalizedFiles,
          owner: defaultLeaseOwner(),
        });
        if (!lease.ok) {
          throw new Error(`Lane lease check failed: ${lease.code} ${lease.message}`);
        }
        leaseReserved = true;

        const now = new Date().toISOString();
        const manifest = createManifest({
          issue_id: issueId,
          tier,
          branch,
          worktree_path: worktreePath,
          file_scope_lock: normalizedFiles,
          expected_proof_paths: expectedProofPaths,
          preflight_token: preflight.tokenRelativePath,
          lane_type: canonicalLaneType,
          executor,
          created_by: executor === 'claude' ? 'claude' : 'codex-cli',
          status: 'started',
          now,
          requireExistingPreflightToken: true,
          model_routing: modelRouting,
          ...(verificationTargetFlag ? { verification_target: verificationTargetFlag } : {}),
        });
        manifest.execution_location = setup.execution_location;
        appendReadmissionHistory(manifest, branchState.sha, pullRequest.number);
        manifest.notes =
          `existing-branch readmission; previous_lane_type=${token.previous_lane_type ?? 'unknown'}; ` +
          `new_lane_type=${canonicalLaneType}; preserved_head=${branchState.sha}; open_pr=${pullRequest.number}`;
        if (tier === 'T1' && manifest.expected_proof_paths.length === 0) {
          throw new Error(`T1 lane ${issueId} has no expected_proof_paths declared`);
        }
        writeManifest(manifest);

        if (git(['branch', '--show-current']).stdout !== 'main') {
          throw new Error('root checkout changed branches during readmission');
        }

        const worktreeManifestDir = path.join(worktreePath, 'docs', '06_status', 'lanes');
        fs.mkdirSync(worktreeManifestDir, { recursive: true });
        fs.copyFileSync(manifestPath, path.join(worktreeManifestDir, `${issueId}.json`));
        // The readmitted branch may already carry its OWN authoritative work
        // order, so this -- the FIRST and ONLY contract resolution on the
        // readmission path -- runs after the branch is checked out, with the
        // worktree root ordered ahead of the control checkout so the branch's
        // own copy wins. A branch carrying a valid contract is therefore reused
        // verbatim and OFFLINE: resolveTaskContractAcrossRoots only reaches
        // fetchLinearTaskSource when NO root holds one, so the empty token
        // returned by linearTaskToken() under containment is never consumed.
        // A branch carrying none still inherits control's copy, and only a
        // genuine disagreement between two VALID contracts fails closed as
        // lane_contract_conflict. Each destination is merged against its own
        // sync record rather than overwritten wholesale.
        const readmittedResolution = resolveLaneTaskContract(
          issueId,
          worktreePath,
          linearTaskToken(),
        );
        const readmittedContract = readmittedResolution.contract;
        persistLaneTaskContract(issueId, readmittedContract, [ROOT, worktreePath]);

        const metadataPaths = [
          `docs/06_status/lanes/${issueId}.json`,
          `.ops/sync/${issueId}.yml`,
        ];
        const worktreeProofDir = path.join(worktreePath, 'docs', '06_status', 'proof', issueId);
        // WORK-2026092608: scaffold the anchored proof templates the closeout
        // rebinder can bind, never an empty .gitkeep. Proof the preserved branch
        // already carries is authored work and is left untouched.
        metadataPaths.push(
          ...scaffoldLaneProofFiles({
            proofDir: worktreeProofDir,
            issueId,
            tier,
            expectedProofPaths: manifest.expected_proof_paths,
          }),
        );

        if (runtimeCoadmissionReceipt !== null) {
          const receiptPath = path.join(worktreePath, coadmissionReceiptPath(issueId));
          fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
          fs.writeFileSync(receiptPath, `${JSON.stringify(runtimeCoadmissionReceipt, null, 2)}\n`, 'utf8');
          metadataPaths.push(coadmissionReceiptPath(issueId));
        }

        const add = git(['add', '--', ...metadataPaths], worktreePath);
        if (!add.ok) {
          throw new Error(`failed to stage readmission metadata: ${add.stderr}`);
        }
        const staged = git(['diff', '--cached', '--name-only'], worktreePath);
        const stagedPaths = staged.stdout.split(/\r?\n/).filter(Boolean);
        if (
          !staged.ok ||
          stagedPaths.length === 0 ||
          stagedPaths.some((filePath) => !metadataPaths.includes(filePath))
        ) {
          throw new Error(
            `readmission attempted to commit non-metadata paths: ${stagedPaths.join(', ') || '(none)'}`,
          );
        }
        const commit = git(
          ['commit', '-m', `chore(lanes): ${issueId} existing branch readmission metadata`],
          worktreePath,
        );
        if (!commit.ok) {
          throw new Error(`failed to commit regenerated readmission metadata: ${commit.stderr}`);
        }
        const trackerTransition = runTrackerStartTransition(manifest, executor);

        emitJson({
          ok: true,
          code: 'lane_readmitted_existing_branch',
          issue_id: issueId,
          tier,
          branch,
          preserved_branch_head: branchState.sha,
          metadata_commit: currentHeadSha(worktreePath),
          open_pr_number: pullRequest.number,
          ahead_count: ahead,
          behind_count: behind,
          previous_lane_type: token.previous_lane_type,
          lane_type: canonicalLaneType,
          executor,
          worktree_path: worktreePath,
          cwd: setup.execution_location.cwd,
          execution_location: setup.execution_location,
          lease_code: lease.code,
          lease_path: lease.lease_path,
          manifest_path: relativeToRoot(manifestPath),
          file_scope_lock: normalizedFiles,
          expected_proof_paths: manifest.expected_proof_paths,
          preflight_token: preflight.tokenRelativePath,
          contract_source: readmittedResolution.source,
          contract_hash: readmittedContract.contract_hash,
          contract_fetched: readmittedResolution.fetched,
          status: 'started',
          lease_sweep: leaseSweep,
          tracker_transition: trackerTransition,
        });
        return;
      } catch (error) {
        if (leaseReserved) {
          releaseLease({
            issue_id: issueId,
            actor: 'ops:lane-start',
            reason: 'existing-branch readmission transaction rolled back',
          });
        }
        if (worktreeCreated || worktreeExists(worktreePath)) {
          removeReadmissionWorktree(branch, worktreePath, localBranchCreated);
        }
        restoreFile(manifestSnapshot);
        restoreFile(syncSnapshot);
        throw error;
      }
    }

    if (!branchAlreadyExists && !worktreeAlreadyExists) {
      createBranchAndWorktree(branch, worktreePath);
      linkWorktreeEnv(worktreePath);
    }
    const setup = prepareLaneWithIsolatedPnpm(worktreePath, normalizedFiles);
    const lease = reserveLease({
      issue_id: issueId,
      branch,
      executor,
      cwd: worktreePath,
      worktree_path: worktreePath,
      execution_location: { cwd: setup.execution_location.cwd },
      file_scope_lock: normalizedFiles,
      owner: defaultLeaseOwner(),
    });
    if (!lease.ok) {
      throw new Error(`Lane lease check failed: ${lease.code} ${lease.message}`);
    }

    const now = new Date().toISOString();
    const existingManifest = manifestExists(issueId) ? readManifest(issueId) : null;
    if (existingManifest && existingManifest.status !== 'done') {
      throw new Error(`Manifest already exists for ${issueId} with non-done status ${existingManifest.status}`);
    }

    // Codex lanes get an additional declared proof path for the model-routing evidence
    // sidecar codex-exec.ts writes and commits (PM review finding #4) -- declaring it
    // here means the path is already in the lane's own scope; docs/06_status/proof/**
    // is exempt from the file-scope existence check (it's an intent declaration).
    const expectedProofPaths = defaultProofPaths(issueId, tier);
    if (isCodexExecutor) {
      expectedProofPaths.push(`docs/06_status/proof/${issueId}/model-routing.json`);
    }

    const manifest = createManifest({
      issue_id: issueId,
      tier,
      branch,
      worktree_path: worktreePath,
      file_scope_lock: normalizedFiles,
      expected_proof_paths: expectedProofPaths,
      preflight_token: preflight.tokenRelativePath,
      lane_type: canonicalLaneType,
      executor,
      created_by: executor === 'claude' ? 'claude' : 'codex-cli',
      status: 'started',
      now,
      requireExistingPreflightToken: true,
      model_routing: modelRouting,
      ...(verificationTargetFlag ? { verification_target: verificationTargetFlag } : {}),
    });

    // UTV2-1492: declared-proof-path validation for T1 (formerly preflight's
    // PX5) lives here, not in preflight.ts. A manifest exists at this point,
    // so expected_proof_paths can actually be checked — preflight runs
    // before any manifest exists and must never require implementation
    // evidence. This does not require any *content* in the proof dir (that
    // remains proof-gate.yml's and truth-check-lib.ts's job); it only
    // guards against a T1 lane somehow declaring zero expected proof paths.
    if (tier === 'T1' && manifest.expected_proof_paths.length === 0) {
      throw new Error(
        `T1 lane ${issueId} has no expected_proof_paths declared — a T1 lane must declare at least one proof path before it can start`,
      );
    }

    manifest.execution_location = setup.execution_location;
    writeManifest(manifest);
    // Unreachable on the readmission path, which returns above; the early
    // capture is therefore always present here.
    if (!contractResolution) {
      throw new Error(
        `internal: fresh lane ${issueId} reached persist with no captured contract`,
      );
    }
    persistLaneTaskContract(issueId, contractResolution.contract, [ROOT]);
    // WORK-2026092608: preflight has passed and the manifest is written, so the
    // tracker issue (if the lane has one) can be moved to a started state. A
    // tracker failure is a warning; it never fails the start.
    const trackerTransition = runTrackerStartTransition(manifest, executor);

    // The proof directory (UTV2-1492) is scaffolded directly inside
    // the lane worktree below, alongside the manifest/sync mirror — not in
    // the main checkout, which must stay clean/control-plane-only (PG2).
    // Operators/executors no longer need to hand-create
    // docs/06_status/proof/<issue>/ before preflight — doing so used to be
    // the only way to satisfy preflight's now-removed PX5 check, and it was
    // exactly what tripped PX3/PX4's content validation before any
    // implementation existed. Real proof content is populated during
    // implementation and validated later by proof-gate.yml (CI on PR) and
    // truth-check-lib.ts (ops:lane-close) — this scaffold is empty on
    // purpose. WORK-2026092608 replaced the empty .gitkeep with anchored,
    // unfilled templates (scaffoldLaneProofFiles) that claim nothing.

    // Mirror manifest and sync file into the worktree and commit so the lane
    // branch carries its own metadata without requiring a manual copy from main.
    const worktreeManifestDir = path.join(worktreePath, 'docs', '06_status', 'lanes');
    fs.mkdirSync(worktreeManifestDir, { recursive: true });
    fs.copyFileSync(manifestPath, path.join(worktreeManifestDir, `${issueId}.json`));
    const worktreeSyncDir = path.join(worktreePath, '.ops', 'sync');
    fs.mkdirSync(worktreeSyncDir, { recursive: true });
    fs.copyFileSync(
      path.join(ROOT, '.ops', 'sync', `${issueId}.yml`),
      path.join(worktreeSyncDir, `${issueId}.yml`)
    );
    const worktreeProofDir = path.join(worktreePath, 'docs', '06_status', 'proof', issueId);
    const scaffoldedProofPaths = scaffoldLaneProofFiles({
      proofDir: worktreeProofDir,
      issueId,
      tier,
      expectedProofPaths: manifest.expected_proof_paths,
    });
    // UTV2-1619 capability 19: a bootstrap admission leaves a durable, committed
    // receipt on the lane branch. The JSON emitted to stdout is ephemeral -- if
    // the only record of an out-of-caps admission is a terminal scrollback, the
    // audit trail cannot be closed later. The receipt records the grant verbatim,
    // the exact commit it was read from, the violations it suppressed, and the
    // board the decision was made against.
    const bootstrapReceiptRelPath = `docs/06_status/proof/${issueId}/bootstrap-admission-receipt.json`;
    if (bootstrapAuthorization !== null) {
      const suppressed = admissionViolations
        .filter((violation) => !effectiveViolations.includes(violation))
        .map((violation) => ({ code: violation.code, message: violation.message }));
      const receipt = buildBootstrapAdmissionReceipt({
        authorization: bootstrapAuthorization,
        laneType: canonicalLaneType,
        branch,
        admittedAt: new Date().toISOString(),
        sourceSha: resolveAuthorizationSourceSha(ROOT),
        suppressed,
        remaining: effectiveViolations.map((violation) => ({
          code: violation.code,
          message: violation.message,
        })),
        board: activeLaneDiscovery.lanes.map((lane) => ({
          issue_id: lane.manifest.issue_id,
          lane_type: lane.manifest.lane_type,
          executor: lane.manifest.executor,
          status: lane.manifest.status,
          source: lane.source,
          ...(lane.prNumber === undefined ? {} : { pr_number: lane.prNumber }),
        })),
      });
      const receiptPath = path.join(worktreePath, bootstrapReceiptRelPath);
      fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
      fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    }

    // A co-admitted runtime lane carries a committed receipt, so the admission
    // never looks like an ordinary one and can be rechecked later.
    if (runtimeCoadmissionReceipt !== null) {
      const receiptPath = path.join(worktreePath, coadmissionReceiptPath(issueId));
      fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
      fs.writeFileSync(receiptPath, `${JSON.stringify(runtimeCoadmissionReceipt, null, 2)}\n`, 'utf8');
    }

    spawnSync(
      'git',
      [
        'add',
        `docs/06_status/lanes/${issueId}.json`,
        `.ops/sync/${issueId}.yml`,
        ...(runtimeCoadmissionReceipt === null ? [] : [coadmissionReceiptPath(issueId)]),
        ...scaffoldedProofPaths,
        ...(bootstrapAuthorization === null ? [] : [bootstrapReceiptRelPath]),
      ],
      { cwd: worktreePath, stdio: 'inherit' }
    );
    spawnSync(
      'git',
      ['commit', '-m', `chore(lanes): ${issueId} lane manifest and sync metadata`],
      { cwd: worktreePath, stdio: 'inherit' }
    );

    emitJson({
      ok: true,
      code: 'lane_started',
      issue_id: issueId,
      tier,
      branch,
      worktree_path: worktreePath,
      cwd: setup.execution_location.cwd,
      execution_location: setup.execution_location,
      lease_code: lease.code,
      lease_path: lease.lease_path,
      manifest_path: relativeToRoot(manifestPath),
      file_scope_lock: normalizedFiles,
      expected_proof_paths: manifest.expected_proof_paths,
      preflight_token: preflight.tokenRelativePath,
      contract_source: contractResolution.source,
      contract_hash: contractResolution.contract.contract_hash,
      contract_fetched: contractResolution.fetched,
      status: 'started',
      scaffolded_proof_paths: scaffoldedProofPaths,
      lease_sweep: leaseSweep,
      tracker_transition: trackerTransition,
      ...(runtimeCoadmissionReceipt === null
        ? {}
        : {
            admitted_under_runtime_coadmission: {
              receipt_path: coadmissionReceiptPath(issueId),
              waived: runtimeCoadmissionReceipt.waived,
              peers: runtimeCoadmissionReceipt.proofs.map((proof) => proof.peer),
            },
          }),
      // UTV2-1619 capability 18: an authorized admission must never look like an
      // ordinary one. Absent when the lane was admitted under the caps.
      ...(bootstrapAuthorization === null
        ? {}
        : {
            admitted_under_bootstrap_authorization: {
              issue_id: bootstrapAuthorization.issue_id,
              lane_type: bootstrapAuthorization.lane_type,
              authorized_by: bootstrapAuthorization.authorized_by,
              authorized_at: bootstrapAuthorization.authorized_at,
              expires_at: bootstrapAuthorization.expires_at,
              milestone: bootstrapAuthorization.milestone,
              source: `main:${BOOTSTRAP_AUTHORIZATIONS_PATH}`,
              receipt_path: bootstrapReceiptRelPath,
              suppressed_violations: admissionViolations
                .filter((violation) => !effectiveViolations.includes(violation))
                .map((violation) => ({ code: violation.code, message: violation.message })),
            },
          }),
    });
  } catch (error) {
    emitJson({
      ok: false,
      // A divergent work order is its own machine-identifiable refusal, not a
      // generic start failure: the operator has to reconcile two contracts, and
      // an automated caller must be able to tell that apart from a bad flag.
      code:
        error instanceof TaskContractConflictError
          ? error.code
          : 'lane_start_failed',
      message: error instanceof Error ? error.message : String(error),
      // The named pair is lane-start's established refusal shape and stays the
      // operator-facing contract; `contracts` carries the same facts generically
      // for the shared resolver, which is not limited to two roots.
      ...(error instanceof TaskContractConflictError
        ? {
            control_contract_hash:
              error.hashes.find((entry) => entry.root === ROOT)?.contract_hash ??
              null,
            worktree_contract_hash:
              error.hashes.find((entry) => entry.root !== ROOT)?.contract_hash ??
              null,
            contracts: error.hashes,
          }
        : {}),
      issue_id: issueId || null,
      tier: tierInput ?? null,
      branch: branch ?? null,
    });
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] != null && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectRun) {
  main();
}
