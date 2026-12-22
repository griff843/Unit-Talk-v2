/**
 * Conflict-aware admission for a second `runtime` lane.
 *
 * Today `runtime` is a singleton type and `runtime`+`runtime` is a forbidden
 * combination, so two runtime lanes never author together whatever they touch.
 * Authoring already happens in separate branches and worktrees, and merges are
 * already serialized. This module lets the caller drop the two blanket
 * violations when both lanes stay on an isolated surface: single files inside
 * `apps/` or `docs/` that neither lane shares with the other.
 *
 * It does not analyse imports or database use. Behaviour that only shows when
 * both changes are combined is left to the existing serialized merge and the CI
 * run on the refreshed head, exactly as for every other lane type.
 *
 * It is inert unless `runtime_coadmission.enabled` is `true` in
 * `docs/governance/CONCURRENCY_CONFIG.json` as committed on `origin/main`. The
 * key is absent there, so nothing changes until a reviewed change adds it, and
 * removing the key is the rollback.
 *
 * Anything that cannot be read or decided is a refusal, never a pass.
 *
 * pnpm exec tsx scripts/ops/runtime-coadmission.ts evaluate \
 *   --incoming <ref> --active <ref> [--base origin/main] [--now <iso>]
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { isSingletonPath } from './lane-start.js';
import { isTierCPath } from './merge-risk.js';
import {
  TOTAL_CAPACITY_STATUSES,
  hashFileScopeLock,
  issueIdFromBranchName,
  pathsOverlap,
  type LaneManifestStatus,
} from './shared.js';

export const RUNTIME_COADMISSION_POLICY_VERSION = 2;
const CONFIG_PATH = 'docs/governance/CONCURRENCY_CONFIG.json';
const BASE_REF = 'origin/main';

export interface CoadmissionPolicy {
  enabled: boolean;
  /** Runtime lanes allowed at once, the incoming one included. */
  max_runtime_lanes: number;
  max_heartbeat_age_hours: number;
}

/** The policy when the config says nothing: off. */
export const DISABLED_POLICY: CoadmissionPolicy = {
  enabled: false,
  max_runtime_lanes: 2,
  max_heartbeat_age_hours: 72,
};

/**
 * Reads the policy from config text. Only a literal `true` enables it, and a
 * malformed limit disables it, so a typo cannot turn the waiver on or widen it.
 */
export function parseCoadmissionPolicy(configText: string | null): CoadmissionPolicy {
  if (configText == null) return DISABLED_POLICY;
  let raw: unknown;
  try {
    raw = (JSON.parse(configText) as Record<string, unknown>).runtime_coadmission;
  } catch {
    return DISABLED_POLICY;
  }
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return DISABLED_POLICY;
  const r = raw as Record<string, unknown>;
  const limit = (value: unknown, fallback: number, max: number) => {
    if (value === undefined) return fallback;
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
      ? value
      : null;
  };
  const lanes = limit(r.max_runtime_lanes, DISABLED_POLICY.max_runtime_lanes, 2);
  const age = limit(r.max_heartbeat_age_hours, DISABLED_POLICY.max_heartbeat_age_hours, 72);
  if (lanes === null || age === null) return DISABLED_POLICY;
  return { enabled: r.enabled === true, max_runtime_lanes: lanes, max_heartbeat_age_hours: age };
}

function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

/**
 * The policy is read from `origin/main` only. A working copy, a branch or a
 * local `main` cannot switch the waiver on, and a checkout with no
 * `origin/main` has it off.
 */
export function readCoadmissionPolicyFromMain(cwd: string): CoadmissionPolicy {
  return parseCoadmissionPolicy(git(cwd, ['show', `${BASE_REF}:${CONFIG_PATH}`]) ?? null);
}

export interface CoadmissionLane {
  issue_id: string;
  lane_type: string;
  status: string;
  executor?: string;
  branch?: string;
  worktree_path?: string;
  heartbeat_at?: string;
  file_scope_lock: string[];
  /** True when the board found this lane through an open pull request. */
  has_open_pr?: boolean;
  /** The commit this lane was judged at, when it has a branch. */
  head_sha?: string;
  /** Files the lane's branch changes against its base, when a branch exists. */
  changed_files?: string[];
  /** `package.json` at the base and at the lane's head, when the lane changes it. */
  package_json?: { base: string | null; head: string | null };
  /** Set when the lane has, or may have, a branch whose contents could not be read. */
  head_unreadable?: boolean;
}

export interface Refusal {
  code: string;
  detail: string;
}

export interface PairProof {
  incoming: string;
  peer: string;
  independent: boolean;
  refusals: Refusal[];
  /** Obligations that could not be checked yet because a lane has no branch. */
  conditions: Refusal[];
  incoming_scope_hash: string;
  peer_scope_hash: string;
  /** The commits judged. A later push to either branch is not covered by this proof. */
  incoming_head: string | null;
  peer_head: string | null;
}

interface PairContext {
  a: CoadmissionLane;
  b: CoadmissionLane;
  nowMs: number;
  policy: CoadmissionPolicy;
}
type Check = (ctx: PairContext) => { refusals?: Refusal[]; conditions?: Refusal[] };

const unique = (values: string[]) => [...new Set(values)].sort();
const sides = (ctx: PairContext) => [ctx.a, ctx.b];

function laneMetadata(issueId: string, file: string): boolean {
  return (
    file === `.ops/work/${issueId}.md` ||
    file === `.ops/sync/${issueId}.yml` ||
    file === `docs/06_status/lanes/${issueId}.json` ||
    file === `docs/06_status/proof/${issueId}/**` ||
    file.startsWith(`docs/06_status/proof/${issueId}/`)
  );
}

/** Everything the lane claims or actually changes, without its own lane records. */
function footprint(lane: CoadmissionLane): string[] {
  return unique(
    [...lane.file_scope_lock, ...(lane.changed_files ?? [])]
      .map(String)
      .filter((file) => !laneMetadata(lane.issue_id, file)),
  );
}

/** A path exactly as the repository writes it: no spaces, `./`, `//`, `\`, `..` or globs. */
const CANONICAL = /^[A-Za-z0-9_@.+-]+(?:\/[A-Za-z0-9_@.+()[\]-]+)*$/u;
const HAS_EXTENSION = /(?:^|\/)[^/]*[^/.]\.[A-Za-z0-9]+$/u;

function checkScopeWellFormed(ctx: PairContext) {
  const refusals: Refusal[] = [];
  for (const lane of sides(ctx)) {
    if (!Array.isArray(lane.file_scope_lock) || lane.file_scope_lock.length === 0) {
      refusals.push({ code: 'scope_missing', detail: `${lane.issue_id} declares no file scope` });
      continue;
    }
    for (const entry of footprint(lane)) {
      if (!CANONICAL.test(entry) || /(?:^|\/)\.\.?(?:\/|$)/u.test(entry)) {
        refusals.push({ code: 'scope_malformed', detail: `${lane.issue_id}: "${entry}"` });
      } else if (!HAS_EXTENSION.test(entry)) {
        refusals.push({
          code: 'scope_unbounded',
          detail: `${lane.issue_id}: "${entry}" is not a single file, so what it covers cannot be listed`,
        });
      }
    }
  }
  return { refusals };
}

function checkOwnership(ctx: PairContext) {
  const refusals: Refusal[] = [];
  const maxAgeMs = ctx.policy.max_heartbeat_age_hours * 3_600_000;
  for (const lane of sides(ctx)) {
    const uncertain = (detail: string) =>
      refusals.push({ code: 'ownership_uncertain', detail: `${lane.issue_id}: ${detail}` });
    if (lane.lane_type !== 'runtime') uncertain(`lane type is "${lane.lane_type}", not runtime`);
    if (!lane.executor) uncertain('no executor recorded');
    if (!lane.branch) uncertain('no branch recorded');
    if (lane.head_unreadable) uncertain('its branch could not be read');
  }
  const { a, b } = ctx;
  if (a.issue_id === b.issue_id) {
    refusals.push({ code: 'ownership_uncertain', detail: 'both lanes carry the same id' });
  }
  if (a.branch && a.branch === b.branch) {
    refusals.push({ code: 'ownership_uncertain', detail: `both lanes use branch ${a.branch}` });
  }
  if (a.worktree_path && a.worktree_path === b.worktree_path) {
    refusals.push({ code: 'ownership_uncertain', detail: 'both lanes use the same worktree' });
  }
  if (!TOTAL_CAPACITY_STATUSES.has(b.status as LaneManifestStatus)) {
    refusals.push({
      code: 'ownership_uncertain',
      detail: `${b.issue_id}: status "${b.status}" is not a known active status`,
    });
  }
  const heartbeat = Date.parse(b.heartbeat_at ?? '');
  if (!Number.isFinite(heartbeat) || !Number.isFinite(ctx.nowMs)) {
    refusals.push({ code: 'ownership_uncertain', detail: `${b.issue_id}: heartbeat cannot be read` });
  } else if (heartbeat - ctx.nowMs > 5 * 60_000) {
    refusals.push({ code: 'ownership_uncertain', detail: `${b.issue_id}: heartbeat is in the future` });
  } else if (ctx.nowMs - heartbeat > maxAgeMs) {
    refusals.push({
      code: 'ownership_stale',
      detail: `${b.issue_id}: last heartbeat ${b.heartbeat_at} is older than ${ctx.policy.max_heartbeat_age_hours}h`,
    });
  }
  return { refusals };
}

function checkScopeExpansion(ctx: PairContext) {
  const refusals: Refusal[] = [];
  for (const lane of sides(ctx)) {
    const outside = (lane.changed_files ?? []).filter(
      (file) =>
        !laneMetadata(lane.issue_id, file) &&
        !lane.file_scope_lock.some((locked) => pathsOverlap(file, locked)),
    );
    if (outside.length > 0) {
      refusals.push({
        code: 'changed_outside_scope',
        detail: `${lane.issue_id} changes ${unique(outside).join(', ')} outside its declared scope`,
      });
    }
  }
  return { refusals };
}

function checkFileOverlap(ctx: PairContext) {
  const theirs = footprint(ctx.b);
  const hits = footprint(ctx.a).filter((file) => theirs.some((other) => pathsOverlap(file, other)));
  return {
    refusals: hits.length
      ? [{ code: 'file_overlap', detail: `both lanes claim ${unique(hits).join(', ')}` }]
      : [],
  };
}

const ROOT_PACKAGE_JSON = 'package.json';
const SERVICE_FILE = /^apps\/api\/src\/[^/]+-service\.ts$/u;
/** File names that configure a build, a deployment or an environment. */
const SHARED_FILE_NAME =
  /^(?:package(?:-lock)?\.json|pnpm-.*|tsconfig.*\.json|\.env.*|.*\.env|Dockerfile.*|.*\.(?:sql|sh|ya?ml|toml|lock))$/u;
const SHARED_DOCS =
  /^docs\/(?:governance\/|mission\/|06_status\/(?:lanes|proof)\/|05_operations\/STANDING_GUARDRAILS\.md$)/u;

/**
 * Why a path is not isolated work, or `null` when it is. The list is what is
 * allowed, so a path nobody thought of is refused.
 */
function sharedSurface(file: string): string | null {
  const name = file.slice(file.lastIndexOf('/') + 1);
  if (isSingletonPath(file)) return 'needs serialized execution';
  if (SHARED_FILE_NAME.test(name)) return 'is build, schema or environment configuration';
  if (file.startsWith('apps/')) {
    return isTierCPath(file) && !SERVICE_FILE.test(file) ? 'is a protected path' : null;
  }
  if (file.startsWith('docs/')) {
    if (isTierCPath(file) || SHARED_DOCS.test(file)) return 'is policy or another lane’s record';
    return null;
  }
  return 'is outside apps/ and docs/, so other work may depend on it';
}

function checkIsolatedSurface(ctx: PairContext) {
  const refusals: Refusal[] = [];
  const service: string[] = [];
  const packageJson: string[] = [];
  for (const lane of sides(ctx)) {
    const files = footprint(lane);
    if (files.includes(ROOT_PACKAGE_JSON)) packageJson.push(lane.issue_id);
    if (files.some((file) => SERVICE_FILE.test(file))) service.push(lane.issue_id);
    for (const file of files) {
      const reason = file === ROOT_PACKAGE_JSON ? null : sharedSurface(file);
      if (reason !== null) {
        refusals.push({ code: 'shared_surface', detail: `${lane.issue_id}: ${file} ${reason}` });
      }
    }
  }
  if (service.length > 1) {
    refusals.push({
      code: 'shared_surface',
      detail: 'both lanes change protected service files, which the board treats as a hard failure',
    });
  }
  if (packageJson.length > 1) {
    refusals.push({ code: 'shared_surface', detail: 'both lanes change package.json' });
  }
  return { refusals };
}

function checkDependencies(ctx: PairContext) {
  const refusals: Refusal[] = [];
  const conditions: Refusal[] = [];
  for (const lane of sides(ctx)) {
    if (!footprint(lane).includes(ROOT_PACKAGE_JSON)) continue;
    if (lane.changed_files === undefined) {
      conditions.push({
        code: 'package_json_scripts_only_pending',
        detail: `${lane.issue_id} may change only "scripts" in package.json; it has no branch to check yet`,
      });
      continue;
    }
    if (!lane.changed_files.includes(ROOT_PACKAGE_JSON)) continue;
    let same = false;
    try {
      const strip = (text: string) => {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        delete parsed.scripts;
        return JSON.stringify(parsed);
      };
      const pair = lane.package_json;
      same = pair?.base != null && pair.head != null && strip(pair.base) === strip(pair.head);
    } catch {
      same = false;
    }
    if (!same) {
      refusals.push({
        code: 'dependency_change',
        detail: `${lane.issue_id} changes package.json outside "scripts", or the change cannot be read`,
      });
    }
  }
  return { refusals, conditions };
}

/** Every check runs and every reason is reported. */
const PAIR_CHECKS: Check[] = [
  checkScopeWellFormed,
  checkOwnership,
  checkScopeExpansion,
  checkFileOverlap,
  checkIsolatedSurface,
  checkDependencies,
];

export function proveRuntimeIndependence(
  incoming: CoadmissionLane,
  peer: CoadmissionLane,
  options: { nowMs: number; policy?: CoadmissionPolicy },
): PairProof {
  const ctx: PairContext = {
    a: incoming,
    b: peer,
    nowMs: options.nowMs,
    policy: options.policy ?? DISABLED_POLICY,
  };
  const refusals: Refusal[] = [];
  const conditions: Refusal[] = [];
  for (const check of PAIR_CHECKS) {
    try {
      const result = check(ctx);
      refusals.push(...(result.refusals ?? []));
      conditions.push(...(result.conditions ?? []));
    } catch (error) {
      refusals.push({
        code: 'check_failed',
        detail: `${check.name}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  const scopeHash = (lane: CoadmissionLane) =>
    hashFileScopeLock(Array.isArray(lane.file_scope_lock) ? lane.file_scope_lock.map(String) : []);
  return {
    incoming: incoming.issue_id,
    peer: peer.issue_id,
    independent: refusals.length === 0,
    refusals,
    conditions,
    incoming_scope_hash: scopeHash(incoming),
    peer_scope_hash: scopeHash(peer),
    incoming_head: incoming.head_sha ?? null,
    peer_head: peer.head_sha ?? null,
  };
}

export interface CoadmissionDecision {
  /** True only when the two blanket violations were dropped. */
  applied: boolean;
  reason: string;
  waived: string[];
  violations: { code: string; message: string }[];
  proofs: PairProof[];
  policy_version: number;
}

const WAIVABLE = new Set(['singleton_type_conflict', 'forbidden_combination']);

/**
 * Decides whether the blanket runtime/runtime violations may be dropped for one
 * admission. `violations` is exactly what `checkConcurrencyLimits` returned, and
 * anything this does not waive is returned unchanged and in order.
 */
export function evaluateRuntimeCoadmission(input: {
  violations: { code: string; message: string }[];
  incoming: CoadmissionLane;
  active: CoadmissionLane[];
  policy: CoadmissionPolicy;
  config: { merge_serialized_max: number; forbidden_combinations: [string, string][] };
  nowMs: number;
}): CoadmissionDecision {
  const keep = (reason: string, proofs: PairProof[] = []): CoadmissionDecision => ({
    applied: false,
    reason,
    waived: [],
    violations: input.violations,
    proofs,
    policy_version: RUNTIME_COADMISSION_POLICY_VERSION,
  });
  if (!input.policy.enabled) return keep('policy_disabled');
  if (input.incoming.lane_type !== 'runtime') return keep('not_a_runtime_lane');
  if (!input.violations.some((v) => WAIVABLE.has(v.code))) return keep('nothing_to_waive');
  if (input.config.merge_serialized_max !== 1) return keep('integration_not_serialized');

  const occupying = input.active.filter(
    (lane) =>
      lane.issue_id !== input.incoming.issue_id &&
      TOTAL_CAPACITY_STATUSES.has(lane.status as LaneManifestStatus),
  );
  // A forbidden pairing with any type other than runtime keeps every violation:
  // the violation codes do not say which pairing raised them.
  const otherPairing = input.config.forbidden_combinations.some(([left, right]) => {
    const partner = left === 'runtime' ? right : right === 'runtime' ? left : null;
    return (
      partner !== null &&
      partner !== 'runtime' &&
      occupying.some((lane) => String(lane.lane_type ?? '') === partner)
    );
  });
  if (otherPairing) return keep('other_forbidden_combination_active');

  const peers = occupying.filter((lane) => String(lane.lane_type ?? '') === 'runtime');
  if (peers.length === 0) return keep('no_runtime_peer_found');
  if (peers.length + 1 > input.policy.max_runtime_lanes) return keep('runtime_lane_limit_reached');

  const proofs = peers.map((peer) =>
    proveRuntimeIndependence(input.incoming, peer, { nowMs: input.nowMs, policy: input.policy }),
  );
  if (proofs.some((proof) => !proof.independent)) return keep('independence_not_proven', proofs);

  return {
    applied: true,
    reason: 'independence_proven',
    waived: unique(input.violations.filter((v) => WAIVABLE.has(v.code)).map((v) => v.code)),
    violations: input.violations.filter((v) => !WAIVABLE.has(v.code)),
    proofs,
    policy_version: RUNTIME_COADMISSION_POLICY_VERSION,
  };
}

/**
 * What one commit changes against the base. Renames are listed as a deletion
 * and an addition, so the old path counts as changed too.
 */
export function describeRef(
  cwd: string,
  lane: CoadmissionLane,
  ref: string,
  baseRef: string,
): CoadmissionLane {
  const head = git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.trim();
  const mergeBase = head ? git(cwd, ['merge-base', baseRef, head])?.trim() : undefined;
  const diff = mergeBase
    ? git(cwd, ['diff', '--no-renames', '--name-only', '-z', mergeBase, head!])
    : undefined;
  if (!head || !mergeBase || diff === undefined) return { ...lane, head_unreadable: true };
  const changed = diff.split('\0').filter(Boolean);
  const text = (commit: string) => git(cwd, ['show', `${commit}:${ROOT_PACKAGE_JSON}`]) ?? null;
  return {
    ...lane,
    head_sha: head,
    changed_files: changed,
    ...(changed.includes(ROOT_PACKAGE_JSON)
      ? { package_json: { base: text(mergeBase), head: text(head) } }
      : {}),
  };
}

/**
 * Finds a lane's branch for the admission path. The remote is asked directly,
 * so a branch this checkout never fetched, or fetched long ago, is still read
 * at its current head. A lane with an open pull request must have a branch.
 * If the remote cannot be asked, the lane is unreadable.
 */
function describeLive(cwd: string, lane: CoadmissionLane, preferLocal: boolean): CoadmissionLane {
  if (!lane.branch) return lane;
  const local = `refs/heads/${lane.branch}`;
  if (preferLocal && git(cwd, ['rev-parse', '--verify', '--quiet', `${local}^{commit}`])) {
    return describeRef(cwd, lane, local, BASE_REF);
  }
  let remote: 'present' | 'absent' | 'unknown';
  try {
    execFileSync('git', ['ls-remote', '--exit-code', '--heads', 'origin', local], {
      cwd,
      stdio: 'ignore',
    });
    remote = 'present';
  } catch (error) {
    remote = (error as { status?: number }).status === 2 ? 'absent' : 'unknown';
  }
  if (remote === 'absent') return lane.has_open_pr ? { ...lane, head_unreadable: true } : lane;
  const tracking = `refs/remotes/origin/${lane.branch}`;
  if (
    remote === 'unknown' ||
    git(cwd, ['fetch', '--quiet', 'origin', `+${local}:${tracking}`]) === undefined
  ) {
    return { ...lane, head_unreadable: true };
  }
  return describeRef(cwd, lane, tracking, BASE_REF);
}

export const coadmissionReceiptPath = (issueId: string) =>
  `docs/06_status/proof/${issueId}/runtime-coadmission-receipt.json`;

/**
 * The admission-path entry point. With the policy off it returns the violations
 * untouched before reading anything else. With it on, it refreshes `origin/main`
 * and reads every runtime lane's branch at its current head.
 */
export function resolveRuntimeCoadmission(input: {
  cwd: string;
  violations: { code: string; message: string }[];
  incoming: CoadmissionLane;
  active: CoadmissionLane[];
  config: { merge_serialized_max: number; forbidden_combinations: [string, string][] };
  nowMs?: number;
}): CoadmissionDecision & { source_sha: string | null } {
  const nowMs = input.nowMs ?? Date.now();
  const decide = (policy: CoadmissionPolicy, incoming: CoadmissionLane, active: CoadmissionLane[]) =>
    evaluateRuntimeCoadmission({ ...input, policy, incoming, active, nowMs });
  const off = { ...decide(DISABLED_POLICY, input.incoming, input.active), source_sha: null };
  if (
    !readCoadmissionPolicyFromMain(input.cwd).enabled ||
    input.incoming.lane_type !== 'runtime' ||
    !input.violations.some((v) => WAIVABLE.has(v.code))
  ) {
    return off;
  }
  // The switch is read again after a refresh, so removing the key on main turns
  // the waiver off in a checkout that has not fetched since.
  const fetched = git(input.cwd, [
    'fetch',
    '--quiet',
    'origin',
    '+refs/heads/main:refs/remotes/origin/main',
  ]);
  const sourceSha = git(input.cwd, ['rev-parse', '--verify', '--quiet', `${BASE_REF}^{commit}`])?.trim();
  if (fetched === undefined || !sourceSha) return { ...off, reason: 'base_unreadable' };
  const policy = readCoadmissionPolicyFromMain(input.cwd);
  return {
    ...decide(
      policy,
      describeLive(input.cwd, input.incoming, true),
      input.active.map((lane) =>
        lane.lane_type === 'runtime' ? describeLive(input.cwd, lane, false) : lane,
      ),
    ),
    source_sha: sourceSha,
  };
}

function workOrderScope(text: string): string[] {
  const section = /^## File scope\s*$([\s\S]*?)^## /mu.exec(`${text}\n## `)?.[1] ?? '';
  return [...section.matchAll(/^\s*-\s+`?([^`\s]+)`?/gmu)].map((match) => match[1]!);
}

/** A lane as recorded on a ref: its manifest, or its work order when not yet admitted. */
function laneAtRef(cwd: string, ref: string, baseRef: string, now: string) {
  const branch = ref.replace(/^origin\//u, '');
  const issueId = issueIdFromBranchName(branch);
  if (!issueId) throw new Error(`No lane id in "${ref}"`);
  const manifestText = git(cwd, ['show', `${ref}:docs/06_status/lanes/${issueId}.json`]);
  const orderText = git(cwd, ['show', `${ref}:.ops/work/${issueId}.md`]);
  let lane: CoadmissionLane;
  let source: string;
  if (manifestText !== undefined) {
    lane = JSON.parse(manifestText) as CoadmissionLane;
    source = 'manifest';
  } else if (orderText !== undefined) {
    lane = {
      issue_id: issueId,
      lane_type: /Lane type:\s*([a-z-]+)/u.exec(orderText)?.[1] ?? '',
      status: 'started',
      executor: /Executor:\s*([a-z-]+)/u.exec(orderText)?.[1],
      branch,
      heartbeat_at: now,
      file_scope_lock: workOrderScope(orderText),
    };
    source = 'work_order';
  } else {
    throw new Error(`${ref} has neither a lane manifest nor a work order for ${issueId}`);
  }
  return { lane: describeRef(cwd, { ...lane, branch }, ref, baseRef), source };
}

function main(argv: string[]): void {
  const [mode, ...rest] = argv;
  const flag = (name: string) => {
    const index = rest.indexOf(`--${name}`);
    return index >= 0 ? rest[index + 1] : undefined;
  };
  const incomingRef = flag('incoming');
  const activeRef = flag('active');
  if (mode !== 'evaluate' || !incomingRef || !activeRef) {
    process.stderr.write(
      'usage: runtime-coadmission.ts evaluate --incoming <ref> --active <ref> [--base origin/main] [--now <iso>]\n',
    );
    process.exit(2);
  }
  const cwd = process.cwd();
  const baseRef = flag('base') ?? BASE_REF;
  const now = flag('now') ?? new Date().toISOString();
  const incoming = laneAtRef(cwd, incomingRef, baseRef, now);
  const active = laneAtRef(cwd, activeRef, baseRef, now);
  process.stdout.write(
    `${JSON.stringify(
      {
        note: 'Offline comparison of local refs. This is not an admission and changes nothing.',
        base: git(cwd, ['rev-parse', baseRef])?.trim() ?? null,
        policy_on_main: readCoadmissionPolicyFromMain(cwd),
        incoming: { ref: incomingRef, read_from: incoming.source },
        active: { ref: activeRef, read_from: active.source },
        proof: proveRuntimeIndependence(incoming.lane, active.lane, {
          nowMs: Date.parse(now),
          policy: DISABLED_POLICY,
        }),
      },
      null,
      2,
    )}\n`,
  );
}

if (process.argv[1] != null && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
