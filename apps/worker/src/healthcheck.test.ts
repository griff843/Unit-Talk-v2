import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { runHealthcheck } from './healthcheck.js';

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
