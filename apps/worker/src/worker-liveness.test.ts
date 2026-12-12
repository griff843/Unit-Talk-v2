import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertLoopWatchdogCoversCycle,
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
  readProcStartTime,
  readUptimeMs,
  resolveWorkerTestInjection,
  shouldKillStaleWorker,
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
      procStart: null,
      uptimeNow: () => 777,
      timers: timers.api,
      onStall: () => assert.fail('must not stall'),
      log: () => {},
    });
    monitor.cycleStarted(1);
    assert.deepEqual(readLiveness(file), { ts: 5000, cycle: 1, pid: 99, heartbeatWriteFailures: 0, degraded: false, up: 777 });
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
  assert.deepEqual(writes, [0, 1], 'written at startup, then per cycle');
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
  assert.equal(resolveWorkerTestInjection({ UNIT_TALK_WORKER_TEST_INJECT: 'block' }), 'block');
  assert.equal(resolveWorkerTestInjection({ UNIT_TALK_WORKER_TEST_INJECT: 'empty' }), 'empty');
  assert.throws(() => resolveWorkerTestInjection({ UNIT_TALK_WORKER_TEST_INJECT: 'crash' }), /must be "reject", "hang", "block" or "empty"/);
  assert.throws(
    () => resolveWorkerTestInjection({ UNIT_TALK_WORKER_TEST_INJECT: 'reject', NODE_ENV: 'production' }),
    /refused when NODE_ENV=production/,
  );
});

// ---- review fixes (Astra exact-head review) --------------------------------------------

test('loop watchdog measures stalls on the monotonic clock, not the wall clock', () => {
  let wall = 0;
  let mono = 0;
  const timers = fakeTimers();
  const stalls: number[] = [];
  const monitor = createWorkerLivenessMonitor({
    filePath: '/dev/null',
    loopWatchdogMs: 60000,
    now: () => wall,
    monotonicNow: () => mono,
    timers: timers.api,
    onStall: (ms) => stalls.push(ms),
    log: () => {},
    write: () => true,
  });
  monitor.cycleStarted(1);
  wall += 3_600_000; // the wall clock jumps an hour forward
  mono += 1000;
  timers.tick();
  assert.deepEqual(stalls, [], 'a wall-clock jump must not kill a healthy worker');

  wall -= 7_200_000; // and then two hours back
  mono += 61_000;
  timers.tick();
  assert.deepEqual(stalls, [62_000], 'a backwards wall clock must not hide a real stall');
  monitor.stop();
});

test('exitAfterFlush holds the event loop until its deadline, so Node cannot exit 0 first', async () => {
  const before = activeTimeoutCount();
  const exits: number[] = [];
  const done = exitAfterFlush(1, {
    flush: () => new Promise<void>(() => {}),
    deadlineMs: 50,
    exit: (code) => exits.push(code),
  });
  assert.equal(activeTimeoutCount(), before + 1, 'the deadline timer must be ref-ed');
  await done;
  assert.deepEqual(exits, [1]);
  assert.equal(activeTimeoutCount(), before);
});

test('exitAfterFlush clears its deadline once the flush settles', async () => {
  const before = activeTimeoutCount();
  const exits: number[] = [];
  await exitAfterFlush(0, { flush: async () => {}, deadlineMs: 10_000, exit: (code) => exits.push(code) });
  assert.deepEqual(exits, [0]);
  assert.equal(activeTimeoutCount(), before, 'no deadline timer left behind');
});

function activeTimeoutCount(): number {
  return process.getActiveResourcesInfo().filter((type) => type === 'Timeout').length;
}

test('the monitor writes a fresh liveness file at startup, replacing a stale one from a previous process', () => {
  const { file, cleanup } = tmpFile();
  try {
    writeLiveness(file, live({ ts: 1, cycle: 900, pid: 22 }));
    createWorkerLivenessMonitor({
      filePath: file,
      loopWatchdogMs: 0,
      now: () => 5_000_000,
      pid: 22,
      procStart: null,
      uptimeNow: () => null,
      onStall: () => {},
      log: () => {},
    });
    assert.deepEqual(readLiveness(file), { ts: 5_000_000, cycle: 0, pid: 22, heartbeatWriteFailures: 0, degraded: false });
  } finally {
    cleanup();
  }
});

test('shouldKillStaleWorker only targets a genuinely stale worker, and only when enabled', () => {
  const on = { UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE: 'true' };
  const max = 600000;
  const t0 = 1_000_000;
  const late = t0 + max + 1;
  const same = () => '777';
  const upStale = () => max + 1;
  const rec = (overrides: Partial<WorkerLiveness> = {}) => live({ ts: t0, pid: 42, procStart: '777', up: 0, ...overrides });
  assert.equal(shouldKillStaleWorker(on, rec(), max, late, same, upStale), true);
  assert.equal(shouldKillStaleWorker({}, rec(), max, late, same, upStale), false, 'disabled');
  assert.equal(shouldKillStaleWorker({ UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE: '1' }, rec(), max, late, same, upStale), false);
  assert.equal(shouldKillStaleWorker(on, rec(), max, t0 + max, same, upStale), false, 'fresh at the boundary');
  assert.equal(shouldKillStaleWorker(on, null, max, t0, same, upStale), false, 'missing (startup)');
  assert.equal(shouldKillStaleWorker(on, rec({ degraded: true }), max, t0, same, upStale), false, 'degraded but alive');
  assert.equal(shouldKillStaleWorker(on, rec({ ts: t0 + 60_000 }), max, t0, same, upStale), false, 'future timestamp');
  assert.equal(shouldKillStaleWorker(on, rec({ pid: 1 }), max, late, same, upStale), false, 'never pid 1');
  assert.equal(shouldKillStaleWorker(on, rec({ pid: 0 }), max, late, same, upStale), false);
  assert.equal(shouldKillStaleWorker(on, rec(), max, late, same, () => max), false, 'a wall-clock step: stale by the wall clock, fresh by uptime');
  assert.equal(shouldKillStaleWorker(on, live({ ts: t0, pid: 42, procStart: '777' }), max, late, same, upStale), false, 'no uptime recorded');
  assert.equal(shouldKillStaleWorker(on, rec(), max, late, same, () => null), false, 'uptime unreadable');
});

test('shouldKillStaleWorker never kills a pid that no longer names the recorded process', () => {
  const on = { UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE: 'true' };
  const stale = live({ ts: 0, pid: 42, procStart: '777', up: 0 });
  assert.equal(shouldKillStaleWorker(on, stale, 1000, 5000, () => '778', () => 5000), false, 'pid reused by another process');
  assert.equal(shouldKillStaleWorker(on, stale, 1000, 5000, () => null, () => 5000), false, 'process gone or /proc unreadable');
  assert.equal(shouldKillStaleWorker(on, live({ ts: 0, pid: 42, up: 0 }), 1000, 5000, () => '777', () => 5000), false, 'no recorded identity');
  assert.equal(shouldKillStaleWorker(on, stale, 1000, 5000, () => '777', () => 5000), true, 'the same process, stale on both clocks');
});

test('readProcStartTime parses field 22, tolerating spaces and parentheses in the command name', () => {
  const stat = '4242 (node (my worker)) S 1 4242 4242 0 -1 4194560 100 0 0 0 5 1 0 0 20 0 11 0 98765 1000 200';
  assert.equal(readProcStartTime(4242, () => stat), '98765');
  assert.equal(readProcStartTime(4242, () => { throw new Error('ENOENT'); }), null);
  assert.equal(readProcStartTime(4242, () => '4242 (x) S'), null);
});

test('readProcStartTime identifies this process on Linux', { skip: process.platform !== 'linux' }, () => {
  const mine = readProcStartTime('self');
  assert.match(mine ?? '', /^\d+$/);
  assert.equal(readProcStartTime(process.pid), mine);
});

test('the monitor records this process\'s start time so the healthcheck can identify it', { skip: process.platform !== 'linux' }, () => {
  const { file, cleanup } = tmpFile();
  try {
    createWorkerLivenessMonitor({ filePath: file, loopWatchdogMs: 0, onStall: () => {}, log: () => {} });
    const record = readLiveness(file);
    assert.equal(record?.pid, process.pid);
    assert.equal(record?.procStart, readProcStartTime('self'));
    assert.match(record?.procStart ?? '', /^\d+$/);
  } finally {
    cleanup();
  }
});

// ---- review round 2 (Astra exact-head review of 7d26beb2c) -------------------------------

test('an explicit loop watchdog shorter than two poll intervals refuses to start', () => {
  const timing = { pollIntervalMs: 120_000, staleClaimMs: 300_000 };
  assert.throws(() => resolveLoopWatchdogMs({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '60000' }, timing), /at least twice the poll interval/);
  assert.throws(() => resolveLoopWatchdogMs({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '239999' }, timing), /at least twice the poll interval/);
  assert.equal(resolveLoopWatchdogMs({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '240000' }, timing), 240000);
});

test('readUptimeMs parses /proc/uptime and returns null when it cannot', () => {
  assert.equal(readUptimeMs(() => '12345.67 999.00\n'), 12345670);
  assert.equal(readUptimeMs(() => 'garbage'), null);
  assert.equal(readUptimeMs(() => { throw new Error('ENOENT'); }), null);
});

test('liveness writes are atomic and a failed write removes the old record instead of letting it age', () => {
  const { file, cleanup } = tmpFile();
  try {
    assert.equal(writeLiveness(file, live({ cycle: 3 })), true);
    assert.equal(readLiveness(file)?.cycle, 3);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith('.tmp')), [], 'no temp file left behind');
    // A path whose parent is a regular file cannot be written; the old record must not survive.
    const blocked = path.join(file, 'nested.json');
    assert.equal(writeLiveness(blocked, live()), false);
    fs.writeFileSync(file + '.old', 'x');
    const victim = file + '.old';
    const dirAsFile = path.join(victim, 'x.json');
    assert.equal(writeLiveness(dirAsFile, live()), false);
    assert.equal(fs.existsSync(victim), true, 'only the target path is removed, never its parent');
  } finally {
    cleanup();
  }
});

test('a failed write removes a previously good liveness file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liveness-rm-'));
  const file = path.join(dir, 'l.json');
  try {
    assert.equal(writeLiveness(file, live({ cycle: 1 })), true);
    // Make the temp path unwritable by occupying it with a directory.
    fs.mkdirSync(`${file}.${process.pid}.tmp`);
    assert.equal(writeLiveness(file, live({ cycle: 2 })), false);
    assert.equal(fs.existsSync(file), false, 'the stale record is gone, so it reads missing (never killed)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the monitor logs a failing liveness write once, and its recovery', () => {
  const lines: Array<Record<string, unknown>> = [];
  let ok = true;
  const monitor = createWorkerLivenessMonitor({
    filePath: '/unused',
    loopWatchdogMs: 0,
    onStall: () => {},
    log: (line) => lines.push(line),
    write: () => ok,
    procStart: null,
    uptimeNow: () => 1000,
  });
  ok = false;
  monitor.cycleStarted(1);
  monitor.cycleStarted(2);
  ok = true;
  monitor.cycleStarted(3);
  assert.deepEqual(lines.map((l) => l['event']), ['worker.liveness-write-failing', 'worker.liveness-write-recovered']);
  assert.equal(monitor.snapshot().up, 1000);
});

// ---- review round 3 ---------------------------------------------------------------------

test('an explicit loop watchdog must cover one full cycle of deliveries', () => {
  const cycle = { pollIntervalMs: 5000, targetCount: 3, deliveryWatchdogMs: 30_000 };
  const explicit = (v: string) => ({ UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: v });
  assert.throws(() => assertLoopWatchdogCoversCycle(explicit('60000'), 60_000, cycle), /must cover one full cycle/);
  assert.throws(() => assertLoopWatchdogCoversCycle(explicit('94999'), 94_999, cycle), /must cover one full cycle/);
  assert.doesNotThrow(() => assertLoopWatchdogCoversCycle(explicit('95000'), 95_000, cycle));
  assert.doesNotThrow(() => assertLoopWatchdogCoversCycle(explicit('0'), 0, cycle), 'disabled');
  assert.doesNotThrow(() => assertLoopWatchdogCoversCycle({}, 600_000, { ...cycle, targetCount: 30 }), 'the default is not an operator choice');
});

test('test injection is refused when the loaded configuration is production-like', () => {
  const env = { UNIT_TALK_WORKER_TEST_INJECT: 'block' };
  assert.throws(() => resolveWorkerTestInjection(env, { productionLike: true }), /refused/);
  assert.equal(resolveWorkerTestInjection(env, { productionLike: false }), 'block');
});
