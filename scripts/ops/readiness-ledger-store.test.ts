/**
 * WORK-2026120602 — the ledger store, exercised against real git repositories:
 * a bare "origin", a clone standing in for the workflow's checkout of main, and an
 * open pull-request branch. The central assertion is the PM's: after a refresh,
 * main does not move, so an open PR's head and its merge base with main are
 * byte-for-byte unchanged.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CANONICAL_LEDGER_PATH,
  LEDGER_BRANCH,
  LEDGER_COMMIT_MESSAGE,
  LedgerIntegrityError,
  LedgerReadError,
  chooseNewestLedger,
  main as cli,
  publishLedger,
  readPublishedLedger,
  resolveLedgerSource,
  resolveLedgerTarget,
} from './readiness-ledger-store.js';
import { CANONICAL_LEDGER_PATH as GENERATOR_LEDGER_PATH } from './readiness-refresh.js';

const IDENTITY = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).trim();
}

function ledger(generatedAt: string, verdict = 'RED'): string {
  return `${JSON.stringify({ generated_at: generatedAt, verdict }, null, 2)}\n`;
}

function writeLedger(repo: string, content: string): void {
  const file = path.join(repo, CANONICAL_LEDGER_PATH);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

/** origin (bare) with main = [code commit + ledger], an open PR branch, and a checkout of main. */
function fixture(): { root: string; origin: string; checkout: string; prHead: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'readiness-ledger-store-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  git(root, 'init', '--quiet', '--initial-branch=main', seed);
  fs.writeFileSync(path.join(seed, 'app.ts'), 'export const v = 1;\n');
  writeLedger(seed, ledger('2026-12-06T00:00:00Z'));
  git(seed, 'add', '.');
  git(seed, 'commit', '--quiet', '-m', 'feat: code on main');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '--quiet', 'origin', 'main');
  git(seed, 'checkout', '--quiet', '-b', 'feature/open-pr');
  fs.writeFileSync(path.join(seed, 'app.ts'), 'export const v = 2;\n');
  git(seed, 'commit', '--quiet', '-am', 'feat: open PR change');
  git(seed, 'push', '--quiet', 'origin', 'feature/open-pr');
  const prHead = git(seed, 'rev-parse', 'HEAD');
  const checkout = path.join(root, 'checkout');
  git(root, 'clone', '--quiet', '--branch', 'main', origin, checkout);
  return { root, origin, checkout, prHead };
}

function remoteSha(origin: string, ref: string): string | null {
  try {
    return git(origin, 'rev-parse', '--verify', `refs/heads/${ref}`);
  } catch {
    return null;
  }
}

test('the store and the generator agree on the canonical ledger path', () => {
  assert.equal(CANONICAL_LEDGER_PATH, GENERATOR_LEDGER_PATH);
});

test('the publish target defaults off main and refuses unknown values', () => {
  assert.equal(resolveLedgerTarget(undefined), 'branch');
  assert.equal(resolveLedgerTarget(''), 'branch');
  assert.equal(resolveLedgerTarget('branch'), 'branch');
  assert.equal(resolveLedgerTarget(' MAIN '), 'main');
  assert.throws(() => resolveLedgerTarget('mian'), /not a known ledger target/);
});

test('a branch-mode refresh leaves main, an open PR head and its merge base unchanged', () => {
  const { origin, checkout, prHead } = fixture();
  const mainBefore = remoteSha(origin, 'main');
  const mergeBaseBefore = git(origin, 'merge-base', prHead, 'refs/heads/main');
  const checkoutHeadBefore = git(checkout, 'rev-parse', 'HEAD');

  writeLedger(checkout, ledger('2026-12-06T06:00:00Z'));
  const first = publishLedger({ repoRoot: checkout, target: 'branch' });
  writeLedger(checkout, ledger('2026-12-06T12:00:00Z'));
  const second = publishLedger({ repoRoot: checkout, target: 'branch' });

  // main did not move — so the PR is not "behind" and its merge base is identical.
  assert.equal(remoteSha(origin, 'main'), mainBefore);
  assert.equal(remoteSha(origin, 'feature/open-pr'), prHead);
  assert.equal(git(origin, 'merge-base', prHead, 'refs/heads/main'), mergeBaseBefore);
  assert.equal(git(origin, 'rev-list', '--count', `${prHead}..refs/heads/main`), '0');
  // The workflow's checkout of main was not committed to.
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), checkoutHeadBefore);

  // The ledger branch holds a linear, ledger-only history.
  assert.equal(first.changed, true);
  assert.equal(second.changed, true);
  assert.equal(remoteSha(origin, LEDGER_BRANCH), second.commit);
  assert.equal(git(origin, 'rev-parse', `${second.commit}^`), first.commit);
  assert.equal(git(origin, 'ls-tree', '-r', '--name-only', second.commit as string), CANONICAL_LEDGER_PATH);
  assert.equal(git(origin, 'log', '-1', '--format=%s', second.commit as string), LEDGER_COMMIT_MESSAGE);

  // Read-back comes from the remote branch.
  const published = readPublishedLedger({ repoRoot: checkout, target: 'branch' });
  assert.equal(published.commit, second.commit);
  assert.match(published.content, /2026-12-06T12:00:00Z/);
});

test('an unchanged ledger is reported, not pushed (the persistence assertion owns the failure)', () => {
  const { origin, checkout } = fixture();
  writeLedger(checkout, ledger('2026-12-06T06:00:00Z'));
  const first = publishLedger({ repoRoot: checkout, target: 'branch' });
  const again = publishLedger({ repoRoot: checkout, target: 'branch' });
  assert.equal(again.changed, false);
  assert.equal(again.commit, first.commit);
  assert.equal(remoteSha(origin, LEDGER_BRANCH), first.commit);
});

test('a concurrent advance of the ledger branch is re-parented on, never force-overwritten', () => {
  const { root, origin, checkout } = fixture();
  writeLedger(checkout, ledger('2026-12-06T06:00:00Z'));
  publishLedger({ repoRoot: checkout, target: 'branch' });

  const other = path.join(root, 'other');
  git(root, 'clone', '--quiet', '--branch', 'main', origin, other);
  writeLedger(other, ledger('2026-12-06T07:00:00Z'));
  const theirs = publishLedger({ repoRoot: other, target: 'branch' });

  writeLedger(checkout, ledger('2026-12-06T08:00:00Z'));
  const ours = publishLedger({ repoRoot: checkout, target: 'branch' });
  assert.equal(git(origin, 'rev-parse', `${ours.commit}^`), theirs.commit);
});

test('rollback: main-mode publish restores the previous commit-to-main behaviour', () => {
  const { origin, checkout, prHead } = fixture();
  const mainBefore = remoteSha(origin, 'main');
  writeLedger(checkout, ledger('2026-12-06T06:00:00Z'));
  const result = publishLedger({ repoRoot: checkout, target: 'main' });
  assert.equal(result.changed, true);
  assert.equal(remoteSha(origin, 'main'), result.commit);
  assert.equal(git(origin, 'rev-parse', `${result.commit}^`), mainBefore);
  assert.equal(git(origin, 'log', '-1', '--format=%s', 'refs/heads/main'), LEDGER_COMMIT_MESSAGE);
  // This is exactly the cost the default mode removes: the PR is now behind main.
  assert.equal(git(origin, 'rev-list', '--count', `${prHead}..refs/heads/main`), '1');
  assert.equal(remoteSha(origin, LEDGER_BRANCH), null);
});

test('consumers read the newest copy across the transition and across a rollback', () => {
  const { root, origin, checkout } = fixture();

  // Before the first branch publish: main's committed copy.
  let source = resolveLedgerSource({ repoRoot: checkout });
  assert.equal(source?.source, 'main');
  assert.equal(source?.generated_at, '2026-12-06T00:00:00Z');

  // After a branch publish: the branch copy.
  writeLedger(checkout, ledger('2026-12-06T06:00:00Z'));
  publishLedger({ repoRoot: checkout, target: 'branch' });
  source = resolveLedgerSource({ repoRoot: checkout });
  assert.equal(source?.source, 'ledger-branch');
  assert.equal(source?.generated_at, '2026-12-06T06:00:00Z');

  // After a rollback to main: main's newer copy wins over the abandoned branch.
  const rollback = path.join(root, 'rollback');
  git(root, 'clone', '--quiet', '--branch', 'main', origin, rollback);
  writeLedger(rollback, ledger('2026-12-06T12:00:00Z'));
  publishLedger({ repoRoot: rollback, target: 'main' });
  source = resolveLedgerSource({ repoRoot: checkout });
  assert.equal(source?.source, 'main');
  assert.equal(source?.generated_at, '2026-12-06T12:00:00Z');
});

test('with no remote at all a consumer falls back to the working-tree file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readiness-ledger-offline-'));
  try {
    git(dir, 'init', '--quiet', '--initial-branch=main');
    writeLedger(dir, ledger('2026-12-01T00:00:00Z'));
    const source = resolveLedgerSource({ repoRoot: dir });
    assert.equal(source?.source, 'working-tree');
    assert.equal(source?.generated_at, '2026-12-01T00:00:00Z');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('chooseNewestLedger prefers the newest parseable timestamp, then candidate order', () => {
  const branch = { source: 'ledger-branch' as const, commit: 'b', generated_at: '2026-12-06T06:00:00Z', content: '' };
  const onMain = { source: 'main' as const, commit: 'm', generated_at: '2026-12-06T00:00:00Z', content: '' };
  assert.equal(chooseNewestLedger([branch, onMain])?.source, 'ledger-branch');
  assert.equal(chooseNewestLedger([{ ...branch, generated_at: null }, onMain])?.source, 'main');
  assert.equal(chooseNewestLedger([branch, { ...onMain, generated_at: branch.generated_at }])?.source, 'ledger-branch');
  assert.equal(chooseNewestLedger([]), null);
});

test('CLI dry run: publish then show, with main untouched', () => {
  const { origin, checkout } = fixture();
  const mainBefore = remoteSha(origin, 'main');
  writeLedger(checkout, ledger('2026-12-06T18:00:00Z'));
  const published = path.join(checkout, 'published.json');
  const previous = path.join(checkout, 'previous.json');
  assert.equal(
    cli(['--', 'publish', '--target', 'branch', '--file', CANONICAL_LEDGER_PATH, '--published-out', published], checkout),
    0,
  );
  assert.match(fs.readFileSync(published, 'utf8'), /2026-12-06T18:00:00Z/);
  assert.equal(cli(['--', 'show', '--out', previous], checkout), 0);
  assert.equal(fs.readFileSync(previous, 'utf8'), fs.readFileSync(published, 'utf8'));
  assert.equal(remoteSha(origin, 'main'), mainBefore);
  assert.equal(cli(['bogus'], checkout), 2);
});

// ── Baseline integrity (PM disposition on #1881 at 8bdd2c6) ─────────────────

function pushBranchWithoutLedger(root: string, origin: string): void {
  const broken = path.join(root, 'broken');
  git(root, 'init', '--quiet', '--initial-branch=tmp', broken);
  fs.writeFileSync(path.join(broken, 'README.md'), 'not a ledger\n');
  git(broken, 'add', '.');
  git(broken, 'commit', '--quiet', '-m', 'unrelated');
  git(broken, 'push', '--quiet', origin, `HEAD:refs/heads/${LEDGER_BRANCH}`);
}

test('integrity: ledger branch present but its file missing fails closed, never falls back to main', () => {
  const { root, origin, checkout } = fixture();
  pushBranchWithoutLedger(root, origin);
  assert.throws(() => resolveLedgerSource({ repoRoot: checkout }), LedgerIntegrityError);
  assert.throws(() => resolveLedgerSource({ repoRoot: checkout, target: 'branch' }), /exists but has no/);
  // The CLI reports it with its own exit code, distinct from "no ledger" (1).
  assert.equal(cli(['show', '--out', path.join(root, 'out.json')], checkout), 2);
  assert.equal(fs.existsSync(path.join(root, 'out.json')), false);
  // An explicit rollback to main does not consult the abandoned branch at all.
  assert.equal(resolveLedgerSource({ repoRoot: checkout, target: 'main' })?.source, 'main');
  assert.equal(cli(['show', '--target', 'main', '--out', path.join(root, 'out.json')], checkout), 0);
});

test('integrity: under the default target a stale ledger-branch baseline never shadows a newer main copy', () => {
  const { root, origin, checkout } = fixture();
  writeLedger(checkout, ledger('2026-12-06T06:00:00Z'));
  publishLedger({ repoRoot: checkout, target: 'branch' });
  const other = path.join(root, 'other');
  git(root, 'clone', '--quiet', '--branch', 'main', origin, other);
  writeLedger(other, ledger('2026-12-06T09:00:00Z'));
  publishLedger({ repoRoot: other, target: 'main' });
  const source = resolveLedgerSource({ repoRoot: checkout, target: 'branch' });
  assert.equal(source?.source, 'main');
  assert.equal(source?.generated_at, '2026-12-06T09:00:00Z');
});

test('integrity: after an explicit rollback, main is the baseline even when the abandoned branch copy is newer', () => {
  const { root, origin, checkout } = fixture();
  // Rollback first publishes to main, then a late branch write lands with a newer timestamp.
  const rollback = path.join(root, 'rollback');
  git(root, 'clone', '--quiet', '--branch', 'main', origin, rollback);
  writeLedger(rollback, ledger('2026-12-06T12:00:00Z', 'GREEN'));
  publishLedger({ repoRoot: rollback, target: 'main' });
  writeLedger(checkout, ledger('2026-12-06T18:00:00Z', 'RED'));
  publishLedger({ repoRoot: checkout, target: 'branch' });

  const source = resolveLedgerSource({ repoRoot: checkout, target: 'main' });
  assert.equal(source?.source, 'main');
  assert.equal(source?.generated_at, '2026-12-06T12:00:00Z');
  assert.match(source?.content ?? '', /GREEN/);
  // And the newer main copy after rollback is what the CLI writes for the gate.
  const out = path.join(root, 'base.json');
  assert.equal(cli(['show', '--target', 'main', '--out', out], checkout), 0);
  assert.match(fs.readFileSync(out, 'utf8'), /2026-12-06T12:00:00Z/);
});

test('integrity: a failed ledger-branch read never degrades to main (Codex review on #1881)', () => {
  const { checkout } = fixture();
  const probe = (ref: string) => {
    if (ref === LEDGER_BRANCH) throw new LedgerReadError('simulated transient fetch failure');
    return { state: 'present' as const, commit: git(checkout, 'rev-parse', 'origin/main') };
  };
  assert.throws(() => resolveLedgerSource({ repoRoot: checkout, probe }), LedgerReadError);
});

test('integrity: an unreachable configured remote throws instead of using the working tree', () => {
  const { root, checkout } = fixture();
  git(checkout, 'remote', 'set-url', 'origin', path.join(root, 'does-not-exist.git'));
  assert.throws(() => resolveLedgerSource({ repoRoot: checkout }), LedgerReadError);
  assert.equal(cli(['show', '--out', path.join(root, 'x.json')], checkout), 2);
});
