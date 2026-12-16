import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { runHealthcheck } from './healthcheck.js';
import { readLiveness, readProcStartTime, readUptimeMs } from './worker-liveness.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const COMPOSE_FILES = ['deploy/production/docker-compose.yml', 'docker-compose.prod.yml'];

function workerProbe(composeFile: string): string[] {
  const doc = parse(fs.readFileSync(path.join(repoRoot, composeFile), 'utf8')) as {
    services: { worker: { healthcheck?: { test?: unknown } } };
  };
  const probe = doc.services.worker.healthcheck?.test;
  assert.ok(Array.isArray(probe), `${composeFile}: worker healthcheck test must be an exec array`);
  return probe as string[];
}

function runProbe(probe: string[], env: NodeJS.ProcessEnv): number {
  assert.deepEqual(probe.slice(0, 3), ['CMD', 'node', '-e']);
  const result = spawnSync(process.execPath, ['-e', probe[3]!], {
    env: { PATH: process.env['PATH'], ...env },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(result.error, undefined);
  return result.status ?? -1;
}

function withDir<T>(fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-healthcheck-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface Fixture {
  name: string;
  file: string | null;
  env?: NodeJS.ProcessEnv;
  expected: 0 | 1;
}

const now = Date.now();
const beat = (ageMs: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ ts: now - ageMs, cycle: 3, pid: 1, heartbeatWriteFailures: 0, degraded: false, ...extra });

const fixtures: Fixture[] = [
  { name: 'fresh', file: beat(1000), expected: 0 },
  { name: 'missing', file: null, expected: 1 },
  { name: 'malformed', file: '{oops', expected: 1 },
  { name: 'missing fields', file: JSON.stringify({ ts: now }), expected: 1 },
  { name: 'stale past the default 10 minutes', file: beat(11 * 60_000), expected: 1 },
  { name: 'within the default window', file: beat(9 * 60_000), expected: 0 },
  { name: 'future timestamp', file: beat(-60_000), expected: 1 },
  { name: 'degraded', file: beat(1000, { degraded: true, heartbeatWriteFailures: 3 }), expected: 1 },
  { name: 'pre-degraded-field file', file: JSON.stringify({ ts: now - 1000, cycle: 1, pid: 1 }), expected: 0 },
  {
    name: 'explicit loop watchdog widens the window',
    file: beat(14 * 60_000),
    env: { UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '900000' },
    expected: 0,
  },
  {
    name: 'explicit loop watchdog narrows the window',
    file: beat(2 * 60_000),
    env: { UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '60000' },
    expected: 1,
  },
  {
    name: 'disabled loop watchdog keeps the default window',
    file: beat(11 * 60_000),
    env: { UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '0' },
    expected: 1,
  },
  {
    name: 'invalid loop watchdog falls back to the default window',
    file: beat(9 * 60_000),
    env: { UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '5000' },
    expected: 0,
  },
  {
    name: 'explicit loop watchdog under two poll intervals falls back to the default window',
    file: beat(70_000),
    env: { UNIT_TALK_WORKER_LOOP_WATCHDOG_MS: '60000', UNIT_TALK_WORKER_POLL_MS: '40000' },
    expected: 0,
  },
  {
    name: 'stale-claim window raises the default',
    file: beat(15 * 60_000),
    env: { UNIT_TALK_WORKER_STALE_CLAIM_MS: '500000' },
    expected: 0,
  },
  {
    name: 'poll interval raises the default',
    file: beat(15 * 60_000),
    env: { UNIT_TALK_WORKER_POLL_MS: '400000' },
    expected: 0,
  },
];

test('runHealthcheck applies the liveness rule to each fixture', () => {
  withDir((dir) => {
    for (const fixture of fixtures) {
      const file = path.join(dir, `${fixture.name.replace(/\W+/g, '-')}.json`);
      if (fixture.file !== null) fs.writeFileSync(file, fixture.file);
      const result = runHealthcheck({ ...fixture.env, UNIT_TALK_WORKER_LIVENESS_FILE: file }, now);
      assert.equal(result.code, fixture.expected, `${fixture.name}: ${result.message}`);
    }
  });
});

test('runHealthcheck reports the state and the file it read', () => {
  withDir((dir) => {
    const file = path.join(dir, 'x.json');
    const missing = runHealthcheck({ UNIT_TALK_WORKER_LIVENESS_FILE: file }, now);
    assert.match(missing.message, /UNHEALTHY \(missing\)/);
    assert.ok(missing.message.includes(file));
    fs.writeFileSync(file, beat(0));
    assert.match(runHealthcheck({ UNIT_TALK_WORKER_LIVENESS_FILE: file }, now).message, /OK \(fresh\)/);
  });
});

for (const composeFile of COMPOSE_FILES) {
  test(`${composeFile}: the worker probe is the liveness check, not pgrep`, () => {
    const probe = workerProbe(composeFile);
    assert.ok(!probe.join(' ').includes('pgrep'), 'pgrep only proves a process exists');
    assert.ok(probe[3]!.includes('unit-talk-worker-liveness.json'));
    assert.ok(!probe.join(' ').includes('tsx'), 'tsx does not fit in the 256m limit');
  });

  test(`${composeFile}: the worker probe agrees with runHealthcheck on every fixture`, () => {
    const probe = workerProbe(composeFile);
    withDir((dir) => {
      for (const fixture of fixtures) {
        const file = path.join(dir, `${fixture.name.replace(/\W+/g, '-')}.json`);
        if (fixture.file !== null) fs.writeFileSync(file, fixture.file);
        const env = { ...fixture.env, UNIT_TALK_WORKER_LIVENESS_FILE: file };
        // The probe reads the real clock, so compare against runHealthcheck at the
        // same moment; fixture ages are minutes apart from every threshold.
        const reference = runHealthcheck(env, Date.now()).code;
        assert.equal(reference, fixture.expected, `${fixture.name}: reference`);
        assert.equal(runProbe(probe, env), reference, `${composeFile} probe disagrees on: ${fixture.name}`);
      }
    });
  });
}

test('both compose files carry the same worker probe', () => {
  const [a, b] = COMPOSE_FILES.map(workerProbe);
  assert.deepEqual(a, b);
});

// ---- a blocked event loop is ended from outside the process ---------------------------

function spawnIdleChild() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exitedForever = new Promise<NodeJS.Signals | null>((resolve) => child.on('exit', (_code, signal) => resolve(signal)));
  // Bounded, so a missing kill fails an assertion instead of hanging the run.
  const exited = Promise.race([
    exitedForever,
    new Promise<'still-running'>((resolve) => setTimeout(() => resolve('still-running'), 5000)),
  ]);
  return { child, exited };
}

test('runHealthcheck SIGKILLs the pid in a stale file only when enabled, and never a fresh, missing or degraded one', () => {
  withDir((dir) => {
    const file = path.join(dir, 'l.json');
    const killed: Array<[number, string]> = [];
    const kill = (pid: number, signal: NodeJS.Signals) => {
      killed.push([pid, signal]);
    };
    const on = { UNIT_TALK_WORKER_LIVENESS_FILE: file, UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE: 'true' };
    const same = () => '777';
    const upStale = () => 11 * 60_000;

    fs.writeFileSync(file, JSON.stringify({ ts: now - 11 * 60_000, cycle: 4, pid: 4242, procStart: '777', up: 0 }));
    const stale = runHealthcheck(on, now, kill, same, upStale);
    assert.equal(stale.code, 1);
    assert.equal(stale.killedPid, 4242);
    assert.deepEqual(killed, [[4242, 'SIGKILL']]);
    assert.match(stale.message, /sent SIGKILL to stale worker pid 4242/);

    killed.length = 0;
    const stepped = runHealthcheck(on, now, kill, same, () => 60_000);
    assert.equal(stepped.code, 1, 'the wall clock still reports it unhealthy');
    assert.equal(stepped.killedPid, null, 'a wall-clock step alone (fresh by uptime) never kills');

    killed.length = 0;
    assert.equal(runHealthcheck({ UNIT_TALK_WORKER_LIVENESS_FILE: file }, now, kill, same, upStale).killedPid, null, 'not enabled');
    const reused = runHealthcheck(on, now, kill, () => '778', upStale);
    assert.equal(reused.code, 1, 'still reported unhealthy');
    assert.equal(reused.killedPid, null, 'a reused pid is never killed');
    fs.writeFileSync(file, JSON.stringify({ ts: now - 1000, cycle: 4, pid: 4242, procStart: '777', up: 0 }));
    runHealthcheck(on, now, kill, same, upStale);
    fs.writeFileSync(file, JSON.stringify({ ts: now - 1000, cycle: 4, pid: 4242, procStart: '777', up: 0, degraded: true, heartbeatWriteFailures: 3 }));
    runHealthcheck(on, now, kill, same, upStale);
    fs.rmSync(file);
    runHealthcheck(on, now, kill, same, upStale);
    assert.deepEqual(killed, [], 'reused, fresh, degraded and missing are never killed');
  });
});

test('runHealthcheck still reports unhealthy when the kill fails', () => {
  withDir((dir) => {
    const file = path.join(dir, 'l.json');
    fs.writeFileSync(file, JSON.stringify({ ts: now - 11 * 60_000, cycle: 4, pid: 4242, procStart: '777', up: 0 }));
    const result = runHealthcheck(
      { UNIT_TALK_WORKER_LIVENESS_FILE: file, UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE: 'true' },
      now,
      () => {
        throw new Error('ESRCH');
      },
      () => '777',
      () => 11 * 60_000,
    );
    assert.equal(result.code, 1);
    assert.equal(result.killedPid, null);
  });
});

for (const composeFile of COMPOSE_FILES) {
  test(`${composeFile}: the worker service enables the stale-worker kill`, () => {
    const doc = parse(fs.readFileSync(path.join(repoRoot, composeFile), 'utf8')) as {
      services: { worker: { environment?: string[] | Record<string, string> } };
    };
    const environment = doc.services.worker.environment;
    const entries = Array.isArray(environment) ? environment : Object.entries(environment ?? {}).map(([k, v]) => `${k}=${v}`);
    assert.ok(entries.includes('UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE=true'));
  });

  test(`${composeFile}: the worker probe SIGKILLs a stale worker it can identify, and nothing else`, { skip: process.platform !== 'linux', timeout: 15000 }, async () => {
    const probe = workerProbe(composeFile);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-probe-kill-'));
    const file = path.join(dir, 'l.json');
    const fresh = spawnIdleChild();
    const stale = spawnIdleChild();
    try {
      const env = { UNIT_TALK_WORKER_LIVENESS_FILE: file, UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE: 'true' };
      const freshStart = readProcStartTime(fresh.child.pid!);
      const staleStart = readProcStartTime(stale.child.pid!);
      assert.ok(freshStart && staleStart);
      const staleAt = Date.now() - 11 * 60_000;
      const upNow = readUptimeMs();
      assert.ok(upNow !== null);
      const staleUp = upNow - 11 * 60_000;

      fs.writeFileSync(file, JSON.stringify({ ts: Date.now() - 1000, cycle: 2, pid: fresh.child.pid, procStart: freshStart, up: upNow - 1000 }));
      assert.equal(runProbe(probe, env), 0);

      // A stale file whose pid now names a different process (recorded start time differs).
      fs.writeFileSync(file, JSON.stringify({ ts: staleAt, cycle: 2, pid: stale.child.pid, procStart: `${staleStart}1`, up: staleUp }));
      assert.equal(runProbe(probe, env), 1);
      // A stale file with no recorded identity.
      fs.writeFileSync(file, JSON.stringify({ ts: staleAt, cycle: 2, pid: stale.child.pid, up: staleUp }));
      assert.equal(runProbe(probe, env), 1);
      // The genuine stale worker, without the opt-in.
      fs.writeFileSync(file, JSON.stringify({ ts: staleAt, cycle: 2, pid: stale.child.pid, procStart: staleStart, up: staleUp }));
      assert.equal(runProbe(probe, { UNIT_TALK_WORKER_LIVENESS_FILE: file }), 1);
      // Stale by the wall clock only (a clock step): fresh by uptime.
      fs.writeFileSync(file, JSON.stringify({ ts: staleAt, cycle: 2, pid: stale.child.pid, procStart: staleStart, up: upNow - 1000 }));
      assert.equal(runProbe(probe, env), 1);
      // Stale, identified, but no uptime recorded.
      fs.writeFileSync(file, JSON.stringify({ ts: staleAt, cycle: 2, pid: stale.child.pid, procStart: staleStart }));
      assert.equal(runProbe(probe, env), 1);
      // The genuine stale worker again, for the opted-in kill below.
      fs.writeFileSync(file, JSON.stringify({ ts: staleAt, cycle: 2, pid: stale.child.pid, procStart: staleStart, up: staleUp }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(stale.child.exitCode, null, 'mismatch, no identity, no opt-in, a clock step and no uptime all leave it alone');
      assert.equal(stale.child.signalCode, null);

      // The genuine stale worker, opted in: killed.
      assert.equal(runProbe(probe, env), 1);
      assert.equal(await stale.exited, 'SIGKILL');
      assert.equal(fresh.child.exitCode, null, 'the fresh worker is untouched');
      assert.equal(fresh.child.signalCode, null);
    } finally {
      fresh.child.kill('SIGKILL');
      stale.child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${composeFile}: runHealthcheck and the probe agree on killing a real stale worker`, { skip: process.platform !== 'linux', timeout: 15000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-hc-kill-'));
    const env = (file: string) => ({ UNIT_TALK_WORKER_LIVENESS_FILE: file, UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE: 'true' });
    const viaReference = spawnIdleChild();
    const viaProbe = spawnIdleChild();
    try {
      const upNow = readUptimeMs();
      assert.ok(upNow !== null);
      const record = (pid: number) => JSON.stringify({ ts: Date.now() - 11 * 60_000, cycle: 2, pid, procStart: readProcStartTime(pid), up: upNow - 11 * 60_000 });
      const referenceFile = path.join(dir, 'reference.json');
      const probeFile = path.join(dir, 'probe.json');
      fs.writeFileSync(referenceFile, record(viaReference.child.pid!));
      fs.writeFileSync(probeFile, record(viaProbe.child.pid!));

      const result = runHealthcheck(env(referenceFile));
      assert.equal(result.code, 1);
      assert.equal(result.killedPid, viaReference.child.pid);
      assert.equal(runProbe(workerProbe(composeFile), env(probeFile)), result.code, 'same exit code');
      assert.equal(await viaReference.exited, 'SIGKILL', 'runHealthcheck killed its worker');
      assert.equal(await viaProbe.exited, 'SIGKILL', 'the compose probe killed its worker');
    } finally {
      viaReference.child.kill('SIGKILL');
      viaProbe.child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

}

// WORK-2026121551: switched off, the process used to end at once and Docker
// restarted it forever. It now stays up, idle, and the deployed probe says so.
test('a switched-off worker stays up, stays healthy under the deployed probes and calls nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-parked-'));
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.writeHead(500).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const file = path.join(dir, 'liveness.json');
  const env = {
    PATH: process.env['PATH'],
    HOME: process.env['HOME'],
    UNIT_TALK_APP_ENV: 'local',
    UNIT_TALK_WORKER_AUTORUN: 'false',
    UNIT_TALK_WORKER_LIVENESS_FILE: file,
    UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE: 'true',
    SUPABASE_URL: base,
    SUPABASE_ANON_KEY: 'test-anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  } as NodeJS.ProcessEnv;
  // Every timer runs 25 times faster, so the 15-second write shows within a second.
  const preload = path.join(dir, 'fast.mjs');
  fs.writeFileSync(
    preload,
    "const real = globalThis.setInterval; globalThis.setInterval = (fn, ms, ...a) => { process.stderr.write('interval ' + ms + '\\n'); return real(fn, ms / 25, ...a); };",
  );
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--import', preload, path.join(repoRoot, 'apps/worker/src/index.ts')],
    { cwd: repoRoot, env, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  try {
    const deadline = Date.now() + 30_000;
    while (readLiveness(file) === null && child.exitCode === null && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 100));
    }
    const first = readLiveness(file);
    assert.equal(first?.pid, child.pid, `no liveness file; exit=${child.exitCode} ${stderr.slice(-400)}`);
    await new Promise((done) => setTimeout(done, 2500));
    assert.equal(child.exitCode, null, 'the switched-off worker ended by itself');
    const later = readLiveness(file)!;
    assert.ok(later.ts > first!.ts, 'the liveness file was written once and never again');
    assert.match(stderr, /interval 15000/);
    if (process.platform === 'linux') {
      assert.equal(typeof later.procStart, 'string');
      assert.equal(typeof later.up, 'number');
    }
    assert.equal(runHealthcheck(env).code, 0);
    for (const composeFile of COMPOSE_FILES) assert.equal(runProbe(workerProbe(composeFile), env), 0, composeFile);
    assert.equal(child.exitCode, null, 'the probe killed a healthy parked worker');
    assert.deepEqual(calls, [], 'a switched-off worker must call nothing');

    // Hung: freeze the process and age its file. The deployed probe must end it,
    // so that Docker starts a new one.
    if (process.platform === 'linux') {
      child.kill('SIGSTOP');
      const frozen = JSON.parse(fs.readFileSync(file, 'utf8')) as { ts: number; up: number };
      fs.writeFileSync(file, JSON.stringify({ ...frozen, ts: frozen.ts - 11 * 60_000, up: frozen.up - 11 * 60_000 }));
      const ended = once(child, 'exit');
      assert.equal(runProbe(workerProbe('deploy/production/docker-compose.yml'), env), 1);
      assert.equal((await ended)[1], 'SIGKILL');
    }
  } finally {
    const gone = child.exitCode === null && child.signalCode === null ? once(child, 'exit') : null;
    child.kill('SIGKILL');
    await gone;
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
