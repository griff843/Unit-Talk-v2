#!/usr/bin/env tsx
/**
 * WORK-2026120602 — where the readiness ledger is published, and where its
 * consumers read it from.
 *
 * Until this change `readiness-refresh.yml` committed
 * `ops(readiness): refresh ledger [skip ci]` straight to `main` every 6h. That
 * one commit had three costs, none of them about readiness:
 *   1. main's tip was, most of the time, a `[skip ci]` commit, so "CI verify green
 *      on main HEAD" and "Production SHA matches main HEAD" could never pass;
 *   2. every open pull request went "behind" main four times a day, with no code
 *      change behind it;
 *   3. the merge base every approval / carry-forward control anchors to kept
 *      moving under them.
 *
 * The fix is to publish the ledger somewhere that is not `main`:
 *
 *   target `branch` (default) — a dedicated, ledger-only branch
 *     `ops/readiness-ledger`. Each refresh is one commit whose tree holds exactly
 *     the ledger at its canonical path, parented on the previous refresh. It is
 *     built with git plumbing from the generated file, so the workflow's checkout
 *     of `main` is never committed to and `main` never moves.
 *   target `main` (rollback) — the previous behaviour, byte for byte: commit the
 *     ledger on the checked-out main and push, rebasing on a rejected push.
 *
 * Rollback is one repository variable: `READINESS_LEDGER_TARGET=main`. Reverting
 * the PR that introduced this file is the other, equivalent rollback.
 *
 * Consumers read through `resolveLedgerSource`: the ledger branch copy and the
 * copy committed on main are both read and the one with the newer `generated_at`
 * wins, so the reader is correct before the first branch publish (main copy),
 * after it (branch copy), and after a rollback to `main` (main copy again).
 *
 * Usage:
 *   pnpm exec tsx scripts/ops/readiness-ledger-store.ts show [--out <file>] [--remote origin] [--target branch|main]   (exit 1: no ledger; exit 2: integrity failure)
 *   pnpm exec tsx scripts/ops/readiness-ledger-store.ts publish --target <branch|main> [--file <ledger>] [--published-out <file>]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CANONICAL_LEDGER_PATH = 'docs/06_status/readiness/readiness-score.json';
export const LEDGER_BRANCH = 'ops/readiness-ledger';
export const LEDGER_COMMIT_MESSAGE = 'ops(readiness): refresh ledger [skip ci]';
export const LEDGER_TARGET_VARIABLE = 'READINESS_LEDGER_TARGET';
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = 'github-actions[bot]@users.noreply.github.com';

export type LedgerTarget = 'branch' | 'main';

/**
 * Unset or empty means the new default. Anything other than the two names is
 * refused rather than guessed: a typo in the rollback variable must fail the run,
 * not silently publish somewhere nobody reads.
 */
export function resolveLedgerTarget(value: string | undefined | null): LedgerTarget {
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === '' || normalized === 'branch') return 'branch';
  if (normalized === 'main') return 'main';
  throw new Error(
    `${LEDGER_TARGET_VARIABLE}="${value}" is not a known ledger target; use "branch" (default) or "main" (rollback)`,
  );
}

export function publishedRef(target: LedgerTarget): string {
  return target === 'branch' ? LEDGER_BRANCH : 'main';
}

// ── git plumbing ─────────────────────────────────────────────────────────────

function git(repoRoot: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: BOT_NAME,
      GIT_AUTHOR_EMAIL: BOT_EMAIL,
      GIT_COMMITTER_NAME: BOT_NAME,
      GIT_COMMITTER_EMAIL: BOT_EMAIL,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function tryGit(repoRoot: string, args: string[]): string | null {
  try {
    return git(repoRoot, args);
  } catch {
    return null;
  }
}

/**
 * A remote read that failed for a reason other than the ref being absent
 * (network, auth, a broken remote). Never treated as "no ledger here".
 */
export class LedgerReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerReadError';
  }
}

/** Result of probing one remote ref: absent, or present at a fetched commit. */
export type RemoteRefProbe = { state: 'absent' } | { state: 'present'; commit: string };

/**
 * Probes `ref` on `remote` and fetches it into a private tracking ref.
 * Returns `absent` only when the remote answered and has no such branch
 * (`git ls-remote --exit-code` status 2). Any other failure, including a fetch
 * that fails after the ref was listed, throws LedgerReadError.
 */
export function probeRemoteRef(repoRoot: string, remote: string, ref: string): RemoteRefProbe {
  const listed = spawnSync('git', ['ls-remote', '--exit-code', '--heads', remote, `refs/heads/${ref}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (listed.status === 2) return { state: 'absent' };
  if (listed.status !== 0) {
    throw new LedgerReadError(`could not list ${remote}/${ref}: ${(listed.stderr || listed.error?.message || `exit ${listed.status}`).trim()}`);
  }
  const tracking = `refs/readiness-ledger-store/${remote}/${ref}`;
  try {
    git(repoRoot, ['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${ref}:${tracking}`]);
    return { state: 'present', commit: git(repoRoot, ['rev-parse', '--verify', `${tracking}^{commit}`]) };
  } catch (error) {
    throw new LedgerReadError(`listed ${remote}/${ref} but could not fetch it: ${(error as Error).message.trim()}`);
  }
}

/** Fetches `ref` from `remote`; null only when the remote has no such branch. Throws on read failures. */
function fetchRemoteRef(repoRoot: string, remote: string, ref: string): string | null {
  const probe = probeRemoteRef(repoRoot, remote, ref);
  return probe.state === 'present' ? probe.commit : null;
}

function remoteConfigured(repoRoot: string, remote: string): boolean {
  return tryGit(repoRoot, ['remote', 'get-url', remote]) !== null;
}

function readBlobAt(repoRoot: string, commit: string, ledgerPath: string): string | null {
  try {
    return execFileSync('git', ['show', `${commit}:${ledgerPath}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

// ── consumers: read with fallback ────────────────────────────────────────────

export interface LedgerSource {
  source: 'ledger-branch' | 'main' | 'working-tree';
  commit: string | null;
  generated_at: string | null;
  content: string;
}

function generatedAt(content: string): string | null {
  try {
    const parsed = JSON.parse(content) as { generated_at?: unknown };
    return typeof parsed.generated_at === 'string' && !Number.isNaN(Date.parse(parsed.generated_at))
      ? parsed.generated_at
      : null;
  } catch {
    return null;
  }
}

/**
 * Pure choice between the candidate copies: the newest parseable `generated_at`
 * wins; on a tie or when no timestamp parses, the earlier candidate (ledger
 * branch first) wins. Returns null only when there is no candidate at all.
 */
export function chooseNewestLedger(candidates: LedgerSource[]): LedgerSource | null {
  let best: LedgerSource | null = null;
  for (const candidate of candidates) {
    if (!best) {
      best = candidate;
      continue;
    }
    const bestTime = best.generated_at ? Date.parse(best.generated_at) : Number.NEGATIVE_INFINITY;
    const candidateTime = candidate.generated_at ? Date.parse(candidate.generated_at) : Number.NEGATIVE_INFINITY;
    if (candidateTime > bestTime) best = candidate;
  }
  return best;
}

/**
 * Thrown when a published ledger ref exists but does not hold the ledger file.
 * That is a baseline-integrity failure, never a reason to fall back silently.
 */
export class LedgerIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerIntegrityError';
  }
}

/**
 * The ledger a consumer should read.
 *
 * - `target` 'branch' (default): candidates are the ledger branch, then `main`.
 *   If the ledger branch was fetched but has no ledger file, this throws: a
 *   present-but-empty publication target fails closed. The newest parseable
 *   `generated_at` wins, so a stale branch copy never shadows a newer `main`
 *   copy during the transition.
 * - `target` 'main' (explicit rollback): `main` is the current published
 *   baseline and the abandoned ledger branch is ignored, however new its copy.
 *   If `main` was fetched but has no ledger file, this throws.
 * - A remote read failure (anything but "branch absent") throws LedgerReadError;
 *   it never degrades to another copy.
 * - The working-tree file is used only when `remote` is not configured at all
 *   (explicitly offline use).
 */
export function resolveLedgerSource(options: {
  repoRoot: string;
  remote?: string;
  ledgerPath?: string;
  target?: LedgerTarget;
  /** Test seam; defaults to probeRemoteRef against `remote`. */
  probe?: (ref: string) => RemoteRefProbe;
}): LedgerSource | null {
  const remote = options.remote ?? 'origin';
  const ledgerPath = options.ledgerPath ?? CANONICAL_LEDGER_PATH;
  const target = options.target ?? 'branch';
  const refs: ReadonlyArray<readonly ['ledger-branch' | 'main', string]> =
    target === 'main'
      ? [['main', 'main']]
      : [
          ['ledger-branch', LEDGER_BRANCH],
          ['main', 'main'],
        ];
  const candidates: LedgerSource[] = [];
  const probe = options.probe ?? ((ref: string) => probeRemoteRef(options.repoRoot, remote, ref));
  const offline = options.probe === undefined && !remoteConfigured(options.repoRoot, remote);

  for (const [source, ref] of offline ? [] : refs) {
    const probed = probe(ref); // throws LedgerReadError on any failure other than "absent"
    if (probed.state === 'absent') continue;
    const commit = probed.commit;
    const content = readBlobAt(options.repoRoot, commit, ledgerPath);
    if (content === null) {
      const publishesHere = (target === 'branch' && source === 'ledger-branch') || (target === 'main' && source === 'main');
      if (publishesHere) {
        throw new LedgerIntegrityError(
          `${remote}/${ref} at ${commit} exists but has no ${ledgerPath}; refusing to fall back to another copy`,
        );
      }
      continue;
    }
    candidates.push({ source, commit, generated_at: generatedAt(content), content });
  }

  if (offline) {
    // Explicitly offline: no remote is configured at all.
    const file = path.join(options.repoRoot, ledgerPath);
    if (fs.existsSync(file)) {
      const content = fs.readFileSync(file, 'utf8');
      candidates.push({ source: 'working-tree', commit: null, generated_at: generatedAt(content), content });
    }
  }
  return chooseNewestLedger(candidates);
}

// ── producer: publish ────────────────────────────────────────────────────────

export interface PublishResult {
  target: LedgerTarget;
  ref: string;
  /** The commit now at the tip of `ref` on the remote; null when nothing was pushed. */
  commit: string | null;
  changed: boolean;
  attempts: number;
}

/**
 * Builds a ledger-only commit (tree = exactly the ledger at its canonical path)
 * parented on `parent`, without touching the index, the working tree or HEAD.
 */
function buildLedgerCommit(repoRoot: string, ledgerFile: string, ledgerPath: string, parent: string | null): string {
  const indexFile = path.join(
    git(repoRoot, ['rev-parse', '--absolute-git-dir']),
    `readiness-ledger-index-${process.pid}-${Date.now()}`,
  );
  try {
    const blob = git(repoRoot, ['hash-object', '-w', '--', ledgerFile]);
    git(repoRoot, ['update-index', '--add', '--cacheinfo', `100644,${blob},${ledgerPath}`], {
      GIT_INDEX_FILE: indexFile,
    });
    const tree = git(repoRoot, ['write-tree'], { GIT_INDEX_FILE: indexFile });
    const args = ['commit-tree', tree, '-m', LEDGER_COMMIT_MESSAGE];
    if (parent) args.splice(2, 0, '-p', parent);
    return git(repoRoot, args);
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

function publishToBranch(options: {
  repoRoot: string;
  remote: string;
  ledgerFile: string;
  ledgerPath: string;
  maxAttempts: number;
}): PublishResult {
  const { repoRoot, remote, ledgerFile, ledgerPath, maxAttempts } = options;
  const fresh = fs.readFileSync(ledgerFile, 'utf8');
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const parent = fetchRemoteRef(repoRoot, remote, LEDGER_BRANCH);
    if (parent && readBlobAt(repoRoot, parent, ledgerPath) === fresh) {
      // Not swallowed: the persistence assertion fails on an unchanged ledger.
      return { target: 'branch', ref: LEDGER_BRANCH, commit: parent, changed: false, attempts: attempt };
    }
    const commit = buildLedgerCommit(repoRoot, ledgerFile, ledgerPath, parent);
    // Never --force: a rejected push means someone else advanced the branch, and
    // the next attempt re-parents on what they wrote instead of erasing it.
    if (tryGit(repoRoot, ['push', '--quiet', remote, `${commit}:refs/heads/${LEDGER_BRANCH}`]) !== null) {
      return { target: 'branch', ref: LEDGER_BRANCH, commit, changed: true, attempts: attempt };
    }
  }
  throw new Error(`git push to ${remote}/${LEDGER_BRANCH} failed ${maxAttempts} times; the measurement exists only in this workspace`);
}

/** The pre-WORK-2026120602 behaviour, kept as the rollback target. */
function publishToMain(options: {
  repoRoot: string;
  remote: string;
  ledgerFile: string;
  ledgerPath: string;
  maxAttempts: number;
}): PublishResult {
  const { repoRoot, remote, ledgerFile, ledgerPath, maxAttempts } = options;
  const workspaceCopy = path.join(repoRoot, ledgerPath);
  if (path.resolve(ledgerFile) !== path.resolve(workspaceCopy)) {
    fs.mkdirSync(path.dirname(workspaceCopy), { recursive: true });
    fs.copyFileSync(ledgerFile, workspaceCopy);
  }
  git(repoRoot, ['add', '--', ledgerPath]);
  if (tryGit(repoRoot, ['diff', '--cached', '--quiet']) !== null) {
    return { target: 'main', ref: 'main', commit: null, changed: false, attempts: 1 };
  }
  git(repoRoot, ['commit', '--quiet', '-m', LEDGER_COMMIT_MESSAGE]);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (tryGit(repoRoot, ['push', '--quiet', remote, 'HEAD:refs/heads/main']) !== null) {
      return { target: 'main', ref: 'main', commit: git(repoRoot, ['rev-parse', 'HEAD']), changed: true, attempts: attempt };
    }
    git(repoRoot, ['fetch', '--quiet', remote, 'main']);
    git(repoRoot, ['rebase', '--quiet', `${remote}/main`]);
  }
  throw new Error(`git push to ${remote}/main failed ${maxAttempts} times; the measurement exists only in this workspace`);
}

export function publishLedger(options: {
  repoRoot: string;
  target: LedgerTarget;
  remote?: string;
  ledgerFile?: string;
  ledgerPath?: string;
  maxAttempts?: number;
}): PublishResult {
  const ledgerPath = options.ledgerPath ?? CANONICAL_LEDGER_PATH;
  const resolved = {
    repoRoot: options.repoRoot,
    remote: options.remote ?? 'origin',
    ledgerFile: path.resolve(options.repoRoot, options.ledgerFile ?? ledgerPath),
    ledgerPath,
    maxAttempts: options.maxAttempts ?? 3,
  };
  if (!fs.existsSync(resolved.ledgerFile)) {
    throw new Error(`no generated ledger at ${resolved.ledgerFile}; nothing to publish`);
  }
  return options.target === 'branch' ? publishToBranch(resolved) : publishToMain(resolved);
}

/**
 * Reads the ledger back from the remote ref it was published to — never from the
 * workspace: "the generator wrote a file" and "the refresh was published" are
 * different claims, and only the second one matters.
 */
export function readPublishedLedger(options: {
  repoRoot: string;
  target: LedgerTarget;
  remote?: string;
  ledgerPath?: string;
}): { commit: string; content: string } {
  const remote = options.remote ?? 'origin';
  const ref = publishedRef(options.target);
  const commit = fetchRemoteRef(options.repoRoot, remote, ref);
  if (!commit) throw new Error(`${remote}/${ref} does not exist; the ledger was not published`);
  const content = readBlobAt(options.repoRoot, commit, options.ledgerPath ?? CANONICAL_LEDGER_PATH);
  if (content === null) throw new Error(`${remote}/${ref} holds no ${options.ledgerPath ?? CANONICAL_LEDGER_PATH}`);
  return { commit, content };
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export function main(argv = process.argv.slice(2), repoRoot = process.cwd()): number {
  const args = argv.filter((arg) => arg !== '--');
  const command = args[0];
  const remote = flag(args, '--remote') ?? 'origin';

  if (command === 'show') {
    const target = resolveLedgerTarget(flag(args, '--target') ?? process.env[LEDGER_TARGET_VARIABLE]);
    let source: LedgerSource | null;
    try {
      source = resolveLedgerSource({ repoRoot, remote, target });
    } catch (error) {
      if (error instanceof LedgerIntegrityError || error instanceof LedgerReadError) {
        console.error(`[readiness-ledger] INTEGRITY: ${error.message}`);
        return 2;
      }
      throw error;
    }
    if (!source) {
      console.error('[readiness-ledger] no ledger found on the ledger branch, on main, or in the working tree');
      return 1;
    }
    console.error(
      `[readiness-ledger] source=${source.source} commit=${source.commit ?? 'n/a'} generated_at=${source.generated_at ?? 'unparseable'}`,
    );
    const out = flag(args, '--out');
    if (out) fs.writeFileSync(path.resolve(repoRoot, out), source.content, 'utf8');
    else process.stdout.write(source.content);
    return 0;
  }

  if (command === 'publish') {
    const target = resolveLedgerTarget(flag(args, '--target') ?? process.env[LEDGER_TARGET_VARIABLE]);
    const result = publishLedger({ repoRoot, target, remote, ledgerFile: flag(args, '--file') });
    console.log(
      `[readiness-ledger] target=${result.target} ref=${remote}/${result.ref} changed=${result.changed} ` +
        `commit=${result.commit ?? 'none'} attempts=${result.attempts}`,
    );
    if (!result.changed) {
      console.log('::warning::Generator produced a byte-identical ledger; the persistence assertion will fail.');
    }
    const publishedOut = flag(args, '--published-out');
    if (publishedOut) {
      const published = readPublishedLedger({ repoRoot, target, remote });
      fs.writeFileSync(path.resolve(repoRoot, publishedOut), published.content, 'utf8');
      console.log(`[readiness-ledger] read back ${remote}/${result.ref}@${published.commit} into ${publishedOut}`);
    }
    return 0;
  }

  console.error('usage: readiness-ledger-store.ts <show|publish> [--target branch|main] [--file f] [--out f] [--published-out f]');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exit(main());
  } catch (error) {
    console.error(`[readiness-ledger] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
