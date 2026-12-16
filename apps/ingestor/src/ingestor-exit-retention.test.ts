/**
 * Runs the real ingestor entrypoint as a child process against a fake database and
 * a fake SGO on 127.0.0.1 (WORK-2026121119). No external host is reachable: the
 * child's fetch sends api.sportsgameodds.com to the fake and throws for anything
 * else that is not the fake.
 *
 * The rule under test: no way of stopping ingestion drops a history partition.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runHistoryRetentionStep } from './history-retention-step.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const entry = pathToFileURL(resolve(here, 'index.ts')).href;
const tsxLoader = pathToFileURL(resolve(repoRoot, 'node_modules/tsx/dist/loader.mjs')).href;
const DROP = '/rest/v1/rpc/drop_old_provider_offer_history_partitions';

type Row = Record<string, unknown> & { details?: Record<string, unknown> };

async function startFakes(t: TestContext) {
  const fakes = {
    origin: '',
    calls: [] as string[],
    runs: [] as Row[],
    usedToday: 0,
    hangEvents: false,
    /** null means the function does not exist yet. */
    databaseBytes: 10_000_000_000 as number | null,
    sgo: () => fakes.calls.filter((call) => call.includes('/sgo/')),
    eventRequests: () => fakes.calls.filter((call) => call.includes('/sgo/v2/events')),
    drops: () => fakes.calls.filter((call) => call.includes(DROP)),
  };
  const window = (max: unknown, current: number) => ({
    maxRequestsPerInterval: max, maxEntitiesPerInterval: max,
    currentIntervalRequests: 0, currentIntervalEntities: current,
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    fakes.calls.push(`${req.method} ${url.pathname}`);
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const send = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (url.pathname === '/sgo/v2/account/usage') {
        return send(200, {
          rateLimits: {
            'per-minute': window(10_000, 0), 'per-hour': window(10_000, 0),
            'per-day': window(50_000, fakes.usedToday), 'per-month': window('unlimited', 0),
          },
        });
      }
      if (url.pathname === '/sgo/v2/events') {
        return fakes.hangEvents ? undefined : send(200, { data: [] });
      }
      if (url.pathname === '/rest/v1/rpc/ingest_database_bytes') {
        return fakes.databaseBytes === null
          ? send(404, { code: 'PGRST202', message: 'Could not find the function public.ingest_database_bytes' })
          : send(200, fakes.databaseBytes);
      }
      const single = String(req.headers.accept).includes('vnd.pgrst.object');
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      if (url.pathname === '/rest/v1/system_runs') {
        const matches = (row: Row) => [...url.searchParams].every(([key, value]) => {
          if (!value.startsWith('eq.')) return true;
          const actual = key === 'details->>revision' ? row.details?.revision : row[key];
          return String(actual) === value.slice(3);
        });
        if (req.method === 'POST') {
          if (body.idempotency_key && fakes.runs.some((row) => row.idempotency_key === body.idempotency_key)) {
            return send(409, { code: '23505', message: 'duplicate key' });
          }
          const row = { id: `run-${fakes.runs.length + 1}`, ...body };
          fakes.runs.push(row);
          return send(201, single ? row : [row]);
        }
        const found = fakes.runs.filter(matches);
        if (req.method === 'PATCH') found.forEach((row) => Object.assign(row, body));
        return send(200, single ? found[0] ?? null : found);
      }
      return send(200, single ? {} : []);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  fakes.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  return fakes;
}
type Fakes = Awaited<ReturnType<typeof startFakes>>;

function launch(t: TestContext, fakes: Fakes, env: Record<string, string | undefined> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ingestor-exit-'));
  const heartbeat = join(dir, 'heartbeat.json');
  writeFileSync(join(dir, 'runner.mjs'), `
    process.chdir(${JSON.stringify(dir)});
    const real = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input)
        .replace('https://api.sportsgameodds.com/', ${JSON.stringify(`${fakes.origin}/sgo/`)});
      if (!url.startsWith(${JSON.stringify(fakes.origin)})) throw new Error('blocked: ' + new URL(url).host);
      return real(url, init);
    };
    await import(${JSON.stringify(entry)});
  `);
  const settings: Record<string, string | undefined> = {
    PATH: process.env.PATH, HOME: dir, NODE_ENV: 'test',
    UNIT_TALK_APP_ENV: 'local', UNIT_TALK_LEGACY_WORKSPACE: 'x', LINEAR_TEAM_KEY: 'x',
    LINEAR_TEAM_NAME: 'x', NOTION_WORKSPACE_NAME: 'x', SLACK_WORKSPACE_NAME: 'x',
    SUPABASE_URL: fakes.origin, SUPABASE_ANON_KEY: 'fake', SUPABASE_SERVICE_ROLE_KEY: 'fake',
    SGO_API_KEY: 'fake-sgo-key', UNIT_TALK_API_URL: fakes.origin,
    UNIT_TALK_INGESTOR_AUTORUN: 'true', UNIT_TALK_INGESTOR_LEAGUES: 'NBA',
    UNIT_TALK_INGESTOR_MAX_CYCLES: '0', UNIT_TALK_INGESTOR_POLL_MS: '25',
    UNIT_TALK_INGESTOR_HEARTBEAT_FILE: heartbeat,
    UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '10000', UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY: '50000',
    UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: '10000', UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '10000',
    UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY: '50000', UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH: 'unlimited',
    UNIT_TALK_SGO_BUDGET_HEADROOM: '0.4', UNIT_TALK_SGO_STOP_FRACTION: '0.5',
    UNIT_TALK_OPS_ALERT_WEBHOOK_URL: `${fakes.origin}/ops-alert`,
    ...env,
  };
  const child = spawn(process.execPath, ['--import', tsxLoader, join(dir, 'runner.mjs')], {
    cwd: repoRoot,
    env: Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined)) as NodeJS.ProcessEnv,
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    child.once('exit', (code, signal) => done({ code, signal })));
  t.after(async () => {
    child.kill('SIGKILL');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  });
  return { child, exited, heartbeat, output: () => output };
}

async function until(what: string, check: () => boolean, output: () => string) {
  const deadline = Date.now() + 30_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}\n${output().slice(-3000)}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}
/** 0 when the file is absent or caught mid-write. */
function lastCycle(file: string): number {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { cycle: number }).cycle;
  } catch {
    return 0;
  }
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test('finite cycles: the run ends and drops nothing', async (t) => {
  const fakes = await startFakes(t);
  const run = launch(t, fakes, { UNIT_TALK_INGESTOR_MAX_CYCLES: '2' });
  const { code } = await run.exited;
  assert.equal(code, 0, run.output());
  assert.ok(fakes.eventRequests().length > 0, run.output());
  assert.deepEqual(fakes.drops(), []);
});

test('budget stop: stays alive and idle, survives a restart without a probe, drops nothing', async (t) => {
  const fakes = await startFakes(t);
  fakes.usedToday = 40_000;
  const run = launch(t, fakes, { UNIT_TALK_INGESTOR_HISTORY_RETENTION_ENABLED: undefined });
  const stopRows = () => fakes.runs.filter((row) => row.run_type === 'ingestor.budget_stop');
  await until('the stop row', () => stopRows().length === 1, run.output);
  const alerts = () => fakes.calls.filter((call) => call === 'POST /ops-alert');
  await until('the alert', () => alerts().length === 1, run.output);
  const sent = fakes.sgo().length;
  const before = lastCycle(run.heartbeat);
  await until('later idle cycles', () => lastCycle(run.heartbeat) > before + 5, run.output);
  assert.equal(run.child.exitCode, null);
  assert.equal(fakes.sgo().length, sent, 'a stopped ingestor sent an SGO request');
  assert.deepEqual(fakes.eventRequests(), []);
  run.child.kill('SIGKILL');
  await run.exited;

  // The old lease is still live for minutes; expire it as time passing would.
  const ledger = fakes.runs.find((row) => row.run_type === 'ingestor.sgo_budget');
  assert.ok(ledger?.details);
  ledger.details.leaseExpiresAt = 0;
  // Even with retention switched on, a recorded stop blocks it.
  const again = launch(t, fakes, { UNIT_TALK_INGESTOR_HISTORY_RETENTION_ENABLED: 'true' });
  await until('idle cycles after restart', () => lastCycle(again.heartbeat) > 3, again.output);
  assert.equal(fakes.sgo().length, sent, 'a restarted ingestor probed SGO despite the recorded stop');
  assert.equal(stopRows().length, 1);
  assert.equal(alerts().length, 1, 'one stop, one alert');
  assert.deepEqual(fakes.drops(), []);
});

test('SIGTERM: the process dies and drops nothing', async (t) => {
  const fakes = await startFakes(t);
  const run = launch(t, fakes);
  await until('an events request', () => fakes.eventRequests().length > 2, run.output);
  run.child.kill('SIGTERM');
  await run.exited;
  await pause(200);
  assert.deepEqual(fakes.drops(), []);
});

test('per-league abort: the run ends and drops nothing', async (t) => {
  const fakes = await startFakes(t);
  fakes.hangEvents = true;
  const run = launch(t, fakes, {
    UNIT_TALK_INGESTOR_MAX_CYCLES: '2', UNIT_TALK_INGESTOR_LEAGUE_TIMEOUT_MS: '150',
  });
  await run.exited;
  assert.match(run.output(), /TIMEOUT after 150ms/);
  assert.deepEqual(fakes.drops(), []);
});

test('an error out of the loop: exits 1 and drops nothing', async (t) => {
  const fakes = await startFakes(t);
  const run = launch(t, fakes, { UNIT_TALK_INGESTOR_LEAGUES: 'CRICKET' });
  const { code } = await run.exited;
  assert.equal(code, 1);
  assert.match(run.output(), /Unsupported SGO league/);
  assert.deepEqual(fakes.drops(), []);
});

test('retention runs once, before any cycle, only when its setting is on', async (t) => {
  const fakes = await startFakes(t);
  const run = launch(t, fakes, {
    UNIT_TALK_INGESTOR_MAX_CYCLES: '2', UNIT_TALK_INGESTOR_HISTORY_RETENTION_ENABLED: 'true',
  });
  await run.exited;
  assert.equal(fakes.drops().length, 1, run.output());
  const firstEvent = fakes.calls.findIndex((call) => call.includes('/sgo/v2/events'));
  assert.ok(fakes.calls.findIndex((call) => call.includes(DROP)) < firstEvent);
});

test('retention step: anything but exactly true, or a stop, or no database, does nothing', async () => {
  let runs = 0;
  const run = async () => { runs += 1; return { partitions_summarized: 0, partitions_dropped: 0, cutoff_date: '' }; };
  const connection = { url: 'http://127.0.0.1:1', key: 'x' } as never;
  for (const setting of [undefined, '', 'false', 'TRUE', '1', 'yes', ' true']) {
    await runHistoryRetentionStep({ setting, stopped: false, connection, run });
  }
  await runHistoryRetentionStep({ setting: 'true', stopped: true, connection, run });
  await runHistoryRetentionStep({ setting: 'true', stopped: false, connection: undefined, run });
  assert.equal(runs, 0);
  await runHistoryRetentionStep({ setting: 'true', stopped: false, connection, run });
  assert.equal(runs, 1);
});

test('startup refuses without limits, leagues or a database, and sends SGO nothing', { timeout: 120_000 }, async (t) => {
  const fakes = await startFakes(t);
  const cases: Array<[Record<string, string | undefined>, RegExp]> = [
    [{ UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: undefined }, /UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE must be/],
    [{ UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY: undefined }, /UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY must be/],
    [{ UNIT_TALK_SGO_BUDGET_HEADROOM: '0.9' }, /UNIT_TALK_SGO_BUDGET_HEADROOM must be/],
    [{ UNIT_TALK_SGO_BUDGET_HEADROOM: '0.5' }, /UNIT_TALK_SGO_BUDGET_HEADROOM \(0\.5\) must be below UNIT_TALK_SGO_STOP_FRACTION \(0\.5\)/],
    [{ UNIT_TALK_OPS_ALERT_WEBHOOK_URL: undefined }, /UNIT_TALK_OPS_ALERT_WEBHOOK_URL must be set/],
    [{ UNIT_TALK_INGESTOR_LEAGUES: undefined }, /UNIT_TALK_INGESTOR_LEAGUES must be set explicitly/],
    [{ UNIT_TALK_INGESTOR_LEAGUES: '' }, /UNIT_TALK_INGESTOR_LEAGUES must be set explicitly/],
    [{ UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES: '45000000001' }, /UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES must be/],
    [{ UNIT_TALK_INGESTOR_MAX_DAILY_GROWTH_BYTES: '6000000001' }, /UNIT_TALK_INGESTOR_MAX_DAILY_GROWTH_BYTES must be/],
    [{ SUPABASE_SERVICE_ROLE_KEY: undefined }, /needs database persistence/],
    [{ SGO_API_KEYS: 'a,b,c,d,e', UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '5' }, /SGO keys are configured, more than the enforced/],
  ];
  await Promise.all(cases.map(async ([env, message]) => {
    const run = launch(t, fakes, { UNIT_TALK_INGESTOR_MAX_CYCLES: '1', ...env });
    const { code } = await run.exited;
    assert.equal(code, 1, run.output());
    assert.match(run.output(), /startup_budget_missing/);
    assert.match(run.output(), message);
  }));
  const parked = launch(t, fakes, {
    UNIT_TALK_INGESTOR_AUTORUN: 'false', UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY: undefined, UNIT_TALK_INGESTOR_LEAGUES: undefined,
  });
  await until('the switched-off line', () => parked.output().includes('ingestor.parked'), parked.output);
  await pause(500);
  assert.equal(parked.child.exitCode, null, `a switched-off ingestor must stay up\n${parked.output()}`);
  assert.deepEqual(fakes.sgo(), []);
});

test('the .env.example fallback supplies no leagues and no limits', () => {
  const example = readFileSync(resolve(repoRoot, '.env.example'), 'utf8');
  assert.match(example, /^UNIT_TALK_INGESTOR_LEAGUES=$/m);
  for (const name of ['MAX_REQUESTS_PER_MINUTE', 'MAX_REQUESTS_PER_HOUR', 'MAX_REQUESTS_PER_DAY', 'MAX_OBJECTS_PER_HOUR', 'MAX_OBJECTS_PER_DAY', 'MAX_OBJECTS_PER_MONTH', 'BUDGET_HEADROOM', 'STOP_FRACTION', 'STOP_CLEAR_ID']) {
    assert.match(example, new RegExp(`^UNIT_TALK_SGO_${name}=$`, 'm'));
  }
});

test('a second live instance is refused and sends SGO nothing', async (t) => {
  const fakes = await startFakes(t);
  const first = launch(t, fakes, { UNIT_TALK_INGESTOR_POLL_MS: '60000' });
  await until('the first instance to run', () => fakes.eventRequests().length > 0, first.output);
  await pause(500);
  const sent = fakes.sgo().length;
  const second = launch(t, fakes, { UNIT_TALK_INGESTOR_MAX_CYCLES: '2' });
  assert.equal((await second.exited).code, 1, second.output());
  assert.match(second.output(), /single_instance_refused/);
  assert.equal(fakes.sgo().length, sent);
});

for (const [name, bytes, reason] of [
  ['the size function does not exist yet', null, 'storage_unreadable'],
  ['the database is over the limit', 45_000_000_001, 'storage_total'],
] as const) {
  test(`storage stop: ${name}: no odds request, one alert, alive and idle, also after a restart`, async (t) => {
    const fakes = await startFakes(t);
    fakes.databaseBytes = bytes;
    const run = launch(t, fakes);
    const stops = () => fakes.runs.filter((row) => row.run_type === 'ingestor.budget_stop');
    const alerts = () => fakes.calls.filter((call) => call === 'POST /ops-alert');
    await until('the stop and its alert', () => stops().length === 1 && alerts().length === 1, run.output);
    assert.equal(stops()[0]?.details?.reason, reason);
    const before = lastCycle(run.heartbeat);
    await until('later idle cycles', () => lastCycle(run.heartbeat) > before + 5, run.output);
    assert.equal(fakes.sgo().length, 1, 'only the startup key probe');
    assert.deepEqual(fakes.eventRequests(), []);
    run.child.kill('SIGKILL');
    await run.exited;
    for (const row of fakes.runs) if (row.details?.leaseExpiresAt) row.details.leaseExpiresAt = 0;
    const again = launch(t, fakes);
    await until('idle cycles after restart', () => lastCycle(again.heartbeat) > 3, again.output);
    assert.equal(fakes.sgo().length, 1);
    assert.equal(stops().length, 1);
  });
}
