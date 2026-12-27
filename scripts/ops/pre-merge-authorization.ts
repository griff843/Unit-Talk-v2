/**
 * pre-merge-authorization — mandatory pre-merge authorization gate (UTV2-1592)
 *
 * Re-evaluates required GitHub checks and the pm-verdict/v1 approval comment
 * against a PR's CURRENT LIVE head SHA, immediately before a merge command is
 * allowed to run. This exists because a prior lane's incident showed that
 * static/branch-snapshot proof can go stale between "the decision was made"
 * and "the merge actually ran" -- a check can go missing, or a new commit can
 * land, after approval was granted but before `gh pr merge` executes.
 *
 * Design constraints (see docs/06_status/lanes/UTV2-1592.json for the
 * PM-approved outcome contract):
 *   - Reuses truth-check-lib.ts's exported GitHub-fetching primitives and
 *     evaluateRequiredChecksWithHeadFallback -- does not reimplement check
 *     matching.
 *   - Reuses merge-gate-verdict.cjs's parseVerdict/validateOwnerVerdicts (the
 *     same schema-and-staleness validator merge-gate.yml itself uses) via
 *     createRequire, since that file is CommonJS.
 *   - `mergeSha` is always passed as null and `allowAdminMergeGateBypass` is
 *     always false: the admin-merge-gate-bypass path exists ONLY for
 *     retroactive post-merge truth-check and must never apply pre-merge.
 *   - Matches the required context "Merge Gate" by exact string identity.
 *     "Merge Gate Evaluator" (the job name) is never accepted as a
 *     substitute -- evaluateRequiredCheckResults already matches by exact
 *     context/name, so this falls out of reusing it rather than requiring
 *     new matching logic.
 *   - The PR's head SHA is fetched as the LAST step before the authorization
 *     decision is returned, specifically so a last-second push between "the
 *     other fetches ran" and "the decision was made" is still caught.
 *
 * This module is invoked from scripts/ops/merge-wrapper.ts's `pr-merge`
 * branch via a synchronous subprocess call (`pnpm exec tsx
 * scripts/ops/pre-merge-authorization.ts`), NOT via a direct in-process
 * import: runMergeWrapper's public contract is synchronous (its result is
 * consumed synchronously by scripts/ops/ops-merge-wrapper.ts, out of this
 * lane's file scope), while this module's core logic is inherently
 * asynchronous (it re-fetches live GitHub state). The CLI entry point below
 * is what bridges the two: it prints the authorization receipt as JSON to
 * stdout and exits 0 when authorized, 1 otherwise.
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  evaluateRequiredChecksWithHeadFallback,
  fetchAndEvaluateMergeApproval,
  fetchCommitChecks,
  fetchGitHubPullRequest,
  fetchGitHubPullRequestComments,
  fetchRequiredChecks,
  parsePullRequestUrl,
  type CommitCheckResult,
  type IndependentReviewDecision,
  type RequiredCheckIdentity,
} from './truth-check-lib.js';
import {
  emitJson,
  getFlag,
  parseArgs,
  readConfiguredEnvValue,
} from './shared.js';
import { collectAndEvaluate } from './carry-forward-collect.js';

interface VerdictErrors extends Array<string> {
  codes?: Array<string | null>;
}

const require = createRequire(import.meta.url);
const mergeGateVerdict = require('./merge-approval.cjs') as {
  parseVerdict: (body: string | null | undefined) => ParsedPmVerdict | null;
  validateOwnerVerdicts: (
    verdicts: Array<{
      user: string | null;
      userType: string | null;
      parsed: ParsedPmVerdict;
      app: string | null | undefined;
      createdAt: string;
      updatedAt: string | undefined;
    }>,
    ctx: { prNumber: number; headSha: string; authorizedReviewers: Set<string> },
  ) => VerdictErrors;
  postingApp: (comment: PullRequestComment) => string | null | undefined;
};
const { parseVerdict, postingApp, validateOwnerVerdicts } = mergeGateVerdict;

interface ParsedPmVerdict {
  verdict: 'APPROVED' | 'CHANGES_REQUIRED';
  issueId: string;
  prNumber: number | null;
  headSha: string | null;
}

type PullRequestComment = Awaited<ReturnType<typeof fetchGitHubPullRequestComments>>[number];

// Must match the CODEOWNERS-derived reviewer set merge-gate.yml and
// truth-check-lib.ts's own PM_VERDICT_CODEOWNERS use. Kept as a local
// constant rather than importing truth-check-lib's private set, since that
// set is not part of this lane's declared export surface.
const AUTHORIZED_PM_REVIEWERS = new Set(['griff843']);

export interface PreMergeAuthorizationInput {
  owner: string;
  repo: string;
  prNumber: number;
  token: string;
}

export interface PullRequestAuthorizationState {
  /** The PR's CURRENT live head SHA, or null when it could not be resolved. */
  headSha: string | null;
  /** The PR's label names -- mirrored evidence only, never the tier authority. */
  labels: string[];
  /** The PR's head branch name, used to locate the lane manifest. */
  headRef: string | null;
}

export interface PreMergeAuthorizationDeps {
  /**
   * Fetches the PR's CURRENT live head SHA *and* its labels in one call.
   * Called last, closest to the decision. Preferred over `fetchHeadSha`:
   * the tier that decides whether a pm-verdict is required must be read from
   * the same instant as the head SHA it is being evaluated against.
   */
  fetchPullRequestState?: (
    input: PreMergeAuthorizationInput,
  ) => Promise<PullRequestAuthorizationState>;
  /**
   * Legacy head-SHA-only fetch. Still honoured so existing callers/fixtures
   * keep working, but it surfaces no labels, so the tier resolves to null and
   * this module falls back to REQUIRING a pm-verdict (see
   * `pmVerdictRequiredForTier`). Prefer `fetchPullRequestState`.
   *
   * @deprecated Use `fetchPullRequestState`.
   */
  fetchHeadSha?: (input: PreMergeAuthorizationInput) => Promise<string | null>;
  /** Fetches the required-check context list from branch protection. */
  fetchRequiredCheckContexts?: (input: PreMergeAuthorizationInput) => Promise<RequiredCheckIdentity[]>;
  /** Fetches check-run/status evidence for a specific commit SHA. */
  fetchChecksForSha?: (
    input: PreMergeAuthorizationInput & { sha: string; requiredChecks: RequiredCheckIdentity[] },
  ) => Promise<CommitCheckResult>;
  /** Fetches the PR's issue comments (to locate the latest pm-verdict/v1). */
  fetchComments?: (input: PreMergeAuthorizationInput) => Promise<PullRequestComment[]>;
  /**
   * Reads the lane manifest for `issueId` at the PR's head SHA -- the
   * AUTHORITATIVE tier source. Returning null means "could not establish the
   * lane's tier", which fails closed to requiring a pm-verdict.
   */
  fetchLaneManifestAtHead?: (
    input: PreMergeAuthorizationInput & { issueId: string; headSha: string },
  ) => Promise<{ tier?: unknown } | null>;
  /**
   * Reads the bootstrap governance identity file at a given ref (UTV2-1619
   * capability 19). Consulted ONLY when the lane manifest yields no tier.
   */
  fetchBootstrapAuthorizations?: (
    input: PreMergeAuthorizationInput & { ref: string },
  ) => Promise<{ authorizations?: unknown } | null>;
  /** Lists the PR's changed file paths, for the phase-1 diff-scope constraint. */
  fetchChangedFiles?: (input: PreMergeAuthorizationInput) => Promise<string[]>;
  /**
   * Decides from live GitHub evidence, with this checkout's policy, whether the
   * head may merge without a T1 owner verdict (WORK-2026122516).
   */
  evaluateMergeApproval?: (
    input: PreMergeAuthorizationInput & { issueId: string; tier: string; headSha: string; p0Required: boolean },
  ) => Promise<IndependentReviewDecision>;
  /** Recomputes carry-forward from git/GitHub evidence; receipts are never inputs. */
  collectCarryForward?: (input: {
    prNumber: number;
    issueId: string;
  }) => unknown | Promise<unknown>;
}

/**
 * Extracts the lane issue id from a branch name (`codex/utv2-1661-slug` ->
 * `UTV2-1661`), which is how the manifest path is located.
 */
export function issueIdFromHeadRef(headRef: string): string | null {
  const match = /^(?:[a-z][a-z0-9-]*)\/(utv2|uni|work)-(\d+)(?:-|$)/i.exec(headRef);
  return match ? `${match[1]!.toUpperCase()}-${match[2]}` : null;
}

/**
 * True only when the exact `Merge Gate` context is present in the evidence for
 * THIS head and passed. An omitted context, an empty evidence set, an
 * unmatched entry, or a non-passing result all return false -- the caller then
 * keeps the verdict requirement in force.
 */
export function isMergeGateGreenOnHead(
  evidence: Array<{ context: string; matched: boolean; passed: boolean }> | null | undefined,
): boolean {
  if (!Array.isArray(evidence) || evidence.length === 0) return false;
  const entries = evidence.filter((entry) => entry.context === MERGE_GATE_CONTEXT);
  // Exactly one authoritative entry; zero means discovery omitted it, more than
  // one means the identity is ambiguous. Both fail closed.
  if (entries.length !== 1) return false;
  return entries[0]!.matched === true && entries[0]!.passed === true;
}

/**
 * Raised when the lane manifest could not be READ at the head. Distinct from
 * "the manifest is confirmed absent": absence is a knowable fact that resolves
 * the tier to null (strict), whereas an unreadable manifest is an UNKNOWN and
 * must never be mistaken for absence.
 */
export class LaneManifestLookupError extends Error {
  readonly code = 'lane_manifest_lookup_failed';
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'LaneManifestLookupError';
  }
}

/**
 * True only for a GitHub contents-API failure that positively proves the
 * manifest is absent at that ref. Auth loss, rate limiting, network failure and
 * 5xx are UNKNOWN, never absence. Mirrors the same discrimination the lane
 * governor applies, for the same reason.
 */
export function isConfirmedManifestAbsent(message: string, status: number | null): boolean {
  const text = (message || '').toLowerCase();
  if (status !== 404 && !/\b404\b/.test(text)) return false;
  if (/\b(401|403|429|5\d{2})\b/.test(text)) return false;
  if (/bad credentials|rate limit|abuse detection|could not resolve|timeout|timed out|connection reset|network|socket hang up/.test(text)) {
    return false;
  }
  return true;
}

/**
 * Decodes a contents-API payload into a lane manifest and checks that it is the
 * manifest it claims to be. A manifest whose `issue_id` does not match the id
 * derived from the head ref is a mis-binding, not a tier source, and is
 * rejected rather than trusted.
 */
export function decodeLaneManifestPayload(
  payload: { content?: unknown; encoding?: unknown },
  expectedIssueId: string,
): { tier?: unknown } {
  if (typeof payload?.content !== 'string' || payload.content.length === 0) {
    throw new LaneManifestLookupError(
      `The contents API returned no body for ${expectedIssueId}'s manifest; refusing to infer a tier from it.`,
    );
  }

  let decoded: string;
  try {
    decoded = Buffer.from(payload.content, 'base64').toString('utf8');
  } catch (error) {
    throw new LaneManifestLookupError(`Base64 decoding failed for ${expectedIssueId}'s manifest.`, error);
  }

  let parsed: { issue_id?: unknown; tier?: unknown };
  try {
    parsed = JSON.parse(decoded) as typeof parsed;
  } catch (error) {
    throw new LaneManifestLookupError(
      `${expectedIssueId}'s manifest at the PR head is not valid JSON; a malformed manifest is an unknown tier, not a T2/T3 one.`,
      error,
    );
  }

  if (typeof parsed.issue_id !== 'string' || parsed.issue_id.toUpperCase() !== expectedIssueId) {
    throw new LaneManifestLookupError(
      `Manifest identity mismatch: expected issue_id "${expectedIssueId}", manifest declares "${String(parsed.issue_id)}".`,
    );
  }

  return parsed;
}

/**
 * Production reader for the authoritative tier: fetches
 * docs/06_status/lanes/<ISSUE>.json at the PR's EXACT current head SHA.
 *
 * Pinning to the head SHA (not the branch name) matters -- a branch ref moves,
 * and the whole point of this module is that the decision is bound to the head
 * it was made against.
 *
 * Returns null only for a CONFIRMED absence, which resolves the tier to
 * unresolved and therefore keeps the strict pm-verdict requirement. Every other
 * failure throws LaneManifestLookupError, which the caller also treats as
 * strict -- so both branches fail closed, and neither can relax the gate.
 */
/**
 * Reads the bootstrap governance identity file at a ref. A 404 means "absent",
 * which is a normal answer (no bootstrap identity exists there), not an error.
 * Any other failure propagates so the caller fails closed rather than treating
 * an unreadable file as an absent one.
 */
export async function defaultFetchBootstrapAuthorizations(
  input: PreMergeAuthorizationInput & { ref: string },
): Promise<{ authorizations?: unknown } | null> {
  const { owner, repo, token, ref } = input;
  const url =
    `https://api.github.com/repos/${owner}/${repo}/contents/` +
    `docs/governance/BOOTSTRAP_AUTHORIZATIONS.json?ref=${encodeURIComponent(ref)}`;
  const response = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'unit-talk-pre-merge-authorization',
    },
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Bootstrap authorization lookup at ${ref} failed: HTTP ${response.status}`);
  }
  const body = (await response.json()) as { content?: string; encoding?: string };
  if (!body.content) return null;
  return JSON.parse(
    Buffer.from(body.content, (body.encoding as BufferEncoding) || 'base64').toString('utf8'),
  ) as { authorizations?: unknown };
}

/**
 * Lists the PR's changed file paths for the phase-1 diff-scope constraint.
 * Throwing on failure is deliberate: an unprovable diff scope must refuse the
 * head fallback, never silently satisfy it.
 */
export async function defaultFetchChangedFiles(
  input: PreMergeAuthorizationInput,
): Promise<string[]> {
  const { owner, repo, token, prNumber } = input;
  const files: string[] = [];
  for (let page = 1; page <= 30; page += 1) {
    const url =
      `https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}/files` +
      `?per_page=100&page=${page}`;
    const response = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'unit-talk-pre-merge-authorization',
      },
    });
    if (!response.ok) {
      throw new Error(`Changed-file lookup for #${prNumber} failed: HTTP ${response.status}`);
    }
    const batch = (await response.json()) as { filename?: string }[];
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const entry of batch) if (entry.filename) files.push(entry.filename);
    if (batch.length < 100) break;
  }
  return files;
}

export async function defaultFetchLaneManifestAtHead(
  input: PreMergeAuthorizationInput & { issueId: string; headSha: string },
): Promise<{ tier?: unknown } | null> {
  const { owner, repo, token, issueId, headSha } = input;
  const url =
    `https://api.github.com/repos/${owner}/${repo}/contents/` +
    `docs/06_status/lanes/${issueId}.json?ref=${encodeURIComponent(headSha)}`;

  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'unit-talk-pre-merge-authorization',
      },
    });
  } catch (error) {
    throw new LaneManifestLookupError(
      `Network failure reading ${issueId}'s manifest at ${headSha}: ${(error as Error)?.message ?? 'unknown'}`,
      error,
    );
  }

  if (response.status === 404) {
    // Confirmed absent: this PR head carries no manifest for that id. The tier
    // stays unresolved, which keeps the verdict requirement in force.
    return null;
  }

  if (!response.ok) {
    throw new LaneManifestLookupError(
      `Reading ${issueId}'s manifest at ${headSha} failed with HTTP ${response.status}. ` +
        'Refusing to treat an unreadable manifest as a T2/T3 classification.',
    );
  }

  let payload: { content?: unknown; encoding?: unknown };
  try {
    payload = (await response.json()) as typeof payload;
  } catch (error) {
    throw new LaneManifestLookupError(
      `The contents API response for ${issueId} at ${headSha} was not valid JSON.`,
      error,
    );
  }

  return decodeLaneManifestPayload(payload, issueId);
}

export interface RequiredCheckReceiptEntry {
  context: string;
  matched: boolean;
  source: 'status' | 'check_run' | null;
  candidateId: number | null;
  conclusion: string | null;
  passed: boolean;
}

export interface PmVerdictReceipt {
  commentUrl: string | null;
  parsedHeadSha: string | null;
  valid: boolean;
}

export interface ApprovalCarryForwardReceipt {
  schema: 'approval-carry-forward/v1';
  valid: boolean;
  originalVerdictSha: string | null;
  originalVerdictUrl: string | null;
  successorHeadSha: string;
  conditions: Array<{ id: string; status: string }>;
  reason?: string;
}

export type MergeAuthorityTier = 'T1' | 'T2' | 'T3';

/** The exact required-check context whose green state may relax T2/T3. */
export const MERGE_GATE_CONTEXT = 'Merge Gate';

function normalizeTier(value: string | null | undefined): MergeAuthorityTier | null {
  if (typeof value !== 'string') return null;
  const upper = value.trim().toUpperCase();
  return upper === 'T1' || upper === 'T2' || upper === 'T3' ? upper : null;
}

/**
 * Reads the tier from a PR's label names (`tier:T[123]`).
 *
 * UTV2-1661 correction round: labels are MIRRORED EVIDENCE ONLY. A label is
 * mutable by anyone with write access and is not lane truth, so it must never
 * be the authority that relaxes a verdict requirement. It is used here solely
 * to cross-check the manifest and to fail closed on disagreement.
 */
export function resolveTierFromLabels(labels: string[]): MergeAuthorityTier | null {
  const tierLabel = labels.find((label) => /^tier:T[123]$/i.test(label));
  return tierLabel ? normalizeTier(tierLabel.split(':')[1]) : null;
}

/** Reads the authoritative tier from the lane manifest at the PR head. */
/**
 * Bootstrap governance identity resolution for the merge wrapper
 * (UTV2-1619 capability 19).
 *
 * The merge wrapper is a SECOND authority, independent of Merge Gate: it resolves
 * the tier itself and fails closed to T1 when it cannot. Without this, a
 * bootstrap PR passes every required check and is still refused at the sanctioned
 * merge path, which reintroduces the deadlock at the last step.
 *
 * The constraints mirror Merge Gate's exactly and deliberately. Two authorities
 * disagreeing about what a bootstrap identity permits would be worse than either
 * rule alone.
 */
export const BOOTSTRAP_INTRODUCTION_ISSUE = 'UTV2-1619';

export const BOOTSTRAP_ALLOWED_FILES: ReadonlySet<string> = new Set([
  'docs/governance/BOOTSTRAP_AUTHORIZATIONS.json',
  '.github/workflows/merge-gate.yml',
  'scripts/ops/bootstrap-authorization.ts',
  'scripts/ops/bootstrap-authorization.test.ts',
  'scripts/ops/bootstrap-head-fallback-guard.test.ts',
  'scripts/ops/lane-start.ts',
  'scripts/ops/pre-merge-authorization.ts',
  'scripts/ops/pre-merge-authorization.test.ts',
  'package.json',
]);

export const BOOTSTRAP_ALLOWED_PREFIXES: readonly string[] = [
  'docs/06_status/proof/UTV2-1619/',
];

export function isBootstrapDiffInScope(files: readonly string[]): boolean {
  if (files.length === 0) return false; // an empty/unknown diff proves nothing
  return files.every(
    (file) =>
      BOOTSTRAP_ALLOWED_FILES.has(file) ||
      BOOTSTRAP_ALLOWED_PREFIXES.some((prefix) => file.startsWith(prefix)),
  );
}

export function resolveBootstrapTier(input: {
  doc: { authorizations?: unknown } | null;
  issueId: string;
  now?: Date;
}): MergeAuthorityTier | null {
  const list = input.doc && Array.isArray(input.doc.authorizations) ? input.doc.authorizations : [];
  const now = (input.now ?? new Date()).getTime();
  const active = list.filter((entry) => {
    const expiry = Date.parse(String((entry as { expires_at?: unknown })?.expires_at));
    return Number.isFinite(expiry) && expiry > now;
  });
  // Accumulation fails closed, exactly as in Merge Gate and lane-start.
  if (active.length !== 1) return null;
  const grant = active[0] as { issue_id?: unknown; lane_type?: unknown; tier?: unknown };
  if (String(grant.issue_id ?? '').toUpperCase() !== input.issueId.toUpperCase()) return null;
  if (grant.lane_type !== 'governance') return null;
  const tier = String(grant.tier ?? '').toUpperCase();
  return tier === 'T1' || tier === 'T2' || tier === 'T3' ? (tier as MergeAuthorityTier) : null;
}

export function resolveTierFromManifest(manifest: { tier?: unknown } | null): MergeAuthorityTier | null {
  return normalizeTier(typeof manifest?.tier === 'string' ? manifest.tier : null);
}

/**
 * Decides whether a T2/T3 merge may be judged without a pm-verdict/v1 comment.
 * Relaxing only opens the way to the merge decision (WORK-2026122516), which
 * must then be satisfied by an independent review or the owner's approval.
 *
 * Three independent conditions must ALL hold before the requirement relaxes:
 *
 *  1. the AUTHORITATIVE tier (lane manifest at the PR head) is T2 or T3;
 *  2. the mirrored label tier does not DISAGREE with it -- a disagreement means
 *     one of the two is stale and the classification is unproven;
 *  3. the exact `Merge Gate` context is present and green ON THE CURRENT HEAD.
 *
 * Condition 3 closes the relabel/check race: without it, a PR could be
 * downgraded to T2 after a green run and skip the verdict on evidence that
 * never evaluated the current tier. If required-check discovery omits
 * `Merge Gate`, returns an empty set, or cannot bind the check to this head,
 * the requirement stays in force. Every unknown fails CLOSED.
 */
export function pmVerdictRequiredForTier(input: {
  manifestTier: MergeAuthorityTier | null;
  labelTier: MergeAuthorityTier | null;
  mergeGateGreenOnHead: boolean;
}): boolean {
  const { manifestTier, labelTier, mergeGateGreenOnHead } = input;
  if (manifestTier !== 'T2' && manifestTier !== 'T3') return true;
  if (labelTier !== null && labelTier !== manifestTier) return true;
  if (!mergeGateGreenOnHead) return true;
  return false;
}

export interface TierReceipt {
  /** Authoritative tier from the lane manifest at the PR head. */
  resolved: MergeAuthorityTier | null;
  /** Where the authority came from. */
  source:
    | 'lane_manifest'
    | 'bootstrap_identity_base'
    | 'bootstrap_identity_head'
    | 'unresolved';
  /** Mirrored, non-authoritative label tier -- recorded for cross-check only. */
  labelTier: MergeAuthorityTier | null;
  /** True when the label contradicts the manifest (forces the strict path). */
  labelDisagreement: boolean;
  /** Whether the exact `Merge Gate` context was green on the current head. */
  mergeGateGreenOnHead: boolean;
  /** Whether a valid pm-verdict/v1 was required to authorize this merge. */
  pmVerdictRequired: boolean;
}

/**
 * The authorization-receipt schema. Keep this shape stable -- it is the
 * artifact both merge-wrapper.ts's gate and this module's CLI/tests key on.
 */
export interface PreMergeAuthorizationReceipt {
  prNumber: number;
  headSha: string;
  requiredChecks: RequiredCheckReceiptEntry[];
  pmVerdict: PmVerdictReceipt;
  /** Independently recomputed result; never populated from a posted receipt. */
  approvalCarryForward?: ApprovalCarryForwardReceipt;
  /** Present when the merge was judged without a valid owner verdict comment. */
  mergeApproval?: IndependentReviewDecision;
  /** Tier resolution and whether it required a pm-verdict. Diagnostic + auditable. */
  tier: TierReceipt;
  authorized: boolean;
  reason?: string;
}

function buildPmVerdictReceipt(
  comments: PullRequestComment[],
  ctx: { prNumber: number; headSha: string },
): { pmVerdict: PmVerdictReceipt; errors: VerdictErrors } {
  const verdicts = comments
    .map((comment) => ({
      user: comment.user?.login ?? null,
      userType: comment.user?.type ?? null,
      parsed: parseVerdict(comment.body ?? null),
      app: postingApp(comment),
      createdAt: comment.created_at ?? '',
      updatedAt: comment.updated_at,
      htmlUrl: comment.html_url ?? null,
    }))
    .filter(
      (entry): entry is typeof entry & { parsed: ParsedPmVerdict } => entry.parsed !== null,
    );

  const errors = validateOwnerVerdicts(
    verdicts.map(({ htmlUrl: _htmlUrl, ...verdict }) => verdict),
    { prNumber: ctx.prNumber, headSha: ctx.headSha, authorizedReviewers: AUTHORIZED_PM_REVIEWERS },
  );

  // Prefer the latest AUTHORIZED verdict for the receipt's display fields --
  // that is the one validateOwnerVerdicts itself actually evaluated. Fall back
  // to the raw latest parsed comment only so an all-unauthorized fixture
  // still surfaces something diagnostic instead of nulling everything out.
  const authorizedVerdicts = verdicts.filter(
    (entry) => entry.userType !== 'Bot' && AUTHORIZED_PM_REVIEWERS.has(entry.user ?? '') && entry.app === null,
  );
  const latest = authorizedVerdicts.at(-1) ?? verdicts.at(-1) ?? null;

  return {
    pmVerdict: {
      commentUrl: latest?.htmlUrl ?? null,
      parsedHeadSha: latest?.parsed.headSha ?? null,
      valid: errors.length === 0,
    },
    errors,
  };
}

/**
 * Evaluates whether a PR is authorized to merge RIGHT NOW: required checks
 * must be green on the PR's live head SHA (exact-identity match, no admin
 * bypass), and the latest pm-verdict/v1 comment must be a schema-valid
 * APPROVED verdict bound to that same live head SHA.
 *
 * The head-SHA fetch happens LAST -- after required checks and comments have
 * already been fetched -- so it reflects the freshest possible state right
 * before the caller is told whether it may proceed to actually merge.
 */
export async function evaluatePreMergeAuthorization(
  input: PreMergeAuthorizationInput,
  deps: PreMergeAuthorizationDeps = {},
): Promise<PreMergeAuthorizationReceipt> {
  const fetchRequiredCheckContexts =
    deps.fetchRequiredCheckContexts ??
    (({ owner, repo, token }: PreMergeAuthorizationInput) => fetchRequiredChecks(owner, repo, token));
  const fetchChecksForSha =
    deps.fetchChecksForSha ??
    ((args: PreMergeAuthorizationInput & { sha: string; requiredChecks: RequiredCheckIdentity[] }) =>
      fetchCommitChecks({
        owner: args.owner,
        repo: args.repo,
        sha: args.sha,
        token: args.token,
        requiredChecks: args.requiredChecks,
      }));
  const fetchComments =
    deps.fetchComments ??
    (({ owner, repo, prNumber, token }: PreMergeAuthorizationInput) =>
      fetchGitHubPullRequestComments(owner, repo, prNumber, token));
  // A caller that supplied only the legacy head-SHA fetch gets no labels, so
  // the tier stays unresolved and pmVerdictRequiredForTier() holds the PR to
  // the strict rule. That is deliberate: never relax on absent data.
  const fetchPullRequestState =
    deps.fetchPullRequestState ??
    (deps.fetchHeadSha
      ? async (args: PreMergeAuthorizationInput): Promise<PullRequestAuthorizationState> => ({
          headSha: await deps.fetchHeadSha!(args),
          labels: [],
          headRef: null,
        })
      : async ({
          owner,
          repo,
          prNumber,
          token,
        }: PreMergeAuthorizationInput): Promise<PullRequestAuthorizationState> => {
          const pullRequest = await fetchGitHubPullRequest(owner, repo, prNumber, token);
          return {
            headSha: pullRequest.head?.sha ?? null,
            labels: (pullRequest.labels ?? [])
              .map((label) => label?.name)
              .filter((name): name is string => typeof name === 'string'),
            headRef: pullRequest.head?.ref ?? null,
          };
        });

  const fetchLaneManifestAtHead = deps.fetchLaneManifestAtHead ?? defaultFetchLaneManifestAtHead;
  const fetchBootstrapAuthorizations =
    deps.fetchBootstrapAuthorizations ?? defaultFetchBootstrapAuthorizations;
  const fetchChangedFiles = deps.fetchChangedFiles ?? defaultFetchChangedFiles;
  const evaluateApproval = deps.evaluateMergeApproval ?? fetchAndEvaluateMergeApproval;
  const collectCarryForward =
    deps.collectCarryForward ??
    ((args: { prNumber: number; issueId: string }) => collectAndEvaluate(args));

  // Fetches that do not depend on the live head SHA go first.
  const requiredChecks = await fetchRequiredCheckContexts(input);
  const comments = await fetchComments(input);

  // Race-prevention: fetch the live head SHA LAST, as close as possible to
  // the authorization decision, so a push landing after the checks/comments
  // fetches above is still caught rather than evaluated against stale state.
  // Labels ride along on the same fetch so the tier and the head SHA are read
  // from one instant -- a relabel racing the decision cannot split them.
  const { headSha, labels, headRef } = await fetchPullRequestState(input);
  const labelTier = resolveTierFromLabels(labels);

  if (!headSha) {
    return {
      prNumber: input.prNumber,
      headSha: '',
      requiredChecks: [],
      pmVerdict: { commentUrl: null, parsedHeadSha: null, valid: false },
      tier: {
        resolved: null,
        source: 'unresolved',
        labelTier,
        labelDisagreement: false,
        mergeGateGreenOnHead: false,
        pmVerdictRequired: true,
      },
      authorized: false,
      reason: "could not resolve the pull request's current head SHA",
    };
  }

  let requiredCheckResult = await evaluateRequiredChecksWithHeadFallback({
    mergeSha: null,
    headSha,
    requiredChecks,
    // Hard requirement: the admin-merge-gate-bypass path is for retroactive
    // post-merge truth-check only. It must never apply here.
    allowAdminMergeGateBypass: false,
    fetchChecks: (sha) => fetchChecksForSha({ ...input, sha, requiredChecks }),
  });

  const { pmVerdict, errors: verdictErrors } = buildPmVerdictReceipt(comments, {
    prNumber: input.prNumber,
    headSha,
  });

  let receiptChecks: RequiredCheckReceiptEntry[] = (requiredCheckResult.evidence ?? []).map((entry) => ({
    context: entry.context,
    matched: entry.matched,
    source: entry.source,
    candidateId: entry.candidate_id,
    conclusion: entry.conclusion,
    passed: entry.passed,
  }));

  const reasons: string[] = [];
  // Authoritative tier comes from the lane manifest AT THIS HEAD, never from
  // the mutable PR label. Any failure to read it leaves manifestTier null,
  // which fails closed to requiring a verdict.
  let manifestTier: MergeAuthorityTier | null = null;
  let p0Required = false;
  let tierSource: TierReceipt['source'] = 'unresolved';
  const issueId = headRef ? issueIdFromHeadRef(headRef) : null;
  if (issueId) {
    try {
      const manifest = await fetchLaneManifestAtHead({ ...input, issueId, headSha });
      // A PR writes its own manifest, so it could drop main's P0 flag.
      const mainManifest = await fetchLaneManifestAtHead({ ...input, issueId, headSha: 'main' });
      p0Required = [manifest, mainManifest].some(
        (m) => (m as { p0_protocol?: { required?: unknown } } | null)?.p0_protocol?.required === true,
      );
      manifestTier = resolveTierFromManifest(manifest);
    } catch {
      manifestTier = null;
    }
  }
  if (manifestTier) tierSource = 'lane_manifest';

  // UTV2-1619 capability 19: bootstrap governance identity. Consulted ONLY when
  // the lane manifest yields no tier, so it can never override a real lane.
  // Base is canonical; the PR head is consulted only under the constrained
  // phase-1 transition, whose conditions mirror Merge Gate's exactly.
  let bootstrapTierSourceRef: 'base' | 'head' | null = null;
  if (!manifestTier && issueId) {
    try {
      const baseDoc = await fetchBootstrapAuthorizations({ ...input, ref: 'main' });
      let resolved = resolveBootstrapTier({ doc: baseDoc, issueId });
      if (resolved) {
        bootstrapTierSourceRef = 'base';
      } else if (!baseDoc && issueId.toUpperCase() === BOOTSTRAP_INTRODUCTION_ISSUE) {
        const headDoc = await fetchBootstrapAuthorizations({ ...input, ref: headSha });
        if (headDoc) {
          const changed = await fetchChangedFiles(input);
          if (isBootstrapDiffInScope(changed)) {
            resolved = resolveBootstrapTier({ doc: headDoc, issueId });
            if (resolved) bootstrapTierSourceRef = 'head';
          }
        }
      }
      if (resolved) {
        manifestTier = resolved;
        tierSource = bootstrapTierSourceRef === 'head'
          ? 'bootstrap_identity_head'
          : 'bootstrap_identity_base';
      }
    } catch {
      // Any failure leaves the tier unresolved, which fails closed to T1.
      manifestTier = null;
    }
  }

  const mergeGateGreenOnHead = isMergeGateGreenOnHead(receiptChecks);
  // WORK-2026122516: a green Merge Gate alone never authorizes, at any tier. A
  // PR controls its own copy of merge-gate.yml, so the decision is made again
  // here from this checkout's policy and live GitHub evidence.
  let verdictRequired = true;
  let mergeApproval: IndependentReviewDecision | undefined;
  const mayStandIn =
    manifestTier === 'T1'
      ? labelTier === 'T1' && mergeGateGreenOnHead
      : !pmVerdictRequiredForTier({ manifestTier, labelTier, mergeGateGreenOnHead });
  // T1's owner path (verdict, carry-forward) is judged below. The decision is read there too: it
  // sees refusals the verdict check cannot. At T2/T3 the decision is the whole rule.
  const decisionGoverns = mayStandIn && issueId !== null && manifestTier !== 'T1';
  let decisionUnreadable = false;
  if (manifestTier && issueId && mayStandIn) {
    try {
      mergeApproval = await evaluateApproval({ ...input, issueId, tier: manifestTier, headSha, p0Required });
    } catch (error) {
      decisionUnreadable = true;
      reasons.push(
        `merge approval could not be evaluated: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (mergeApproval?.satisfied) verdictRequired = false;
  }
  const tierReceipt: TierReceipt = {
    resolved: manifestTier,
    source: manifestTier ? tierSource : 'unresolved',
    labelTier,
    labelDisagreement: labelTier !== null && manifestTier !== null && labelTier !== manifestTier,
    mergeGateGreenOnHead,
    pmVerdictRequired: verdictRequired,
  };

  let approvalCarryForward: ApprovalCarryForwardReceipt | undefined;
  const verdictCodes = Array.isArray(verdictErrors.codes) ? verdictErrors.codes : null;
  const onlyStaleness =
    verdictErrors.length > 0 &&
    verdictCodes !== null &&
    verdictCodes.length === verdictErrors.length &&
    verdictCodes.every((code) => code === 'stale_head');

  if (verdictRequired && !decisionGoverns && onlyStaleness && issueId) {
    try {
      const computed = (await collectCarryForward({ prNumber: input.prNumber, issueId })) as {
        schema?: unknown;
        verdict?: unknown;
        issue_id?: unknown;
        original_verdict_sha?: unknown;
        original_verdict_url?: unknown;
        current_head_sha?: unknown;
        conditions?: unknown;
        reason?: unknown;
        refusals?: unknown;
      };
      const conditions = Array.isArray(computed?.conditions)
        ? computed.conditions as Array<{ id?: unknown; status?: unknown }>
        : [];
      const completeConditions =
        conditions.length === 7 &&
        ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'].every(
          (id, index) => conditions[index]?.id === id && conditions[index]?.status === 'pass',
        );
      const evidenceMatches =
        computed?.schema === 'approval-carry-forward/v1' &&
        computed?.verdict === 'VERIFIED' &&
        computed?.issue_id === issueId &&
        computed?.current_head_sha === headSha &&
        computed?.original_verdict_sha === pmVerdict.parsedHeadSha &&
        computed?.original_verdict_url === pmVerdict.commentUrl &&
        completeConditions;

      // Collector work can be slow enough for every mutable authorization
      // surface to change. Re-read required contexts/evidence, comments and
      // PR state after it completes. The ordinary exact-identity/latest-wins
      // matcher remains the sole authority for the auditable check table.
      const finalRequiredChecks = await fetchRequiredCheckContexts(input);
      const finalCheckResult = await evaluateRequiredChecksWithHeadFallback({
        mergeSha: null,
        headSha,
        requiredChecks: finalRequiredChecks,
        allowAdminMergeGateBypass: false,
        fetchChecks: (sha) => fetchChecksForSha({
          ...input,
          sha,
          requiredChecks: finalRequiredChecks,
        }),
      });
      const finalComments = await fetchComments(input);
      const finalVerdict = buildPmVerdictReceipt(finalComments, {
        prNumber: input.prNumber,
        headSha,
      });
      const finalVerdictCodes = Array.isArray(finalVerdict.errors.codes)
        ? finalVerdict.errors.codes
        : null;
      const finalVerdictIsSameStaleApproval =
        finalVerdict.errors.length > 0 &&
        finalVerdictCodes !== null &&
        finalVerdictCodes.length === finalVerdict.errors.length &&
        finalVerdictCodes.every((code) => code === 'stale_head') &&
        finalVerdict.pmVerdict.commentUrl === pmVerdict.commentUrl &&
        finalVerdict.pmVerdict.parsedHeadSha === pmVerdict.parsedHeadSha;

      requiredCheckResult = finalCheckResult;
      receiptChecks = (finalCheckResult.evidence ?? []).map((entry) => ({
        context: entry.context,
        matched: entry.matched,
        source: entry.source,
        candidateId: entry.candidate_id,
        conclusion: entry.conclusion,
        passed: entry.passed,
      }));

      // Keep the head read immediately adjacent to the final decision, while
      // also refreshing labels so a governance pause cannot race a
      // long-running collector.
      const finalState = await fetchPullRequestState(input);
      const headStillCurrent = finalState.headSha === headSha;
      const finalLabelsPermitMerge = !finalState.labels.includes('governance:pause');
      approvalCarryForward = {
        schema: 'approval-carry-forward/v1',
        valid:
          evidenceMatches &&
          finalCheckResult.passed &&
          finalVerdictIsSameStaleApproval &&
          headStillCurrent &&
          finalLabelsPermitMerge,
        originalVerdictSha:
          typeof computed?.original_verdict_sha === 'string' ? computed.original_verdict_sha : null,
        originalVerdictUrl:
          typeof computed?.original_verdict_url === 'string' ? computed.original_verdict_url : null,
        successorHeadSha: headSha,
        conditions: conditions.map((condition) => ({
          id: String(condition.id ?? ''),
          status: String(condition.status ?? ''),
        })),
        ...(!evidenceMatches
          ? { reason: 'collector result was absent, refused, malformed, incomplete, or did not match the exact approval/issue/head' }
          : !finalCheckResult.passed
            ? { reason: `required checks changed during collection: ${finalCheckResult.missing.join(', ')}` }
            : !finalVerdictIsSameStaleApproval
              ? { reason: 'PM approval identity or withdrawal state changed during collection' }
          : !headStillCurrent
            ? { reason: `live PR head moved from ${headSha} to ${finalState.headSha ?? 'unresolved'} during authorization` }
            : !finalLabelsPermitMerge
              ? { reason: 'governance:pause was active after collection' }
            : {}),
      };
    } catch (error) {
      approvalCarryForward = {
        schema: 'approval-carry-forward/v1',
        valid: false,
        originalVerdictSha: pmVerdict.parsedHeadSha,
        originalVerdictUrl: pmVerdict.commentUrl,
        successorHeadSha: headSha,
        conditions: [],
        reason: `collector failed closed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (!requiredCheckResult.passed) {
    reasons.push(
      `required checks missing or failing on head ${headSha}: ${requiredCheckResult.missing.join(', ')}`,
    );
  }

  // Verdict defects only block when the tier actually requires a verdict.
  // On T2/T3 they are still recorded in the receipt's pmVerdict block for
  // diagnostics, but they are not merge-blocking reasons -- surfacing a
  // T1-only failure message on a T2 PR is the exact defect this lane fixes
  // (observed live on a T2 PR whose four required checks were all green).
  if (decisionGoverns) {
    if (mergeApproval && !mergeApproval.satisfied) reasons.push(...mergeApproval.errors);
  } else if (verdictErrors.length > 0 && verdictRequired && !approvalCarryForward?.valid) {
    reasons.push(...verdictErrors);
    if (approvalCarryForward?.reason) reasons.push(approvalCarryForward.reason);
    if (mergeApproval) reasons.push(...mergeApproval.errors);
  }
  const ownerRefusal = mergeApproval?.ownerRefusal ?? null;
  if (ownerRefusal && !reasons.includes(ownerRefusal)) reasons.push(ownerRefusal);

  const authorized =
    requiredCheckResult.passed &&
    !ownerRefusal &&
    !decisionUnreadable &&
    (decisionGoverns
      ? mergeApproval?.satisfied === true
      : !verdictRequired || pmVerdict.valid || approvalCarryForward?.valid === true);

  return {
    prNumber: input.prNumber,
    headSha,
    requiredChecks: receiptChecks,
    pmVerdict,
    ...(approvalCarryForward ? { approvalCarryForward } : {}),
    ...(mergeApproval ? { mergeApproval } : {}),
    tier: tierReceipt,
    authorized,
    ...(reasons.length > 0 ? { reason: reasons.join(' | ') } : {}),
  };
}

interface CliInput {
  prUrl?: string;
  owner?: string;
  repo?: string;
  pr?: string;
}

function cliInput(argv: string[]): CliInput {
  const { flags } = parseArgs(argv);
  return {
    prUrl: getFlag(flags, 'pr-url'),
    owner: getFlag(flags, 'owner'),
    repo: getFlag(flags, 'repo'),
    pr: getFlag(flags, 'pr'),
  };
}

async function runCli(): Promise<void> {
  const parsed = cliInput(process.argv.slice(2));
  const token = process.env.GITHUB_TOKEN?.trim() || readConfiguredEnvValue('GITHUB_TOKEN');

  if (!token) {
    emitJson({
      authorized: false,
      reason: 'GITHUB_TOKEN is required',
      prNumber: null,
      headSha: null,
      requiredChecks: [],
      pmVerdict: { commentUrl: null, parsedHeadSha: null, valid: false },
      tier: {
        resolved: null,
        source: 'unresolved',
        labelTier: null,
        labelDisagreement: false,
        mergeGateGreenOnHead: false,
        pmVerdictRequired: true,
      },
    });
    process.exitCode = 1;
    return;
  }

  let owner: string;
  let repo: string;
  let prNumber: number;

  if (parsed.prUrl) {
    const ref = parsePullRequestUrl(parsed.prUrl);
    owner = ref.owner;
    repo = ref.repo;
    prNumber = ref.number;
  } else if (parsed.owner && parsed.repo && parsed.pr) {
    owner = parsed.owner;
    repo = parsed.repo;
    prNumber = Number.parseInt(parsed.pr, 10);
  } else {
    emitJson({
      authorized: false,
      reason:
        'Usage: pre-merge-authorization.ts --pr-url <github-pr-url> OR --owner <owner> --repo <repo> --pr <number>',
    });
    process.exitCode = 1;
    return;
  }

  if (!Number.isFinite(prNumber)) {
    emitJson({ authorized: false, reason: `Invalid --pr value: ${parsed.pr ?? ''}` });
    process.exitCode = 1;
    return;
  }

  const receipt = await evaluatePreMergeAuthorization({ owner, repo, prNumber, token });
  emitJson(receipt);
  process.exitCode = receipt.authorized ? 0 : 1;
}

const argv1 = process.argv[1] ?? '';
if (argv1 && import.meta.url === pathToFileURL(path.resolve(argv1)).href) {
  void runCli().catch((error) => {
    emitJson({
      authorized: false,
      reason: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
    process.exitCode = 1;
  });
}
