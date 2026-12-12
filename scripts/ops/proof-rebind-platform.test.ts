/**
 * WORK-2026121121: atomicWrite's platform behaviour for the directory fsync.
 *
 * Kept apart from proof-rebind.test.ts on purpose: that suite's top-level test
 * count is pinned by the UTV2-1614 proof narrative (its P2 test), a historical
 * proof bundle this lane must not rewrite. The platform is injected, so every
 * test here runs on Linux, macOS and Windows alike.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite, rebindProofBundle, type AtomicWriteOps, type RebindDeps, type ShaSet } from './proof-rebind.js';
import { proofDirectoryFsyncMarker } from './lane-close.js';

const MERGE = '2822b709c74c43dc24a50dc6df35597e1a0463fe';
const HEAD = 'e0464b519206ca63f707002ea91d91136750d797';
const EXEC = '6718c0de3c125beaa241bb8eb6937a7fa8e5f0bb';
const SHAS: ShaSet = { merge_sha: MERGE, approved_head_sha: HEAD, execution_sha: EXEC };

/**
 * A verification.md carrying real captured evidence — TAP output, a live-DB
 * receipt and reviewer findings. This is precisely the content the destructive
 * generate path replaced with a template.
 */
const RICH_VERIFICATION = `# PROOF: UTV2-1592
MERGE_SHA: 0000000000000000000000000000000000000000

## Summary

Adds a mandatory pre-merge authorization gate.

## ASSERTIONS:

- [x] The merge command never runs without authorization.

## EVIDENCE:

Reviewer finding: the merge-train path bypassed the gate entirely.

## Verification

\`\`\`
$ pnpm test:db
1..7
# tests 7
# pass 7
# fail 0
\`\`\`

Live Supabase project zfzdnfwdarxucxtaojxm.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1311
`;

const EVIDENCE = JSON.stringify(
  {
    schema_version: 1,
    issue_id: 'UTV2-1592',
    sha_binding: {
      verified_source_sha: '1111111111111111111111111111111111111111',
      merge_sha: null,
      evidence_commit_sha: '1111111111111111111111111111111111111111',
      current_pr_head_sha: '1111111111111111111111111111111111111111',
    },
    static_proof: {
      test: { status: 'PASS', note: 'captured narrative that must survive' },
      test_run_logs: [{ path: 'scripts/ops/merge-wrapper.test.ts', merge_sha: null }],
    },
    runtime_proof: { command: 'pnpm test:db', status: 'PASS', tests: 7, pass: 7, fail: 0 },
  },
  null,
  2,
) + '\n';

// The rebind builds absolute paths with path.join, which yields backslashes on Windows.
// Key the in-memory filesystem by path.join too, so '/r/e.json' and
// path.join('/r', 'e.json') name one file on every platform (a no-op on POSIX).
function pathKeyed(files: Record<string, string>): Record<string, string> {
  const norm = (key: string | symbol) => (typeof key === 'string' ? path.join(key) : key);
  return new Proxy(Object.fromEntries(Object.entries(files).map(([k, v]) => [path.join(k), v])), {
    get: (target, key) => Reflect.get(target, norm(key)),
    set: (target, key, value) => Reflect.set(target, norm(key), value),
    has: (target, key) => Reflect.has(target, norm(key)),
    deleteProperty: (target, key) => Reflect.deleteProperty(target, norm(key)),
    getOwnPropertyDescriptor: (target, key) => Reflect.getOwnPropertyDescriptor(target, norm(key)),
  });
}

type DirFault = 'dir-open' | 'dir-fsync' | 'dir-close' | 'file-fsync' | 'none';

/**
 * The directory handle is SIMULATED, never a real directory fd: Windows cannot
 * fsync a real directory handle (EPERM), so a real one made these tests fail on
 * Windows before the injected fault fired (WORK-2026121121). `error` is what the
 * fault throws -- an uncoded Error by default, or a coded errno-style error.
 */
function faultyOps(
  fault: { on: DirFault; error?: () => Error },
): { ops: AtomicWriteOps; calls: string[] } {
  const calls: string[] = [];
  const dirHandles = new Set<number>();
  let nextDirHandle = -100;
  const fail = (what: string): never => {
    throw fault.error ? fault.error() : new Error(`simulated directory ${what} failure`);
  };
  return {
    calls,
    ops: {
      openSync: (target, flags) => {
        // The temp file does not exist yet when it is opened with 'w'.
        const isDir = fs.existsSync(target) && fs.statSync(target).isDirectory();
        if (isDir) {
          calls.push('dir-open');
          if (fault.on === 'dir-open') fail('open');
          const handle = nextDirHandle--;
          dirHandles.add(handle);
          return handle;
        }
        return fs.openSync(target, flags);
      },
      writeFileSync: (fd, data, encoding) => { calls.push('write'); fs.writeFileSync(fd, data, encoding); },
      fsyncSync: (fd) => {
        const isDir = dirHandles.has(fd);
        calls.push(isDir ? 'dir-fsync' : 'file-fsync');
        if (isDir) {
          if (fault.on === 'dir-fsync') fail('fsync');
          return;
        }
        if (fault.on === 'file-fsync') {
          throw fault.error ? fault.error() : new Error('simulated file fsync failure');
        }
        fs.fsyncSync(fd);
      },
      closeSync: (fd) => {
        if (dirHandles.has(fd)) {
          calls.push('dir-close');
          if (fault.on === 'dir-close') fail('close');
          return;
        }
        calls.push('file-close');
        fs.closeSync(fd);
      },
      renameSync: (from, to) => { calls.push('rename'); fs.renameSync(from, to); },
      unlinkSync: (target) => { calls.push('unlink'); fs.unlinkSync(target); },
    },
  };
}

/** An errno-style error, as node's fs throws it. */
function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated, ${code.toLowerCase()}`), { code });
}

/** Runs atomicWrite in a fresh temp dir; returns the outcome or the thrown error. */
function runAtomicWrite(
  fault: { on: DirFault; error?: () => Error },
  platform: NodeJS.Platform,
): { outcome?: string; error?: Error; content: string; leftovers: string[]; calls: string[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-rebind-platform-'));
  const target = path.join(dir, 'evidence.json');
  fs.writeFileSync(target, EVIDENCE);
  const { ops, calls } = faultyOps(fault);
  try {
    const outcome = atomicWrite(target, 'rebound', ops, platform);
    return { outcome, content: fs.readFileSync(target, 'utf8'), leftovers: fs.readdirSync(dir).filter((n) => n.includes('.rebind-')), calls };
  } catch (error) {
    return { error: error as Error, content: fs.readFileSync(target, 'utf8'), leftovers: fs.readdirSync(dir).filter((n) => n.includes('.rebind-')), calls };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('WORK-2026121121: a successful directory fsync reports durable on every platform', () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const r = runAtomicWrite({ on: 'none' }, platform);
    assert.strictEqual(r.error, undefined, `${platform}: no error`);
    assert.strictEqual(r.outcome, 'durable', `${platform}: a fsynced directory is durable`);
    assert.strictEqual(r.content, 'rebound');
    assert.deepStrictEqual(r.leftovers, []);
  }
});

test('WORK-2026121121: on win32, EPERM/EISDIR from the directory FSYNC is recorded as unsupported, not thrown', () => {
  for (const on of ['dir-fsync'] as const) {
    for (const code of ['EPERM', 'EISDIR']) {
      const r = runAtomicWrite({ on, error: () => errnoError(code) }, 'win32');
      assert.strictEqual(r.error, undefined, `${on}/${code}: must not throw on win32`);
      assert.strictEqual(r.outcome, 'unsupported_on_platform', `${on}/${code}: recorded, never claimed durable`);
      // The bytes still landed through the fsynced temp file and the atomic rename.
      assert.strictEqual(r.content, 'rebound', `${on}/${code}: the rebound bytes are in place`);
      assert.deepStrictEqual(r.leftovers, [], `${on}/${code}: no temp file survives`);
      assert.ok(r.calls.indexOf('file-fsync') < r.calls.indexOf('rename'), `${on}/${code}: file fsync still precedes the rename`);
    }
  }
  // A directory handle that was opened is still closed after an unsupported fsync.
  const r = runAtomicWrite({ on: 'dir-fsync', error: () => errnoError('EPERM') }, 'win32');
  assert.ok(r.calls.includes('dir-close'), 'the directory handle is closed');
});

test('WORK-2026121121: off win32 the same directory errors still PROPAGATE (behaviour unchanged)', () => {
  for (const platform of ['linux', 'darwin'] as const) {
    for (const on of ['dir-open', 'dir-fsync'] as const) {
      for (const code of ['EPERM', 'EISDIR']) {
        const r = runAtomicWrite({ on, error: () => errnoError(code) }, platform);
        assert.ok(r.error, `${platform} ${on}/${code}: must throw`);
        assert.strictEqual((r.error as NodeJS.ErrnoException).code, code);
        assert.deepStrictEqual(r.leftovers, [], `${platform} ${on}/${code}: no temp file survives`);
      }
    }
  }
});

test('WORK-2026121121: on win32 every OTHER failure still propagates', () => {
  const cases: Array<{ name: string; fault: { on: DirFault; error?: () => Error }; content: string }> = [
    // The file's own fsync stays mandatory, even with an "unsupported" code: nothing is renamed.
    { name: 'file fsync EPERM', fault: { on: 'file-fsync', error: () => errnoError('EPERM') }, content: EVIDENCE },
    // Only EPERM/EISDIR mean "unsupported"; real directory I/O errors propagate.
    { name: 'directory fsync EIO', fault: { on: 'dir-fsync', error: () => errnoError('EIO') }, content: 'rebound' },
    // The directory OPEN is never excused: it succeeds on Windows, so any open
    // failure -- EPERM and EISDIR included -- may be a real access denial.
    { name: 'directory open EPERM', fault: { on: 'dir-open', error: () => errnoError('EPERM') }, content: 'rebound' },
    { name: 'directory open EISDIR', fault: { on: 'dir-open', error: () => errnoError('EISDIR') }, content: 'rebound' },
    { name: 'directory open EACCES', fault: { on: 'dir-open', error: () => errnoError('EACCES') }, content: 'rebound' },
    // Uncoded (injected) faults are never mistaken for an unsupported platform.
    { name: 'uncoded directory fsync fault', fault: { on: 'dir-fsync' }, content: 'rebound' },
    { name: 'uncoded directory open fault', fault: { on: 'dir-open' }, content: 'rebound' },
    // Closing the directory handle is not excused either.
    { name: 'directory close EPERM', fault: { on: 'dir-close', error: () => errnoError('EPERM') }, content: 'rebound' },
  ];
  for (const c of cases) {
    const r = runAtomicWrite(c.fault, 'win32');
    assert.ok(r.error, `${c.name}: must throw on win32`);
    assert.strictEqual(r.outcome, undefined, `${c.name}: no outcome is reported`);
    assert.strictEqual(r.content, c.content, `${c.name}: target content`);
    assert.deepStrictEqual(r.leftovers, [], `${c.name}: no temp file survives`);
  }
});

test('WORK-2026121121: the receipt records directory_fsync only when a forward write reported it unsupported', () => {
  const run = (outcome: 'durable' | 'unsupported_on_platform' | undefined) => {
    const store: Record<string, string> = pathKeyed({ '/r/e.json': EVIDENCE, '/r/v.md': RICH_VERIFICATION });
    const deps: RebindDeps = {
      exists: (p) => p in store,
      readFile: (p) => store[p],
      writeFile: (p, c) => {
        store[p] = c;
        return outcome;
      },
    };
    return rebindProofBundle(
      { issueId: 'X', shas: SHAS, prUrl: null, root: '/r', files: ['e.json', 'v.md'] },
      { write: true },
      deps,
    );
  };
  const unsupported = run('unsupported_on_platform');
  assert.strictEqual(unsupported.code, 'proof_rebind_applied');
  assert.strictEqual(unsupported.directory_fsync, 'unsupported_on_platform');
  for (const outcome of ['durable', undefined] as const) {
    const result = run(outcome);
    assert.strictEqual(result.code, 'proof_rebind_applied');
    assert.strictEqual('directory_fsync' in result, false, `${String(outcome)}: the receipt is unchanged`);
  }
});

test('WORK-2026121121: lane-close reports proof_directory_fsync only when a rebind outcome carries the marker', () => {
  assert.strictEqual(proofDirectoryFsyncMarker(null), null, 'no rebind ran');
  assert.strictEqual(proofDirectoryFsyncMarker([]), null);
  assert.strictEqual(
    proofDirectoryFsyncMarker([{ path: 'a/evidence.json', status: 'updated' }, { path: 'a/verification.md', status: 'unchanged' }]),
    null,
    'durable rebinds leave lane-close output unchanged',
  );
  assert.strictEqual(
    proofDirectoryFsyncMarker([
      { path: 'a/evidence.json', status: 'updated', directory_fsync: 'unsupported_on_platform' },
      { path: 'a/diff-summary.md', status: 'updated' },
    ]),
    'unsupported_on_platform',
  );
});

test('WORK-2026121121: a rollback write never sets the marker; only an applied receipt can carry it', () => {
  // Every write reports unsupported_on_platform, and the second forward write
  // throws: the run rolls back. The rollback writes also report unsupported,
  // but a rolled-back receipt must not carry directory_fsync.
  const store: Record<string, string> = pathKeyed({ '/r/e.json': EVIDENCE, '/r/v.md': RICH_VERIFICATION });
  let forward = 0;
  const deps: RebindDeps = {
    exists: (p) => p in store,
    readFile: (p) => store[p],
    writeFile: (p, c) => {
      const isRestore = c === EVIDENCE || c === RICH_VERIFICATION;
      if (!isRestore) {
        forward += 1;
        if (forward === 2) throw new Error('simulated second write failure');
      }
      store[p] = c;
      return 'unsupported_on_platform';
    },
  };
  const result = rebindProofBundle(
    { issueId: 'X', shas: SHAS, prUrl: null, root: '/r', files: ['e.json', 'v.md'] },
    { write: true },
    deps,
  );
  assert.strictEqual(result.code, 'proof_rebind_rolled_back');
  assert.strictEqual('directory_fsync' in result, false, 'a rolled-back receipt never carries the marker');
});
