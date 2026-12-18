import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  DEFAULT_HEARTBEAT_MAX_AGE_MS,
  evaluateHeartbeatLiveness,
  readHeartbeat,
  resolveHeartbeatFile,
  resolveHeartbeatMaxAgeMs,
  writeHeartbeat,
} from './heartbeat.js';
import { runHealthcheck } from './healthcheck.js';

/*
 * UTV2-1284 — loop-progress liveness. The old container healthcheck was
 * `pgrep -f 'node'`, which proves a process exists but NOT that the cycle loop
 * advanced — so a wedged loop reported "healthy" for ~5.5h (2026-06-20). These
 * tests prove the heartbeat-based replacement fails when the loop is stale even
 * though the node process is alive.
 */

function tempHeartbeatFile(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'ut-hb-'));
  return { file: join(dir, 'heartbeat.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('writeHeartbeat → readHeartbeat round-trips', () => {
  const { file, cleanup } = tempHeartbeatFile();
  try {
    assert.equal(writeHeartbeat(file, { ts: 1000, cycle: 7, pid: 42 }), true);
    assert.deepEqual(readHeartbeat(file), { ts: 1000, cycle: 7, pid: 42 });
  } finally {
    cleanup();
  }
});

test('writeHeartbeat → readHeartbeat round-trips the UTV2-1286 progress fields', () => {
  const { file, cleanup } = tempHeartbeatFile();
  try {
    const hb = {
      ts: 1000,
      cycle: 7,
      pid: 42,
      phase: 'league-start',
      league: 'MLB',
      lastProgressAt: 1000,
    };
    assert.equal(writeHeartbeat(file, hb), true);
    assert.deepEqual(readHeartbeat(file), hb);
  } finally {
    cleanup();
  }
});

test('readHeartbeat returns null for a missing or malformed file', () => {
  const { file, cleanup } = tempHeartbeatFile();
  try {
    assert.equal(readHeartbeat(file), null);
    writeHeartbeat(file, { ts: 1, cycle: 1, pid: 1 });
    // overwrite with garbage
    assert.equal(writeHeartbeat(file, { ts: NaN as unknown as number, cycle: 1, pid: 1 }), true);
    // NaN serialises to null in JSON → ts is not a number → readHeartbeat rejects it
    assert.equal(readHeartbeat(file), null);
  } finally {
    cleanup();
  }
});

test('evaluateHeartbeatLiveness: fresh heartbeat is healthy', () => {
  const r = evaluateHeartbeatLiveness({ ts: 1_000_000, cycle: 3, pid: 1 }, 60_000, 1_030_000);
  assert.equal(r.healthy, true);
  assert.equal(r.ageMs, 30_000);
});

test('evaluateHeartbeatLiveness: stale heartbeat is unhealthy even though a process exists', () => {
  const r = evaluateHeartbeatLiveness({ ts: 1_000_000, cycle: 3, pid: 1 }, 60_000, 1_200_000);
  assert.equal(r.healthy, false);
  assert.ok(r.reason.includes('stale'));
});

test('evaluateHeartbeatLiveness: a missing heartbeat is not healthy', () => {
  const r = evaluateHeartbeatLiveness(null, 60_000, 1_000_000);
  assert.equal(r.healthy, false);
  assert.equal(r.ageMs, null);
});

test('resolveHeartbeatFile / resolveHeartbeatMaxAgeMs honour env overrides', () => {
  assert.equal(resolveHeartbeatFile({ UNIT_TALK_INGESTOR_HEARTBEAT_FILE: '/custom/hb' }), '/custom/hb');
  assert.equal(resolveHeartbeatMaxAgeMs({ UNIT_TALK_INGESTOR_HEARTBEAT_MAX_AGE_MS: '5000' }), 5000);
  // invalid / absent → default
  assert.equal(resolveHeartbeatMaxAgeMs({ UNIT_TALK_INGESTOR_HEARTBEAT_MAX_AGE_MS: 'nope' }), DEFAULT_HEARTBEAT_MAX_AGE_MS);
  assert.equal(resolveHeartbeatMaxAgeMs({}), DEFAULT_HEARTBEAT_MAX_AGE_MS);
});

test('runHealthcheck exits 0 on a fresh heartbeat and 1 when stale (process alive, loop wedged)', () => {
  const { file, cleanup } = tempHeartbeatFile();
  try {
    const env = { UNIT_TALK_INGESTOR_HEARTBEAT_FILE: file, UNIT_TALK_INGESTOR_HEARTBEAT_MAX_AGE_MS: '60000' };
    // No heartbeat yet → unhealthy.
    assert.equal(runHealthcheck(env, 1_000_000).code, 1);
    // Fresh heartbeat → healthy.
    writeHeartbeat(file, { ts: 1_000_000, cycle: 5, pid: process.pid });
    assert.equal(runHealthcheck(env, 1_030_000).code, 0);
    // Same heartbeat, now stale → unhealthy (the wedge signature).
    const stale = runHealthcheck(env, 1_200_000);
    assert.equal(stale.code, 1);
    assert.ok(stale.message.includes('UNHEALTHY'));
  } finally {
    cleanup();
  }
});

// WORK-2026121551: switched off, the process used to end at once and Docker
// restarted it forever. It now stays up, idle, with a truthful healthcheck.
test('a switched-off ingestor stays up, keeps its heartbeat fresh and calls nothing', async () => {
  const { file, cleanup } = tempHeartbeatFile();
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.writeHead(500).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env = {
    PATH: process.env['PATH'],
    HOME: process.env['HOME'],
    UNIT_TALK_APP_ENV: 'local',
    UNIT_TALK_INGESTOR_AUTORUN: 'false',
    UNIT_TALK_INGESTOR_HEARTBEAT_FILE: file,
    UNIT_TALK_INGESTOR_HEARTBEAT_MAX_AGE_MS: '3000',
    SUPABASE_URL: base,
    SUPABASE_ANON_KEY: 'test-anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
    SGO_API_KEY: 'test-sgo-key',
    UNIT_TALK_OPS_ALERT_WEBHOOK_URL: `${base}/alert`,
    HTTPS_PROXY: base,
  } as NodeJS.ProcessEnv;
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))], {
    cwd: resolve(fileURLToPath(new URL('../../../', import.meta.url))),
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  try {
    const deadline = Date.now() + 30_000;
    while (readHeartbeat(file) === null && child.exitCode === null && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 100));
    }
    const first = readHeartbeat(file);
    assert.equal(first?.phase, 'parked', `no parked heartbeat; exit=${child.exitCode} ${stderr.slice(-400)}`);
    assert.equal(first?.pid, child.pid);
    await new Promise((done) => setTimeout(done, 4500));
    assert.equal(child.exitCode, null, 'the switched-off ingestor ended by itself');
    assert.ok(readHeartbeat(file)!.ts > first!.ts, 'the heartbeat was written once and never again');
    assert.equal(runHealthcheck(env).code, 0);
    assert.deepEqual(calls, [], 'a switched-off ingestor must call no database and no provider');

    // A hang must still show: freeze the process and its file goes stale.
    if (process.platform !== 'win32') {
      child.kill('SIGSTOP');
      await new Promise((done) => setTimeout(done, 3500));
      assert.equal(runHealthcheck(env).code, 1, 'a hung parked ingestor must read unhealthy');
      child.kill('SIGCONT');
    }
  } finally {
    const gone = child.exitCode === null && child.signalCode === null ? once(child, 'exit') : null;
    child.kill('SIGKILL');
    await gone;
    server.closeAllConnections();
    server.close();
    cleanup();
  }
});
