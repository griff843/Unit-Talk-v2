/**
 * WORK-2026120604 -- Stage 1 branch adoption (PROPOSAL CANDIDATE, DISABLED).
 *
 * Existing-branch readmission (`--readmit-existing-branch`) cannot adopt a
 * content branch whose repo-owned work order exists only on that branch:
 * preflight PL1 reads `.ops/work/<ID>.md` from the main control checkout's
 * HEAD, and readmission must run from main. A new `WORK-###` identity is
 * therefore unreadmittable until its work order is merged to main by some
 * other PR, which in practice meant abandoning the content branch and its PR
 * (#1859 -> #1876, #1870 -> #1877).
 *
 * This module holds the pure rules for an explicit, opt-in adoption mode:
 *
 *   - `--adopt-branch-work-order` may only accompany `--readmit-existing-branch`
 *     for a repo-owned `WORK-###` identity;
 *   - the work order is read from the exact branch head that the readmission
 *     token already binds (`branch_head_sha`), only when main does not have it;
 *   - the branch may ADD exactly that one work order and must not add, modify,
 *     delete or rename any other `.ops/work/` file;
 *   - repository identity for the PR match (PRA14/PRA15/PRA17) may be resolved
 *     through the REST API when `gh repo view` (GraphQL) is unavailable;
 *   - a declared `*.test.ts` path that does not exist on the branch yet may be
 *     declared when its parent directory exists there (the same rule fresh
 *     admission already applies via `normalizeFileScope`).
 *
 * Nothing here changes a tier, the mechanical floor (PE2), singleton paths,
 * PL6 overlap, the file-scope lock, the scope guard, or T1 artifacts.
 *
 * The mode is OFF: `BRANCH_ADOPTION_ENABLED` is `false`, and both preflight and
 * lane-start refuse the flag while it is. Turning it on is an owner decision
 * (lane/dispatch system change, PM architecture), made in its own PR.
 */

import { spawnSync } from 'node:child_process';

export const BRANCH_ADOPTION_FLAG = 'adopt-branch-work-order';

/** Disabled. Flipping this is a separate, owner-approved PR. */
export const BRANCH_ADOPTION_ENABLED = false;

export type WorkOrderAdoptionSource = 'main-head' | 'branch-head';

const REPO_OWNED_WORK_ID = /^WORK-\d+$/u;
const WORK_ORDER_DIR = '.ops/work/';

export interface BranchAdoptionRequest {
  requested: boolean;
  readmitExistingBranch: boolean;
  issueId: string;
  enabled?: boolean;
}

/**
 * Returns a refusal reason, or `null` when the request is admissible.
 * A request that did not ask for adoption is always admissible (no-op).
 */
export function branchAdoptionRefusal(request: BranchAdoptionRequest): string | null {
  if (!request.requested) return null;
  const enabled = request.enabled ?? BRANCH_ADOPTION_ENABLED;
  if (!enabled) {
    return (
      `--${BRANCH_ADOPTION_FLAG} is a disabled proposal candidate (WORK-2026120604); ` +
      'enabling it is a separate owner decision'
    );
  }
  if (!request.readmitExistingBranch) {
    return `--${BRANCH_ADOPTION_FLAG} is only valid with --readmit-existing-branch`;
  }
  if (!REPO_OWNED_WORK_ID.test(request.issueId)) {
    return `--${BRANCH_ADOPTION_FLAG} is only valid for a repo-owned WORK-### identity, not ${request.issueId}`;
  }
  return null;
}

export interface WorkOrderPathChange {
  /** `git diff --name-status --no-renames` status letter (A, M, D, T, ...). */
  status: string;
  path: string;
}

export function parseNameStatus(output: string): WorkOrderPathChange[] {
  return output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [status = '', ...rest] = line.split(/\t/u);
      return { status: status.trim(), path: rest.join('\t').trim() };
    });
}

export interface BranchHeadWorkOrderInput {
  issueId: string;
  /** Work order committed at the main control checkout HEAD, or null. */
  headWorkOrder: string | null;
  /** Work order at the exact branch head, or null. */
  branchWorkOrder: string | null;
  /** `.ops/work/` changes between merge-base(main, branch) and the branch head. */
  workOrderChanges: WorkOrderPathChange[];
}

export type BranchHeadWorkOrderEvaluation =
  | { ok: true; source: WorkOrderAdoptionSource; text: string; detail: string }
  | { ok: false; detail: string };

/**
 * Decide which work order text preflight's PL1/PL2/PL4 read in adoption mode.
 *
 * Main wins when it has the work order: adoption then changes nothing. Only
 * when main lacks it may the branch supply it, and only if the branch adds
 * exactly that one file under `.ops/work/` and touches no other work order.
 */
export function evaluateBranchHeadWorkOrder(
  input: BranchHeadWorkOrderInput,
): BranchHeadWorkOrderEvaluation {
  const ownPath = `${WORK_ORDER_DIR}${input.issueId}.md`;
  const foreign = input.workOrderChanges.filter(
    (change) => change.path !== ownPath || change.status !== 'A',
  );
  if (foreign.length > 0) {
    return {
      ok: false,
      detail:
        'branch changes work orders other than adding its own ' +
        `${ownPath}: ${foreign.map((change) => `${change.status} ${change.path}`).join(', ')}`,
    };
  }
  if (input.headWorkOrder !== null) {
    return {
      ok: true,
      source: 'main-head',
      text: input.headWorkOrder,
      detail: `${ownPath} is committed at main HEAD; adoption reads main, unchanged`,
    };
  }
  if (input.branchWorkOrder === null) {
    return {
      ok: false,
      detail: `${ownPath} is committed neither at main HEAD nor at the branch head`,
    };
  }
  const added = input.workOrderChanges.some(
    (change) => change.path === ownPath && change.status === 'A',
  );
  if (!added) {
    return {
      ok: false,
      detail: `${ownPath} is present at the branch head but is not added by the branch itself`,
    };
  }
  return {
    ok: true,
    source: 'branch-head',
    text: input.branchWorkOrder,
    detail: `${ownPath} is added by the branch and read from its exact head`,
  };
}

/**
 * Readmission requires every declared path to exist at the branch ref. In
 * adoption mode a `*.test.ts` path that does not exist yet is accepted when its
 * parent directory exists there -- the same rule fresh admission applies to
 * every path. It is still part of the declared scope: it is locked, overlap-
 * checked, and counted by the mechanical floor like any other path.
 */
export function findMissingAdoptionScopePaths(
  fileScope: string[],
  existsAtTarget: (repoRelativePath: string, kind: 'file' | 'directory') => boolean,
  adoptBranchWorkOrder: boolean,
): string[] {
  return fileScope.filter((filePath) => {
    if (filePath.startsWith('docs/06_status/proof/')) return false;
    const directoryGlob = filePath.endsWith('/**');
    const targetPath = directoryGlob ? filePath.slice(0, -3) : filePath;
    if (existsAtTarget(targetPath, directoryGlob ? 'directory' : 'file')) return false;
    if (adoptBranchWorkOrder && !directoryGlob && /\.test\.ts$/u.test(targetPath)) {
      const parent = targetPath.includes('/') ? targetPath.slice(0, targetPath.lastIndexOf('/')) : '';
      return !(parent && existsAtTarget(parent, 'directory'));
    }
    return true;
  });
}

/** `owner/repo` from a GitHub remote URL, or null. */
export function repositoryFromRemoteUrl(url: string): string | null {
  const match = url
    .trim()
    .match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/u);
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * Accept a REST-reported repository only when it is the same repository the
 * origin remote names. Returns the API's canonical `full_name`, or null.
 */
export function confirmRestRepository(remoteRepository: string | null, apiFullName: string | null): string | null {
  if (!remoteRepository || !apiFullName) return null;
  return remoteRepository.toLowerCase() === apiFullName.trim().toLowerCase() ? apiFullName.trim() : null;
}

export interface AdoptionTokenFields {
  work_order_adoption?: WorkOrderAdoptionSource;
}

/** Token/request binding: the flag and the token's adoption record must agree. */
export function adoptionTokenErrors(token: AdoptionTokenFields, adoptBranchWorkOrder: boolean): string[] {
  const recorded = token.work_order_adoption;
  if (adoptBranchWorkOrder && recorded === undefined) {
    return ['token was not minted in branch work-order adoption mode'];
  }
  if (!adoptBranchWorkOrder && recorded !== undefined) {
    return ['token was minted in branch work-order adoption mode; lane-start must pass the same flag'];
  }
  if (recorded !== undefined && recorded !== 'main-head' && recorded !== 'branch-head') {
    return [`token records an unknown work-order adoption source ${String(recorded)}`];
  }
  return [];
}

/**
 * Read the facts `evaluateBranchHeadWorkOrder` needs, from git, at an exact
 * target ref. `cwd` is the repository root (injectable for tests).
 */
export function readBranchHeadWorkOrderInput(
  issueId: string,
  targetRef: string,
  cwd: string,
): BranchHeadWorkOrderInput | { error: string } {
  const run = (args: string[]) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
    return { ok: result.status === 0, stdout: result.stdout ?? '', stderr: (result.stderr ?? '').trim() };
  };
  const ownPath = `${WORK_ORDER_DIR}${issueId}.md`;
  const head = run(['show', `HEAD:${ownPath}`]);
  const branch = run(['show', `${targetRef}:${ownPath}`]);
  const mergeBase = run(['merge-base', 'HEAD', targetRef]);
  if (!mergeBase.ok || !mergeBase.stdout.trim()) {
    return { error: `no merge base between HEAD and ${targetRef}: ${mergeBase.stderr}` };
  }
  const diff = run([
    'diff',
    '--name-status',
    '--no-renames',
    mergeBase.stdout.trim(),
    targetRef,
    '--',
    WORK_ORDER_DIR,
  ]);
  if (!diff.ok) {
    return { error: `unable to diff work orders on ${targetRef}: ${diff.stderr}` };
  }
  return {
    issueId,
    headWorkOrder: head.ok ? head.stdout : null,
    branchWorkOrder: branch.ok ? branch.stdout : null,
    workOrderChanges: parseNameStatus(diff.stdout),
  };
}

/**
 * Repository identity without GraphQL: the origin remote, confirmed by the
 * REST API. Used only in adoption mode, as a fallback when `gh repo view`
 * fails. The PR checks that consume it are unchanged.
 */
export function readRepositoryViaRest(cwd: string): string | null {
  const remote = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8', stdio: 'pipe' });
  const remoteRepository = remote.status === 0 ? repositoryFromRemoteUrl(remote.stdout ?? '') : null;
  if (!remoteRepository) return null;
  const api = spawnSync('gh', ['api', `repos/${remoteRepository}`, '--jq', '.full_name'], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  return confirmRestRepository(remoteRepository, api.status === 0 ? api.stdout ?? '' : null);
}
