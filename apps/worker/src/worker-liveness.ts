/**
 * Worker loop liveness (WORK-2026121113).
 *
 * Production went dark on 2026-12-07: the worker's cycle loop ended, but the
 * process stayed alive (an un-unref'd log flush timer held the event loop), the
 * container healthcheck was `pgrep -f node`, and Docker reported it "healthy"
 * with 0 restarts for days. The ingestor had the same flaw and was fixed under
 * UTV2-1284; this module gives the worker the same three defences:
 *
 *   1. A liveness file written at the start of every cycle, independent of the
 *      database heartbeat. The container healthcheck reads it.
 *   2. An in-process loop watchdog that force-exits when the loop stops
 *      advancing, so `restart: unless-stopped` recreates the container.
 *   3. Exit-on-death: when the loop ends, flush logs within a hard deadline and
 *      exit non-zero.
 *
 * It also makes the second failure mode visible: database heartbeat writes that
 * fail while the loop is alive (2026-11-05..07). Those mark the liveness file
 * degraded and log once; the process does not exit, because the loop is alive.
 *
 * An in-process watchdog cannot fire while the event loop itself is blocked
 * (a synchronous infinite loop). That case is handled out of process: the
 * container healthcheck, which runs as its own process, SIGKILLs the pid in a
 * stale liveness file when UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE=true (set on
 * the worker service only). The worker is the tsx launcher's child, never
 * PID 1, so the kill lands; the launcher exits and the restart policy fires.
 * Plain Docker does not restart a container for being unhealthy, so detection
 * alone would leave a blocked worker running.
 *
 * Everything here takes its clock, timers and exit as parameters so it can be
 * tested without a real process.
 */

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface WorkerLiveness {
  /** Epoch ms of the last loop progress (the start of the latest cycle). */
  ts: number;
  cycle: number;
  pid: number;
  /** Consecutive worker.heartbeat database write failures. */
  heartbeatWriteFailures: number;
  /** True once heartbeatWriteFailures reached the threshold; cleared by a successful write. */
  degraded: boolean;
  /**
   * The writing process's start time (field 22 of /proc/self/stat), recorded so
   * the healthcheck can prove a pid still names this worker before killing it.
   * Absent where /proc is unavailable; then nothing is ever killed.
   */
  procStart?: string;
  /**
   * System uptime in ms (/proc/uptime) at the write: a clock every process on
   * the host shares and that no wall-clock correction moves. The healthcheck
   * only kills when this too shows the file stale.
   */
  up?: number;
}

export type LivenessState = 'fresh' | 'stale' | 'missing' | 'degraded';

export interface LivenessEvaluation {
  healthy: boolean;
  state: LivenessState;
  ageMs: number | null;
  reason: string;
}

/** Default liveness file. Overridable via UNIT_TALK_WORKER_LIVENESS_FILE. */
export const DEFAULT_LIVENESS_FILE = join(tmpdir(), 'unit-talk-worker-liveness.json');

/** Consecutive heartbeat write failures before the worker reports itself degraded. */
export const HEARTBEAT_WRITE_FAILURE_THRESHOLD = 3;

/**
 * Loop watchdog floor: 10 minutes. A cycle claims and delivers at most one row
 * per target, each bounded by the per-delivery watchdog (30s default), and stale
 * claims are reaped on a 5-minute window, so a healthy loop always starts a new
 * cycle well inside 10 minutes. The default is the larger of this floor, three
 * poll intervals, and two stale-claim windows.
 */
export const LOOP_WATCHDOG_FLOOR_MS = 10 * 60_000;

/** Smallest explicit UNIT_TALK_WORKER_LOOP_WATCHDOG_MS accepted (0 disables). */
export const LOOP_WATCHDOG_MIN_EXPLICIT_MS = 60_000;

export function resolveLivenessFile(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['UNIT_TALK_WORKER_LIVENESS_FILE']?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_LIVENESS_FILE;
}

export function defaultLoopWatchdogMs(timing: { pollIntervalMs: number; staleClaimMs: number }): number {
  return Math.max(LOOP_WATCHDOG_FLOOR_MS, 3 * timing.pollIntervalMs, 2 * timing.staleClaimMs);
}

/**
 * The loop watchdog threshold. Unset uses the default; `0` disables the
 * watchdog; any other value must be an integer of at least 60000 ms. Anything
 * else throws, so the worker refuses to start on a typo rather than run with a
 * guessed threshold.
 */
export function resolveLoopWatchdogMs(
  env: NodeJS.ProcessEnv,
  timing: { pollIntervalMs: number; staleClaimMs: number },
): number {
  const raw = env['UNIT_TALK_WORKER_LOOP_WATCHDOG_MS']?.trim();
  if (raw === undefined || raw === '') return defaultLoopWatchdogMs(timing);
  if (!/^\d+$/.test(raw)) {
    throw new Error(`UNIT_TALK_WORKER_LOOP_WATCHDOG_MS must be 0 or an integer >= ${LOOP_WATCHDOG_MIN_EXPLICIT_MS}; got "${raw}"`);
  }
  const value = Number(raw);
  if (value === 0) return 0;
  if (value < LOOP_WATCHDOG_MIN_EXPLICIT_MS) {
    throw new Error(`UNIT_TALK_WORKER_LOOP_WATCHDOG_MS must be 0 or an integer >= ${LOOP_WATCHDOG_MIN_EXPLICIT_MS}; got ${value}`);
  }
  // A threshold inside the poll sleep would exit a healthy worker between cycles.
  if (value < 2 * timing.pollIntervalMs) {
    throw new Error(`UNIT_TALK_WORKER_LOOP_WATCHDOG_MS must be at least twice the poll interval (${2 * timing.pollIntervalMs}); got ${value}`);
  }
  return value;
}

/**
 * An explicit loop watchdog must outlast one full cycle: the poll sleep plus
 * one delivery per target, each bounded by the per-delivery watchdog. A shorter
 * value would exit a healthy worker mid-cycle, so the worker refuses to start.
 * Checked at startup only, where the target count is known; the healthcheck's
 * window (resolveLivenessMaxAgeMs) is unchanged, and a worker that refused to
 * start has no liveness file to judge.
 */
export function assertLoopWatchdogCoversCycle(
  env: NodeJS.ProcessEnv,
  loopWatchdogMs: number,
  cycle: { pollIntervalMs: number; targetCount: number; deliveryWatchdogMs: number },
): void {
  const raw = env['UNIT_TALK_WORKER_LOOP_WATCHDOG_MS']?.trim();
  if (raw === undefined || raw === '' || loopWatchdogMs === 0) return;
  const longestCycleMs = cycle.pollIntervalMs + cycle.targetCount * cycle.deliveryWatchdogMs;
  if (loopWatchdogMs < longestCycleMs) {
    throw new Error(
      `UNIT_TALK_WORKER_LOOP_WATCHDOG_MS must cover one full cycle (poll ${cycle.pollIntervalMs} + ${cycle.targetCount} targets x ${cycle.deliveryWatchdogMs} delivery watchdog = ${longestCycleMs}); got ${loopWatchdogMs}`,
    );
  }
}

/**
 * Healthcheck freshness window: the same threshold as the loop watchdog, read
 * from the same variables, so the probe and the watchdog never disagree. A
 * disabled watchdog (0) still gets the default window here: the healthcheck has
 * no "off" switch.
 */
export function resolveLivenessMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
  const poll = positiveInt(env['UNIT_TALK_WORKER_POLL_MS'], 5000);
  const stale = positiveInt(env['UNIT_TALK_WORKER_STALE_CLAIM_MS'], 300000);
  const timing = { pollIntervalMs: poll, staleClaimMs: stale };
  try {
    const configured = resolveLoopWatchdogMs(env, timing);
    return configured > 0 ? configured : defaultLoopWatchdogMs(timing);
  } catch {
    return defaultLoopWatchdogMs(timing);
  }
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * A process's start time in clock ticks since boot (field 22 of
 * /proc/<pid>/stat), or null when it cannot be read. With the pid, it
 * identifies one process: a reused pid has a different start time.
 */
export function readProcStartTime(
  pid: number | 'self',
  read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): string | null {
  try {
    const stat = read(`/proc/${pid}/stat`);
    // The command name (field 2) is parenthesised and may contain spaces.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const start = fields[19];
    return start !== undefined && /^\d+$/.test(start) ? start : null;
  } catch {
    return null;
  }
}

/** System uptime in ms from /proc/uptime, or null when it cannot be read. */
export function readUptimeMs(read: (path: string) => string = (path) => readFileSync(path, 'utf8')): number | null {
  try {
    const seconds = Number(read('/proc/uptime').split(' ')[0]);
    return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
  } catch {
    return null;
  }
}

/**
 * Whether the healthcheck should SIGKILL the worker recorded in the liveness
 * file. Only for a file that is genuinely older than the window: never a
 * missing or malformed file (startup), a degraded one (the loop is alive), a
 * future timestamp (clock skew), or pid 1 (the container's init). And only when
 * the pid still names the same process: its current start time must equal the
 * one the worker recorded, so a stale or reused pid can never kill anything else.
 * Staleness must also hold on the shared uptime clock, so a wall-clock step can
 * never make a healthy worker look stale. Residual, accepted: identity is read
 * and the signal sent as two steps (Node has no pidfd), so in principle the pid
 * could be reused between them; that needs the worker to die and the kernel to
 * cycle its pid space within microseconds, and a dead worker takes its
 * container down with it.
 */
export function shouldKillStaleWorker(
  env: NodeJS.ProcessEnv,
  liveness: WorkerLiveness | null,
  maxAgeMs: number,
  now: number,
  currentStartOf: (pid: number) => string | null = (pid) => readProcStartTime(pid),
  uptimeNow: () => number | null = () => readUptimeMs(),
): liveness is WorkerLiveness {
  if (
    env['UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE'] !== 'true' ||
    liveness === null ||
    !Number.isInteger(liveness.pid) ||
    liveness.pid <= 1 ||
    now - liveness.ts <= maxAgeMs ||
    typeof liveness.procStart !== 'string'
  ) {
    return false;
  }
  if (typeof liveness.up !== 'number') return false;
  const up = uptimeNow();
  if (up === null || up - liveness.up <= maxAgeMs) return false;
  return currentStartOf(liveness.pid) === liveness.procStart;
}

/**
 * Best-effort write. Never throws into the cycle loop. Atomic (temp file and
 * rename), so a reader never sees truncated JSON. On failure the old file is
 * removed: a record that can no longer be kept current must not age into a
 * stale one that gets a healthy worker killed. Missing reads unhealthy, never kill.
 */
export function writeLiveness(filePath: string, liveness: WorkerLiveness): boolean {
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(liveness), 'utf8');
    renameSync(tmp, filePath);
    return true;
  } catch {
    for (const path of [tmp, filePath]) {
      try {
        unlinkSync(path);
      } catch {
        // already gone
      }
    }
    return false;
  }
}

export function readLiveness(filePath: string): WorkerLiveness | null {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<WorkerLiveness>;
    if (typeof parsed?.ts !== 'number' || typeof parsed?.cycle !== 'number' || typeof parsed?.pid !== 'number') {
      return null;
    }
    return {
      ts: parsed.ts,
      cycle: parsed.cycle,
      pid: parsed.pid,
      heartbeatWriteFailures: typeof parsed.heartbeatWriteFailures === 'number' ? parsed.heartbeatWriteFailures : 0,
      degraded: parsed.degraded === true,
      ...(typeof parsed.procStart === 'string' ? { procStart: parsed.procStart } : {}),
      ...(typeof parsed.up === 'number' && Number.isFinite(parsed.up) ? { up: parsed.up } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Missing is unhealthy: Docker's `start_period` covers the window before the
 * first cycle, so a file still missing after it is a startup wedge. A future
 * timestamp is unhealthy too (clock skew must not read as fresh forever).
 */
export function evaluateLiveness(liveness: WorkerLiveness | null, maxAgeMs: number, now: number): LivenessEvaluation {
  if (!liveness) {
    return { healthy: false, state: 'missing', ageMs: null, reason: 'no liveness file (loop never started or wedged before the first cycle)' };
  }
  const ageMs = now - liveness.ts;
  if (ageMs < 0 || ageMs > maxAgeMs) {
    return {
      healthy: false,
      state: 'stale',
      ageMs,
      reason: `last loop progress ${ageMs}ms ago (cycle ${liveness.cycle}) exceeds ${maxAgeMs}ms`,
    };
  }
  if (liveness.degraded) {
    return {
      healthy: false,
      state: 'degraded',
      ageMs,
      reason: `loop alive (cycle ${liveness.cycle}) but ${liveness.heartbeatWriteFailures} consecutive worker.heartbeat writes failed`,
    };
  }
  return { healthy: true, state: 'fresh', ageMs, reason: `loop advanced ${ageMs}ms ago (cycle ${liveness.cycle})` };
}

export interface TimerApi {
  setInterval(handler: () => void, ms: number): { unref?(): unknown };
  clearInterval(handle: unknown): void;
}

const realTimers: TimerApi = {
  setInterval: (handler, ms) => setInterval(handler, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface WorkerLivenessMonitor {
  /** Call at the start of every cycle: records progress and rewrites the file. */
  cycleStarted(cycle: number): void;
  /** Call after each worker.heartbeat database write attempt. */
  heartbeatWriteResult(ok: boolean, error?: unknown): void;
  /** Exposed for tests and diagnostics. */
  snapshot(): WorkerLiveness;
  stop(): void;
}

export interface WorkerLivenessOptions {
  filePath: string;
  /** 0 disables the watchdog; the liveness file is still written. */
  loopWatchdogMs: number;
  /** Wall clock for the liveness file's `ts` (read by the healthcheck). */
  now?: () => number;
  /**
   * Clock the watchdog measures stalls with. Defaults to a monotonic clock, so a
   * wall-clock correction can neither kill a healthy worker nor hide a stall.
   * When only `now` is injected (tests), the watchdog uses it too.
   */
  monotonicNow?: () => number;
  pid?: number;
  timers?: TimerApi;
  /** How often the watchdog checks for progress. Default: a tenth of the threshold, at least 1s. */
  checkIntervalMs?: number;
  log?: (line: Record<string, unknown>) => void;
  /** Called once when the loop has stalled; production passes the exit path. */
  onStall: (stalledForMs: number) => void;
  failureThreshold?: number;
  write?: (filePath: string, liveness: WorkerLiveness) => boolean;
  /** This process's start time; defaults to /proc/self/stat. null records none. */
  procStart?: string | null;
  /** Shared uptime clock for `up`; defaults to /proc/uptime. */
  uptimeNow?: () => number | null;
}

export function createWorkerLivenessMonitor(options: WorkerLivenessOptions): WorkerLivenessMonitor {
  const now = options.now ?? Date.now;
  const monotonicNow = options.monotonicNow ?? options.now ?? (() => performance.now());
  const timers = options.timers ?? realTimers;
  const log = options.log ?? ((line) => console.log(JSON.stringify(line)));
  const write = options.write ?? writeLiveness;
  const threshold = options.failureThreshold ?? HEARTBEAT_WRITE_FAILURE_THRESHOLD;
  const state: WorkerLiveness = {
    ts: now(),
    cycle: 0,
    pid: options.pid ?? process.pid,
    heartbeatWriteFailures: 0,
    degraded: false,
  };
  const procStart = options.procStart === undefined ? readProcStartTime('self') : options.procStart;
  if (procStart !== null) state.procStart = procStart;
  const uptimeNow = options.uptimeNow ?? (() => readUptimeMs());
  let writeFailing = false;
  const persist = () => {
    const up = uptimeNow();
    if (up === null) delete state.up;
    else state.up = up;
    const ok = write(options.filePath, state) !== false;
    if (!ok && !writeFailing) {
      writeFailing = true;
      log({ event: 'worker.liveness-write-failing', file: options.filePath, cycle: state.cycle });
    } else if (ok && writeFailing) {
      writeFailing = false;
      log({ event: 'worker.liveness-write-recovered', file: options.filePath, cycle: state.cycle });
    }
  };
  // Written immediately, so a liveness file left in the container's /tmp by the
  // previous process (the filesystem survives a restart, and pids repeat in a
  // fresh namespace) never reads as this process being stale.
  persist();
  let progressAt = monotonicNow();
  let stalled = false;
  let handle: { unref?(): unknown } | null = null;

  if (options.loopWatchdogMs > 0) {
    const checkMs = options.checkIntervalMs ?? Math.max(1000, Math.floor(options.loopWatchdogMs / 10));
    handle = timers.setInterval(() => {
      if (stalled) return;
      const stalledForMs = monotonicNow() - progressAt;
      if (stalledForMs > options.loopWatchdogMs) {
        stalled = true;
        log({
          event: 'worker.loop-watchdog-fired',
          cycle: state.cycle,
          stalledForMs,
          thresholdMs: options.loopWatchdogMs,
        });
        options.onStall(stalledForMs);
      }
    }, checkMs);
    // The watchdog must never be the thing keeping a dead process alive.
    handle.unref?.();
  }

  return {
    cycleStarted(cycle: number) {
      progressAt = monotonicNow();
      state.ts = now();
      state.cycle = cycle;
      persist();
    },
    heartbeatWriteResult(ok: boolean, error?: unknown) {
      if (ok) {
        if (state.degraded) {
          log({ event: 'worker.heartbeat-write-recovered', cycle: state.cycle, failures: state.heartbeatWriteFailures });
        }
        const changed = state.degraded || state.heartbeatWriteFailures > 0;
        state.heartbeatWriteFailures = 0;
        state.degraded = false;
        if (changed) persist();
        return;
      }
      state.heartbeatWriteFailures += 1;
      if (!state.degraded && state.heartbeatWriteFailures >= threshold) {
        state.degraded = true;
        log({
          event: 'worker.heartbeat-write-failing',
          cycle: state.cycle,
          consecutiveFailures: state.heartbeatWriteFailures,
          error: error instanceof Error ? error.message : error === undefined ? null : String(error),
        });
        persist();
      }
    },
    snapshot() {
      return { ...state };
    },
    stop() {
      if (handle) timers.clearInterval(handle);
      handle = null;
    },
  };
}

export interface ExitAfterFlushOptions {
  flush: () => Promise<void>;
  deadlineMs: number;
  exit: (code: number) => void;
  setTimer?: (handler: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Flush logs, then exit with `code`, and never wait longer than `deadlineMs`
 * for the flush: a log transport that hangs must not keep a dead worker alive.
 * Exit is called exactly once.
 *
 * The deadline timer is deliberately NOT unref'd. If the flush is pending on
 * nothing that holds the event loop, an unref'd deadline would let Node exit
 * on its own, with code 0, before `exit(code)` ran.
 */
export async function exitAfterFlush(code: number, options: ExitAfterFlushOptions): Promise<void> {
  const setTimer = options.setTimer ?? ((handler: () => void, ms: number) => setTimeout(handler, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let exited = false;
  const exitOnce = () => {
    if (exited) return;
    exited = true;
    options.exit(code);
  };
  await new Promise<void>((resolve) => {
    const timer = setTimer(() => {
      exitOnce();
      resolve();
    }, options.deadlineMs);
    options
      .flush()
      .catch(() => {})
      .finally(() => {
        clearTimer(timer);
        exitOnce();
        resolve();
      });
  });
}

/** Test-only fault injection for the runtime proof; refused in production. */
export type WorkerTestInjection = 'reject' | 'hang' | 'block' | 'empty' | null;

export function resolveWorkerTestInjection(
  env: NodeJS.ProcessEnv = process.env,
  options: { productionLike?: boolean } = {},
): WorkerTestInjection {
  const raw = env['UNIT_TALK_WORKER_TEST_INJECT']?.trim();
  if (!raw) return null;
  // productionLike comes from the loaded configuration (env files included), so
  // NODE_ENV=production set only in .env refuses the injection too.
  if (env['NODE_ENV'] === 'production' || options.productionLike === true) {
    throw new Error('UNIT_TALK_WORKER_TEST_INJECT is refused when NODE_ENV=production');
  }
  if (raw !== 'reject' && raw !== 'hang' && raw !== 'block' && raw !== 'empty') {
    throw new Error(`UNIT_TALK_WORKER_TEST_INJECT must be "reject", "hang", "block" or "empty"; got "${raw}"`);
  }
  return raw;
}
