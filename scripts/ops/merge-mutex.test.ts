import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  type MergeLockOwner,
  acquireMergeLock,
  isProcessAlive,
  readMergeLock,
  reclaimMergeLock,
  releaseMergeLock,
  requireMergeLockHeld,
} from './merge-mutex.js';

const OWNER: MergeLockOwner = {
  user: 'codex-test',
  host: 'unit-test',
  pid: 1002,
  session_id: 'merge-session-a',
};

const tsxImport = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

function withTempLock(run: (lockPath: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'utv2-merge-lock-'));
  try {
    run(path.join(dir, 'merge-lock.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function acquire(
  lockPath: string,
  issueId: string,
  expiresAt = '2026-05-18T13:00:00.000Z',
) {
  return acquireMergeLock(
    {
      issue_id: issueId,
      branch: `codex/${issueId.toLowerCase()}-merge-lock`,
      pr: 'https://github.com/griff843/Unit-Talk-v2/pull/758',
      cwd: process.cwd(),
      reason: 'unit-test',
      owner: OWNER,
      acquired_at: '2026-05-18T12:00:00.000Z',
      expires_at: expiresAt,
    },
    { lockPath, now: new Date('2026-05-18T12:00:00.000Z') },
  );
}

test('acquire writes a held merge lock', () => {
  withTempLock((lockPath) => {
    const result = acquire(lockPath, 'UTV2-1055');
    const loaded = readMergeLock(lockPath);

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'merge_lock_acquired');
    assert.strictEqual(loaded.ok, true);
    assert.strictEqual(loaded.ok ? loaded.lock.issue_id : '', 'UTV2-1055');
    assert.strictEqual(loaded.ok ? loaded.lock.status : '', 'held');
  });
});

test('acquire fails closed when another unexpired lock exists', () => {
  withTempLock((lockPath) => {
    const first = acquire(lockPath, 'UTV2-1055');
    const second = acquire(lockPath, 'UTV2-1056');

    assert.strictEqual(first.ok, true);
    assert.strictEqual(second.ok, false);
    assert.strictEqual(second.code, 'merge_lock_held');
    assert.strictEqual(second.lock?.issue_id, 'UTV2-1055');
  });
});

test('acquire fails closed when required fields are missing', () => {
  withTempLock((lockPath) => {
    const result = acquireMergeLock(
      {
        issue_id: 'UTV2-1055',
        branch: 'codex/utv2-1055-merge-lock',
        cwd: process.cwd(),
        owner: OWNER,
      },
      { lockPath },
    );

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'merge_lock_missing_required_fields');
    assert.deepStrictEqual(result.missing_fields, ['reason']);
  });
});

test('expired lock becomes stale and requires explicit reclaim', () => {
  withTempLock((lockPath) => {
    const expired = acquire(lockPath, 'UTV2-1055', '2026-05-18T11:00:00.000Z');
    const blocked = acquireMergeLock(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-merge-lock',
        cwd: process.cwd(),
        reason: 'unit-test',
        owner: OWNER,
        acquired_at: '2026-05-18T12:00:00.000Z',
        expires_at: '2026-05-18T13:00:00.000Z',
      },
      { lockPath, now: new Date('2026-05-18T12:00:00.000Z') },
    );
    const loaded = readMergeLock(lockPath);

    assert.strictEqual(expired.ok, true);
    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.code, 'merge_lock_stale_reclaim_required');
    assert.strictEqual(loaded.ok ? loaded.lock.status : '', 'stale_reclaim_required');
  });
});

test('reclaim overwrites only an explicitly stale lock', () => {
  withTempLock((lockPath) => {
    acquire(lockPath, 'UTV2-1055', '2026-05-18T11:00:00.000Z');
    const blocked = acquire(lockPath, 'UTV2-1056');
    const reclaimed = reclaimMergeLock(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-merge-lock',
        cwd: process.cwd(),
        reason: 'explicit-reclaim',
        owner: OWNER,
        acquired_at: '2026-05-18T12:05:00.000Z',
        expires_at: '2026-05-18T13:05:00.000Z',
      },
      { lockPath, now: new Date('2026-05-18T12:05:00.000Z') },
    );

    assert.strictEqual(blocked.code, 'merge_lock_stale_reclaim_required');
    assert.strictEqual(reclaimed.ok, true);
    assert.strictEqual(reclaimed.code, 'merge_lock_reclaimed');
    assert.strictEqual(reclaimed.ok ? reclaimed.lock.issue_id : '', 'UTV2-1056');
  });
});

test('release fails when the holder does not match', () => {
  withTempLock((lockPath) => {
    acquire(lockPath, 'UTV2-1055');
    const result = releaseMergeLock(
      { issue_id: 'UTV2-1056', branch: 'codex/utv2-1056-merge-lock', expected: readMergeLock(lockPath).lock },
      { lockPath },
    );

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'merge_lock_owner_mismatch');
  });
});

test('release marks the lock released for the owning issue and branch', () => {
  withTempLock((lockPath) => {
    acquire(lockPath, 'UTV2-1055');
    const result = releaseMergeLock(
      { issue_id: 'UTV2-1055', branch: 'codex/utv2-1055-merge-lock', expected: readMergeLock(lockPath).lock },
      { lockPath, now: new Date('2026-05-18T12:30:00.000Z') },
    );
    const loaded = readMergeLock(lockPath);

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'merge_lock_released');
    assert.strictEqual(loaded.ok ? loaded.lock.status : '', 'released');
  });
});

test('acquire can reuse a released lock file without manual deletion', () => {
  withTempLock((lockPath) => {
    acquire(lockPath, 'UTV2-1055');
    releaseMergeLock(
      { issue_id: 'UTV2-1055', branch: 'codex/utv2-1055-merge-lock', expected: readMergeLock(lockPath).lock },
      { lockPath, now: new Date('2026-05-18T12:30:00.000Z') },
    );
    const result = acquire(lockPath, 'UTV2-1056');

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'merge_lock_acquired');
    assert.strictEqual(result.ok ? result.lock.issue_id : '', 'UTV2-1056');
  });
});

test('guard fails closed without a held matching lock', () => {
  withTempLock((lockPath) => {
    const missing = requireMergeLockHeld(
      { issue_id: 'UTV2-1055' },
      { lockPath, now: new Date('2026-05-18T12:00:00.000Z') },
    );
    acquire(lockPath, 'UTV2-1056');
    const mismatch = requireMergeLockHeld(
      { issue_id: 'UTV2-1055' },
      { lockPath, now: new Date('2026-05-18T12:00:00.000Z') },
    );

    assert.strictEqual(missing.ok, false);
    assert.strictEqual(missing.code, 'merge_lock_missing');
    assert.strictEqual(mismatch.ok, false);
    assert.strictEqual(mismatch.code, 'merge_lock_owner_mismatch');
  });
});

test('guard passes for the held lock owner', () => {
  withTempLock((lockPath) => {
    acquire(lockPath, 'UTV2-1055');
    const result = requireMergeLockHeld(
      {
        issue_id: 'UTV2-1055',
        branch: 'codex/utv2-1055-merge-lock',
        reason: 'lane-close',
      },
      { lockPath, now: new Date('2026-05-18T12:00:00.000Z') },
    );

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'merge_lock_held');
  });
});

// ---------------------------------------------------------------------------
// UTV2-1393: orphaned (dead-PID) merge lock detection
// ---------------------------------------------------------------------------

test('a held lock with a confirmed-dead PID on the same host is auto-reaped instead of silently blocking', () => {
  withTempLock((lockPath) => {
    // Far-future expiry: this lock has not expired, only its owner died.
    acquire(lockPath, 'UTV2-1055', '2099-01-01T00:00:00.000Z');

    const blockedAttempt = acquireMergeLock(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-merge-lock',
        cwd: process.cwd(),
        reason: 'unit-test',
        owner: OWNER,
        acquired_at: '2026-05-18T12:00:00.000Z',
        expires_at: '2026-05-18T13:00:00.000Z',
      },
      {
        lockPath,
        now: new Date('2026-05-18T12:00:00.000Z'),
        hostname: OWNER.host,
        isProcessAlive: () => false,
      },
    );
    const loaded = readMergeLock(lockPath);

    assert.strictEqual(blockedAttempt.ok, false);
    assert.strictEqual(blockedAttempt.code, 'merge_lock_stale_reclaim_required');
    assert.strictEqual(loaded.ok ? loaded.lock.status : '', 'stale_reclaim_required');
    assert.strictEqual(loaded.ok ? loaded.lock.stale_reason : '', 'orphaned_pid');
  });
});

test('a held lock with a live PID on the same host still blocks acquisition', () => {
  withTempLock((lockPath) => {
    acquire(lockPath, 'UTV2-1055', '2099-01-01T00:00:00.000Z');

    const blocked = acquireMergeLock(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-merge-lock',
        cwd: process.cwd(),
        reason: 'unit-test',
        owner: OWNER,
        acquired_at: '2026-05-18T12:00:00.000Z',
        expires_at: '2026-05-18T13:00:00.000Z',
      },
      {
        lockPath,
        now: new Date('2026-05-18T12:00:00.000Z'),
        hostname: OWNER.host,
        isProcessAlive: () => true,
      },
    );
    const loaded = readMergeLock(lockPath);

    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.code, 'merge_lock_held');
    assert.strictEqual(loaded.ok ? loaded.lock.status : '', 'held');
  });
});

test('a cross-host lock is never treated as orphaned, even if its PID would report dead locally', () => {
  withTempLock((lockPath) => {
    acquire(lockPath, 'UTV2-1055', '2099-01-01T00:00:00.000Z');

    const blocked = acquireMergeLock(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-merge-lock',
        cwd: process.cwd(),
        reason: 'unit-test',
        owner: OWNER,
        acquired_at: '2026-05-18T12:00:00.000Z',
        expires_at: '2026-05-18T13:00:00.000Z',
      },
      {
        lockPath,
        now: new Date('2026-05-18T12:00:00.000Z'),
        hostname: 'a-different-host',
        // Even a checker that always claims death must not matter: liveness
        // can only be verified for the *current* host.
        isProcessAlive: () => false,
      },
    );
    const loaded = readMergeLock(lockPath);

    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.code, 'merge_lock_held');
    assert.strictEqual(loaded.ok ? loaded.lock.status : '', 'held');
  });
});

test('an unexpired-but-orphaned lock can be reclaimed directly, without waiting for TTL expiry', () => {
  withTempLock((lockPath) => {
    acquire(lockPath, 'UTV2-1055', '2099-01-01T00:00:00.000Z');

    const reclaimed = reclaimMergeLock(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-merge-lock',
        cwd: process.cwd(),
        reason: 'auto-reap',
        owner: OWNER,
        acquired_at: '2026-05-18T12:05:00.000Z',
        expires_at: '2026-05-18T13:05:00.000Z',
      },
      {
        lockPath,
        now: new Date('2026-05-18T12:05:00.000Z'),
        hostname: OWNER.host,
        isProcessAlive: () => false,
      },
    );

    assert.strictEqual(reclaimed.ok, true);
    assert.strictEqual(reclaimed.code, 'merge_lock_reclaimed');
    assert.strictEqual(reclaimed.ok ? reclaimed.lock.issue_id : '', 'UTV2-1056');
  });
});

test('the guard surfaces stale_reclaim_required for an orphaned lock without requiring a manual ps check', () => {
  withTempLock((lockPath) => {
    acquire(lockPath, 'UTV2-1055', '2099-01-01T00:00:00.000Z');

    const result = requireMergeLockHeld(
      { issue_id: 'UTV2-1099' },
      {
        lockPath,
        now: new Date('2026-05-18T12:00:00.000Z'),
        hostname: OWNER.host,
        isProcessAlive: () => false,
      },
    );

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'merge_lock_stale_reclaim_required');
  });
});

test('a genuinely expired lock is still reclaim_required regardless of PID liveness (no regression)', () => {
  withTempLock((lockPath) => {
    acquire(lockPath, 'UTV2-1055', '2026-05-18T11:00:00.000Z');

    const blocked = acquireMergeLock(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-merge-lock',
        cwd: process.cwd(),
        reason: 'unit-test',
        owner: OWNER,
        acquired_at: '2026-05-18T12:00:00.000Z',
        expires_at: '2026-05-18T13:00:00.000Z',
      },
      {
        lockPath,
        now: new Date('2026-05-18T12:00:00.000Z'),
        hostname: OWNER.host,
        isProcessAlive: () => true,
      },
    );
    const loaded = readMergeLock(lockPath);

    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.code, 'merge_lock_stale_reclaim_required');
    assert.strictEqual(loaded.ok ? loaded.lock.stale_reason : '', 'expired');
  });
});

test('isProcessAlive reflects real OS process state: true for self, false for an exited child PID', () => {
  assert.strictEqual(isProcessAlive(process.pid), true);

  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.strictEqual(child.status, 0);
  assert.ok(typeof child.pid === 'number' && child.pid > 0);
  assert.strictEqual(isProcessAlive(child.pid), false);
});

test('end-to-end: a lock owned by a real exited process on this host is detected as orphaned without any override', () => {
  withTempLock((lockPath) => {
    const child = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    assert.ok(typeof child.pid === 'number' && child.pid > 0);

    acquireMergeLock(
      {
        issue_id: 'UTV2-1055',
        branch: 'codex/utv2-1055-merge-lock',
        pr: null,
        cwd: process.cwd(),
        reason: 'unit-test',
        owner: { user: 'codex-test', host: os.hostname(), pid: child.pid, session_id: 'dead' },
        acquired_at: '2026-05-18T12:00:00.000Z',
        // Far in the future: only the liveness check should surface this.
        expires_at: '2099-01-01T00:00:00.000Z',
      },
      { lockPath, now: new Date('2026-05-18T12:00:00.000Z') },
    );

    const attempt = acquireMergeLock(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-merge-lock',
        cwd: process.cwd(),
        reason: 'unit-test',
        owner: OWNER,
        acquired_at: '2026-05-18T12:00:00.000Z',
        expires_at: '2026-05-18T13:00:00.000Z',
      },
      // No hostname/isProcessAlive override: exercises the real defaults.
      { lockPath, now: new Date('2026-05-18T12:00:00.000Z') },
    );

    assert.strictEqual(attempt.ok, false);
    assert.strictEqual(attempt.code, 'merge_lock_stale_reclaim_required');
  });
});

function placeFence(registry: string): string {
  fs.mkdirSync(registry, { recursive: true });
  const fence = path.join(registry, '.local-admission-closed');
  // A malformed marker still means handover ownership is unknown.
  fs.writeFileSync(fence, 'null');
  return fence;
}

test('a fenced mutex refuses acquisition, reclaim and held checks while owner release can drain', () => {
  withTempLock(lockPath => {
    const issue_id = 'UTV2-1055';
    const held = acquire(lockPath, issue_id);
    assert.equal(held.code, 'merge_lock_acquired');
    assert(held.ok);
    const fence = placeFence(path.join(path.dirname(lockPath), 'leases'));
    const later = { lockPath, now: new Date('2026-05-18T14:00:00.000Z') };
    assert.equal(acquire(lockPath, 'UTV2-1056').code, 'merge_lock_admission_closed');
    assert.equal(reclaimMergeLock({ issue_id }, later).code, 'merge_lock_admission_closed');
    assert.equal(requireMergeLockHeld({ issue_id }, later).code, 'merge_lock_admission_closed');
    assert.deepEqual(readMergeLock(lockPath).lock, held.lock);
    assert.equal(releaseMergeLock({ issue_id: 'UTV2-1056', expected: held.lock }, later).code, 'merge_lock_owner_mismatch');
    assert.equal(releaseMergeLock({ issue_id, expected: held.lock }, later).code, 'merge_lock_released');
    assert.equal(acquire(lockPath, 'UTV2-1056').code, 'merge_lock_admission_closed');
    fs.unlinkSync(fence);
    assert.equal(acquire(lockPath, 'UTV2-1056').code, 'merge_lock_acquired');
  });
});

test('registry binding follows the authority and malformed or missing bindings fail closed', () => {
  withTempLock(lockPath => {
    const root = path.dirname(lockPath);
    placeFence(path.join(root, 'leases'));
    const alternate = path.join(root, 'designated-leases');
    fs.mkdirSync(alternate);
    const guard = `${lockPath}.guard`;
    fs.mkdirSync(guard);
    const binding = path.join(guard, 'registries.json');
    for (const invalid of ['null', '[]', '["relative"]', JSON.stringify([path.join(root, 'missing')])]) {
      fs.writeFileSync(binding, invalid);
      assert.equal(acquire(lockPath, 'UTV2-1055').code, 'merge_lock_admission_closed');
      assert.equal(fs.existsSync(lockPath), false);
    }
    fs.writeFileSync(binding, JSON.stringify([alternate]));
    assert.equal(acquire(lockPath, 'UTV2-1055').code, 'merge_lock_acquired');
    assert.equal(releaseMergeLock({ issue_id: 'UTV2-1055', expected: readMergeLock(lockPath).lock }, { lockPath }).code, 'merge_lock_released');
    placeFence(alternate);
    assert.equal(acquire(lockPath, 'UTV2-1056').code, 'merge_lock_admission_closed');
  });
});

test('recovery of a dead local guard preserves the persisted handover fence', () => {
  withTempLock(lockPath => {
    placeFence(path.join(path.dirname(lockPath), 'leases'));
    const guard = `${lockPath}.guard`;
    const guardFile = path.join(guard, '.registry.lock');
    fs.mkdirSync(guard);
    const child = spawnSync(process.execPath, ['--import', tsxImport, '--input-type=module', '-e', `
      const registryLock = await import(process.argv[1]);
      const { withRegistryLock } = registryLock.default ?? registryLock;
      withRegistryLock(process.argv[2], () => process.exit(0));
    `, new URL('../../.agent-os/vendor/registry-lock.ts', import.meta.url).href, guard]);
    assert.equal(child.status, 0, child.stderr.toString());
    assert.equal(fs.existsSync(guardFile), true);
    assert.equal(acquire(lockPath, 'UTV2-1055').code, 'merge_lock_admission_closed');
    assert.equal(fs.existsSync(guardFile), false);
    assert.equal(fs.existsSync(lockPath), false);
  });
});

test('a late cleanup cannot release a replacement acquisition for the same issue and branch', () => {
  withTempLock(lockPath => {
    const issue_id = 'UTV2-1055';
    const first = acquire(lockPath, issue_id);
    assert(first.ok);
    assert.equal(releaseMergeLock({ issue_id, expected: first.lock }, { lockPath }).code, 'merge_lock_released');
    const replacement = acquireMergeLock({ ...first.lock, acquired_at: undefined, expires_at: undefined, owner: { ...OWNER, session_id: 'replacement' } }, { lockPath });
    assert(replacement.ok);
    assert.equal(releaseMergeLock({ issue_id, expected: first.lock }, { lockPath }).code, 'merge_lock_owner_mismatch');
    assert.deepEqual(readMergeLock(lockPath).lock, replacement.lock);
  });
});

test('a contender sees the fence written while the writer holds the same process guard', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'utv2-writer-guard-'));
  const lockPath = path.join(root, 'merge-lock.json');
  const guard = `${lockPath}.guard`;
  const registry = path.join(root, 'leases');
  fs.mkdirSync(guard);
  fs.mkdirSync(registry);
  const guardFile = path.join(guard, '.registry.lock');
  const fence = path.join(registry, '.local-admission-closed');
  const child = spawn(process.execPath, ['--import', tsxImport, '--input-type=module', '-e', `
    import fs from 'node:fs';
    const registryLock = await import(process.argv[1]);
    const { withRegistryLock } = registryLock.default ?? registryLock;
    const [guard, fence] = process.argv.slice(2);
    withRegistryLock(guard, () => {
      process.stdout.write('ready');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      fs.writeFileSync(fence, '{}');
    });
  `, new URL('../../.agent-os/vendor/registry-lock.ts', import.meta.url).href, guard, fence], { stdio: ['ignore', 'pipe', 'pipe'] });
  const result = once(child, 'exit');
  try {
    const ready = once(child.stdout, 'data');
    assert.equal(String(await Promise.race([ready.then(([data]) => data), result.then(() => '')])), 'ready');
    assert.equal(acquire(lockPath, 'UTV2-1055').code, 'merge_lock_admission_closed');
    assert.equal((await result)[0], 0);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(guardFile), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await result;
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('non-force release refuses missing acquisition identity and force remains explicit', () => {
  withTempLock(lockPath => {
    const held = acquire(lockPath, 'UTV2-1055');
    assert(held.ok);
    const result = releaseMergeLock({ issue_id: held.lock.issue_id, branch: held.lock.branch }, { lockPath });
    assert.equal(result.code, 'merge_lock_identity_required');
    assert.deepEqual(readMergeLock(lockPath).lock, held.lock);
    assert.equal(releaseMergeLock({ issue_id: 'UTV2-1056', force: true }, { lockPath }).code, 'merge_lock_released');
  });
});

test('release compares every acquisition identity field independently', () => {
  withTempLock(lockPath => {
    const held = acquire(lockPath, 'UTV2-1055');
    assert(held.ok);
    const identities = [
      { ...held.lock, acquired_at: '2026-05-18T12:00:01.000Z' },
      ...[{ host: 'other-host' }, { pid: OWNER.pid + 1 }, { session_id: 'other-session' }].map(
        owner => ({ ...held.lock, owner: { ...held.lock.owner, ...owner } }),
      ),
    ];
    for (const expected of identities) {
      assert.equal(releaseMergeLock({ issue_id: held.lock.issue_id, branch: held.lock.branch, expected }, { lockPath }).code, 'merge_lock_owner_mismatch');
      assert.deepEqual(readMergeLock(lockPath).lock, held.lock);
    }
  });
});
