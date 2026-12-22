import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { withRegistryLock } from '../../.agent-os/vendor/registry-lock.js';
import {
  type LaneExecutionLocation,
  normalizeExecutionCwd,
  validateLaneCwd,
  validateLeaseCwdCoherence,
} from './lane-execution.js';
import {
  ROOT,
  emitJson,
  ensureDir,
  getFlag,
  getFlags,
  normalizeFileScope,
  parseArgs,
  relativeToRoot,
  requireIssueId,
  readAllManifests,
  TERMINAL_STATUSES,
  SUCCESS_TERMINAL_STATUSES,
  type LaneManifestStatus,
} from './shared.js';

export type LeaseExecutor = 'claude' | 'codex-cli' | 'codex-cloud';
export type LeaseStatus = 'active' | 'stale_reclaim_required' | 'reclaimed' | 'released';

export interface LeaseOwner {
  user: string;
  host: string;
  pid: number;
  session_id: string;
}

export interface DispatchLease {
  schema_version: 1;
  issue_id: string;
  branch: string;
  executor: LeaseExecutor;
  cwd: string;
  worktree_path?: string;
  execution_location?: Pick<LaneExecutionLocation, 'cwd'>;
  file_scope_lock: string[];
  heartbeat_at: string;
  expires_at: string;
  owner: LeaseOwner;
  status: LeaseStatus;
  reclaim_history?: LeaseReclaimRecord[];
}

/**
 * Why a reclaim was admitted.
 *
 * `terminal_lane` is the case the clock cannot see: the lane that owned the
 * lease already reached a terminal state, so the lease is finished however
 * much TTL remains. Recording which rule admitted a reclaim is what makes a
 * later audit able to tell a governed reclaim from a lapsed one.
 */
export type LeaseReclaimAdmission = 'terminal_lane' | 'lapsed_ttl' | 'surrendered_status';

export interface LeaseReclaimRecord {
  reclaimed_at: string;
  reclaimed_by: string;
  reason: string;
  previous_owner: LeaseOwner;
  previous_status: LeaseStatus;
  last_heartbeat_at: string;
  locked_files: string[];
  branch: string;
  branch_status: string;
  pr_status: string;
  /** Optional for backward compatibility: records written before the
   *  terminality gate landed carry no admission rule. */
  admitted_by?: LeaseReclaimAdmission;
}

export interface LeaseReservationInput {
  issue_id: string;
  branch: string;
  executor: LeaseExecutor;
  cwd: string;
  worktree_path?: string;
  execution_location?: Pick<LaneExecutionLocation, 'cwd'>;
  file_scope_lock: string[];
  owner: LeaseOwner;
  heartbeat_at?: string;
  expires_at?: string;
  ttl_ms?: number;
}

export interface LeaseHeartbeatInput {
  issue_id: string;
  branch?: string;
  executor?: LeaseExecutor;
  cwd?: string;
  owner?: LeaseOwner;
  heartbeat_at?: string;
  ttl_ms?: number;
}

export interface LeaseReleaseInput {
  issue_id: string;
  actor: string;
  reason: string;
  released_at?: string;
}

export interface LeaseReclaimInput {
  issue_id: string;
  actor: string;
  reason: string;
  branch_status?: string;
  pr_status?: string;
  reclaimed_at?: string;
}

export type LeaseReserveResult =
  | {
      ok: true;
      code: 'lease_reserved' | 'lease_renewed' | 'lease_reclaimed' | 'lease_released';
      lease: DispatchLease;
      lease_path: string;
      stale_leases: DispatchLease[];
    }
  | {
      ok: false;
      code:
        | 'lease_missing_required_fields'
        | 'lease_invalid_existing'
        | 'lease_invalid_cwd'
        | 'lease_conflict'
        | 'lease_stale_reclaim_required'
        | 'lease_admission_closed';
      message: string;
      missing_fields?: string[];
      lease?: DispatchLease;
      conflicting_lease?: DispatchLease;
      overlapping_files?: string[];
      stale_leases?: DispatchLease[];
    };

const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000;
const EXECUTOR_TTL_MS: Record<LeaseExecutor, number> = {
  claude: 48 * 60 * 60 * 1000,
  'codex-cli': DEFAULT_TTL_MS,
  'codex-cloud': DEFAULT_TTL_MS,
};
const ACTIVE_NON_RECLAIMED = new Set<LeaseStatus>(['active', 'stale_reclaim_required']);
const VALID_EXECUTORS = new Set<LeaseExecutor>(['claude', 'codex-cli', 'codex-cloud']);
const VALID_STATUSES = new Set<LeaseStatus>([
  'active',
  'stale_reclaim_required',
  'reclaimed',
  'released',
]);

/**
 * Coordination state belongs to the control checkout, not to whichever linked
 * worktree happens to execute an ops command.
 *
 * `lane-start` runs from the control checkout and therefore reserves the lease
 * there. Before UTV2-1690, `lane-close` imported a registry path derived from
 * its own worktree root, so it released a shadow/nonexistent lease while the
 * real control-checkout lease remained active. Git's common directory is the
 * stable identity shared by every linked worktree, and its parent is the
 * control checkout for this non-bare repository.
 */
export function resolveControlCheckoutRoot(
  repoRoot = ROOT,
  commonGitDir?: string,
): string {
  const rawCommonDir = commonGitDir ?? execFileSync(
    'git',
    ['-C', repoRoot, 'rev-parse', '--git-common-dir'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
  const absoluteCommonDir = path.isAbsolute(rawCommonDir)
    ? path.normalize(rawCommonDir)
    : path.resolve(repoRoot, rawCommonDir);
  if (path.basename(absoluteCommonDir) !== '.git') {
    throw new Error(
      `Unable to resolve control checkout from git common directory: ${absoluteCommonDir}`,
    );
  }
  return path.dirname(absoluteCommonDir);
}

export const CONTROL_CHECKOUT_ROOT = resolveControlCheckoutRoot();
export const LEASE_REGISTRY_DIR = path.join(CONTROL_CHECKOUT_ROOT, '.ops', 'leases');

export interface TerminalLeaseReleaseTransaction {
  warnings: string[];
  commit: () => void;
  rollback: () => void;
}

export interface ActiveLeaseCheckInput {
  issue_id: string;
  branch: string;
  executor: LeaseExecutor;
  cwd: string;
  file_scope_lock: string[];
}

export function leaseTtlMsForExecutor(executor: LeaseExecutor): number {
  return EXECUTOR_TTL_MS[executor];
}

export function defaultLeaseOwner(sessionId = process.env.CODEX_SESSION_ID): LeaseOwner {
  return {
    user: os.userInfo().username || 'unknown',
    host: os.hostname() || 'unknown',
    pid: process.pid,
    session_id: sessionId?.trim() || `${os.hostname()}:${process.pid}`,
  };
}

export function leasePathForIssue(
  issueId: string,
  registryDir = LEASE_REGISTRY_DIR,
): string {
  return path.join(registryDir, `${issueId.toUpperCase()}.json`);
}

export function readAllLeases(registryDir = LEASE_REGISTRY_DIR): DispatchLease[] {
  if (!fs.existsSync(registryDir)) {
    return [];
  }

  return fs
    .readdirSync(registryDir)
    .filter((entry) => entry.endsWith('.json'))
    .sort((left, right) => left.localeCompare(right))
    .map((entry) => {
      const leasePath = path.join(registryDir, entry);
      const lease = JSON.parse(fs.readFileSync(leasePath, 'utf8')) as unknown;
      const errors = validateLease(lease);
      if (errors.length > 0) {
        throw new Error(`${relativePathOrAbsolute(leasePath)}: ${errors.join('; ')}`);
      }
      return lease as DispatchLease;
    });
}

export function writeLeaseAtomic(
  leasePath: string,
  lease: DispatchLease,
  tempSuffix = `${process.pid}.${Date.now()}.tmp`,
): void {
  const errors = validateLease(lease);
  if (errors.length > 0) {
    throw new Error(errors.join('; '));
  }

  ensureDir(path.dirname(leasePath));
  const tempPath = `${leasePath}.${tempSuffix}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(lease, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, leasePath);
}

export function reserveLease(
  input: Partial<LeaseReservationInput>,
  options: { registryDir?: string; now?: Date } = {},
): LeaseReserveResult {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? new Date();
  const missingFields = missingReservationFields(input);
  if (missingFields.length > 0) {
    return {
      ok: false,
      code: 'lease_missing_required_fields',
      message: `Missing required lease fields: ${missingFields.join(', ')}`,
      missing_fields: missingFields,
    };
  }

  const issueId = requireIssueId(input.issue_id ?? '');
  const branch = input.branch ?? '';
  const executor = input.executor;
  const cwd = input.cwd ?? '';
  const owner = input.owner ?? defaultLeaseOwner();
  const requestedScope = input.file_scope_lock ?? [];
  if (!executor || !VALID_EXECUTORS.has(executor)) {
    return {
      ok: false,
      code: 'lease_missing_required_fields',
      message: `Invalid executor: ${input.executor}`,
      missing_fields: ['executor'],
    };
  }

  const heartbeatAt = input.heartbeat_at ?? now.toISOString();
  const expiresAt =
    input.expires_at ??
    new Date(now.getTime() + (input.ttl_ms ?? leaseTtlMsForExecutor(executor))).toISOString();
  let fileScopeLock: string[];
  try {
    fileScopeLock = normalizeFileScopeForLease(requestedScope);
  } catch (error) {
    return {
      ok: false,
      code: 'lease_missing_required_fields',
      message: error instanceof Error ? error.message : String(error),
    };
  }
  const cwdErrors = validateLaneCwd({ cwd, fileScope: fileScopeLock });
  const coherenceErrors = validateLeaseCwdCoherence({
    lease_cwd: cwd,
    worktree_path: input.worktree_path,
    execution_location: input.execution_location,
  });
  const executionErrors = [...cwdErrors, ...coherenceErrors];
  if (executionErrors.length > 0) {
    return {
      ok: false,
      code: 'lease_invalid_cwd',
      message: executionErrors.join('; '),
    };
  }
  const lease: DispatchLease = {
    schema_version: 1,
    issue_id: issueId,
    branch,
    executor,
    cwd: normalizeCwd(cwd),
    worktree_path: input.worktree_path ? normalizeCwd(input.worktree_path) : undefined,
    execution_location: input.execution_location
      ? { cwd: normalizeCwd(input.execution_location.cwd) }
      : undefined,
    file_scope_lock: fileScopeLock,
    heartbeat_at: heartbeatAt,
    expires_at: expiresAt,
    owner,
    status: 'active',
  };

  const leaseErrors = validateLease(lease);
  if (leaseErrors.length > 0) {
    return {
      ok: false,
      code: 'lease_missing_required_fields',
      message: `Invalid lease reservation: ${leaseErrors.join('; ')}`,
    };
  }

  // WORK-2026122208: the vendored lane-state kit closes this registry with
  // `.local-admission-closed` while authority is with shared lane state (resume)
  // or a hand-over is pending (import), and takes the registry lock while it
  // lends a partition. Legacy lane-start reserves here too, so it takes the
  // same lock and refuses while the fence stands, as the merge mutex already
  // does (merge-handover-guard.ts). Fails closed if either can't be verified.
  try {
    return withRegistryLock(registryDir, () => {
      if (pathExists(path.join(registryDir, LOCAL_ADMISSION_FENCE))) {
        return {
          ok: false,
          code: 'lease_admission_closed',
          message:
            `This registry admits no new lease: ${LOCAL_ADMISSION_FENCE} is present at ` +
            `${relativePathOrAbsolute(registryDir)} (lane-state authority is not local here)`,
        };
      }
      return reserveLeaseUnderLock(lease, issueId, fileScopeLock, registryDir, now);
    });
  } catch (error) {
    return {
      ok: false,
      code: 'lease_admission_closed',
      message: `Cannot verify local lease admission: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export const LOCAL_ADMISSION_FENCE = '.local-admission-closed';

function pathExists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function reserveLeaseUnderLock(
  lease: DispatchLease,
  issueId: string,
  fileScopeLock: string[],
  registryDir: string,
  now: Date,
): LeaseReserveResult {
  let existingLeases: DispatchLease[];
  try {
    existingLeases = readAllLeases(registryDir);
  } catch (error) {
    return {
      ok: false,
      code: 'lease_invalid_existing',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const staleLeases = markExpiredActiveLeases(existingLeases, now, registryDir);
  for (const existing of existingLeases) {
    if (!ACTIVE_NON_RECLAIMED.has(existing.status)) {
      continue;
    }

    const overlappingFiles = overlappingScope(fileScopeLock, existing.file_scope_lock);
    if (overlappingFiles.length === 0) {
      continue;
    }

    const sameLease =
      existing.issue_id === lease.issue_id &&
      existing.branch === lease.branch &&
      existing.executor === lease.executor &&
      existing.cwd === lease.cwd;
    if (sameLease && existing.status === 'active') {
      const leasePath = leasePathForIssue(issueId, registryDir);
      writeLeaseAtomic(leasePath, lease);
      return {
        ok: true,
        code: 'lease_renewed',
        lease,
        lease_path: relativePathOrAbsolute(leasePath),
        stale_leases: staleLeases,
      };
    }

    return {
      ok: false,
      code:
        existing.status === 'stale_reclaim_required'
          ? 'lease_stale_reclaim_required'
          : 'lease_conflict',
      message:
        existing.status === 'stale_reclaim_required'
          ? `Expired lease for ${existing.issue_id} requires explicit reclaim`
          : `Requested scope overlaps active lease for ${existing.issue_id}`,
      conflicting_lease: existing,
      overlapping_files: overlappingFiles,
      stale_leases: staleLeases,
    };
  }

  const leasePath = leasePathForIssue(issueId, registryDir);
  writeLeaseAtomic(leasePath, lease);
  return {
    ok: true,
    code: 'lease_reserved',
    lease,
    lease_path: relativePathOrAbsolute(leasePath),
    stale_leases: staleLeases,
  };
}

export function heartbeatLease(
  input: Partial<LeaseHeartbeatInput>,
  options: { registryDir?: string; now?: Date } = {},
): LeaseReserveResult {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? new Date();
  const issueId = requireIssueId(input.issue_id ?? '');
  const leasePath = leasePathForIssue(issueId, registryDir);
  if (!fs.existsSync(leasePath)) {
    return {
      ok: false,
      code: 'lease_invalid_existing',
      message: `Lease not found: ${issueId}`,
    };
  }

  let lease: DispatchLease;
  try {
    lease = JSON.parse(fs.readFileSync(leasePath, 'utf8')) as DispatchLease;
    const errors = validateLease(lease);
    if (errors.length > 0) {
      throw new Error(errors.join('; '));
    }
  } catch (error) {
    return {
      ok: false,
      code: 'lease_invalid_existing',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const requestedCwd = input.cwd ? normalizeCwd(input.cwd) : undefined;
  if (
    (input.branch && lease.branch !== input.branch) ||
    (input.executor && lease.executor !== input.executor) ||
    (requestedCwd && lease.cwd !== requestedCwd)
  ) {
    return {
      ok: false,
      code: 'lease_conflict',
      message: `Heartbeat target does not match lease ${issueId}`,
      conflicting_lease: lease,
    };
  }

  const staleLeases = markExpiredActiveLeases([lease], now, registryDir);
  if (lease.status === 'stale_reclaim_required') {
    return {
      ok: false,
      code: 'lease_stale_reclaim_required',
      message: `Expired lease for ${lease.issue_id} requires explicit reclaim`,
      conflicting_lease: lease,
      stale_leases: staleLeases,
    };
  }

  if (lease.status !== 'active') {
    return {
      ok: false,
      code: 'lease_conflict',
      message: `Heartbeat requires active lease for ${issueId}, got ${lease.status}`,
      conflicting_lease: lease,
    };
  }

  const heartbeatAt = input.heartbeat_at ?? now.toISOString();
  const ttlMs = input.ttl_ms ?? leaseTtlMsForExecutor(lease.executor);
  const updated: DispatchLease = {
    ...lease,
    owner: input.owner ?? lease.owner,
    heartbeat_at: heartbeatAt,
    expires_at: new Date(new Date(heartbeatAt).getTime() + ttlMs).toISOString(),
    status: 'active',
  };
  writeLeaseAtomic(leasePath, updated);
  return {
    ok: true,
    code: 'lease_renewed',
    lease: updated,
    lease_path: relativePathOrAbsolute(leasePath),
    stale_leases: staleLeases,
  };
}

export function reclaimLease(
  input: Partial<LeaseReclaimInput>,
  options: {
    registryDir?: string;
    now?: Date;
    /** Injectable for tests, and defaulted from the lane manifests exactly as
     *  `buildLeaseStaleReport` does, so both paths read one source. */
    laneStatusByIssue?: ReadonlyMap<string, LaneManifestStatus>;
  } = {},
): LeaseReserveResult {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? new Date();
  const issueId = requireIssueId(input.issue_id ?? '');
  if (!input.actor || !input.reason) {
    const missing = [
      ...(!input.actor ? ['actor'] : []),
      ...(!input.reason ? ['reason'] : []),
    ];
    return {
      ok: false,
      code: 'lease_missing_required_fields',
      message: `Missing required lease reclaim fields: ${missing.join(', ')}`,
      missing_fields: missing,
    };
  }

  const leasePath = leasePathForIssue(issueId, registryDir);
  if (!fs.existsSync(leasePath)) {
    return {
      ok: false,
      code: 'lease_invalid_existing',
      message: `Lease not found: ${issueId}`,
    };
  }

  const lease = JSON.parse(fs.readFileSync(leasePath, 'utf8')) as DispatchLease;
  const errors = validateLease(lease);
  if (errors.length > 0) {
    return {
      ok: false,
      code: 'lease_invalid_existing',
      message: errors.join('; '),
    };
  }
  const expired = new Date(lease.expires_at).getTime() <= now.getTime();

  // Terminality, not the clock, is the primary admission rule. A lane that
  // reached a terminal state has provably finished with its file scope, and
  // gating reclaim on TTL alone left such a lease blocking unrelated lanes for
  // up to 48 hours with `ops:lease release` as the only escape -- recorded on
  // UTV2-1830, 1835, 1838, 1840, 1849, 1855, 1858 and 1860.
  //
  // `findLeasesHeldByTerminalLanes` is reused rather than re-deriving the
  // predicate here, so its refusal to treat an *unknown* lane state as
  // terminal is inherited rather than reimplemented. A second copy is exactly
  // how the two rules would later drift apart.
  const laneStatusByIssue =
    options.laneStatusByIssue ??
    new Map(readAllManifests().map((manifest) => [manifest.issue_id.toUpperCase(), manifest.status]));
  const heldByTerminalLane = findLeasesHeldByTerminalLanes(laneStatusByIssue, registryDir).some(
    (finding) => finding.issue_id.toUpperCase() === issueId.toUpperCase(),
  );

  const admittedBy: LeaseReclaimAdmission | null = heldByTerminalLane
    ? 'terminal_lane'
    : expired
      ? 'lapsed_ttl'
      : lease.status !== 'active'
        ? 'surrendered_status'
        : null;

  if (admittedBy === null) {
    return {
      ok: false,
      code: 'lease_conflict',
      message:
        `Lease ${issueId} is not stale, its lane has not reached a terminal state, ` +
        'and it cannot be reclaimed',
      conflicting_lease: lease,
    };
  }

  const reclaimed: DispatchLease = {
    ...lease,
    status: 'reclaimed',
    reclaim_history: [
      ...(lease.reclaim_history ?? []),
      {
        reclaimed_at: input.reclaimed_at ?? now.toISOString(),
        reclaimed_by: input.actor,
        reason: input.reason,
        previous_owner: lease.owner,
        previous_status: lease.status,
        last_heartbeat_at: lease.heartbeat_at,
        locked_files: lease.file_scope_lock,
        branch: lease.branch,
        branch_status: input.branch_status ?? 'unknown',
        pr_status: input.pr_status ?? 'unknown',
        admitted_by: admittedBy,
      },
    ],
  };
  writeLeaseAtomic(leasePath, reclaimed);
  return {
    ok: true,
    code: 'lease_reclaimed',
    lease: reclaimed,
    lease_path: relativePathOrAbsolute(leasePath),
    stale_leases: [],
  };
}

export function releaseLease(
  input: Partial<LeaseReleaseInput>,
  options: { registryDir?: string; now?: Date } = {},
): LeaseReserveResult {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? new Date();
  const issueId = requireIssueId(input.issue_id ?? '');
  if (!input.actor || !input.reason) {
    const missing = [
      ...(!input.actor ? ['actor'] : []),
      ...(!input.reason ? ['reason'] : []),
    ];
    return {
      ok: false,
      code: 'lease_missing_required_fields',
      message: `Missing required lease release fields: ${missing.join(', ')}`,
      missing_fields: missing,
    };
  }

  const leasePath = leasePathForIssue(issueId, registryDir);
  if (!fs.existsSync(leasePath)) {
    return {
      ok: false,
      code: 'lease_invalid_existing',
      message: `Lease not found: ${issueId}`,
    };
  }

  const lease = JSON.parse(fs.readFileSync(leasePath, 'utf8')) as DispatchLease;
  const errors = validateLease(lease);
  if (errors.length > 0) {
    return {
      ok: false,
      code: 'lease_invalid_existing',
      message: errors.join('; '),
    };
  }

  // A cleanup replay must be a true no-op. Rewriting an already surrendered
  // lease appended an unbounded series of synthetic release records and made
  // it impossible to distinguish the actual release from later retries.
  if (lease.status === 'released' || lease.status === 'reclaimed') {
    return {
      ok: true,
      code: 'lease_released',
      lease,
      lease_path: relativePathOrAbsolute(leasePath),
      stale_leases: [],
    };
  }

  const released: DispatchLease = {
    ...lease,
    status: 'released',
    reclaim_history: [
      ...(lease.reclaim_history ?? []),
      {
        reclaimed_at: input.released_at ?? now.toISOString(),
        reclaimed_by: input.actor,
        reason: `released: ${input.reason}`,
        previous_owner: lease.owner,
        previous_status: lease.status,
        last_heartbeat_at: lease.heartbeat_at,
        locked_files: lease.file_scope_lock,
        branch: lease.branch,
        branch_status: 'released_by_owner',
        pr_status: 'released_by_owner',
      },
    ],
  };
  writeLeaseAtomic(leasePath, released);
  return {
    ok: true,
    code: 'lease_released',
    lease: released,
    lease_path: relativePathOrAbsolute(leasePath),
    stale_leases: [],
  };
}

function isMissingLeaseResult(result: LeaseReserveResult): boolean {
  return !result.ok &&
    result.code === 'lease_invalid_existing' &&
    result.message.startsWith('Lease not found:');
}

/**
 * Releases the lane lease before a terminal manifest is persisted, while
 * retaining an exact rollback snapshot until the manifest write succeeds.
 *
 * Ordering is deliberate: a crash may leave a live manifest with a released
 * lease (safe and retryable), but it must never leave a terminal manifest with
 * an active lease. Synchronous write failures restore the byte-for-byte prior
 * lease so the two local persistence surfaces behave transactionally.
 */
export function beginTerminalLeaseRelease(
  input: LeaseReleaseInput,
  options: { registryDir?: string; now?: Date } = {},
): TerminalLeaseReleaseTransaction {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const issueId = requireIssueId(input.issue_id);
  const leasePath = leasePathForIssue(issueId, registryDir);
  const before = fs.existsSync(leasePath) ? fs.readFileSync(leasePath) : null;
  const result = releaseLease(input, options);
  if (!result.ok && !isMissingLeaseResult(result)) {
    throw new Error(`Failed to release dispatch lease: ${result.code} ${result.message}`);
  }

  let active = true;
  return {
    warnings: result.ok ? [] : [`dispatch lease already released or missing: ${result.message}`],
    commit: () => {
      active = false;
    },
    rollback: () => {
      if (!active) return;
      if (before === null) {
        fs.rmSync(leasePath, { force: true });
      } else {
        ensureDir(path.dirname(leasePath));
        const temporary = `${leasePath}.${process.pid}.${Date.now()}.rollback.tmp`;
        fs.writeFileSync(temporary, before);
        fs.renameSync(temporary, leasePath);
      }
      active = false;
    },
  };
}

export function validateActiveLeaseForLane(
  input: ActiveLeaseCheckInput,
  registryDir = LEASE_REGISTRY_DIR,
  now = new Date(),
): string[] {
  const issueId = requireIssueId(input.issue_id);
  const expectedCwd = normalizeCwd(input.cwd);
  let expectedScope: string[];
  try {
    expectedScope = normalizeFileScopeForLease(input.file_scope_lock);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  let leases: DispatchLease[];
  try {
    leases = readAllLeases(registryDir);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  markExpiredActiveLeases(leases, now, registryDir);
  const lease = leases.find((candidate) => candidate.issue_id === issueId);
  if (!lease) {
    return [`matching active lease required for ${issueId}`];
  }
  const errors: string[] = [];
  if (lease.status !== 'active') {
    errors.push(`lease status must be active, got ${lease.status}`);
  }
  if (new Date(lease.expires_at).getTime() <= now.getTime()) {
    errors.push('lease is expired');
  }
  if (lease.branch !== input.branch) {
    errors.push(`lease branch mismatch: expected ${input.branch}, got ${lease.branch}`);
  }
  if (lease.executor !== input.executor) {
    errors.push(`lease executor mismatch: expected ${input.executor}, got ${lease.executor}`);
  }
  if (lease.cwd !== expectedCwd) {
    errors.push(`lease cwd mismatch: expected ${expectedCwd}, got ${lease.cwd}`);
  }
  if (!sameStringSet(lease.file_scope_lock, expectedScope)) {
    errors.push(
      `lease file_scope_lock mismatch: expected ${expectedScope.join(', ')}, got ${lease.file_scope_lock.join(', ')}`,
    );
  }
  return errors;
}

/**
 * Detect resources still held by lanes that have already ended
 * (UTV2-1619 capability 13).
 *
 * WHY THIS EXISTS. Release was tied to a side effect rather than to the lane's
 * recorded lifecycle transition, so a terminal lane kept its lease until the TTL
 * happened to expire. Measured 2026-08-05: UTV2-1634 truth-closed at
 * 2026-08-04T20:03:44Z and its lease was still `active` seventeen hours later,
 * holding the exact files the next lane needed. The lane's `done` state played
 * no part in the release; only the clock would have.
 *
 * This reports rather than mutates. Detection is not deletion -- a held resource
 * can be the only extant record of real work (capability 8), so the disposition
 * is stated per lease and the release itself stays an explicit, recorded act.
 */
export interface OrphanedLeaseFinding {
  issue_id: string;
  branch: string;
  lease_status: string;
  lane_status: string;
  /** Files the ended lane is still holding. Empty is itself worth reporting. */
  held_scope: string[];
  /** True when the lane asserts completion; false for failed/superseded/cancelled. */
  lane_completed: boolean;
  reason: string;
}

/**
 * @param laneStatusByIssue lifecycle state per issue id, from the lane
 *   manifests. An issue absent from this map is skipped rather than assumed
 *   terminal -- an unknown lane state must never justify reclaiming a lease.
 */
export function findLeasesHeldByTerminalLanes(
  laneStatusByIssue: ReadonlyMap<string, LaneManifestStatus>,
  registryDir = LEASE_REGISTRY_DIR,
): OrphanedLeaseFinding[] {
  const findings: OrphanedLeaseFinding[] = [];
  for (const lease of readAllLeases(registryDir)) {
    // A lease still HOLDS its file scope in both `active` and
    // `stale_reclaim_required` -- the second only records that its TTL lapsed,
    // not that it was given up. Gating on `active` alone made a lease
    // permanently invisible to orphan detection the moment any earlier report
    // run flipped it to `stale_reclaim_required`, even once its lane later
    // reached a terminal state. `reclaimed` and `released` are genuinely
    // surrendered and stay excluded.
    // `ACTIVE_NON_RECLAIMED` is already the repo's definition of "this lease
    // still holds its scope" -- reserveLease uses the same set to decide a
    // conflict. Reusing it keeps one definition rather than a fourteenth shadow.
    if (!ACTIVE_NON_RECLAIMED.has(lease.status)) continue;
    const laneStatus = laneStatusByIssue.get(lease.issue_id.toUpperCase());
    if (laneStatus === undefined) continue;
    if (!TERMINAL_STATUSES.has(laneStatus)) continue;
    findings.push({
      issue_id: lease.issue_id,
      branch: lease.branch,
      lease_status: lease.status,
      lane_status: laneStatus,
      held_scope: [...(lease.file_scope_lock ?? [])],
      lane_completed: SUCCESS_TERMINAL_STATUSES.has(laneStatus),
      reason:
        `Lane ${lease.issue_id} reached terminal state "${laneStatus}" but its lease is still ` +
        'active. Reaching a terminal state must release the lease; a lease outliving its lane ' +
        'blocks unrelated lanes until an unrelated TTL expires.',
    });
  }
  return findings;
}

/**
 * Lane states whose local lease a sweep may release (WORK-2026092608).
 *
 * Deliberately narrower than TERMINAL_STATUSES: `merged` is excluded. A merged
 * lane has not been closed out yet, and its closeout (`ops:lane-close`) is what
 * releases the lease as part of the done transition. Only lanes whose closeout
 * has actually happened, or that ended without completing, are swept.
 */
export const SWEEPABLE_LANE_STATUSES: ReadonlySet<LaneManifestStatus> = new Set<LaneManifestStatus>([
  'done',
  'superseded',
  'cancelled',
  'failed',
]);

export interface LaneStatusReading {
  status: LaneManifestStatus;
  /** Where the status was read from, recorded on the release (e.g. `origin/main`). */
  source: string;
}

export interface TerminalLeaseSweepResult {
  released: Array<{ issue_id: string; lane_status: LaneManifestStatus; source: string }>;
  /** Active leases left alone, with why. Never an error by itself. */
  retained: Array<{ issue_id: string; reason: string }>;
  /** Anything that stopped part of the sweep. The sweep never throws. */
  warnings: string[];
}

/**
 * Release local leases whose lane has already ended (WORK-2026092608).
 *
 * WHY. `ops:lane-close` releases the lease, but post-merge closeout runs in
 * CI, on a runner where the gitignored `.ops/leases` registry does not exist.
 * The local lease therefore survives every CI closeout and later refuses an
 * unrelated `ops:lane-start` with `lease_conflict` on files the finished lane
 * no longer owns.
 *
 * The sweep releases a lease only when its lane's manifest positively reads as
 * one of SWEEPABLE_LANE_STATUSES. An unreadable, missing, or non-terminal
 * manifest leaves the lease untouched: an unknown lane state must never
 * justify releasing a lease. Each release goes through `releaseLease`, so the
 * actor and reason are recorded in the lease's own history.
 */
export function sweepTerminalLaneLeases(input: {
  readLaneStatus: (issueId: string) => LaneStatusReading | null;
  actor: string;
  registryDir?: string;
  now?: Date;
}): TerminalLeaseSweepResult {
  const registryDir = input.registryDir ?? LEASE_REGISTRY_DIR;
  const result: TerminalLeaseSweepResult = { released: [], retained: [], warnings: [] };
  let leases: DispatchLease[];
  try {
    leases = readAllLeases(registryDir);
  } catch (error) {
    result.warnings.push(
      `lease sweep skipped: registry unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return result;
  }

  for (const lease of leases) {
    if (!ACTIVE_NON_RECLAIMED.has(lease.status)) continue;
    let reading: LaneStatusReading | null;
    try {
      reading = input.readLaneStatus(lease.issue_id.toUpperCase());
    } catch (error) {
      result.retained.push({
        issue_id: lease.issue_id,
        reason: `lane status unreadable: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    if (!reading) {
      result.retained.push({ issue_id: lease.issue_id, reason: 'no lane manifest found' });
      continue;
    }
    if (!SWEEPABLE_LANE_STATUSES.has(reading.status)) {
      result.retained.push({
        issue_id: lease.issue_id,
        reason: `lane status ${reading.status} (${reading.source}) is not terminal`,
      });
      continue;
    }
    const release = releaseLease(
      {
        issue_id: lease.issue_id,
        actor: input.actor,
        reason:
          `lane manifest is terminal (${reading.status}) on ${reading.source}; ` +
          'its closeout did not release the local lease',
      },
      { registryDir, now: input.now },
    );
    if (release.ok) {
      result.released.push({ issue_id: lease.issue_id, lane_status: reading.status, source: reading.source });
    } else {
      result.warnings.push(`lease sweep could not release ${lease.issue_id}: ${release.code} ${release.message}`);
    }
  }
  return result;
}

export function buildLeaseStaleReport(
  registryDir = LEASE_REGISTRY_DIR,
  now = new Date(),
  laneStatusByIssue: ReadonlyMap<string, LaneManifestStatus> = new Map(
    readAllManifests().map((manifest) => [manifest.issue_id.toUpperCase(), manifest.status]),
  ),
): {
  schema_version: 1;
  run_at: string;
  stale_count: number;
  orphaned_count: number;
  leases: Array<{
    issue_id: string;
    executor: LeaseExecutor;
    branch: string;
    cwd: string;
    heartbeat_at: string;
    expires_at: string;
    threshold_ms: number;
    status: LeaseStatus;
    owner: LeaseOwner;
    file_scope_lock: string[];
  }>;
  orphaned_leases: OrphanedLeaseFinding[];
} {
  const leases = readAllLeases(registryDir);
  // Orphan classification MUST run before `markExpiredActiveLeases`. That call
  // rewrites every TTL-expired `active` lease to `stale_reclaim_required` and
  // persists it, and `findLeasesHeldByTerminalLanes` re-reads from disk and
  // considers only `active` leases. Marking first therefore hides exactly the
  // leases this report exists to surface: a lease held by a terminal lane long
  // enough to have outlived its TTL -- which is every real leak observed so far.
  const orphanedLeases = findLeasesHeldByTerminalLanes(laneStatusByIssue, registryDir);
  const stale = markExpiredActiveLeases(leases, now, registryDir)
    .concat(leases.filter((lease) => lease.status === 'stale_reclaim_required'));
  const unique = new Map(stale.map((lease) => [lease.issue_id, lease]));
  return {
    schema_version: 1,
    run_at: now.toISOString(),
    stale_count: unique.size,
    orphaned_count: orphanedLeases.length,
    leases: [...unique.values()].map((lease) => ({
      issue_id: lease.issue_id,
      executor: lease.executor,
      branch: lease.branch,
      cwd: lease.cwd,
      heartbeat_at: lease.heartbeat_at,
      expires_at: lease.expires_at,
      threshold_ms: leaseTtlMsForExecutor(lease.executor),
      status: lease.status,
      owner: lease.owner,
      file_scope_lock: lease.file_scope_lock,
    })),
    orphaned_leases: orphanedLeases,
  };
}

export function leaseReportExitCode(orphanedCount: number): 0 | 1 {
  return orphanedCount > 0 ? 1 : 0;
}

export function validateLease(input: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(input)) {
    return ['lease must be an object'];
  }

  if (input.schema_version !== 1) {
    errors.push('schema_version must be 1');
  }
  requireString(input, 'issue_id', errors);
  requireString(input, 'branch', errors);
  requireString(input, 'cwd', errors);
  if (typeof input.worktree_path === 'string' && input.worktree_path.trim() === '') {
    errors.push('worktree_path must be non-empty when present');
  }
  if (isRecord(input.execution_location)) {
    requireString(input.execution_location, 'cwd', errors, 'execution_location.cwd');
  }
  requireString(input, 'heartbeat_at', errors);
  requireString(input, 'expires_at', errors);
  if (typeof input.executor !== 'string' || !VALID_EXECUTORS.has(input.executor as LeaseExecutor)) {
    errors.push('executor is required and must be valid');
  }
  if (typeof input.status !== 'string' || !VALID_STATUSES.has(input.status as LeaseStatus)) {
    errors.push('status is required and must be valid');
  }
  if (input.reclaim_history !== undefined && !Array.isArray(input.reclaim_history)) {
    errors.push('reclaim_history must be an array when present');
  }
  if (!Array.isArray(input.file_scope_lock) || input.file_scope_lock.length === 0) {
    errors.push('file_scope_lock must contain at least one path');
  } else if (input.file_scope_lock.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    errors.push('file_scope_lock entries must be non-empty strings');
  }
  if (!isRecord(input.owner)) {
    errors.push('owner is required');
  } else {
    requireString(input.owner, 'user', errors, 'owner.user');
    requireString(input.owner, 'host', errors, 'owner.host');
    if (typeof input.owner.pid !== 'number' || !Number.isInteger(input.owner.pid)) {
      errors.push('owner.pid is required and must be an integer');
    }
    requireString(input.owner, 'session_id', errors, 'owner.session_id');
  }

  for (const dateField of ['heartbeat_at', 'expires_at']) {
    const value = input[dateField];
    if (typeof value === 'string' && Number.isNaN(Date.parse(value))) {
      errors.push(`${dateField} must be ISO-8601`);
    }
  }

  if (typeof input.cwd === 'string') {
    const coherenceErrors = validateLeaseCwdCoherence({
      lease_cwd: input.cwd,
      worktree_path: typeof input.worktree_path === 'string' ? input.worktree_path : undefined,
      execution_location: isRecord(input.execution_location) &&
        typeof input.execution_location.cwd === 'string'
        ? { cwd: input.execution_location.cwd }
        : undefined,
    });
    errors.push(...coherenceErrors);
  }

  return errors;
}

function markExpiredActiveLeases(
  leases: DispatchLease[],
  now: Date,
  registryDir: string,
): DispatchLease[] {
  const staleLeases: DispatchLease[] = [];
  for (const lease of leases) {
    if (lease.status !== 'active') {
      continue;
    }
    if (new Date(lease.expires_at).getTime() > now.getTime()) {
      continue;
    }

    lease.status = 'stale_reclaim_required';
    staleLeases.push(lease);
    writeLeaseAtomic(leasePathForIssue(lease.issue_id, registryDir), lease);
  }

  return staleLeases;
}

function missingReservationFields(input: Partial<LeaseReservationInput>): string[] {
  const missing: string[] = [];
  if (!input.issue_id) missing.push('issue_id');
  if (!input.branch) missing.push('branch');
  if (!input.executor) missing.push('executor');
  if (!input.cwd) missing.push('cwd');
  if (!input.owner) missing.push('owner');
  if (!Array.isArray(input.file_scope_lock) || input.file_scope_lock.length === 0) {
    missing.push('file_scope_lock');
  }
  return missing;
}

function normalizeCwd(input: string): string {
  return normalizeExecutionCwd(path.isAbsolute(input) ? input : path.resolve(ROOT, input));
}

function normalizeFileScopeForLease(pathsToNormalize: string[]): string[] {
  return normalizeFileScope(pathsToNormalize);
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const rightSet = new Set(right);
  return left.every((entry) => rightSet.has(entry));
}

function overlapsPath(left: string, right: string): boolean {
  const lhs = normalizeLockPattern(left);
  const rhs = normalizeLockPattern(right);
  return lhs === rhs || lhs.startsWith(`${rhs}/`) || rhs.startsWith(`${lhs}/`);
}

function overlappingScope(left: string[], right: string[]): string[] {
  return left.filter((leftPath) => right.some((rightPath) => overlapsPath(leftPath, rightPath)));
}

function normalizeLockPattern(input: string): string {
  return input
    .replaceAll('\\', '/')
    .replace(/\/\*\*$/, '')
    .replace(/\/+$/, '');
}

function requireString(
  input: Record<string, unknown>,
  key: string,
  errors: string[],
  label = key,
): void {
  if (typeof input[key] !== 'string' || input[key].trim() === '') {
    errors.push(`${label} is required`);
  }
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function relativePathOrAbsolute(targetPath: string): string {
  return targetPath.startsWith(ROOT) ? relativeToRoot(targetPath) : targetPath;
}

function parseTtlMinutes(input: string | undefined): number | undefined {
  if (!input) {
    return undefined;
  }
  const minutes = Number.parseInt(input, 10);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error(`Invalid --ttl-minutes: ${input}`);
  }
  return minutes * 60 * 1000;
}

function runCli(): void {
  const { positionals, flags, bools } = parseArgs(process.argv.slice(2));
  const command = positionals[0] ?? '';

  try {
    if (command === 'heartbeat') {
      const result = heartbeatLease({
        issue_id: getFlag(flags, 'issue'),
        branch: getFlag(flags, 'branch'),
        executor: getFlag(flags, 'executor') as LeaseExecutor | undefined,
        cwd: getFlag(flags, 'cwd'),
        owner: defaultLeaseOwner(getFlag(flags, 'session-id')),
        ttl_ms: parseTtlMinutes(getFlag(flags, 'ttl-minutes')),
      });
      emitJson(result);
      process.exitCode = result.ok ? 0 : 1;
      return;
    }

    if (command === 'reclaim') {
      const result = reclaimLease({
        issue_id: getFlag(flags, 'issue'),
        actor: getFlag(flags, 'actor') ?? '',
        reason: getFlag(flags, 'reason') ?? '',
        branch_status: getFlag(flags, 'branch-status'),
        pr_status: getFlag(flags, 'pr-status'),
      });
      emitJson(result);
      process.exitCode = result.ok ? 0 : 1;
      return;
    }

    if (command === 'release') {
      const result = releaseLease({
        issue_id: getFlag(flags, 'issue'),
        actor: getFlag(flags, 'actor') ?? '',
        reason: getFlag(flags, 'reason') ?? '',
      });
      emitJson(result);
      process.exitCode = result.ok ? 0 : 1;
      return;
    }

    if (command === 'report') {
      const report = buildLeaseStaleReport();
      if (bools.has('json')) {
        emitJson(report);
      } else {
        console.log(
          `[ops:lease report] stale_count=${report.stale_count} orphaned_count=${report.orphaned_count}`,
        );
        for (const lease of report.leases) {
          console.log(
            `  [STALE] ${lease.issue_id} ${lease.executor} ${lease.branch} heartbeat=${lease.heartbeat_at} cwd=${lease.cwd}`,
          );
        }
        for (const finding of report.orphaned_leases) {
          console.log(
            `  [ORPHANED] ${finding.issue_id} lane_status=${finding.lane_status} lease_status=${finding.lease_status} scope=${finding.held_scope.join(', ')}`,
          );
        }
      }
      process.exitCode = leaseReportExitCode(report.orphaned_count);
      return;
    }

    if (command !== 'reserve') {
      throw new Error('Usage: pnpm ops:lease <reserve|heartbeat|reclaim|release|report> --issue UTV2-### --branch <branch> --executor <executor> --cwd <path> --files <path>');
    }

    const result = reserveLease({
      issue_id: getFlag(flags, 'issue'),
      branch: getFlag(flags, 'branch'),
      executor: getFlag(flags, 'executor') as LeaseExecutor | undefined,
      cwd: getFlag(flags, 'cwd') ?? ROOT,
      worktree_path: getFlag(flags, 'worktree-path'),
      execution_location: getFlag(flags, 'execution-cwd')
        ? { cwd: getFlag(flags, 'execution-cwd')! }
        : undefined,
      file_scope_lock: getFlags(flags, 'files'),
      owner: defaultLeaseOwner(getFlag(flags, 'session-id')),
      ttl_ms: parseTtlMinutes(getFlag(flags, 'ttl-minutes')),
    });
    emitJson(result);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    emitJson({
      ok: false,
      code: 'lease_cli_failed',
      message: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  }
}

const argv1 = process.argv[1] ?? '';
if (argv1 && import.meta.url === pathToFileURL(path.resolve(argv1)).href) {
  runCli();
}
