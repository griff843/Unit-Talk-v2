/**
 * Conflict-aware admission for a second `runtime` lane.
 *
 * Today `runtime` is a singleton type and `runtime`+`runtime` is a forbidden
 * combination, so two runtime lanes never run together whatever they touch.
 * This module proves, for one incoming runtime lane against each active runtime
 * lane, that the two are independent. Only when every check passes may the
 * caller drop the two blanket violations. Every other violation, the file
 * locks, the merge mutex and each lane's own PR are untouched.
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
import path from 'node:path';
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

export const RUNTIME_COADMISSION_POLICY_VERSION = 1;
const CONFIG_PATH = 'docs/governance/CONCURRENCY_CONFIG.json';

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

/**
 * The policy is read from `origin/main`, never from the working tree, so a
 * branch cannot switch the waiver on for itself. No readable config means off.
 */
export function readCoadmissionPolicyFromMain(cwd: string): CoadmissionPolicy {
  for (const ref of ['origin/main', 'main']) {
    try {
      return parseCoadmissionPolicy(
        execFileSync('git', ['show', `${ref}:${CONFIG_PATH}`], {
          cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      );
    } catch {
      // Try the next ref.
    }
  }
  return DISABLED_POLICY;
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
  /** Files the lane's branch actually changes against its base, when a branch exists. */
  changed_files?: string[];
  /** `package.json` at the base and at the lane's head, when the lane changes it. */
  package_json?: { base: string | null; head: string | null };
  /** Set when the lane has a pushed branch or PR whose contents could not be read. */
  head_unreadable?: boolean;
}

/** File text, `null` when the file does not exist, `undefined` when it cannot be read. */
export type SourceReader = (file: string) => string | null | undefined;

export interface Refusal {
  code: string;
  detail: string;
}

export interface PairProof {
  incoming: string;
  peer: string;
  independent: boolean;
  refusals: Refusal[];
  /** Obligations that hold only because integration stays serialized. */
  conditions: Refusal[];
  incoming_scope_hash: string;
  peer_scope_hash: string;
}

interface PairContext {
  a: CoadmissionLane;
  b: CoadmissionLane;
  read: SourceReader;
  nowMs: number;
  policy: CoadmissionPolicy;
}
type Check = (ctx: PairContext) => { refusals?: Refusal[]; conditions?: Refusal[] };

const normalize = (file: string) => file.replaceAll('\\', '/').replace(/^\.\//, '');
const unique = (values: string[]) => [...new Set(values)].sort();
const sides = (ctx: PairContext) => [ctx.a, ctx.b];

function laneMetadata(issueId: string, file: string): boolean {
  return (
    file === `.ops/work/${issueId}.md` ||
    file === `.ops/sync/${issueId}.yml` ||
    file === `docs/06_status/lanes/${issueId}.json` ||
    file.startsWith(`docs/06_status/proof/${issueId}/`)
  );
}

/** Everything the lane claims or actually changes, without its own lane records. */
function footprint(lane: CoadmissionLane): string[] {
  return unique(
    [...lane.file_scope_lock, ...(lane.changed_files ?? [])]
      .map(normalize)
      .filter((file) => !laneMetadata(lane.issue_id, file)),
  );
}

const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const TEST_FILE = /(?:\.test\.[cm]?[jt]sx?$|(?:^|\/)__tests__\/)/u;
const isCode = (file: string) => CODE_FILE.test(file);
const isTest = (file: string) => TEST_FILE.test(file);
const CODE_ROOT = /^(?:apps|packages|scripts|supabase|deploy|\.github)\//u;

function checkScopeWellFormed(ctx: PairContext) {
  const refusals: Refusal[] = [];
  for (const lane of sides(ctx)) {
    const scope = lane.file_scope_lock;
    if (!Array.isArray(scope) || scope.length === 0) {
      refusals.push({ code: 'scope_missing', detail: `${lane.issue_id} declares no file scope` });
      continue;
    }
    for (const raw of scope) {
      const file = typeof raw === 'string' ? normalize(raw) : '';
      const body = file.replace(/\/\*\*$/u, '');
      if (!file || file.startsWith('/') || /(?:^|\/)\.\.(?:\/|$)/u.test(file) || /[*?]/u.test(body)) {
        refusals.push({ code: 'scope_malformed', detail: `${lane.issue_id}: "${String(raw)}"` });
      } else if (file.endsWith('/**') && CODE_ROOT.test(file)) {
        refusals.push({
          code: 'scope_unbounded',
          detail: `${lane.issue_id}: "${file}" is a folder of code, so its files cannot be listed`,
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
    const scope = lane.file_scope_lock.map(normalize);
    const outside = (lane.changed_files ?? [])
      .map(normalize)
      .filter(
        (file) =>
          !laneMetadata(lane.issue_id, file) && !scope.some((locked) => pathsOverlap(file, locked)),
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

function checkMigrations(ctx: PairContext) {
  const refusals: Refusal[] = [];
  for (const lane of sides(ctx)) {
    const hits = footprint(lane).filter(
      (file) =>
        pathsOverlap(file, 'supabase') ||
        file === 'packages/db/src/database.types.ts',
    );
    if (hits.length > 0) {
      refusals.push({
        code: 'schema_change',
        detail: `${lane.issue_id} changes the database schema (${hits.join(', ')})`,
      });
    }
  }
  return { refusals };
}

const SCRIPTS_ONLY_FILE = 'package.json';

/**
 * A path the repository marks as serialized or protected. One runtime service
 * file (`apps/api/src/*-service.ts`) is the single kind a co-admitted lane may
 * carry, and only on one side, subject to the coupling check.
 */
const SERVICE_FILE = /^apps\/api\/src\/[^/]+-service\.ts$/u;

function checkSharedResources(ctx: PairContext) {
  const refusals: Refusal[] = [];
  const protectedBy: string[] = [];
  const claimsPackageJson: string[] = [];
  for (const lane of sides(ctx)) {
    let service = false;
    for (const file of footprint(lane)) {
      if (file === SCRIPTS_ONLY_FILE) {
        claimsPackageJson.push(lane.issue_id);
      } else if (isSingletonPath(file) || pathsOverlap(file, '.github') || pathsOverlap(file, 'deploy')) {
        refusals.push({
          code: 'shared_resource',
          detail: `${lane.issue_id} changes ${file}, which needs serialized execution`,
        });
      } else if (isTierCPath(file) && !SERVICE_FILE.test(file)) {
        refusals.push({
          code: 'shared_resource',
          detail: `${lane.issue_id} changes protected path ${file}`,
        });
      } else if (isTierCPath(file)) {
        service = true;
      }
    }
    if (service) protectedBy.push(lane.issue_id);
  }
  if (protectedBy.length > 1) {
    refusals.push({
      code: 'shared_resource',
      detail: `both lanes change protected service files, which the board treats as a hard failure`,
    });
  }
  if (claimsPackageJson.length > 1) {
    refusals.push({ code: 'shared_resource', detail: 'both lanes change package.json' });
  }
  return { refusals };
}

function checkDependencies(ctx: PairContext) {
  const refusals: Refusal[] = [];
  const conditions: Refusal[] = [];
  for (const lane of sides(ctx)) {
    if (!footprint(lane).includes(SCRIPTS_ONLY_FILE)) continue;
    const pair = lane.package_json;
    if (lane.changed_files === undefined) {
      conditions.push({
        code: 'package_json_scripts_only_pending',
        detail: `${lane.issue_id} may change only "scripts" in package.json; recheck once it has a branch`,
      });
      continue;
    }
    if (!lane.changed_files.map(normalize).includes(SCRIPTS_ONLY_FILE)) continue;
    let same = false;
    try {
      const strip = (text: string) => {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        delete parsed.scripts;
        return JSON.stringify(parsed);
      };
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

const IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/gu;

function candidates(base: string): string[] {
  const stem = base.replace(/\.(?:[cm]?js|jsx)$/u, '');
  return unique([
    base,
    ...['.ts', '.tsx', '.mts', '.js', '.mjs', '.json'].flatMap((ext) => [stem + ext, base + ext]),
    ...['index.ts', 'index.tsx', 'index.js'].map((index) => `${base}/${index}`),
  ]);
}

/**
 * Where a specifier may point. More than one answer is allowed: a wrong extra
 * edge only makes two lanes look more coupled, which refuses rather than admits.
 */
function specifierBases(from: string, specifier: string): string[] {
  const app = /^(apps\/[^/]+)\//u.exec(from)?.[1];
  if (specifier.startsWith('.')) {
    const rooted = (root: string) => path.posix.normalize(path.posix.join(root, specifier));
    return [
      // Apps that import a package's build output depend on its source.
      rooted(path.posix.dirname(from)).replace(/^(packages\/[^/]+)\/dist\//u, '$1/src/'),
      // Code run from the app or repository root resolves against that root.
      ...(specifier.startsWith('./') ? [...(app ? [rooted(app)] : []), rooted('.')] : []),
    ];
  }
  const workspace = /^@unit-talk\/([^/]+)(?:\/(.+))?$/u.exec(specifier);
  if (workspace) return [`packages/${workspace[1]}/src/${workspace[2] ?? 'index'}`];
  const alias = /^@\/(.+)$/u.exec(specifier);
  if (alias && app) return [`${app}/src/${alias[1]}`, `${app}/${alias[1]}`];
  return [];
}

/** Every repository file the roots import, directly or through other files. */
export function importClosure(
  roots: string[],
  read: SourceReader,
): { files: Set<string>; unresolved: string[]; unreadable: string[] } {
  const files = new Set<string>();
  const unresolved: string[] = [];
  const unreadable: string[] = [];
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    if (!isCode(file)) continue;
    const text = read(file);
    if (text === undefined) {
      unreadable.push(file);
      continue;
    }
    // A scoped file that does not exist yet has no imports to follow.
    if (text === null) continue;
    for (const match of text.matchAll(IMPORT)) {
      const bases = specifierBases(file, match[2]!);
      if (bases.length === 0) continue;
      const options = bases.flatMap(candidates);
      let failed = false;
      const found = options.find((option) => {
        if (files.has(option)) return true;
        const content = read(option);
        if (content === undefined) {
          unreadable.push(option);
          failed = true;
        }
        return typeof content === 'string';
      });
      if (found) queue.push(found);
      else if (!failed) unresolved.push(`${file} -> ${match[2]}`);
    }
  }
  return { files, unresolved: unique(unresolved), unreadable: unique(unreadable) };
}

function checkCoupling(ctx: PairContext) {
  const refusals: Refusal[] = [];
  const conditions: Refusal[] = [];
  const view = sides(ctx).map((lane) => {
    const code = footprint(lane).filter(isCode);
    const source = code.filter((file) => !isTest(file));
    return {
      id: lane.issue_id,
      source,
      fromSource: importClosure(source, ctx.read),
      fromTests: importClosure(code.filter(isTest), ctx.read),
    };
  });
  for (const lane of view) {
    const broken = unique([...lane.fromSource.unreadable, ...lane.fromTests.unreadable]);
    const missing = unique([...lane.fromSource.unresolved, ...lane.fromTests.unresolved]);
    if (broken.length > 0) {
      refusals.push({ code: 'imports_unreadable', detail: `${lane.id}: ${broken.join(', ')}` });
    }
    if (missing.length > 0) {
      refusals.push({ code: 'imports_unresolved', detail: `${lane.id}: ${missing.join(', ')}` });
    }
  }
  for (const [mine, theirs] of [
    [view[0]!, view[1]!],
    [view[1]!, view[0]!],
  ]) {
    const reached = theirs.source.filter((file) => mine.fromSource.files.has(file));
    if (reached.length > 0) {
      refusals.push({
        code: 'source_coupled',
        detail: `${mine.id}'s code imports ${reached.join(', ')}, which ${theirs.id} changes`,
      });
    }
    const tested = theirs.source.filter(
      (file) => mine.fromTests.files.has(file) && !reached.includes(file),
    );
    if (tested.length > 0) {
      conditions.push({
        code: 'integration_recheck_required',
        detail: `${mine.id}'s tests reach ${tested.join(', ')}, which ${theirs.id} changes; whichever merges second must refresh and pass CI on the refreshed head`,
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
  checkMigrations,
  checkSharedResources,
  checkDependencies,
  checkCoupling,
];

export function proveRuntimeIndependence(
  incoming: CoadmissionLane,
  peer: CoadmissionLane,
  options: { read: SourceReader; nowMs: number; policy?: CoadmissionPolicy },
): PairProof {
  const ctx: PairContext = {
    a: incoming,
    b: peer,
    read: options.read,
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
  read: SourceReader;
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
    proveRuntimeIndependence(input.incoming, peer, {
      read: input.read,
      nowMs: input.nowMs,
      policy: input.policy,
    }),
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

/** Reads files at one commit. A missing file is `null`; a failed read is `undefined`. */
export function gitReader(cwd: string, ref: string): SourceReader {
  const listing = git(cwd, ['ls-tree', '-r', '--name-only', '-z', ref]);
  const tree = listing === undefined ? null : new Set(listing.split('\0').filter(Boolean));
  const cache = new Map<string, string | undefined>();
  return (file) => {
    if (tree === null) return undefined;
    if (!tree.has(file)) return null;
    if (!cache.has(file)) cache.set(file, git(cwd, ['show', `${ref}:${file}`]));
    return cache.get(file);
  };
}

/** Each lane's own version of the files it changes, laid over the base. */
export function overlayReader(
  base: SourceReader,
  layers: { files: string[]; read: SourceReader }[],
): SourceReader {
  return (file) => {
    const layer = layers.find((entry) => entry.files.includes(file));
    return layer ? layer.read(file) : base(file);
  };
}

/**
 * What a lane's pushed branch changes, for the admission path. A lane with no
 * branch on the remote yet has nothing to read. A branch that exists but cannot
 * be compared is marked unreadable, which refuses the waiver.
 */
export function describeBranch(
  cwd: string,
  lane: CoadmissionLane,
  baseRef: string,
  expectPushed: boolean,
): { lane: CoadmissionLane; read: SourceReader | null } {
  const ref = lane.branch ? `origin/${lane.branch}` : null;
  const exists = ref !== null && git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== undefined;
  if (!exists) return { lane: expectPushed ? { ...lane, head_unreadable: true } : lane, read: null };
  const diff = git(cwd, ['diff', '--name-only', '-z', `${baseRef}...${ref}`]);
  const mergeBase = git(cwd, ['merge-base', baseRef, ref!])?.trim();
  if (diff === undefined || !mergeBase) return { lane: { ...lane, head_unreadable: true }, read: null };
  const changed = diff.split('\0').filter(Boolean);
  const read = gitReader(cwd, ref!);
  const text = (reader: SourceReader) => {
    const value = reader('package.json');
    return typeof value === 'string' ? value : null;
  };
  return {
    lane: {
      ...lane,
      changed_files: changed,
      ...(changed.includes('package.json')
        ? { package_json: { base: text(gitReader(cwd, mergeBase)), head: text(read) } }
        : {}),
    },
    read,
  };
}

export const coadmissionReceiptPath = (issueId: string) =>
  `docs/06_status/proof/${issueId}/runtime-coadmission-receipt.json`;

/**
 * The admission-path entry point. With the policy off it returns the violations
 * untouched before reading anything else. With it on, it reads every runtime
 * peer's pushed branch and proves independence against `origin/main`.
 */
export function resolveRuntimeCoadmission(input: {
  cwd: string;
  violations: { code: string; message: string }[];
  incoming: CoadmissionLane;
  active: CoadmissionLane[];
  config: { merge_serialized_max: number; forbidden_combinations: [string, string][] };
  policy?: CoadmissionPolicy;
  nowMs?: number;
}): CoadmissionDecision & { source_sha: string | null } {
  const policy = input.policy ?? readCoadmissionPolicyFromMain(input.cwd);
  const baseRef = 'origin/main';
  const off = !policy.enabled || input.incoming.lane_type !== 'runtime';
  const layers: { files: string[]; read: SourceReader }[] = [];
  const describe = (lane: CoadmissionLane, expectPushed: boolean) => {
    const described = describeBranch(input.cwd, lane, baseRef, expectPushed);
    if (described.read) {
      layers.push({ files: described.lane.changed_files ?? [], read: described.read });
    }
    return described.lane;
  };
  const decision = evaluateRuntimeCoadmission({
    violations: input.violations,
    incoming: off ? input.incoming : describe(input.incoming, false),
    active: off
      ? input.active
      : input.active.map((lane) =>
          lane.lane_type === 'runtime'
            ? describe(lane, Boolean((lane as { pr_url?: string | null }).pr_url))
            : lane,
        ),
    policy,
    config: input.config,
    read: off ? () => undefined : overlayReader(gitReader(input.cwd, baseRef), layers),
    nowMs: input.nowMs ?? Date.now(),
  });
  return {
    ...decision,
    source_sha: off ? null : (git(input.cwd, ['rev-parse', baseRef])?.trim() ?? null),
  };
}

function workOrderScope(text: string): string[] {
  const section = /^## File scope\s*$([\s\S]*?)^## /mu.exec(`${text}\n## `)?.[1] ?? '';
  return [...section.matchAll(/^\s*-\s+`?([^`\s]+)`?/gmu)].map((match) => match[1]!);
}

/** A lane as recorded on a branch: its manifest, or its work order when not yet admitted. */
function laneAtRef(cwd: string, ref: string, baseRef: string, now: string) {
  const branch = ref.replace(/^origin\//u, '');
  const issueId = issueIdFromBranchName(branch);
  if (!issueId) throw new Error(`No lane id in "${ref}"`);
  const read = gitReader(cwd, ref);
  const manifestText = read(`docs/06_status/lanes/${issueId}.json`);
  const orderText = read(`.ops/work/${issueId}.md`);
  let lane: CoadmissionLane;
  let source: string;
  if (typeof manifestText === 'string') {
    lane = JSON.parse(manifestText) as CoadmissionLane;
    source = 'manifest';
  } else if (typeof orderText === 'string') {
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
  const described = describeBranch(cwd, { ...lane, branch }, baseRef, true);
  return { lane: described.lane, read: described.read, source };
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
  const baseRef = flag('base') ?? 'origin/main';
  const now = flag('now') ?? new Date().toISOString();
  const incoming = laneAtRef(cwd, incomingRef, baseRef, now);
  const active = laneAtRef(cwd, activeRef, baseRef, now);
  const read = overlayReader(
    gitReader(cwd, baseRef),
    [incoming, active].flatMap((entry) =>
      entry.read ? [{ files: entry.lane.changed_files ?? [], read: entry.read }] : [],
    ),
  );
  const proof = proveRuntimeIndependence(incoming.lane, active.lane, {
    read,
    nowMs: Date.parse(now),
    policy: DISABLED_POLICY,
  });
  process.stdout.write(
    `${JSON.stringify(
      {
        note: 'Offline comparison. This is not an admission and changes nothing.',
        base: git(cwd, ['rev-parse', baseRef])?.trim() ?? null,
        policy_on_main: readCoadmissionPolicyFromMain(cwd),
        incoming: { ref: incomingRef, read_from: incoming.source },
        active: { ref: activeRef, read_from: active.source },
        proof,
      },
      null,
      2,
    )}\n`,
  );
}

if (process.argv[1] != null && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
