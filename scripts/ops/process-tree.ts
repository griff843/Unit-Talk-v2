/**
 * WORK-2026121006: bounded execution for long-running baseline commands.
 *
 * `spawnSync`'s own `timeout` kills only the direct child. On Windows the
 * `cmd.exe -> pnpm -> tsx -> node` tree survives that, so a hung `pnpm test`
 * keeps running (and keeps its verify slot) after preflight has given up on it.
 * This runner spawns asynchronously and, on timeout, kills the WHOLE tree:
 *
 *   - win32: `taskkill /PID <pid> /T /F` (walks the tree by parent PID);
 *   - POSIX: the child is started `detached` so it leads its own process group,
 *     and the group is killed with `process.kill(-pid, 'SIGKILL')`.
 *
 * Every side-effecting primitive is injectable so the timeout path can be
 * exercised without a real long-running command.
 */
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

export interface BoundedRunResult {
  /** True only when the command exited 0 within the timeout. */
  ok: boolean;
  /** True when the timeout fired and the process tree was killed. */
  timedOut: boolean;
  stdout: string;
  detail: string;
  /** Exit code of the direct child, or null if it was killed / never started. */
  exitCode: number | null;
}

/**
 * The slice of `process` the runner uses to kill a live tree when preflight
 * itself is interrupted or exits. Injectable so tests can raise signals.
 */
export interface ParentProcessLike {
  readonly pid: number;
  prependListener(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
  listenerCount(event: string): number;
  kill(pid: number, signal?: NodeJS.Signals): unknown;
}

export interface ProcessTreeDeps {
  platform: NodeJS.Platform;
  spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  /** Kill `pid` and every descendant. Must not throw. Returns a failure note, or null on success. */
  killTree: (pid: number, platform: NodeJS.Platform) => string | null;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  parent: ParentProcessLike;
}

export interface BoundedRunOptions {
  cwd?: string;
  timeoutMs: number;
  /** Cap on retained stdout/stderr bytes each; output beyond it is dropped, never fatal. */
  maxBufferBytes?: number;
  /** After a tree kill, how long to wait for the child to report exit before resolving anyway. */
  postKillGraceMs?: number;
  deps?: Partial<ProcessTreeDeps>;
}

const DEFAULT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const DEFAULT_POST_KILL_GRACE_MS = 5_000;

/**
 * Signals on which a live bounded child's tree is killed before preflight
 * terminates. On POSIX the child leads its own process group (`detached`), so
 * a terminal Ctrl-C never reaches it; without this, the baseline would outlive
 * an interrupted preflight. The set must cover every signal on which
 * verify-semaphore's installVerifySlotReleaseHandlers releases the slot
 * (including SIGQUIT, e.g. Ctrl-\); otherwise the slot could be released while
 * the baseline keeps running.
 */
export const PARENT_TERMINATION_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

/**
 * Kill a process and all of its descendants. Never throws; returns a short
 * failure description, or null when the kill was issued successfully (or the
 * process was already gone).
 */
export function killProcessTree(pid: number, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'win32') {
    const result = nodeSpawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      stdio: 'pipe',
      windowsHide: true,
    });
    if (result.error) {
      return `taskkill failed: ${result.error.message}`;
    }
    // 128 = "process not found": the tree is already gone, which is the goal.
    if (result.status !== 0 && result.status !== 128) {
      return `taskkill exited ${result.status}: ${(result.stderr ?? '').trim() || (result.stdout ?? '').trim()}`;
    }
    return null;
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return null;
    }
    return `process-group kill failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function resolveDeps(overrides: Partial<ProcessTreeDeps> | undefined): ProcessTreeDeps {
  return {
    platform: overrides?.platform ?? process.platform,
    spawn: overrides?.spawn ?? ((command, args, options) => nodeSpawn(command, args, options)),
    killTree: overrides?.killTree ?? killProcessTree,
    setTimeout: overrides?.setTimeout ?? ((fn, ms) => setTimeout(fn, ms)),
    clearTimeout: overrides?.clearTimeout ?? ((handle) => clearTimeout(handle as NodeJS.Timeout)),
    parent: overrides?.parent ?? (process as unknown as ParentProcessLike),
  };
}

/**
 * While a bounded child is live, kill its tree if the parent is signalled or
 * exits. Returns the deregistration function.
 *
 * Composition with other handlers (notably verify-semaphore's slot-release
 * handlers, which are installed earlier and re-raise the signal):
 *   - signal listeners are PREPENDED, so the tree dies before any slot release;
 *   - this listener removes itself and never swallows the signal: if no other
 *     listener remains to re-raise it, it re-raises the signal itself so the
 *     default termination still happens.
 */
function installParentTerminationKill(
  parent: ParentProcessLike,
  killChildTree: (reason: string) => void,
): () => void {
  const signalHandlers = new Map<NodeJS.Signals, (...args: unknown[]) => void>();
  let removed = false;
  const remove = (): void => {
    if (removed) {
      return;
    }
    removed = true;
    for (const [signal, handler] of signalHandlers) {
      parent.removeListener(signal, handler);
    }
    parent.removeListener('exit', onExit);
    parent.removeListener('uncaughtExceptionMonitor', onUncaught);
  };
  const onExit = (): void => {
    killChildTree('parent exiting');
    remove();
  };
  // verify-semaphore's uncaughtException handler releases the slot and then
  // rethrows, which terminates Node without emitting 'exit'. The monitor event
  // fires before any 'uncaughtException' listener, so the tree dies first.
  const onUncaught = (): void => {
    killChildTree('parent uncaught exception');
    remove();
  };
  for (const signal of PARENT_TERMINATION_SIGNALS) {
    const handler = (): void => {
      killChildTree(`parent received ${signal}`);
      remove();
      if (parent.listenerCount(signal) === 0) {
        parent.kill(parent.pid, signal);
      }
    };
    signalHandlers.set(signal, handler);
    parent.prependListener(signal, handler);
  }
  parent.prependListener('exit', onExit);
  parent.prependListener('uncaughtExceptionMonitor', onUncaught);
  return remove;
}

/**
 * Run `command args` with a wall-clock bound. On win32 the command is run
 * through `cmd.exe /d /s /c` (as preflight's synchronous runner does) so
 * `pnpm` resolves to its `.cmd` shim.
 */
export function runBoundedCommand(
  command: string,
  args: string[],
  options: BoundedRunOptions,
): Promise<BoundedRunResult> {
  const deps = resolveDeps(options.deps);
  const maxBuffer = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  const graceMs = options.postKillGraceMs ?? DEFAULT_POST_KILL_GRACE_MS;
  const label = `${command} ${args.join(' ')}`.trim();
  const isWin = deps.platform === 'win32';

  return new Promise<BoundedRunResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = isWin
        ? deps.spawn('cmd.exe', ['/d', '/s', '/c', command, ...args], {
            cwd: options.cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          })
        : deps.spawn(command, args, {
            cwd: options.cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
            // Own process group, so the whole tree can be killed via -pid.
            detached: true,
          });
    } catch (error) {
      resolve({
        ok: false,
        timedOut: false,
        stdout: '',
        detail: `${label} could not be started: ${error instanceof Error ? error.message : String(error)}`,
        exitCode: null,
      });
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < maxBuffer) {
        stdout.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < maxBuffer) {
        stderr.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    let settled = false;
    let timedOut = false;
    let treeKilled = false;
    let killNote: string | null = null;
    let graceNote: string | null = null;
    let graceHandle: unknown = null;

    const killChildTree = (): string | null => {
      if (treeKilled) {
        return killNote;
      }
      treeKilled = true;
      killNote = typeof child.pid === 'number' ? deps.killTree(child.pid, deps.platform) : 'child has no pid';
      return killNote;
    };

    const removeParentHandlers = installParentTerminationKill(deps.parent, () => {
      killChildTree();
    });

    const finish = (result: BoundedRunResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      removeParentHandlers();
      deps.clearTimeout(timeoutHandle);
      if (graceHandle !== null) {
        deps.clearTimeout(graceHandle);
      }
      resolve(result);
    };

    const timedOutResult = (exitCode: number | null): BoundedRunResult => ({
      ok: false,
      timedOut: true,
      stdout: Buffer.concat(stdout).toString('utf8').trim(),
      detail:
        `${label} timed out after ${Math.round(options.timeoutMs / 1000)}s; process tree killed` +
        (killNote ? ` (kill reported: ${killNote})` : '') +
        (graceNote ? `; ${graceNote}` : ''),
      exitCode,
    });

    const timeoutHandle = deps.setTimeout(() => {
      if (settled) {
        return;
      }
      timedOut = true;
      killChildTree();
      // The tree is dead (or the kill was refused); do not hang waiting for a
      // close event that a surviving descendant holding a pipe could withhold.
      // On grace expiry drop every handle that would keep this process alive,
      // so the bound really bounds the CLI and not only the promise.
      graceHandle = deps.setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        graceNote =
          `no exit reported within ${Math.round(graceMs / 1000)}s after the kill; ` +
          'stdout/stderr destroyed and child unref\'d, a descendant may survive';
        finish(timedOutResult(null));
      }, graceMs);
    }, options.timeoutMs);

    child.on('error', (error) => {
      if (timedOut) {
        return;
      }
      finish({
        ok: false,
        timedOut: false,
        stdout: Buffer.concat(stdout).toString('utf8').trim(),
        detail: error.message,
        exitCode: null,
      });
    });

    child.on('close', (code) => {
      if (timedOut) {
        finish(timedOutResult(code));
        return;
      }
      const out = Buffer.concat(stdout).toString('utf8').trim();
      const err = Buffer.concat(stderr).toString('utf8').trim();
      finish({
        ok: code === 0,
        timedOut: false,
        stdout: out,
        detail: code === 0 ? `${label} passed` : `${label} failed: ${err || out || 'unknown error'}`,
        exitCode: code,
      });
    });
  });
}
