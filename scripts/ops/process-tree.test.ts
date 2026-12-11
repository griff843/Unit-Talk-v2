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

test('parent handlers are deregistered once the child finishes, and a later signal kills nothing', async () => {
  const parent = new FakeParent();
  const killed: string[] = [];
  const { child, run } = startInjectedRun(parent, killed);
  for (const event of [...PARENT_TERMINATION_SIGNALS, 'exit']) {
    assert.equal(parent.listenerCount(event), 1, `${event} handler installed while the child is live`);
  }
  child.emit('close', 0);
  const result = await run;
  assert.equal(result.ok, true);
  for (const event of [...PARENT_TERMINATION_SIGNALS, 'exit']) {
    assert.equal(parent.listenerCount(event), 0, `${event} handler removed after close`);
  }
  assert.deepEqual(killed, []);
});

// ── real-process drivers (P1 on POSIX, P2 everywhere) ───────────────────────

const TSX_CLI = createRequire(path.join(process.cwd(), 'noop.js')).resolve('tsx/cli');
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
const result = await runBoundedCommand('node', [fixture, pidFile], {
  timeoutMs: refuse ? 2_000 : 600_000,
  postKillGraceMs: 500,
  deps: refuse ? { killTree: () => 'kill refused (injected)' } : {},
});
fs.writeFileSync(resultFile, JSON.stringify(result));
`;

function startDriver(mode: 'refuse-kill' | 'long') {
  const fixture = makeFixture();
  const driver = path.join(fixture.dir, 'driver.mts');
  const resultFile = path.join(fixture.dir, 'result.json');
  fs.writeFileSync(driver, DRIVER_SOURCE, 'utf8');
  const proc = spawn(process.execPath, [TSX_CLI, driver, mode, fixture.script, fixture.pidFile, resultFile], {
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
