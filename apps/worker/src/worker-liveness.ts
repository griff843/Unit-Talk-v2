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
 * Everything here takes its clock, timers and exit as parameters so it can be
 * tested without a real process.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
  return value;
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

/** Best-effort write. Never throws into the cycle loop. */
export function writeLiveness(filePath: string, liveness: WorkerLiveness): boolean {
  try {
    writeFileSync(filePath, JSON.stringify(liveness), 'utf8');
    return true;
  } catch {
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
  now?: () => number;
  pid?: number;
  timers?: TimerApi;
  /** How often the watchdog checks for progress. Default: a tenth of the threshold, at least 1s. */
  checkIntervalMs?: number;
  log?: (line: Record<string, unknown>) => void;
  /** Called once when the loop has stalled; production passes the exit path. */
  onStall: (stalledForMs: number) => void;
  failureThreshold?: number;
  write?: (filePath: string, liveness: WorkerLiveness) => boolean;
}

export function createWorkerLivenessMonitor(options: WorkerLivenessOptions): WorkerLivenessMonitor {
  const now = options.now ?? Date.now;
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
  let stalled = false;
  let handle: { unref?(): unknown } | null = null;

  if (options.loopWatchdogMs > 0) {
    const checkMs = options.checkIntervalMs ?? Math.max(1000, Math.floor(options.loopWatchdogMs / 10));
    handle = timers.setInterval(() => {
      if (stalled) return;
      const stalledForMs = now() - state.ts;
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
      state.ts = now();
      state.cycle = cycle;
      write(options.filePath, state);
    },
    heartbeatWriteResult(ok: boolean, error?: unknown) {
      if (ok) {
        if (state.degraded) {
          log({ event: 'worker.heartbeat-write-recovered', cycle: state.cycle, failures: state.heartbeatWriteFailures });
        }
        const changed = state.degraded || state.heartbeatWriteFailures > 0;
        state.heartbeatWriteFailures = 0;
        state.degraded = false;
        if (changed) write(options.filePath, state);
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
        write(options.filePath, state);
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
  setTimer?: (handler: () => void, ms: number) => { unref?(): unknown };
}

/**
 * Flush logs, then exit with `code`, and never wait longer than `deadlineMs`
 * for the flush: a log transport that hangs must not keep a dead worker alive.
 * Exit is called exactly once.
 */
export async function exitAfterFlush(code: number, options: ExitAfterFlushOptions): Promise<void> {
  const setTimer = options.setTimer ?? ((handler, ms) => setTimeout(handler, ms));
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
    timer.unref?.();
    options
      .flush()
      .catch(() => {})
      .finally(() => {
        exitOnce();
        resolve();
      });
  });
}

/** Test-only fault injection for the runtime proof; refused in production. */
export type WorkerTestInjection = 'reject' | 'hang' | null;

export function resolveWorkerTestInjection(env: NodeJS.ProcessEnv = process.env): WorkerTestInjection {
  const raw = env['UNIT_TALK_WORKER_TEST_INJECT']?.trim();
  if (!raw) return null;
  if (env['NODE_ENV'] === 'production') {
    throw new Error('UNIT_TALK_WORKER_TEST_INJECT is refused when NODE_ENV=production');
  }
  if (raw !== 'reject' && raw !== 'hang') {
    throw new Error(`UNIT_TALK_WORKER_TEST_INJECT must be "reject" or "hang"; got "${raw}"`);
  }
  return raw;
}
