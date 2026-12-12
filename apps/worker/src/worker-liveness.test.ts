import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_LIVENESS_FILE,
  LOOP_WATCHDOG_FLOOR_MS,
  createWorkerLivenessMonitor,
  defaultLoopWatchdogMs,
  evaluateLiveness,
  exitAfterFlush,
  readLiveness,
  resolveLivenessFile,
  resolveLivenessMaxAgeMs,
  resolveLoopWatchdogMs,
  resolveWorkerTestInjection,
  writeLiveness,
  type TimerApi,
  type WorkerLiveness,
} from './worker-liveness.js';

const timing = { pollIntervalMs: 5000, staleClaimMs: 300000 };

function tmpFile(name = 'liveness.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-liveness-'));
  return { file: path.join(dir, name), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function fakeTimers() {
  const handlers: Array<{ handler: () => void; unrefed: boolean; cleared: boolean }> = [];
  const api: TimerApi = {
    setInterval(handler) {
      const entry = { handler, unrefed: false, cleared: false };
      handlers.push(entry);
      return {
        unref() {
          entry.unrefed = true;
        },
      };
    },
    clearInterval() {
      for (const entry of handlers) entry.cleared = true;
    },
  };
  return { api, handlers, tick: () => handlers.filter((h) => !h.cleared).forEach((h) => h.handler()) };
}

const live = (overrides: Partial<WorkerLiveness> = {}): WorkerLiveness => ({
  ts: 1_000_000,
  cycle: 7,
  pid: 42,
  heartbeatWriteFailures: 0,
  degraded: false,
  ...overrides,
});

// ---- resolveLoopWatchdogMs ------------------------------------------------------------

test('loop watchdog defaults to the larger of the floor, three polls and two stale-claim windows', () => {
  assert.equal(resolveLoopWatchdogMs({}, timing), Math.max(LOOP_WATCHDOG_FLOOR_MS, 15000, 600000));
  assert.equal(resolveLoopWatchdogMs({}, { pollIntervalMs: 400_000, staleClaimMs: 1000 }), 1_200_000);
  assert.equal(resolveLoopWatchdogMs({}, { pollIntervalMs: 1000, staleClaimMs: 1000 }), LOOP_WATCHDOG_FLOOR_MS);
  assert.equal(resolveLoopWatchdogMs({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '  ' }, timing), defaultLoopWatchdogMs(timing));
});

test('loop watchdog 0 disables it and an explicit value of at least 60s is used as given', () => {
  assert.equal(resolveLoopWatchdogMs({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '0' }, timing), 0);
  assert.equal(resolveLoopWatchdogMs({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '60000' }, timing), 60000);
  assert.equal(resolveLoopWatchdogMs({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '900000' }, timing), 900000);
});

test('loop watchdog refuses unparseable or too-small values instead of guessing', () => {
  for (const raw of ['abc', '10m', '-5', '1.5', '59999', '1']) {
    assert.throws(
      () => resolveLoopWatchdogMs({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: raw }, timing),
      /UNIT_TALK_WORKER_LOOP_WATCHDOG_MS/,
      `expected refusal for ${raw}`,
    );
  }
});

test('the per-delivery watchdog variable does not configure the loop watchdog', () => {
  assert.equal(resolveLoopWatchdogMs({ UNIT_TALK_WORKER_WATCHDOG_MS: '1000' }, timing), defaultLoopWatchdogMs(timing));
});

test('healthcheck max age follows the loop watchdog settings and never turns off', () => {
  assert.equal(resolveLivenessMaxAgeMs({}), 600000);
  assert.equal(resolveLivenessMaxAgeMs({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '900000' }), 900000);
  assert.equal(resolveLivenessMaxAgeMs({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '0' }), 600000);
  assert.equal(resolveLivenessMaxAgeMs({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: 'junk' }), 600000);
  assert.equal(resolveLivenessMaxAgeMs({ UNIT_TALK_WORKER_STALE_CLAIM_MS: '500000' }), 1_000_000);
  assert.equal(resolveLivenessMaxAgeMs({ UNIT_TALK_WORKER_POLL_MS: '400000' }), 1_200_000);
});

test('liveness file defaults to the temp dir and honours its override', () => {
  assert.equal(resolveLivenessFile({}), DEFAULT_LIVENESS_FILE);
  assert.equal(resolveLivenessFile({ UNIT_TALK_WORKER_LIVENESS_FILE: ' /x/y.json ' }), '/x/y.json');
});

// ---- file round trip and evaluation -----------------------------------------------------

test('writeLiveness and readLiveness round-trip and tolerate missing or malformed files', () => {
  const { file, cleanup } = tmpFile();
  try {
    assert.equal(readLiveness(file), null);
    assert.equal(writeLiveness(file, live({ degraded: true, heartbeatWriteFailures: 4 })), true);
    assert.deepEqual(readLiveness(file), live({ degraded: true, heartbeatWriteFailures: 4 }));
    fs.writeFileSync(file, '{not json');
    assert.equal(readLiveness(file), null);
    fs.writeFileSync(file, JSON.stringify({ ts: 'x', cycle: 1, pid: 1 }));
    assert.equal(readLiveness(file), null);
    assert.equal(writeLiveness(path.join(file, 'no-such-dir', 'f.json'), live()), false);
  } finally {
    cleanup();
  }
});

test('evaluateLiveness distinguishes fresh, stale, missing, future and degraded', () => {
  const max = 600000;
  assert.equal(evaluateLiveness(null, max, 0).state, 'missing');
  assert.equal(evaluateLiveness(null, max, 0).healthy, false);

  const fresh = evaluateLiveness(live(), max, 1_000_000 + max);
  assert.equal(fresh.state, 'fresh');
  assert.equal(fresh.healthy, true);

  const stale = evaluateLiveness(live(), max, 1_000_000 + max + 1);
  assert.equal(stale.state, 'stale');
  assert.equal(stale.healthy, false);

  assert.equal(evaluateLiveness(live(), max, 999_999).state, 'stale', 'a future timestamp is not fresh');

  const degraded = evaluateLiveness(live({ degraded: true, heartbeatWriteFailures: 3 }), max, 1_000_000);
  assert.equal(degraded.state, 'degraded');
  assert.equal(degraded.healthy, false);
  assert.match(degraded.reason, /3 consecutive worker\.heartbeat writes failed/);
});

// ---- the monitor ----------------------------------------------------------------------

test('monitor writes the liveness file at every cycle start', () => {
  const { file, cleanup } = tmpFile();
  let now = 5000;
  const timers = fakeTimers();
  try {
    const monitor = createWorkerLivenessMonitor({
      filePath: file,
      loopWatchdogMs: 600000,
      now: () => now,
      pid: 99,
      timers: timers.api,
      onStall: () => assert.fail('must not stall'),
      log: () => {},
    });
    monitor.cycleStarted(1);
    assert.deepEqual(readLiveness(file), { ts: 5000, cycle: 1, pid: 99, heartbeatWriteFailures: 0, degraded: false });
    now = 9000;
    monitor.cycleStarted(2);
    assert.equal(readLiveness(file)?.ts, 9000);
    assert.equal(readLiveness(file)?.cycle, 2);
    monitor.stop();
  } finally {
    cleanup();
  }
});

test('loop watchdog fires once when no cycle starts within the threshold, and its timer is unref-ed', () => {
  let now = 0;
  const timers = fakeTimers();
  const stalls: number[] = [];
  const lines: Array<Record<string, unknown>> = [];
  const monitor = createWorkerLivenessMonitor({
    filePath: '/dev/null',
    loopWatchdogMs: 60000,
    now: () => now,
    timers: timers.api,
    onStall: (ms) => stalls.push(ms),
    log: (line) => lines.push(line),
    write: () => true,
  });
  assert.equal(timers.handlers.length, 1);
  assert.equal(timers.handlers[0]!.unrefed, true, 'the watchdog must not keep the process alive');

  monitor.cycleStarted(1);
  now = 60000;
  timers.tick();
  assert.deepEqual(stalls, [], 'exactly at the threshold is still alive');

  now = 60001;
  timers.tick();
  timers.tick();
  assert.deepEqual(stalls, [60001]);
  assert.equal(lines.filter((l) => l['event'] === 'worker.loop-watchdog-fired').length, 1);
  monitor.stop();
  assert.equal(timers.handlers[0]!.cleared, true);
});

test('loop watchdog does not fire while cycles keep starting', () => {
  let now = 0;
  const timers = fakeTimers();
  const monitor = createWorkerLivenessMonitor({
    filePath: '/dev/null',
    loopWatchdogMs: 60000,
    now: () => now,
    timers: timers.api,
    onStall: () => assert.fail('must not stall'),
    log: () => {},
    write: () => true,
  });
  for (let cycle = 1; cycle <= 20; cycle += 1) {
    now += 50000;
    monitor.cycleStarted(cycle);
    timers.tick();
  }
  monitor.stop();
});

test('a disabled loop watchdog starts no timer but still writes liveness', () => {
  const timers = fakeTimers();
  const writes: number[] = [];
  const monitor = createWorkerLivenessMonitor({
    filePath: '/dev/null',
    loopWatchdogMs: 0,
    timers: timers.api,
    onStall: () => assert.fail('must not stall'),
    log: () => {},
    write: (_f, l) => {
      writes.push(l.cycle);
      return true;
    },
  });
  monitor.cycleStarted(1);
  assert.equal(timers.handlers.length, 0);
  assert.deepEqual(writes, [1]);
});

test('repeated heartbeat write failures mark the worker degraded and log once; a success clears it', () => {
  const lines: Array<Record<string, unknown>> = [];
  const written: WorkerLiveness[] = [];
  const monitor = createWorkerLivenessMonitor({
    filePath: '/dev/null',
    loopWatchdogMs: 0,
    log: (line) => lines.push(line),
    onStall: () => {},
    write: (_f, l) => {
      written.push({ ...l });
      return true;
    },
  });
  monitor.cycleStarted(1);
  monitor.heartbeatWriteResult(false, new Error('fetch failed'));
  monitor.heartbeatWriteResult(false, new Error('fetch failed'));
  assert.equal(monitor.snapshot().degraded, false, 'two failures are below the threshold');
  monitor.heartbeatWriteResult(false, new Error('fetch failed'));
  monitor.heartbeatWriteResult(false, new Error('fetch failed'));
  monitor.heartbeatWriteResult(false, new Error('fetch failed'));

  const failing = lines.filter((l) => l['event'] === 'worker.heartbeat-write-failing');
  assert.equal(failing.length, 1, 'logged once, not every cycle');
  assert.equal(failing[0]!['consecutiveFailures'], 3);
  assert.equal(failing[0]!['error'], 'fetch failed');
  assert.equal(monitor.snapshot().degraded, true);
  assert.equal(monitor.snapshot().heartbeatWriteFailures, 5);
  assert.equal(written.at(-1)?.degraded, true, 'the degraded state reaches the liveness file');

  monitor.heartbeatWriteResult(true);
  assert.equal(monitor.snapshot().degraded, false);
  assert.equal(monitor.snapshot().heartbeatWriteFailures, 0);
  assert.equal(written.at(-1)?.degraded, false);
  assert.equal(lines.filter((l) => l['event'] === 'worker.heartbeat-write-recovered').length, 1);
});

test('a heartbeat failure streak broken by a success does not reach degraded', () => {
  const monitor = createWorkerLivenessMonitor({
    filePath: '/dev/null',
    loopWatchdogMs: 0,
    log: () => {},
    onStall: () => {},
    write: () => true,
  });
  for (let i = 0; i < 10; i += 1) {
    monitor.heartbeatWriteResult(false);
    monitor.heartbeatWriteResult(false);
    monitor.heartbeatWriteResult(true);
  }
  assert.equal(monitor.snapshot().degraded, false);
});

// ---- exitAfterFlush -------------------------------------------------------------------

test('exitAfterFlush exits with the code after the flush settles', async () => {
  const order: string[] = [];
  await exitAfterFlush(1, {
    flush: async () => {
      order.push('flush');
    },
    deadlineMs: 1000,
    exit: (code) => order.push(`exit:${code}`),
  });
  assert.deepEqual(order, ['flush', 'exit:1']);
});

test('exitAfterFlush exits by its deadline when the flush never settles, exactly once', async () => {
  const exits: number[] = [];
  let fire: (() => void) | undefined;
  const done = exitAfterFlush(1, {
    flush: () => new Promise<void>(() => {}),
    deadlineMs: 3000,
    exit: (code) => exits.push(code),
    setTimer: (handler) => {
      fire = handler;
      return {};
    },
  });
  assert.deepEqual(exits, []);
  fire!();
  await done;
  fire!();
  assert.deepEqual(exits, [1]);
});

test('exitAfterFlush still exits when the flush rejects', async () => {
  const exits: number[] = [];
  await exitAfterFlush(1, {
    flush: () => Promise.reject(new Error('loki down')),
    deadlineMs: 1000,
    exit: (code) => exits.push(code),
  });
  assert.deepEqual(exits, [1]);
});

// ---- test injection -------------------------------------------------------------------

test('worker test injection is off by default, validated, and refused in production', () => {
  assert.equal(resolveWorkerTestInjection({}), null);
  assert.equal(resolveWorkerTestInjection({ UNIT_TALK_WORKER_TEST_INJECT: 'reject' }), 'reject');
  assert.equal(resolveWorkerTestInjection({ UNIT_TALK_WORKER_TEST_INJECT: 'hang' }), 'hang');
  assert.throws(() => resolveWorkerTestInjection({ UNIT_TALK_WORKER_TEST_INJECT: 'crash' }), /must be "reject" or "hang"/);
  assert.throws(
    () => resolveWorkerTestInjection({ UNIT_TALK_WORKER_TEST_INJECT: 'reject', NODE_ENV: 'production' }),
    /refused when NODE_ENV=production/,
  );
});
