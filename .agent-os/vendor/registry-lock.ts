import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Cross-process mutual exclusion for a local registry directory.
 *
 * The lease registry used to read every lease and then write its own with no
 * lock in between, so two lane-starts on one machine could both pass the
 * overlap check. This lock makes each read-check-write exclusive. It uses an
 * exclusive-create lock file, which is atomic on Windows, Linux and macOS.
 *
 * A lock left by a crashed process is broken only when it was taken on this
 * host by a process that no longer exists; otherwise the caller fails closed.
 */
export const REGISTRY_LOCK_FILE = '.registry.lock';

interface LockOwner {
  host: string;
  pid: number;
  acquired_at: string;
}

const heldLocks = new Map<string, number>();

export function withRegistryLock<T>(
  registryDir: string,
  run: () => T,
  options: { timeoutMs?: number; pollMs?: number } = {},
): T {
  const lockPath = path.join(registryDir, REGISTRY_LOCK_FILE);
  const depth = heldLocks.get(lockPath) ?? 0;
  if (depth > 0) {
    // Re-entrant within one process (for example reserve calling a helper that also locks).
    heldLocks.set(lockPath, depth + 1);
    try {
      return run();
    } finally {
      heldLocks.set(lockPath, depth);
    }
  }

  fs.mkdirSync(registryDir, { recursive: true });
  const timeoutMs = options.timeoutMs ?? 15_000;
  const pollMs = options.pollMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!isContention(code)) throw error;
      // Only an existing file has an owner to inspect; a file pending deletion on Windows does not.
      if (code === 'EEXIST' && breakAbandonedLock(lockPath)) continue;
      if (Date.now() >= deadline) {
        const recovering = fs.existsSync(`${lockPath}.recover`)
          ? `; stale-lock recovery file ${lockPath}.recover is present (a process may have died while recovering; remove it only after checking no agent-os process is running)`
          : '';
        const detail = code === 'EEXIST' ? '' : ` (last error ${code})`;
        throw new Error(
          `Lease registry is locked by ${describeOwner(lockPath)} (${lockPath})${detail}; refusing to proceed after ${timeoutMs} ms${recovering}`,
        );
      }
      sleepSync(pollMs);
    }
  }

  const owner: LockOwner = { host: os.hostname(), pid: process.pid, acquired_at: new Date().toISOString() };
  try {
    fs.writeSync(fd, JSON.stringify(owner));
  } finally {
    fs.closeSync(fd);
  }
  heldLocks.set(lockPath, 1);
  try {
    return run();
  } finally {
    heldLocks.delete(lockPath);
    fs.rmSync(lockPath, { force: true });
  }
}

/**
 * Remove a lock whose owner is a dead process on this host.
 *
 * Recovery itself is serialised by a second exclusive-create file. While a
 * process holds it, no other process can remove the main lock, and the main
 * lock can only be replaced after it is removed, so the owner re-read under
 * the recovery lock is still the owner being removed. If a process dies inside
 * this tiny section, the recovery file stays and every caller fails closed
 * with a message naming it.
 */
function breakAbandonedLock(lockPath: string): boolean {
  const owner = readOwner(lockPath);
  if (!owner || owner.host !== os.hostname() || owner.pid === process.pid || processExists(owner.pid)) {
    return false;
  }
  const recoveryPath = `${lockPath}.recover`;
  let recoveryFd: number;
  try {
    recoveryFd = fs.openSync(recoveryPath, 'wx');
  } catch (error) {
    if (isContention((error as NodeJS.ErrnoException).code)) return false;
    throw error;
  }
  try {
    fs.writeSync(recoveryFd, JSON.stringify({ host: os.hostname(), pid: process.pid }));
    const current = readOwner(lockPath);
    if (
      !current ||
      current.host !== owner.host ||
      current.pid !== owner.pid ||
      current.acquired_at !== owner.acquired_at ||
      processExists(current.pid)
    ) {
      return false;
    }
    fs.rmSync(lockPath, { force: true });
    return true;
  } finally {
    fs.closeSync(recoveryFd);
    fs.rmSync(recoveryPath, { force: true });
  }
}

/**
 * Whether a failed exclusive create means "someone else has it". On Windows a
 * lock file that another process has just removed stays pending deletion until
 * every handle to it closes, and creating it meanwhile fails with EPERM (or
 * EACCES) rather than EEXIST. That is contention, not a permission problem, so
 * wait for it like any held lock; the timeout still fails closed if it persists.
 */
export function isContention(code: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (code === 'EEXIST') return true;
  return platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
}

function readOwner(lockPath: string): LockOwner | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockOwner;
    return typeof parsed.pid === 'number' && typeof parsed.host === 'string' ? parsed : null;
  } catch {
    // Missing, or still being written by its owner: treat as live.
    return null;
  }
}

function describeOwner(lockPath: string): string {
  const owner = readOwner(lockPath);
  return owner ? `pid ${owner.pid} on ${owner.host} since ${owner.acquired_at}` : 'an unknown process';
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
