import { isDeepStrictEqual } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  type LaneManifest,
  isReadmissionHistory,
  type PreflightToken,
  ROOT,
  TERMINAL_STATUSES,
  T1_LIVE_DB_PRECONDITION_DEFERRED,
  activeManifestOverlap,
  currentHeadSha,
  emitJson,
  getFlag,
  git,
  issueIdFromBranchName,
  issueToManifestPath,
  parseArgs,
  preflightTokenPathForBranch,
  readManifest,
  relativeToRoot,
  requireIssueId,
  resolveActiveLaneManifests,
  validateManifest,
  validateBranchName,
  validatePreflightTokenPathValue,
  writeJsonFile,
  writeManifest,
} from './shared.js';

const PR_URL_PATTERN = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/;
export const PR_BASE_MISMATCH_BLOCKER = 'pr-base-mismatch';

type LaneLinkResult = {
  ok: boolean;
  code: string;
  message?: string;
  issue_id?: string;
  manifest_path?: string;
  branch?: string;
  pr_url?: string;
  status?: string;
  heartbeat_at?: string;
  preflight_recovered?: boolean;
};

type PullRequestBinding = {
  url: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  state: string;
};

type RecoveryDeps = {
  cwd?: string;
  currentBranch?: () => string;
  currentHead?: () => string;
  isClean?: () => boolean;
  dependenciesReady?: () => boolean;
  readPullRequest?: (prUrl: string) => PullRequestBinding;
  activeManifests?: () => LaneManifest[];
  now?: () => Date;
  randomUUID?: () => string;
  gitRunner?: typeof git;
  writeToken?: (tokenPath: string, token: PreflightToken) => void;
};

type ImmutablePreflightEvidence = {
  sourceCommit: string;
  t1LiveDbPrecondition?: typeof T1_LIVE_DB_PRECONDITION_DEFERRED;
};

function isMissingPreflightTokenError(entry: string): boolean {
  return entry.includes('preflight_token file does not exist:');
}

function writeBoundManifest(
  manifest: LaneManifest,
  allowMissingPreflightToken: boolean,
): void {
  if (!allowMissingPreflightToken) {
    writeManifest(manifest);
    return;
  }

  const manifestPath = issueToManifestPath(manifest.issue_id);
  const errors = validateManifest(manifest, manifestPath).filter(
    (entry) => !isMissingPreflightTokenError(entry),
  );
  if (errors.length > 0) {
    throw new Error(errors.join('\n'));
  }
  writeJsonFile(manifestPath, manifest);
}

function readPullRequestBinding(prUrl: string): PullRequestBinding {
  const result = spawnSync(
    'gh',
    [
      'pr',
      'view',
      prUrl,
      '--json',
      'url,headRefName,headRefOid,baseRefName,state',
    ],
    { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' },
  );
  if (result.status !== 0) {
    throw new Error(
      `Unable to validate PR binding: ${(result.stderr || result.stdout || '').trim()}`,
    );
  }
  return JSON.parse(result.stdout) as PullRequestBinding;
}

function gitOutput(
  runner: typeof git,
  args: string[],
  cwd: string,
  failure: string,
): string {
  const result = runner(args, cwd);
  if (!result.ok) {
    throw new Error(`${failure}: ${result.stderr || result.stdout || 'git command failed'}`);
  }
  return result.stdout.trim();
}

// Frozen 2026-12-14 from origin. Only pre-history native readmissions
// may lack a recorded entry. A matching SHA never replaces the shape checks.
export const LEGACY_READMISSION_COMMITS: ReadonlySet<string> = new Set([
  'baa8b224751a474328bdef192ba4c749b46e2e0c', // WORK-2026120601
  'ea19378c21b61e3500b5eda0248cc8542334ee37', // WORK-2026120601
  '8abdcef59426de1370e6f473e90e775a9ff8c39d', // WORK-2026102205
  '6439ba8941d3d909fe84f4d1036044a5152bc5d0', // UTV2-1980
  '1a8d841fc0e7fa13ef59eeec8f56317bb76b9061', // WORK-2026102501
  'aadec694df03e85e60d5341a4c5f9a7e5feabcd3', // WORK-2026102506
  'c390204d687eb30f99ca5f0d0d905b7b4067b586', // WORK-20260929
  '28c0ed7196a34e8e436af9a83e09216bf9259e56', // WORK-2026092302
  '05342081ee838b696ff2947232b648b9ac21e0a1', // UTV2-1892
  '522ef1cc14e94ff282ab1297679483eaf789ac7e', // UTV2-1950
  '04c45f5cfb520660b7283b53b9f1b243db020a8f', // UTV2-1684
]);

const fixedIdentity = [
  'issue_id', 'lane_type', 'executor', 'tier', 'branch', 'base_branch',
  'preflight_token', 'created_by',
] as const;

function pristineStart(evidence: Record<string, unknown>): boolean {
  return evidence['status'] === 'started' &&
    evidence['pr_url'] === null &&
    evidence['commit_sha'] === null &&
    Array.isArray(evidence['files_changed']) &&
    evidence['files_changed'].length === 0 &&
    Array.isArray(evidence['blocked_by']) &&
    evidence['blocked_by'].length === 0 &&
    Array.isArray(evidence['truth_check_history']) &&
    evidence['truth_check_history'].length === 0 &&
    Array.isArray(evidence['reopen_history']) &&
    evidence['reopen_history'].length === 0 &&
    evidence['heartbeat_at'] === evidence['started_at'];
}

function proveReadmissions(
  manifest: LaneManifest, evidence: Record<string, unknown>, source: string, head: string,
  file: string, cwd: string, runner: typeof git, legacy: ReadonlySet<string>,
): void {
  const field = evidence['started_at'] !== manifest.started_at ? 'started_at' : 'worktree_path';
  const fail = (why: string): never => {
    throw new Error('Immutable preflight evidence does not match current lane identity at ' +
      field + ' / readmission_history (worktree_path, started_at): ' + why);
  };
  const inspect = (...args: string[]) =>
    gitOutput(runner, args, cwd, 'Unable to verify readmission_history at ' + field);
  const history = manifest.readmission_history;
  if (history !== undefined && !isReadmissionHistory(history)) fail('invalid entries');
  if (evidence['readmission_history'] !== undefined) fail('nonempty introduction');
  // Follow changes on the lane itself. A merge bringing a changed manifest
  // from a side branch is not a native single-parent readmission.
  const changes = inspect('log', '--first-parent', '--reverse', '--format=%H',
    source + '..' + head, '--', file).split(/\r?\n/u).filter(Boolean);
  let prior = evidence;
  for (const sha of changes) {
    const next = JSON.parse(inspect('show', sha + ':' + file)) as Record<string, unknown>;
    if (!next || typeof next !== 'object' || Array.isArray(next)) fail('invalid post-image');
    for (const key of fixedIdentity) {
      if (next[key] !== evidence[key]) fail('changed ' + key);
    }
    const moved = next['worktree_path'] !== prior['worktree_path'] ||
      next['started_at'] !== prior['started_at'];
    const entries = next['readmission_history'];
    const previous = prior['readmission_history'];
    if (!moved) {
      if (!isDeepStrictEqual(entries, previous)) fail('history changed outside readmission');
      prior = next;
      continue;
    }
    const [parent, subject] = inspect('show', '-s', '--format=%P%n%s', sha).split(/\r?\n/u);
    const notes = String(next['notes']).split(/;\s*/u);
    const preserved = notes.filter(token => token.startsWith('preserved_head='));
    const urls = notes.filter(token => token.startsWith('open_pr='));
    if (!parent || !/^[a-f0-9]{40}$/u.test(parent) ||
        subject !== 'chore(lanes): ' + manifest.issue_id + ' existing branch readmission metadata' ||
        !pristineStart(next) || typeof next['notes'] !== 'string' ||
        notes[0] !== 'existing-branch readmission' || preserved.length !== 1 ||
        preserved[0] !== 'preserved_head=' + parent || urls.length !== 1 ||
        !/^open_pr=[1-9][0-9]*$/u.test(urls[0] ?? '')) {
      fail('invalid subject, parent or lane-start shape');
    }
    if (entries === undefined) {
      if (previous !== undefined || !legacy.has(sha)) fail('unrecorded readmission');
    } else {
      if (!isReadmissionHistory(entries)) return fail('invalid recorded readmission');
      const entry = entries.at(-1);
      if (!entry || !isDeepStrictEqual(entries.slice(0, -1), previous ?? []) ||
          entry.preserved_head !== parent || entry.previous_worktree_path !== prior['worktree_path'] ||
          entry.previous_started_at !== prior['started_at'] || entry.worktree_path !== next['worktree_path'] ||
          entry.started_at !== next['started_at'] || entry.readmitted_at !== entry.started_at ||
          !String(next['notes']).split(/;\s*/u).includes('open_pr=' + entry.open_pr)) {
        fail('broken recorded readmission chain');
      }
    }
    prior = next;
  }
  if (prior['started_at'] !== manifest.started_at || prior['worktree_path'] !== manifest.worktree_path ||
      !isDeepStrictEqual(prior['readmission_history'], history)) fail('unexplained final drift');
}


/**
 * Resolve the T1 deferral only from the immutable manifest blob introduced by
 * the lane-start commit. The working-tree manifest is deliberately not an
 * authority source: it is compared with prior evidence, never used to create
 * that evidence.
 */
export function readImmutablePreflightEvidence(
  manifest: LaneManifest,
  headSha: string,
  cwd: string,
  runner: typeof git = git,
  legacy: ReadonlySet<string> = LEGACY_READMISSION_COMMITS,
): ImmutablePreflightEvidence {
  const manifestPath = relativeToRoot(issueToManifestPath(manifest.issue_id));
  const listIntroductions = () =>
    gitOutput(
      runner,
      ['log', '--format=%H', '--diff-filter=A', '--', manifestPath],
      cwd,
      'Unable to inspect immutable preflight evidence history',
    )
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .filter(Boolean);

  const shallow = gitOutput(
    runner,
    ['rev-parse', '--is-shallow-repository'],
    cwd,
    'Unable to determine whether immutable preflight evidence history is shallow',
  );
  if (shallow === 'true') {
    const fetchResult = runner(
      [
        'fetch',
        '--no-tags',
        '--unshallow',
        'origin',
        `refs/heads/${manifest.branch}`,
      ],
      cwd,
    );
    if (!fetchResult.ok) {
      throw new Error(
        `Immutable preflight evidence is unavailable and authoritative branch history could not be deepened: ${fetchResult.stderr || fetchResult.stdout || 'git fetch failed'}`,
      );
    }
  }
  const introductions = listIntroductions();

  if (introductions.length === 0) {
    throw new Error('Immutable preflight evidence is missing: no lane manifest introduction commit was found');
  }
  if (introductions.length !== 1) {
    throw new Error(
      `Immutable preflight evidence is ambiguous: found ${introductions.length} lane manifest introduction commits`,
    );
  }

  const sourceCommit = introductions[0]!;
  const introductionStatus = gitOutput(
    runner,
    [
      'diff-tree',
      '--root',
      '--no-commit-id',
      '--name-status',
      '-r',
      sourceCommit,
      '--',
      manifestPath,
    ],
    cwd,
    'Unable to verify immutable preflight evidence introduction',
  );
  if (introductionStatus !== `A\t${manifestPath}`) {
    throw new Error(
      'Immutable preflight evidence is invalid: source commit did not introduce the lane manifest',
    );
  }
  const ancestry = runner(
    ['merge-base', '--is-ancestor', sourceCommit, headSha],
    cwd,
  );
  if (!ancestry.ok) {
    throw new Error(
      `Immutable preflight evidence commit ${sourceCommit} is not an ancestor of current HEAD ${headSha}`,
    );
  }

  const raw = gitOutput(
    runner,
    ['show', `${sourceCommit}:${manifestPath}`],
    cwd,
    'Unable to read immutable preflight evidence',
  );
  let candidate: unknown;
  try {
    candidate = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Immutable preflight evidence is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error('Immutable preflight evidence is not a lane manifest object');
  }
  const evidence = candidate as Record<string, unknown>;

  for (const field of fixedIdentity) {
    if (evidence[field] !== manifest[field]) {
      throw new Error(
        `Immutable preflight evidence does not match current lane identity at ${field}`,
      );
    }
  }

  // Identical endpoints cannot establish that an intervening change was legitimate.
  proveReadmissions(manifest, evidence, sourceCommit, headSha, manifestPath, cwd, runner, legacy);

  const hasLaneStartShape = pristineStart(evidence);
  if (!hasLaneStartShape) {
    throw new Error('Immutable preflight evidence is incomplete: manifest introduction is not a pristine lane-start record');
  }

  const historicalDeferral = evidence['t1_live_db_precondition'];
  if (
    historicalDeferral !== undefined &&
    historicalDeferral !== T1_LIVE_DB_PRECONDITION_DEFERRED
  ) {
    throw new Error('Immutable preflight evidence contains an unrecognized T1 live-DB deferral');
  }
  if (historicalDeferral !== manifest.t1_live_db_precondition) {
    throw new Error(
      'Current lane manifest T1 live-DB deferral does not match immutable preflight evidence',
    );
  }

  return {
    sourceCommit,
    ...(historicalDeferral === T1_LIVE_DB_PRECONDITION_DEFERRED
      ? { t1LiveDbPrecondition: historicalDeferral }
      : {}),
  };
}

/**
 * Reconstruct a missing active-lane token only after independently proving the
 * lane still owns its branch, worktree, PR head, dependencies, and scope lock.
 * This is recovery of ephemeral state, not a waiver of preflight validation.
 */
export function recoverMissingPreflightToken(
  manifest: LaneManifest,
  branch: string,
  prUrl: string,
  deps: RecoveryDeps = {},
): void {
  const cwd = path.resolve(deps.cwd ?? process.cwd());
  const expectedCwd = path.resolve(
    manifest.execution_location?.cwd ?? manifest.worktree_path,
  );
  if (cwd !== expectedCwd) {
    throw new Error(
      `Lane recovery cwd ${cwd} does not match owned worktree ${expectedCwd}`,
    );
  }
  if (manifest.branch !== branch) {
    throw new Error('Lane recovery requires the manifest-owned branch');
  }
  if (!['started', 'in_progress', 'reopened'].includes(manifest.status)) {
    throw new Error(
      `Lane recovery is not allowed from status ${manifest.status}`,
    );
  }
  if (manifest.blocked_by.length > 0) {
    throw new Error(
      `Lane recovery is blocked by unresolved dependencies: ${manifest.blocked_by.join(', ')}`,
    );
  }

  const expectedTokenPath = preflightTokenPathForBranch(branch);
  const expectedTokenRelative = relativeToRoot(expectedTokenPath);
  const declaredToken = validatePreflightTokenPathValue(
    manifest.preflight_token,
  );
  if (declaredToken !== expectedTokenRelative) {
    throw new Error(
      `Lane recovery token path ${declaredToken} does not match canonical path ${expectedTokenRelative}`,
    );
  }
  if (fs.existsSync(expectedTokenPath)) {
    throw new Error(
      `Lane recovery requires a missing token: ${expectedTokenRelative}`,
    );
  }

  const currentBranch =
    deps.currentBranch ??
    (() => {
      const result = git(['branch', '--show-current'], cwd);
      if (!result.ok || !result.stdout)
        throw new Error('Unable to determine current branch');
      return result.stdout;
    });
  if (currentBranch() !== branch) {
    throw new Error(`Current branch does not match lane branch ${branch}`);
  }

  const headSha = (deps.currentHead ?? (() => currentHeadSha(cwd)))();
  const clean =
    deps.isClean ??
    (() => {
      const result = git(
        ['status', '--porcelain=v1', '--untracked-files=no'],
        cwd,
      );
      if (!result.ok)
        throw new Error(`Unable to inspect working tree: ${result.stderr}`);
      return result.stdout.length === 0;
    });
  if (!clean()) throw new Error('Lane recovery requires a clean working tree');

  const dependenciesReady =
    deps.dependenciesReady ??
    (() =>
      fs.existsSync(path.join(cwd, 'pnpm-lock.yaml')) &&
      fs.existsSync(path.join(cwd, 'node_modules')));
  if (!dependenciesReady()) {
    throw new Error(
      'Lane recovery requires pnpm-lock.yaml and node_modules in the owned worktree',
    );
  }

  const pullRequest = (deps.readPullRequest ?? readPullRequestBinding)(prUrl);
  if (
    pullRequest.url !== prUrl ||
    pullRequest.state !== 'OPEN' ||
    pullRequest.baseRefName !== manifest.base_branch ||
    pullRequest.headRefName !== branch ||
    pullRequest.headRefOid !== headSha
  ) {
    throw new Error(
      'PR binding does not match the open lane branch, base, and current HEAD',
    );
  }

  const activeManifests = (
    deps.activeManifests ??
    (() => resolveActiveLaneManifests().lanes.map((lane) => lane.manifest))
  )();
  const overlap = activeManifestOverlap(
    manifest.issue_id,
    manifest.file_scope_lock,
    activeManifests,
  );
  if (overlap) {
    throw new Error(
      `Lane recovery scope overlaps active ${overlap.issue_id}: ${overlap.overlapping_files.join(', ')}`,
    );
  }

  const immutablePreflightEvidence =
    manifest.tier === 'T1'
      ? readImmutablePreflightEvidence(
          manifest,
          headSha,
          cwd,
          deps.gitRunner ?? git,
        )
      : null;

  const now = (deps.now ?? (() => new Date()))();
  const expiresAt = new Date(
    now.getTime() + (manifest.tier === 'T1' ? 15 : 30) * 60_000,
  );
  const token: PreflightToken = {
    schema_version: 1,
    branch,
    head_sha: headSha,
    tier: manifest.tier,
    issue_id: manifest.issue_id,
    generated_at: now.toISOString(),
    expires_at: expiresAt.toISOString(),
    checks: { git: 'pass', env: 'pass', deps: 'pass' },
    status: 'pass',
    waivers: [],
    baseline_cache_hit: false,
    preflight_run_id: (deps.randomUUID ?? crypto.randomUUID)(),
    required_docs_checked: [
      'docs/05_operations/EXECUTION_TRUTH_MODEL.md',
      'docs/05_operations/LANE_MANIFEST_SPEC.md',
      'docs/05_operations/TRUTH_CHECK_SPEC.md',
    ],
    ...(immutablePreflightEvidence?.t1LiveDbPrecondition
      ? { t1_live_db_precondition: immutablePreflightEvidence.t1LiveDbPrecondition }
      : {}),
  };
  (deps.writeToken ?? writeJsonFile)(expectedTokenPath, token);
}

export function main(argv = process.argv.slice(2)): number {
  const { positionals, flags, bools } = parseArgs(argv);
  const branch = getFlag(flags, 'branch') ?? '';
  const baseBranch = getFlag(flags, 'base') ?? '';
  const prUrl = getFlag(flags, 'pr') ?? '';
  const issueIdRaw =
    positionals[0] ??
    getFlag(flags, 'issue') ??
    issueIdFromBranchName(branch) ??
    '';
  const githubEvent = bools.has('github-event');

  try {
    const issueId = requireIssueId(issueIdRaw);
    if (!branch) {
      throw new Error('Missing required --branch');
    }
    if (!prUrl) {
      throw new Error('Missing required --pr');
    }
    validateBranchName(branch);
    if (!PR_URL_PATTERN.test(prUrl)) {
      emitJson({
        ok: false,
        code: 'pr_url_invalid',
        message: `Invalid PR URL: ${prUrl}`,
        issue_id: issueId,
        branch,
        pr_url: prUrl,
      } satisfies LaneLinkResult);
      return 1;
    }
    if (
      githubEvent &&
      (process.env['GITHUB_ACTIONS'] !== 'true' ||
        !['pull_request', 'pull_request_target'].includes(
          process.env['GITHUB_EVENT_NAME'] ?? '',
        ))
    ) {
      emitJson({
        ok: false,
        code: 'github_event_context_required',
        message:
          '--github-event is restricted to a GitHub Actions pull_request or pull_request_target run',
        issue_id: issueId,
        branch,
        pr_url: prUrl,
      } satisfies LaneLinkResult);
      return 1;
    }

    let preflightRecovered = false;
    let manifest = readManifest(issueId);
    if (githubEvent && !baseBranch) {
      emitJson({
        ok: false,
        code: 'base_branch_required',
        message: '--github-event requires the pull request base via --base',
        issue_id: issueId,
        branch,
        pr_url: prUrl,
      } satisfies LaneLinkResult);
      return 1;
    }
    if (githubEvent && manifest.base_branch !== baseBranch) {
      // A terminal lane keeps its historical binding untouched. Clearing
      // `pr_url` on a `done`/`merged`/`failed`/`superseded`/`cancelled` lane
      // would destroy the record of what shipped and leave an unbound terminal
      // manifest that closeout and reconcile read as a ghost -- the exact
      // failure this issue exists to prevent. Only a live bound lane is
      // invalidated; a terminal one falls through to the ordinary
      // `base_branch_mismatch` refusal and is not mutated at all.
      const invalidatesExistingBinding =
        manifest.branch === branch &&
        manifest.pr_url === prUrl &&
        !TERMINAL_STATUSES.has(manifest.status);
      if (invalidatesExistingBinding) {
        manifest.pr_url = null;
        manifest.status = 'blocked';
        manifest.blocked_by = [
          ...new Set([...manifest.blocked_by, PR_BASE_MISMATCH_BLOCKER]),
        ];
        manifest.heartbeat_at = new Date().toISOString();
        writeBoundManifest(manifest, true);
        emitJson({
          ok: true,
          code: 'pr_binding_invalidated',
          message: `Invalidated ${issueId} PR binding because pull request base ${baseBranch} no longer matches manifest base ${manifest.base_branch}`,
          issue_id: issueId,
          branch,
          status: manifest.status,
          heartbeat_at: manifest.heartbeat_at,
        } satisfies LaneLinkResult);
        return 0;
      }
      emitJson({
        ok: false,
        code: 'base_branch_mismatch',
        message: `Manifest base ${manifest.base_branch} does not match pull request base ${baseBranch}`,
        issue_id: issueId,
        branch,
        pr_url: prUrl,
        status: manifest.status,
        heartbeat_at: manifest.heartbeat_at,
      } satisfies LaneLinkResult);
      return 1;
    }
    const manifestErrors = validateManifest(
      manifest,
      issueToManifestPath(issueId),
    );
    const missingTokenErrors = manifestErrors.filter(
      isMissingPreflightTokenError,
    );
    if (missingTokenErrors.length > 0) {
      const nonMissingTokenErrors = manifestErrors.filter(
        (entry) => !isMissingPreflightTokenError(entry),
      );
      if (nonMissingTokenErrors.length > 0) {
        throw new Error(
          `Manifest validation failed: ${nonMissingTokenErrors.join('; ')}`,
        );
      }
      if (!githubEvent) {
        recoverMissingPreflightToken(manifest, branch, prUrl);
        manifest = readManifest(issueId);
        preflightRecovered = true;
      }
    } else if (manifestErrors.length > 0) {
      throw new Error(
        `Manifest validation failed: ${manifestErrors.join('; ')}`,
      );
    }
    const manifestPath = relativeToRoot(`docs/06_status/lanes/${issueId}.json`);

    if (manifest.branch !== branch) {
      emitJson({
        ok: false,
        code: 'branch_mismatch',
        message: `Manifest branch ${manifest.branch} does not match requested branch ${branch}`,
        issue_id: issueId,
        branch,
        manifest_path: manifestPath,
      } satisfies LaneLinkResult);
      return 1;
    }
    const manifestPrUrl = manifest.pr_url ?? undefined;
    if (manifestPrUrl && manifestPrUrl !== prUrl) {
      emitJson({
        ok: false,
        code: 'pr_url_mismatch',
        message: `Manifest PR ${manifestPrUrl} does not match requested PR ${prUrl}`,
        issue_id: issueId,
        manifest_path: manifestPath,
        branch,
        pr_url: prUrl,
        status: manifest.status,
        heartbeat_at: manifest.heartbeat_at,
      } satisfies LaneLinkResult);
      return 1;
    }
    if (manifest.status === 'in_review') {
      if (!manifestPrUrl) {
        emitJson({
          ok: false,
          code: 'pr_url_missing',
          message: `${issueId} is in_review but manifest has no PR URL`,
          issue_id: issueId,
          manifest_path: manifestPath,
          branch,
          pr_url: prUrl,
          status: manifest.status,
          heartbeat_at: manifest.heartbeat_at,
        } satisfies LaneLinkResult);
        return 1;
      }
      emitJson({
        ok: true,
        code: 'lane_link_pr_noop',
        message: `${issueId} is already in_review for ${prUrl}`,
        issue_id: issueId,
        manifest_path: manifestPath,
        branch,
        pr_url: manifestPrUrl,
        status: manifest.status,
        heartbeat_at: manifest.heartbeat_at,
      } satisfies LaneLinkResult);
      return 0;
    }
    if (manifest.status === 'merged' || manifest.status === 'done') {
      if (!manifestPrUrl) {
        emitJson({
          ok: false,
          code: 'pr_url_missing',
          message: `${issueId} is already ${manifest.status} but manifest has no PR URL`,
          issue_id: issueId,
          manifest_path: manifestPath,
          branch,
          pr_url: prUrl,
          status: manifest.status,
          heartbeat_at: manifest.heartbeat_at,
        } satisfies LaneLinkResult);
        return 1;
      }
      emitJson({
        ok: true,
        code: 'lane_link_pr_noop',
        message: `${issueId} is already ${manifest.status} for ${prUrl}`,
        issue_id: issueId,
        manifest_path: manifestPath,
        branch,
        pr_url: manifestPrUrl,
        status: manifest.status,
        heartbeat_at: manifest.heartbeat_at,
      } satisfies LaneLinkResult);
      return 0;
    }
    if (!['started', 'in_progress', 'reopened'].includes(manifest.status)) {
      emitJson({
        ok: false,
        code: 'status_not_transitionable',
        message: `${issueId} with status ${manifest.status} cannot transition to in_review`,
        issue_id: issueId,
        manifest_path: manifestPath,
        branch,
        status: manifest.status,
      } satisfies LaneLinkResult);
      return 1;
    }

    manifest.status = 'in_review';
    manifest.pr_url = prUrl;
    manifest.heartbeat_at = new Date().toISOString();
    writeBoundManifest(manifest, githubEvent);

    emitJson({
      ok: true,
      code: 'lane_linked',
      issue_id: issueId,
      manifest_path: manifestPath,
      branch: manifest.branch,
      pr_url: manifest.pr_url,
      status: manifest.status,
      heartbeat_at: manifest.heartbeat_at,
      preflight_recovered: preflightRecovered,
    } satisfies LaneLinkResult);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/ENOENT|no such file/i.test(message)) {
      emitJson({
        ok: false,
        code: 'manifest_missing',
        message,
        issue_id: issueIdRaw ? issueIdRaw.toUpperCase() : undefined,
      } satisfies LaneLinkResult);
      return 1;
    }
    emitJson({
      ok: false,
      code: 'lane_link_pr_failed',
      message,
      issue_id: issueIdRaw ? issueIdRaw.toUpperCase() : undefined,
      branch: branch || undefined,
      pr_url: prUrl || undefined,
    } satisfies LaneLinkResult);
    return /Not in a git repository/i.test(message) ? 3 : 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = main();
}
