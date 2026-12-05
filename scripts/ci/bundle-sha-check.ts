/**
 * CI check: validate that a T1 lane's evidence is tied to the PR head commit:
 * its recorded SHA equals the head, or is an ancestor of it (proof generated at
 * X, metadata committed on top at Y).
 *
 * Usage:
 *   tsx scripts/ci/bundle-sha-check.ts --expected-sha <sha> [--tier T1|T2|T3]
 *     [--branch <pr head ref>] [--bundle-path <path>]
 *
 * Which evidence is checked (WORK-2026120210):
 *   1. With --branch, the lane manifest in docs/06_status/lanes/ whose `branch`
 *      is that ref names the lane, and the lane's own scoped evidence at
 *      docs/06_status/proof/<ID>/evidence.json is checked when it exists. This
 *      is the governed path ops:proof-generate and ops:lane-close bind.
 *   2. A missing or ambiguous lane for the branch fails closed. The shared
 *      docs/06_status/proof/bundle.json is used only when it names the lane
 *      itself: it is bound to an old main commit, an ancestor of every later
 *      PR head, so as a general fallback it would verify any PR.
 *   3. Lane-resolved evidence must name the lane (`issue_id`).
 *   4. With --base-sha, the bound SHA must not already be on the base branch:
 *      evidence bound to a commit the PR inherited from main is unrelated
 *      ancestor evidence, though it is an ancestor of the head.
 *   5. Without --branch (manual invocation), --bundle-path is checked.
 *
 * Accepted SHA fields: schema v2 `sha_binding.merge_sha`, else
 * `sha_binding.verified_source_sha`; legacy top-level `mergeSha` / `merge_sha`.
 *
 * Exit codes:
 *   0 — SHA verified (T1), or non-T1 advisory only
 *   1 — T1 check failed (missing evidence, SHA mismatch, malformed JSON)
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export interface BundleShaArgs {
  bundlePath: string | undefined;
  expectedSha: string | undefined;
  tier: string | undefined;
  branch: string | undefined;
  baseSha: string | undefined;
}

export function parseArgs(argv: string[]): BundleShaArgs {
  const args = argv.slice(2);
  const out: BundleShaArgs = {
    bundlePath: undefined,
    expectedSha: undefined,
    tier: undefined,
    branch: undefined,
    baseSha: undefined,
  };
  const flags: Record<string, keyof BundleShaArgs> = {
    '--bundle-path': 'bundlePath',
    '--expected-sha': 'expectedSha',
    '--tier': 'tier',
    '--branch': 'branch',
    '--base-sha': 'baseSha',
  };

  for (let i = 0; i < args.length; i++) {
    const current = args[i]!;
    for (const [flag, key] of Object.entries(flags)) {
      if (current === flag) {
        out[key] = args[++i];
      } else if (current.startsWith(`${flag}=`)) {
        out[key] = current.slice(flag.length + 1);
      }
    }
  }

  return out;
}

const LANES_DIR = path.join('docs', '06_status', 'lanes');
const ISSUE_ID_PATTERN = /^(?:UTV2|WORK)-\d+$/u;

/**
 * The lane whose manifest names `branch`, or null when no manifest does (or
 * more than one does: an ambiguous branch never picks a lane).
 */
function laneIdsForBranch(branch: string, root: string): string[] {
  const dir = path.join(root, LANES_DIR);
  if (!branch || !fs.existsSync(dir)) return [];
  const matches: string[] = [];
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith('.json')) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8')) as Record<string, unknown>;
      const issueId = typeof manifest['issue_id'] === 'string' ? manifest['issue_id'] : '';
      if (manifest['branch'] === branch && ISSUE_ID_PATTERN.test(issueId)) matches.push(issueId);
    } catch {
      // Malformed manifests are schema validation's failure mode, not this check's.
    }
  }
  return matches.sort();
}

/**
 * The lane whose manifest names `branch`, or null when no manifest does (or
 * more than one does: an ambiguous branch never picks a lane).
 */
export function resolveLaneIdForBranch(branch: string, root: string = process.cwd()): string | null {
  const matches = laneIdsForBranch(branch, root);
  return matches.length === 1 ? matches[0]! : null;
}

export interface ResolvedEvidence {
  path: string | null;
  source: 'lane' | 'shared' | 'none';
  laneId: string | null;
  /** Set when the check must fail closed; the reason is printed verbatim. */
  refusal?: string;
}

/**
 * The evidence path to check.
 *
 * With a branch (every PR run), the check is branch-scoped and fails closed:
 *   - no lane manifest names the branch, or more than one does -> refuse. The
 *     shared bundle is NOT a fallback here: it is bound to an old main commit,
 *     which is an ancestor of every later PR head, so it would "verify" any PR.
 *   - the lane has its own evidence -> check that.
 *   - the lane has none -> the shared bundle only if it names this lane
 *     (`issue_id`), else refuse.
 * Without a branch (manual legacy invocation) the given --bundle-path is used.
 */
export function resolveEvidencePath(
  input: { branch?: string; bundlePath?: string },
  root: string = process.cwd(),
): ResolvedEvidence {
  if (input.branch) {
    const matches = laneIdsForBranch(input.branch, root);
    if (matches.length === 0) {
      return { path: null, source: 'none', laneId: null, refusal: `no lane manifest names branch ${input.branch}; T1 evidence must be branch-scoped` };
    }
    if (matches.length > 1) {
      return {
        path: null,
        source: 'none',
        laneId: null,
        refusal: `branch ${input.branch} is named by ${matches.length} lane manifests (${matches.join(', ')}); refusing an ambiguous lane`,
      };
    }
    const laneId = matches[0]!;
    const scoped = path.posix.join('docs', '06_status', 'proof', laneId, 'evidence.json');
    if (fs.existsSync(path.join(root, scoped))) return { path: scoped, source: 'lane', laneId };
    if (input.bundlePath && fs.existsSync(path.join(root, input.bundlePath))) {
      try {
        const shared = JSON.parse(fs.readFileSync(path.join(root, input.bundlePath), 'utf8')) as Record<string, unknown>;
        if (shared['issue_id'] === laneId) return { path: input.bundlePath, source: 'shared', laneId };
        return {
          path: null,
          source: 'none',
          laneId,
          refusal: `lane ${laneId} has no ${scoped}, and the shared bundle belongs to ${String(shared['issue_id'] ?? 'no lane')}`,
        };
      } catch {
        return { path: null, source: 'none', laneId, refusal: `shared bundle ${input.bundlePath} is not valid JSON` };
      }
    }
    return { path: null, source: 'none', laneId, refusal: `lane ${laneId} has no evidence at ${scoped}` };
  }
  if (input.bundlePath) return { path: input.bundlePath, source: 'shared', laneId: null };
  return { path: null, source: 'none', laneId: null, refusal: 'no --branch or --bundle-path given' };
}

/** The SHA an evidence file is bound to, or undefined when it records none. */
export function readBoundSha(bundle: Record<string, unknown>): string | undefined {
  const binding = bundle['sha_binding'];
  if (binding && typeof binding === 'object') {
    const record = binding as Record<string, unknown>;
    for (const key of ['merge_sha', 'verified_source_sha']) {
      const value = record[key];
      if (typeof value === 'string' && /^[0-9a-f]{7,40}$/iu.test(value)) return value;
    }
  }
  for (const key of ['mergeSha', 'merge_sha']) {
    const value = bundle[key];
    // Only a hexadecimal SHA is ever handed to git.
    if (typeof value === 'string' && /^[0-9a-f]{7,40}$/iu.test(value)) return value;
  }
  return undefined;
}

/** Evidence resolved for a lane must say it is that lane's evidence. */
export function checkEvidenceOwner(bundle: Record<string, unknown>, laneId: string | null): string | null {
  if (!laneId) return null;
  const issueId = typeof bundle['issue_id'] === 'string' ? bundle['issue_id'] : null;
  return issueId === laneId ? null : `evidence issue_id is ${issueId ?? 'missing'}, not lane ${laneId}`;
}

export type Ancestry = 'yes' | 'no' | 'unknown';

/** `git merge-base --is-ancestor`, telling "no" (exit 1) apart from "cannot tell". */
export function gitIsAncestor(ancestor: string, descendant: string): Ancestry {
  const run = spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { stdio: 'pipe' });
  if (run.status === 0) return 'yes';
  if (run.status === 1) return 'no';
  return 'unknown';
}

/**
 * Whether the bound SHA ties the evidence to this PR: equal to the head, or an
 * ancestor of it that (given the PR base) is not already on the base branch.
 * Evidence bound to a commit the PR merely inherited from main is unrelated
 * ancestor evidence even though it is an ancestor of the head. Anything that
 * cannot be verified fails.
 */
export function evaluateTie(
  input: { boundSha: string; expectedSha: string; baseSha?: string },
  isAncestor: (ancestor: string, descendant: string) => Ancestry = gitIsAncestor,
): { ok: boolean; detail: string } {
  const { boundSha, expectedSha, baseSha } = input;
  if (boundSha === expectedSha) return { ok: true, detail: `Bundle SHA verified: ${expectedSha}` };
  const onHead = isAncestor(boundSha, expectedSha);
  if (onHead !== 'yes') {
    return {
      ok: false,
      detail:
        onHead === 'unknown'
          ? `cannot verify that ${boundSha} is an ancestor of PR head ${expectedSha}`
          : `Bundle SHA mismatch — evidence was built against ${boundSha} but PR head is ${expectedSha}. Re-run /t1-proof against the current commit.`,
    };
  }
  if (baseSha) {
    const onBase = isAncestor(boundSha, baseSha);
    if (onBase !== 'no') {
      return {
        ok: false,
        detail:
          onBase === 'unknown'
            ? `cannot verify that ${boundSha} is not already on the base ${baseSha}`
            : `evidence is bound to ${boundSha}, which is already on the base branch (${baseSha}); it does not prove this PR's commits`,
      };
    }
  }
  return { ok: true, detail: `Bundle SHA verified (ancestor): proof built at ${boundSha}, PR head is ${expectedSha}` };
}

function main(): void {
  const { bundlePath, expectedSha, tier, branch, baseSha } = parseArgs(process.argv);

  if ((!bundlePath && !branch) || !expectedSha) {
    console.log(
      'usage: tsx scripts/ci/bundle-sha-check.ts --expected-sha <sha> [--tier T1|T2|T3] [--branch <ref>] [--base-sha <sha>] [--bundle-path <path>]',
    );
    process.exit(1);
  }

  // Non-T1 tiers: advisory only, no blocking
  if (!tier || tier === 'T2' || tier === 'T3') {
    console.log(
      `[bundle-sha-check] advisory: tier=${tier ?? 'unset'} — SHA check skipped (T1 only)`,
    );
    process.exit(0);
  }

  // T1 path: enforce SHA match
  const resolved = resolveEvidencePath({ branch, bundlePath });
  if (resolved.refusal || !resolved.path) {
    console.log(`T1 tie check refused (fail closed): ${resolved.refusal ?? 'no evidence path resolved'}`);
    process.exit(1);
  }
  if (!fs.existsSync(resolved.path)) {
    console.log(`T1 PR requires evidence at ${resolved.path}`);
    process.exit(1);
  }
  console.log(
    `[bundle-sha-check] checking ${resolved.path} (${resolved.source === 'lane' ? `lane ${resolved.laneId}` : 'shared bundle'})`,
  );

  let bundle: Record<string, unknown>;
  try {
    bundle = JSON.parse(fs.readFileSync(resolved.path, 'utf8')) as Record<string, unknown>;
  } catch {
    console.log(`Evidence at ${resolved.path} is not valid JSON`);
    process.exit(1);
  }

  const ownerProblem = checkEvidenceOwner(bundle, resolved.laneId);
  if (ownerProblem) {
    console.log(`T1 tie check refused (fail closed): ${resolved.path} ${ownerProblem}`);
    process.exit(1);
  }

  const boundSha = readBoundSha(bundle);
  if (boundSha === undefined) {
    console.log(`Evidence at ${resolved.path} records no bound SHA (sha_binding or mergeSha)`);
    process.exit(1);
  }

  // Deepen a shallow clone so ancestry can be read. Best-effort: ancestry that
  // still cannot be read fails in evaluateTie rather than passing.
  if (boundSha !== expectedSha) {
    spawnSync('git', ['fetch', '--deepen=50'], { stdio: 'pipe' });
    if (baseSha) spawnSync('git', ['fetch', '--no-tags', 'origin', baseSha], { stdio: 'pipe' });
  }
  const tie = evaluateTie({ boundSha, expectedSha, ...(baseSha ? { baseSha } : {}) });
  console.log(tie.detail);
  process.exit(tie.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
