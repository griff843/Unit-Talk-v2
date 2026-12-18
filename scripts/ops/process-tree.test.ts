import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import {
  PARENT_TERMINATION_SIGNALS,
  killProcessTree,
  runBoundedCommand,
  type ParentProcessLike,
} from './process-tree.js';

// The fixture is a child that spawns a long-lived grandchild which ignores
// SIGTERM/SIGINT, records both pids, and then never exits on its own. It is
// written to a temp dir at test time so no fixture file lives in the repo.
const FIXTURE_SOURCE = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const pidFile = process.argv[2];
const grandchild = spawn(process.execPath, ['-e', "for (const s of ['SIGTERM','SIGINT','SIGHUP']) { try { process.on(s, () => {}); } catch {} } setInterval(() => {}, 1000);"], { stdio: 'ignore' });
fs.writeFileSync(pidFile, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
setInterval(() => {}, 1000);
`;

function makeFixture(): { dir: string; script: string; pidFile: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-tree-test-'));
  const script = path.join(dir, 'spawn-grandchild.cjs');
  fs.writeFileSync(script, FIXTURE_SOURCE, 'utf8');
  return { dir, script, pidFile: path.join(dir, 'pids.json') };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

function readPids(pidFile: string): { child: number; grandchild: number } | null {
  try {
    return JSON.parse(fs.readFileSync(pidFile, 'utf8')) as { child: number; grandchild: number };
  } catch {
    return null;
  }
}

/** Direct-child-only kill: what spawnSync's own timeout does. Used as the control. */
function killDirectChildOnly(pid: number, platform: NodeJS.Platform): string | null {
  if (platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true });
    return null;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
  return null;
}

function cleanup(pids: { child: number; grandchild: number } | null, dir: string): void {
  for (const pid of pids ? [pids.child, pids.grandchild] : []) {
    if (isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // best effort
      }
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

// The fixture is launched by bare `node` (resolved on PATH), matching how
// preflight launches `pnpm`; on win32 this goes through `cmd.exe /d /s /c`.
const NODE = 'node';

test('runBoundedCommand: on timeout the whole tree, grandchild included, is killed', async () => {
  const fixture = makeFixture();
  let pids: { child: number; grandchild: number } | null = null;
  try {
    const run = runBoundedCommand(NODE, [fixture.script, fixture.pidFile], { timeoutMs: 4_000 });
    assert.ok(await waitFor(() => readPids(fixture.pidFile) !== null, 4_000), 'fixture should record its pids');
    pids = readPids(fixture.pidFile)!;
    assert.ok(isAlive(pids.grandchild), 'grandchild should be running before the timeout');

    const result = await run;
    assert.equal(result.timedOut, true);
    assert.equal(result.ok, false);
    assert.match(result.detail, /timed out after \d+s; process tree killed/);

    assert.ok(
      await waitFor(() => !isAlive(pids!.grandchild), 5_000),
      `grandchild pid ${pids.grandchild} must be gone after the timeout`,
    );
    assert.ok(await waitFor(() => !isAlive(pids!.child), 5_000), `child pid ${pids.child} must be gone`);
  } finally {
    cleanup(pids, fixture.dir);
  }
});

test('control: killing only the direct child leaves the grandchild alive (the fixture really orphans)', async () => {
  const fixture = makeFixture();
  let pids: { child: number; grandchild: number } | null = null;
  try {
    const run = runBoundedCommand(NODE, [fixture.script, fixture.pidFile], {
      timeoutMs: 4_000,
      postKillGraceMs: 500,
      deps: { killTree: killDirectChildOnly },
    });
    assert.ok(await waitFor(() => readPids(fixture.pidFile) !== null, 4_000), 'fixture should record its pids');
    pids = readPids(fixture.pidFile)!;
    const result = await run;
    assert.equal(result.timedOut, true);
    // Give a (wrongly) killed grandchild time to disappear before asserting it did not.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(isAlive(pids.grandchild), true, 'a direct-only kill must leave the grandchild running');
  } finally {
    cleanup(pids, fixture.dir);
  }
});

test('runBoundedCommand: a command that finishes in time is not killed', async () => {
  const result = await runBoundedCommand(NODE, ['-e', 'process.stdout.write("hello")'], { timeoutMs: 20_000 });
  assert.equal(result.timedOut, false);
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'hello');
});

test('runBoundedCommand: a non-zero exit is a failure, not a timeout', async () => {
  const result = await runBoundedCommand(NODE, ['-e', 'process.exit(3)'], { timeoutMs: 20_000 });
  assert.equal(result.timedOut, false);
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 3);
});

// ── injected (no real processes) ────────────────────────────────────────────

class FakeStream extends EventEmitter {
  destroyed = false;
  destroy(): void {
    this.destroyed = true;
  }
}

class FakeChild extends EventEmitter {
  pid = 4242;
  stdout = new FakeStream();
  stderr = new FakeStream();
  unrefed = false;
  unref(): void {
    this.unrefed = true;
  }
}

class FakeParent extends EventEmitter {
  readonly pid = 9999;
  readonly raised: Array<{ pid: number; signal: string | undefined }> = [];
  kill(pid: number, signal?: NodeJS.Signals): boolean {
    this.raised.push({ pid, signal });
    return true;
  }
}

function asParent(parent: FakeParent): ParentProcessLike {
  return parent as unknown as ParentProcessLike;
}

function fakeTimers() {
  const pending: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  return {
    pending,
    setTimeout: (fn: () => void, ms: number) => {
      const entry = { fn, ms, cleared: false };
      pending.push(entry);
      return entry;
    },
    clearTimeout: (handle: unknown) => {
      (handle as { cleared: boolean }).cleared = true;
    },
    fire(index: number) {
      const entry = pending[index]!;
      if (!entry.cleared) entry.fn();
    },
  };
}

test('injected: posix spawns detached and kills the tree via the injected killTree on timeout', async () => {
  const child = new FakeChild();
  const timers = fakeTimers();
  const spawnCalls: Array<{ command: string; args: string[]; detached: unknown }> = [];
  const killed: Array<{ pid: number; platform: string }> = [];
  const run = runBoundedCommand('pnpm', ['test'], {
    timeoutMs: 1_000,
    deps: {
      platform: 'linux',
      spawn: (command, args, options) => {
        spawnCalls.push({ command, args, detached: options.detached });
        return child as unknown as ChildProcess;
      },
      killTree: (pid, platform) => {
        killed.push({ pid, platform });
        return null;
      },
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      parent: asParent(new FakeParent()),
    },
  });
  assert.deepEqual(spawnCalls, [{ command: 'pnpm', args: ['test'], detached: true }]);
  timers.fire(0);
  assert.deepEqual(killed, [{ pid: 4242, platform: 'linux' }]);
  child.emit('close', null);
  const result = await run;
  assert.equal(result.timedOut, true);
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, null);
});

test('injected: win32 runs through cmd.exe and resolves after the grace period even without close', async () => {
  const child = new FakeChild();
  const timers = fakeTimers();
  let spawned: { command: string; args: string[] } | null = null;
  const run = runBoundedCommand('pnpm', ['type-check'], {
    timeoutMs: 1_000,
    postKillGraceMs: 10,
    deps: {
      platform: 'win32',
      spawn: (command, args) => {
        spawned = { command, args };
        return child as unknown as ChildProcess;
      },
      killTree: () => 'taskkill exited 1: access denied',
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      parent: asParent(new FakeParent()),
    },
  });
  assert.deepEqual(spawned, { command: 'cmd.exe', args: ['/d', '/s', '/c', 'pnpm', 'type-check'] });
  timers.fire(0); // timeout
  timers.fire(1); // post-kill grace: a surviving pipe holder must not hang the runner
  const result = await run;
  assert.equal(result.timedOut, true);
  assert.match(result.detail, /kill reported: taskkill exited 1/);
  // Grace expiry must drop every handle that would keep the CLI alive.
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.equal(child.unrefed, true);
  assert.match(result.detail, /stdout\/stderr destroyed and child unref'd/);
});

test('killProcessTree: an already-gone pid is not an error', () => {
  // Spawn and reap a short-lived process so its pid is (almost certainly) free.
  const done = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(done.status, 0);
  assert.equal(killProcessTree(done.pid!), null);
});

// ── parent termination (P1) ─────────────────────────────────────────────────

function startInjectedRun(parent: FakeParent, killed: string[]) {
  const child = new FakeChild();
  const timers = fakeTimers();
  const run = runBoundedCommand('pnpm', ['test'], {
    timeoutMs: 60_000,
    deps: {
      platform: 'linux',
      spawn: () => child as unknown as ChildProcess,
      killTree: (pid) => {
        killed.push(`kill-tree:${pid}`);
        return null;
      },
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      parent: asParent(parent),
    },
  });
  return { child, run };
}

/** Mirrors verify-semaphore's installVerifySlotReleaseHandlers: release, remove self, re-raise. */
function installSlotReleaseLike(parent: FakeParent, signal: NodeJS.Signals, events: string[]): void {
  const handler = (): void => {
    events.push('release');
    parent.removeListener(signal, handler);
    parent.kill(parent.pid, signal);
  };
  parent.on(signal, handler);
}

for (const signal of PARENT_TERMINATION_SIGNALS) {
  test(`parent ${signal}: the tree is killed BEFORE the pre-installed slot release, and the signal is not swallowed`, async () => {
    const parent = new FakeParent();
    const events: string[] = [];
    // The slot-release handler is installed first (acquire happens before spawn).
    installSlotReleaseLike(parent, signal, events);
    const { child, run } = startInjectedRun(parent, events);

    parent.emit(signal);

    assert.deepEqual(events, ['kill-tree:4242', 'release']);
    // Exactly one re-raise, by the slot-release handler; ours did not double it.
    assert.deepEqual(parent.raised, [{ pid: 9999, signal }]);
    assert.equal(parent.listenerCount(signal), 0, 'both handlers removed themselves');
    child.emit('close', null);
    await run;
  });
}

test('PARENT_TERMINATION_SIGNALS covers every signal on which verify-semaphore releases the slot', () => {
  const source = fs.readFileSync(new URL('./verify-semaphore.ts', import.meta.url), 'utf8');
  const match = /installVerifySlotReleaseHandlers[\s\S]*?const signals: NodeJS\.Signals\[\] = \[([^\]]*)\]/.exec(source);
  assert.ok(match, 'verify-semaphore release-signal list not found');
  const releaseSignals = [...match[1].matchAll(/'([A-Z]+)'/g)].map((m) => m[1]);
  assert.ok(releaseSignals.length > 0);
  for (const signal of releaseSignals) {
    assert.ok(
      (PARENT_TERMINATION_SIGNALS as readonly string[]).includes(signal),
      `${signal} releases the verify slot but does not kill the baseline tree first`,
    );
  }
});

test('parent SIGINT with no other listener: the runner re-raises it itself so the default exit still happens', async () => {
  const parent = new FakeParent();
  const killed: string[] = [];
  const { child, run } = startInjectedRun(parent, killed);
  parent.emit('SIGINT');
  assert.deepEqual(killed, ['kill-tree:4242']);
  assert.deepEqual(parent.raised, [{ pid: 9999, signal: 'SIGINT' }]);
  child.emit('close', null);
  await run;
});

test('parent exit while the child is live kills the tree', async () => {
  const parent = new FakeParent();
  const killed: string[] = [];
  const { child, run } = startInjectedRun(parent, killed);
  parent.emit('exit', 0);
  assert.deepEqual(killed, ['kill-tree:4242']);
  assert.deepEqual(parent.raised, [], 'exit is not re-raised');
  child.emit('close', null);
  await run;
});

test('parent uncaught exception: the tree is killed by the monitor BEFORE an uncaughtException slot release runs', async () => {
  const parent = new FakeParent();
  const events: string[] = [];
  // verify-semaphore's uncaughtException handler releases the slot and rethrows,
  // which ends Node without emitting 'exit'. Node emits the monitor event first.
  parent.on('uncaughtException', () => events.push('release'));
  const { child, run } = startInjectedRun(parent, events);
  const error = new Error('boom');
  parent.emit('uncaughtExceptionMonitor', error, 'uncaughtException');
  parent.emit('uncaughtException', error);
  assert.deepEqual(events, ['kill-tree:4242', 'release']);
  assert.equal(parent.listenerCount('uncaughtExceptionMonitor'), 0, 'monitor removed itself');
  child.emit('close', null);
  await run;
});

test('parent handlers are deregistered once the child finishes, and a later signal kills nothing', async () => {
  const parent = new FakeParent();
  const killed: string[] = [];
  const { child, run } = startInjectedRun(parent, killed);
  for (const event of [...PARENT_TERMINATION_SIGNALS, 'exit', 'uncaughtExceptionMonitor']) {
    assert.equal(parent.listenerCount(event), 1, `${event} handler installed while the child is live`);
  }
  child.emit('close', 0);
  const result = await run;
  assert.equal(result.ok, true);
  for (const event of [...PARENT_TERMINATION_SIGNALS, 'exit', 'uncaughtExceptionMonitor']) {
    assert.equal(parent.listenerCount(event), 0, `${event} handler removed after close`);
  }
  assert.deepEqual(killed, []);
});

// ── real-process drivers (P1 on POSIX, P2 everywhere) ───────────────────────

const TSX_CLI = createRequire(path.join(process.cwd(), 'noop.js')).resolve('tsx/cli');
const TSX_LOADER_URL = pathToFileURL(createRequire(path.join(process.cwd(), 'noop.js')).resolve('tsx')).href;
const PROCESS_TREE_URL = pathToFileURL(path.join(process.cwd(), 'scripts', 'ops', 'process-tree.ts')).href;

// Runs the orphaning fixture under runBoundedCommand in its own node process,
// with the real `process` as parent, and writes the result to a file.
const DRIVER_SOURCE = `
import fs from 'node:fs';
// process-tree.ts may load as CommonJS (no "type": "module"), so take the
// named export from whichever shape the loader produced.
const loaded = await import(${JSON.stringify(PROCESS_TREE_URL)});
const { runBoundedCommand } = loaded.runBoundedCommand ? loaded : loaded.default;
const [mode, fixture, pidFile, resultFile] = process.argv.slice(2);
const refuse = mode === 'refuse-kill';
if (mode === 'throw') {
  // Mirrors verify-semaphore's uncaughtException handler: release, then rethrow.
  const releaseLike = (error) => {
    fs.writeFileSync(resultFile + '.released', 'released');
    process.removeListener('uncaughtException', releaseLike);
    throw error;
  };
  process.on('uncaughtException', releaseLike);
  void runBoundedCommand('node', [fixture, pidFile], { timeoutMs: 600_000, postKillGraceMs: 500 });
  const until = Date.now() + 15_000;
  const ready = () => { try { return fs.readFileSync(pidFile, 'utf8').trim().split(/s+/).length >= 2; } catch { return false; } };
  while (!ready() && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  setTimeout(() => { throw new Error('boom (injected uncaught exception)'); }, 0);
  await new Promise(() => {});
}
const result = await runBoundedCommand('node', [fixture, pidFile], {
  timeoutMs: refuse ? 2_000 : 600_000,
  postKillGraceMs: 500,
  deps: refuse ? { killTree: () => 'kill refused (injected)' } : {},
});
fs.writeFileSync(resultFile, JSON.stringify(result));
`;

function startDriver(mode: 'refuse-kill' | 'long' | 'throw') {
  const fixture = makeFixture();
  const driver = path.join(fixture.dir, 'driver.mts');
  const resultFile = path.join(fixture.dir, 'result.json');
  fs.writeFileSync(driver, DRIVER_SOURCE, 'utf8');
  // Load tsx as a loader (`--import`), not through the tsx CLI: the CLI is a
  // wrapper process that relays a signal to its child and then exits with
  // 128+n itself, which would hide how the driver really terminated.
  const proc = spawn(process.execPath, ['--import', TSX_LOADER_URL, driver, mode, fixture.script, fixture.pidFile, resultFile], {
    cwd: process.cwd(),
    stdio: 'ignore',
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    proc.on('exit', (code, signal) => resolve({ code, signal }));
  });
  return { fixture, proc, exited, resultFile };
}

async function withinMs<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let handle: NodeJS.Timeout | undefined;
  const timer = new Promise<'timeout'>((resolve) => {
    handle = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    return await Promise.race([promise, timer]);
  } finally {
    clearTimeout(handle);
  }
}

test('grace expiry really bounds the CLI: with the tree kill refused, the parent process still exits', async () => {
  const { fixture, proc, exited, resultFile } = startDriver('refuse-kill');
  let pids: { child: number; grandchild: number } | null = null;
  try {
    assert.ok(await waitFor(() => readPids(fixture.pidFile) !== null, 15_000), 'fixture should record its pids');
    pids = readPids(fixture.pidFile)!;
    const outcome = await withinMs(exited, 30_000);
    assert.notEqual(outcome, 'timeout', 'the driver must exit even though its child tree was never killed');
    assert.deepEqual(outcome, { code: 0, signal: null });
    const result = JSON.parse(fs.readFileSync(resultFile, 'utf8')) as { timedOut: boolean; detail: string };
    assert.equal(result.timedOut, true);
    assert.match(result.detail, /kill refused \(injected\)/);
    assert.match(result.detail, /stdout\/stderr destroyed and child unref'd/);
    assert.equal(isAlive(pids.grandchild), true, 'the refused kill really left the tree running');
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    if (pids) killProcessTree(pids.child);
    cleanup(pids, fixture.dir);
  }
});

test('real process: an uncaught exception whose handler releases and rethrows still kills the baseline tree', async () => {
  const { fixture, proc, exited, resultFile } = startDriver('throw');
  let pids: { child: number; grandchild: number } | null = null;
  try {
    assert.ok(await waitFor(() => readPids(fixture.pidFile) !== null, 15_000), 'fixture should record its pids');
    pids = readPids(fixture.pidFile)!;
    const outcome = await withinMs(exited, 20_000);
    assert.notEqual(outcome, 'timeout', 'the driver must terminate on the uncaught exception');
    assert.notDeepEqual(outcome, { code: 0, signal: null }, 'an uncaught exception is not a clean exit');
    assert.equal(fs.existsSync(resultFile + '.released'), true, 'the release-and-rethrow handler ran');
    assert.ok(await waitFor(() => !isAlive(pids!.grandchild), 5_000), 'grandchild must be gone');
    assert.ok(await waitFor(() => !isAlive(pids!.child), 5_000), 'child must be gone');
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    if (pids) killProcessTree(pids.child);
    cleanup(pids, fixture.dir);
  }
});

// A real Ctrl-C cannot be reproduced on win32: process.kill(pid, 'SIGINT')
// there terminates the target unconditionally without running its handlers,
// and console control events cannot be sent to a windowless child. The
// injected tests above cover the handler logic on every platform.
test(
  'POSIX: SIGINT to the parent kills the detached baseline group before the parent dies',
  { skip: process.platform === 'win32' ? 'real signal delivery to handlers is not possible on win32' : false },
  async () => {
    const { fixture, proc, exited } = startDriver('long');
    let pids: { child: number; grandchild: number } | null = null;
    try {
      assert.ok(await waitFor(() => readPids(fixture.pidFile) !== null, 15_000), 'fixture should record its pids');
      pids = readPids(fixture.pidFile)!;
      proc.kill('SIGINT');
      const outcome = await withinMs(exited, 15_000);
      assert.notEqual(outcome, 'timeout', 'the parent must still terminate on SIGINT');
      assert.deepEqual(outcome, { code: null, signal: 'SIGINT' });
      assert.ok(await waitFor(() => !isAlive(pids!.grandchild), 5_000), 'grandchild must be gone');
      assert.ok(await waitFor(() => !isAlive(pids!.child), 5_000), 'child must be gone');
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      cleanup(pids, fixture.dir);
    }
  },
);

// ── production-shaped deep tree and Windows escape probes ───────────────────
//
// Every level records {pid, ppid} to <dir>/<name>.json so the test can check
// each PID afterwards. Levels ignore SIGTERM/SIGINT/SIGHUP.

const LEVEL_PRELUDE = `
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const dir = process.argv[2];
function rec(name, extra) {
  fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify({ pid: process.pid, ppid: process.ppid, ...(extra || {}) }));
}
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) { try { process.on(s, () => {}); } catch {} }
setInterval(() => {}, 1000);
`;

function writeLevel(dir: string, name: string, body: string): string {
  const file = path.join(dir, `${name}.cjs`);
  fs.writeFileSync(file, LEVEL_PRELUDE + body, 'utf8');
  return file;
}

function readRecord(dir: string, name: string): { pid: number; ppid: number; workerThreadId?: number } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')) as {
      pid: number;
      ppid: number;
      workerThreadId?: number;
    };
  } catch {
    return null;
  }
}

function forceKill(pids: number[]): void {
  for (const pid of pids) {
    if (isAlive(pid)) {
      killProcessTree(pid);
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
  }
}

/**
 * cmd.exe (runBoundedCommand, win32) -> node "shim" -> cmd.exe /d /s /c (win32; sh -c on
 * POSIX) -> node "tsx-like" -> node "runner" -> node "deepest" (+ one worker_threads Worker).
 */
function writeDeepTree(dir: string): string {
  const deepest = writeLevel(
    dir,
    'deepest',
    `
const { Worker } = require('node:worker_threads');
const worker = new Worker("const { parentPort, threadId } = require('node:worker_threads'); setInterval(() => {}, 1000); parentPort.postMessage(threadId);", { eval: true });
worker.on('message', (threadId) => rec('deepest', { workerThreadId: threadId }));
`,
  );
  const runner = writeLevel(
    dir,
    'runner',
    `rec('runner'); spawn(process.execPath, [${JSON.stringify(deepest)}, dir], { stdio: 'ignore' });`,
  );
  const tsxLike = writeLevel(
    dir,
    'tsxlike',
    `rec('tsxlike'); spawn(process.execPath, [${JSON.stringify(runner)}, dir], { stdio: 'ignore' });`,
  );
  return writeLevel(
    dir,
    'shim',
    `
rec('shim');
const tsxLike = ${JSON.stringify(tsxLike)};
if (process.platform === 'win32') {
  spawn('cmd.exe', ['/d', '/s', '/c', 'node', tsxLike, dir], { stdio: 'ignore', windowsHide: true });
} else {
  spawn('/bin/sh', ['-c', 'node "' + tsxLike + '" "' + dir + '"'], { stdio: 'ignore' });
}
`,
  );
}

// Runs a script under runBoundedCommand in a separate node process with the
// real `process` as parent, records when the promise resolved, then lets the
// event loop drain: the process must exit on its own.
const TREE_DRIVER_SOURCE = `
import fs from 'node:fs';
const loaded = await import(${JSON.stringify(PROCESS_TREE_URL)});
const { runBoundedCommand } = loaded.runBoundedCommand ? loaded : loaded.default;
const [script, dir, timeoutMs, resultFile] = process.argv.slice(2);
const result = await runBoundedCommand('node', [script, dir], { timeoutMs: Number(timeoutMs), postKillGraceMs: 2_000 });
fs.writeFileSync(resultFile, JSON.stringify({ ...result, resolvedAt: Date.now() }));
`;

test('deep production-shaped tree: every PID (cmd.exe levels, 4 node levels, Worker host) is gone and the driver exits promptly', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-tree-deep-'));
  const shim = writeDeepTree(dir);
  const driver = path.join(dir, 'tree-driver.mts');
  const resultFile = path.join(dir, 'result.json');
  fs.writeFileSync(driver, TREE_DRIVER_SOURCE, 'utf8');
  const proc = spawn(process.execPath, [TSX_CLI, driver, shim, dir, '12000', resultFile], {
    cwd: process.cwd(),
    stdio: 'ignore',
  });
  let exitedAt = 0;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    proc.on('exit', (code, signal) => {
      exitedAt = Date.now();
      resolve({ code, signal });
    });
  });
  const chain: number[] = [];
  try {
    assert.ok(
      await waitFor(() => readRecord(dir, 'deepest') !== null, 11_000),
      'the whole chain, down to the Worker in the deepest process, must start before the timeout',
    );
    const shimRec = readRecord(dir, 'shim')!;
    const tsxRec = readRecord(dir, 'tsxlike')!;
    const runnerRec = readRecord(dir, 'runner')!;
    const deepestRec = readRecord(dir, 'deepest')!;
    assert.equal(typeof deepestRec.workerThreadId, 'number', 'the deepest process hosts a live Worker');
    assert.equal(runnerRec.ppid, tsxRec.pid);
    assert.equal(deepestRec.ppid, runnerRec.pid);
    if (process.platform === 'win32') {
      // shim's parent is runBoundedCommand's cmd.exe; tsxlike's parent is the inner cmd.exe.
      chain.push(shimRec.ppid, tsxRec.ppid);
      assert.notEqual(tsxRec.ppid, shimRec.pid, 'an explicit cmd.exe level sits between shim and tsxlike');
    }
    chain.push(shimRec.pid, tsxRec.pid, runnerRec.pid, deepestRec.pid);
    for (const pid of chain) assert.ok(isAlive(pid), `pid ${pid} alive before the timeout`);

    const outcome = await withinMs(exited, 30_000);
    assert.notEqual(outcome, 'timeout', 'the driver must exit on its own');
    assert.deepEqual(outcome, { code: 0, signal: null });
    const result = JSON.parse(fs.readFileSync(resultFile, 'utf8')) as {
      timedOut: boolean;
      detail: string;
      resolvedAt: number;
    };
    assert.equal(result.timedOut, true, 'the bounded promise resolved as a timeout');
    assert.doesNotMatch(result.detail, /kill reported/, 'the tree kill reported no failure');
    assert.ok(exitedAt - result.resolvedAt < 3_000, `driver exited ${exitedAt - result.resolvedAt}ms after resolve`);
    for (const pid of chain) {
      assert.ok(await waitFor(() => !isAlive(pid), 5_000), `pid ${pid} in the chain must be gone`);
    }
    t.diagnostic(`chain pids (all gone): ${chain.join(' ')}; worker threadId ${deepestRec.workerThreadId}; driver exit ${exitedAt - result.resolvedAt}ms after resolve`);
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    forceKill(chain);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Run a probe tree under runBoundedCommand; return whether the escapee survived the tree kill. */
async function runEscapeProbe(
  dir: string,
  root: string,
  t: { diagnostic(message: string): void },
): Promise<{ escapee: number; survived: boolean; root: number }> {
  const run = runBoundedCommand(NODE, [root, dir], { timeoutMs: 6_000, postKillGraceMs: 1_000 });
  assert.ok(await waitFor(() => readRecord(dir, 'escapee') !== null, 5_500), 'escapee must start before the timeout');
  const escapee = readRecord(dir, 'escapee')!.pid;
  const rootPid = readRecord(dir, 'root')!.pid;
  assert.ok(isAlive(escapee), 'escapee alive before the timeout');
  const result = await run;
  assert.equal(result.timedOut, true);
  // Let a killed process disappear before deciding it survived.
  const gone = await waitFor(() => !isAlive(escapee), 3_000);
  assert.ok(await waitFor(() => !isAlive(rootPid), 3_000), 'the probe root itself is always killed');
  t.diagnostic(`root pid ${rootPid} killed; escapee pid ${escapee} ${gone ? 'killed' : 'SURVIVED'}`);
  return { escapee, survived: !gone, root: rootPid };
}

const WIN_ONLY = process.platform === 'win32' ? false : 'Windows escape probe; POSIX process-group semantics differ (see work order)';

test('escape probe (win32) 1a: detached+windowsHide child of a LIVE parent is still killed', { skip: WIN_ONLY }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-tree-probe-'));
  let escapee = 0;
  try {
    const leaf = writeLevel(dir, 'leaf', `rec('escapee');`);
    const root = writeLevel(
      dir,
      'root',
      `rec('root'); spawn(process.execPath, [${JSON.stringify(leaf)}, dir], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();`,
    );
    const outcome = await runEscapeProbe(dir, root, t);
    escapee = outcome.escapee;
    assert.equal(outcome.survived, false, 'taskkill /T follows the parent PID even for a DETACHED_PROCESS child');
  } finally {
    forceKill([escapee]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('KNOWN LIMITATION (win32) 1b: a descendant launched via `cmd /c start /b` survives the tree kill', { skip: WIN_ONLY }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-tree-probe-'));
  let escapee = 0;
  try {
    const leaf = writeLevel(dir, 'leaf', `rec('escapee');`);
    const root = writeLevel(
      dir,
      'root',
      `rec('root'); spawn('cmd.exe', ['/d', '/s', '/c', '"start "" /b node "' + ${JSON.stringify(leaf)} + '" "' + dir + '""'], { windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore' });`,
    );
    const outcome = await runEscapeProbe(dir, root, t);
    escapee = outcome.escapee;
    // Documents the limitation: `start` returns at once, so the escapee's parent
    // PID names a dead cmd.exe and taskkill /T cannot reach it from the root.
    assert.equal(outcome.survived, true, 'documented: start /b breaks the parent-PID chain');
  } finally {
    forceKill([escapee]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeOrphanProbe(dir: string, detachedLeaf: boolean): string {
  const leaf = writeLevel(dir, 'leaf', `rec('escapee');`);
  const mid = writeLevel(
    dir,
    'mid',
    `rec('mid'); const c = spawn(process.execPath, [${JSON.stringify(leaf)}, dir], { stdio: 'ignore', detached: ${detachedLeaf}, windowsHide: true }); c.unref(); const t = setInterval(() => { if (fs.existsSync(path.join(dir, 'escapee.json'))) { clearInterval(t); process.exit(0); } }, 50);`,
  );
  return writeLevel(dir, 'root', `rec('root'); spawn(process.execPath, [${JSON.stringify(mid)}, dir], { stdio: 'ignore' });`);
}

test('escape probe (win32) 2a: orphan of a node parent dies with that parent (libuv job object), before any timeout', { skip: WIN_ONLY }, async (t) => {
  // libuv puts each non-detached child into its parent's KILL_ON_JOB_CLOSE job,
  // so the orphan dies when its node parent exits. This is not the tree kill;
  // it is recorded so nobody mistakes it for taskkill walking a dead parent.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-tree-probe-'));
  let escapee = 0;
  try {
    const root = writeOrphanProbe(dir, false);
    const run = runBoundedCommand(NODE, [root, dir], { timeoutMs: 15_000, postKillGraceMs: 1_000 });
    assert.ok(await waitFor(() => readRecord(dir, 'escapee') !== null, 10_000), 'escapee must start');
    escapee = readRecord(dir, 'escapee')!.pid;
    const midPid = readRecord(dir, 'mid')!.pid;
    assert.ok(await waitFor(() => !isAlive(midPid), 3_000), 'the intermediate parent exits');
    const diedWithParent = await waitFor(() => !isAlive(escapee), 3_000);
    const result = await run;
    assert.equal(result.timedOut, true);
    t.diagnostic(`mid pid ${midPid} exited; escapee pid ${escapee} ${diedWithParent ? 'died with its parent' : 'SURVIVED its parent'}`);
    assert.equal(diedWithParent, true, 'the orphan died when its node parent exited, before the timeout fired');
  } finally {
    forceKill([escapee]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('KNOWN LIMITATION (win32) 2b: a detached orphan (parent already exited) survives the tree kill', { skip: WIN_ONLY }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-tree-probe-'));
  let escapee = 0;
  try {
    const root = writeOrphanProbe(dir, true);
    const outcome = await runEscapeProbe(dir, root, t);
    escapee = outcome.escapee;
    const midPid = readRecord(dir, 'mid')!.pid;
    assert.equal(isAlive(midPid), false, 'the intermediate parent had exited');
    // Documents the limitation: the escapee's parent PID names a dead process,
    // so taskkill /T cannot reach it from the root, and as a detached child it
    // was never in its parent's kill-on-close job.
    assert.equal(outcome.survived, true, 'documented: taskkill /T cannot walk through a dead parent');
  } finally {
    forceKill([escapee]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
