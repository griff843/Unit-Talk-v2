import { execFileSync } from 'node:child_process';
import {
  markdownFencedLineIndexes,
  validateEvidenceBundleContract,
  validateProofMergeShaIdentity,
} from './proof-schema.js';

const SHA_RE = /^[0-9a-f]{40}$/iu;
const ISSUE_ID_RE = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/iu;

export interface CanonicalProofCheckInput {
  repoRoot: string;
  issueId: string;
  prNumber: number;
  headSha: string;
}

export interface CanonicalProofCheckResult {
  sourceSha: string | null;
  failures: string[];
}

export interface GitHubPullRequestMetadata {
  state: string;
  head: { ref: string; sha: string; repository: string | null };
  base: { ref: string; repository: string | null };
}

export type PullRequestMetadataLookup = (
  repoRoot: string,
  repository: string,
  prNumber: number,
) => GitHubPullRequestMetadata | null;

export type ProofSourceMode = 'exact-pr-head' | 'local' | 'refuse';

export function selectProofSourceMode(input: {
  prNumber: number | null;
  postMerge: boolean;
  exactPrHeadKnown: boolean;
}): ProofSourceMode {
  if (input.prNumber !== null && !input.postMerge) {
    return input.exactPrHeadKnown ? 'exact-pr-head' : 'refuse';
  }
  return 'local';
}

interface GitResult {
  ok: boolean;
  stdout: string;
}

function runGit(repoRoot: string, args: string[]): GitResult {
  try {
    return {
      ok: true,
      stdout: execFileSync('git', args, {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: 30_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function githubRepository(origin: string): string | null {
  const match = origin.match(
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/iu,
  );
  return match?.[1]?.toLowerCase() ?? null;
}

function parseRecord(content: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readPullRequestMetadata(
  repoRoot: string,
  repository: string,
  prNumber: number,
): GitHubPullRequestMetadata | null {
  try {
    const stdout = execFileSync('gh', ['api', 'repos/' + repository + '/pulls/' + prNumber], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pullRequest = parseRecord(stdout);
    const head = record(pullRequest?.['head']);
    const base = record(pullRequest?.['base']);
    const headRepository = record(head?.['repo']);
    const baseRepository = record(base?.['repo']);
    if (
      typeof pullRequest?.['state'] !== 'string' ||
      typeof head?.['ref'] !== 'string' ||
      typeof head?.['sha'] !== 'string' ||
      typeof base?.['ref'] !== 'string'
    ) return null;
    return {
      state: pullRequest['state'],
      head: {
        ref: head['ref'],
        sha: head['sha'],
        repository: typeof headRepository?.['full_name'] === 'string' ? headRepository['full_name'] : null,
      },
      base: {
        ref: base['ref'],
        repository: typeof baseRepository?.['full_name'] === 'string' ? baseRepository['full_name'] : null,
      },
    };
  } catch {
    return null;
  }
}

function normalizePullRequestUrl(value: string): string {
  return value.trim().replace(/\/+$/u, '').toLowerCase();
}

function readVerificationPullRequestUrl(markdown: string): string | null {
  const fenced = markdownFencedLineIndexes(markdown);
  const active = markdown.split(/\r?\n/u).map((line, index) => fenced.has(index) ? '' : line);
  const headings = active.flatMap((line, index) =>
    /^## Merge SHA Binding\s*$/u.test(line) ? [index] : [],
  );
  if (headings.length !== 1) return null;
  const start = headings[0]! + 1;
  const endOffset = active.slice(start).findIndex(line => /^##\s+/u.test(line));
  const section = active.slice(start, endOffset === -1 ? undefined : start + endOffset);
  const rows = section
    .map(line => line.match(/^PR:\s*(.*)$/u))
    .filter((match): match is RegExpMatchArray => match !== null);
  if (rows.length !== 1) return null;
  const value = (rows[0]?.[1] ?? '').trim();
  return value.length > 0 ? value : null;
}

/** Identifies the canonical evidence contract; callers must pass data read from the exact PR head. */
export function isCanonicalSchemaV2Evidence(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    (value as Record<string, unknown>)['schema_version'] === 2 &&
    Object.prototype.hasOwnProperty.call(value, 'sha_binding');
}

/** Validates canonical schema-v2 pre-merge evidence against one exact same-repository PR head. */
export function checkCanonicalPreMergeProof(
  input: CanonicalProofCheckInput,
  lookupPullRequest: PullRequestMetadataLookup = readPullRequestMetadata,
): CanonicalProofCheckResult {
  const refuse = (message: string): CanonicalProofCheckResult => ({ sourceSha: null, failures: [message] });
  const { repoRoot, issueId, prNumber, headSha } = input;
  if (!ISSUE_ID_RE.test(issueId) || !Number.isSafeInteger(prNumber) || prNumber < 1 || !SHA_RE.test(headSha)) {
    return refuse('Canonical pre-merge proof requires a valid issue ID, exact PR number, and full PR head SHA');
  }

  const shallow = runGit(repoRoot, ['rev-parse', '--is-shallow-repository']);
  if (!shallow.ok || shallow.stdout.trim() !== 'false') {
    return refuse('Complete Git history is required to verify canonical proof ancestry');
  }
  if (!runGit(repoRoot, ['cat-file', '-e', `${headSha}^{commit}`]).ok) {
    return refuse('Exact GitHub PR head is unavailable in complete local Git history');
  }

  const origin = runGit(repoRoot, ['config', '--get', 'remote.origin.url']);
  const repository = origin.ok ? githubRepository(origin.stdout.trim()) : null;
  if (!repository) return refuse('Canonical proof requires a recognized GitHub origin repository');

  const directory = `docs/06_status/proof/${issueId}`;
  const load = (file: string) => runGit(repoRoot, ['show', `${headSha}:${file}`]);
  const evidenceResult = load(`${directory}/evidence.json`);
  const verificationResult = load(`${directory}/verification.md`);
  const manifestResult = load(`docs/06_status/lanes/${issueId}.json`);
  if (!evidenceResult.ok || !verificationResult.ok || !manifestResult.ok) {
    return refuse('Canonical proof or lane manifest is missing from the exact PR head');
  }

  const bundle = parseRecord(evidenceResult.stdout);
  const lane = parseRecord(manifestResult.stdout);
  if (!bundle || !lane) return refuse('Canonical evidence or lane manifest is malformed');

  const expectedPrUrl = `https://github.com/${repository}/pull/${prNumber}`;
  const lanePrUrl = typeof lane['pr_url'] === 'string' ? lane['pr_url'].replace(/\/$/u, '').toLowerCase() : '';
  const branch = lane['branch'];
  if (
    bundle['issue_id'] !== issueId ||
    lane['issue_id'] !== issueId ||
    lanePrUrl !== expectedPrUrl.toLowerCase() ||
    lane['status'] !== 'in_review' ||
    lane['lane_type'] !== 'governance' ||
    lane['tier'] !== 'T1' ||
    (lane['schema_version'] !== 1 && lane['schema_version'] !== 2) ||
    typeof branch !== 'string' ||
    typeof lane['base_branch'] !== 'string' ||
    !runGit(repoRoot, ['check-ref-format', 'refs/heads/' + branch]).ok ||
    !runGit(repoRoot, ['check-ref-format', 'refs/heads/' + lane['base_branch']]).ok
  ) {
    return refuse('Canonical evidence and lane must identify this open governance T1 PR in this repository');
  }

  const pullRequest = lookupPullRequest(repoRoot, repository, prNumber);
  if (!pullRequest) {
    return refuse('Authoritative GitHub PR metadata is unavailable; canonical proof cannot be verified');
  }
  if (
    pullRequest.state !== 'open' ||
    pullRequest.head.repository?.toLowerCase() !== repository ||
    pullRequest.head.ref !== branch ||
    pullRequest.head.sha.toLowerCase() !== headSha.toLowerCase() ||
    pullRequest.base.repository?.toLowerCase() !== repository ||
    pullRequest.base.ref !== lane['base_branch']
  ) {
    return refuse('GitHub PR must be open, use the admitted same-repository head branch and exact SHA, and target the admitted base');
  }

  const remoteBranch = runGit(repoRoot, ['ls-remote', '--exit-code', 'origin', `refs/heads/${branch}`]);
  if (!remoteBranch.ok || remoteBranch.stdout.trim().split('\t')[0] !== headSha) {
    return refuse('Admitted lane branch does not match the exact same-repository GitHub PR head');
  }

  const verificationPrUrl = readVerificationPullRequestUrl(verificationResult.stdout);
  if (!verificationPrUrl || normalizePullRequestUrl(verificationPrUrl) !== normalizePullRequestUrl(expectedPrUrl)) {
    return refuse('Verification markdown PR binding does not match the canonical GitHub PR URL');
  }

  const contract = validateEvidenceBundleContract(bundle, {
    gate: 'pre-merge',
    laneType: 'governance',
    tier: 'T1',
    repoRoot,
  });
  const identity = validateProofMergeShaIdentity({
    evidence: bundle,
    verificationMarkdown: verificationResult.stdout,
    phase: 'pre-merge',
  });
  if (!contract.valid || contract.profile !== 'static' || identity.mode !== 'schema-v2' ||
      identity.failures.length || !identity.provenanceAnchorSha) {
    return refuse([
      'Canonical proof contract rejected the bundle',
      ...contract.failures.map(failure => failure.message),
      ...(contract.valid && contract.profile !== 'static' ? [`governance T1 proof profile must be static (got ${String(contract.profile)})`] : []),
      ...identity.failures.map(failure => failure.message),
    ].join(' | '));
  }

  const sourceSha = identity.provenanceAnchorSha;
  if (!SHA_RE.test(sourceSha) || !runGit(repoRoot, ['cat-file', '-e', `${sourceSha}^{commit}`]).ok) {
    return refuse('Verified source SHA is not available as a full Git commit');
  }
  if (sourceSha === headSha || !runGit(repoRoot, ['merge-base', '--is-ancestor', sourceSha, headSha]).ok) {
    return refuse('Verified source must be a strict ancestor of the exact PR head');
  }

  let changedPaths: string[];
  try {
    const output = execFileSync('git', [
      'log', '--format=', '--name-only', '-z', '--no-renames',
      '--diff-merges=first-parent', `${sourceSha}..${headSha}`,
    ], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    changedPaths = output.split('\0').filter(Boolean);
  } catch {
    return refuse('Proof-only commit history could not be verified');
  }

  if (changedPaths.length === 0) return refuse('No proof-only commit exists after the verified source SHA');
  if (changedPaths.some(file => !file.startsWith(`${directory}/`))) {
    return refuse('Commit history since the verified source contains changes outside this proof directory');
  }
  if (!changedPaths.includes(`${directory}/evidence.json`) ||
      !changedPaths.includes(`${directory}/verification.md`)) {
    return refuse('Evidence and verification files must both be committed after the verified source SHA');
  }

  return { sourceSha, failures: [] };
}

