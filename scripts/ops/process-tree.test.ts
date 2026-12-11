import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { killProcessTree, runBoundedCommand } from './process-tree.js';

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

class FakeChild extends EventEmitter {
  pid = 4242;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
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
    },
  });
  assert.deepEqual(spawned, { command: 'cmd.exe', args: ['/d', '/s', '/c', 'pnpm', 'type-check'] });
  timers.fire(0); // timeout
  timers.fire(1); // post-kill grace: a surviving pipe holder must not hang the runner
  const result = await run;
  assert.equal(result.timedOut, true);
  assert.match(result.detail, /kill reported: taskkill exited 1/);
});

test('killProcessTree: an already-gone pid is not an error', () => {
  // Spawn and reap a short-lived process so its pid is (almost certainly) free.
  const done = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(done.status, 0);
  assert.equal(killProcessTree(done.pid!), null);
});
