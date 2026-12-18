import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { SystemRunRecord } from '@unit-talk/db';
import {
  IngestionMonitor,
  readIngestionMonitorConfig,
  sendIngestionAlert,
  startIngestionMonitor,
} from './ingestion-monitor.js';

const MIN = 60_000;
const START = Date.parse('2026-12-20T18:00:00Z');
const ON = { UNIT_TALK_INGESTOR_AUTORUN: 'true', UNIT_TALK_INGESTOR_LEAGUES: 'NBA' };
const GOOD = { eventsCount: 5, normalizedCount: 900 };

/** A fresh folder for the state file, so no test touches the real one. */
function stateFile(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'ingestion-monitor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'state.json');
}

/**
 * The real start-up code, replaced every `lifeMinutes` as `restart: unless-stopped` does.
 * Returns what a person was sent, with the minute it was sent.
 */
async function restarting(options: {
  statePath: string;
  lifeMinutes: number;
  minutes: number;
  read: (runType: string, minute: number, at: number) => Array<Record<string, unknown>>;
}) {
  let at = START;
  const end = START + options.minutes * MIN;
  const sent: Array<{ minute: number; text: string }> = [];
  const logs: string[] = [];
  while (at < end) {
    const lifeEnd = Math.min(at + options.lifeMinutes * MIN, end);
    const exit = new Error('process exits');
    await startIngestionMonitor({
      env: { ...ON, UNIT_TALK_OPS_ALERT_WEBHOOK_URL: 'https://discord.test/x' },
      statePath: options.statePath,
      now: () => at,
      logger: { info() {}, error: (line: string) => void logs.push(line) },
      runs: { listByType: async (runType) => options.read(runType, (at - START) / MIN, at) as unknown as SystemRunRecord[] },
      fetchImpl: (async (_url: string, init: RequestInit) => {
        sent.push({ minute: (at - START) / MIN, text: String(init.body) });
        return new Response(null, { status: 204 });
      }) as typeof fetch,
      sleep: async (ms) => {
        at += ms;
        if (at < lifeEnd) return;
        at = lifeEnd;
        throw exit;
      },
    }).catch((error: unknown) => assert.equal(error, exit));
  }
  return { sent, logs };
}

/** A clock, the ingestor's recorded rows, and everything a person was sent. */
function setup(env: Record<string, string> = ON, readTimeoutMs?: number) {
  const world = {
    at: START,
    rows: [] as SystemRunRecord[],
    stop: null as null | { reason: string; detail: string },
    read: 'ok' as 'ok' | 'throw' | 'hang',
    deliver: true,
    sent: [] as string[],
    attempts: 0,
    reads: 0,
  };
  const monitor = new IngestionMonitor({
    config: readIngestionMonitorConfig(env),
    now: () => world.at,
    ...(readTimeoutMs ? { readTimeoutMs } : {}),
    runs: {
      async listByType(runType, limit = 50) {
        world.reads += 1;
        if (world.read === 'throw') throw new Error('database down');
        if (world.read === 'hang') return new Promise(() => {});
        if (runType === 'ingestor.sgo_budget') {
          return [{ details: { stop: world.stop } } as unknown as SystemRunRecord];
        }
        return [...world.rows].reverse().slice(0, limit);
      },
    },
    send: async (message) => {
      world.attempts += 1;
      if (world.deliver) world.sent.push(message);
      return world.deliver;
    },
  });
  const record = (status: string, details: Record<string, unknown> = {}, league = 'NBA') => {
    const at = new Date(world.at).toISOString();
    world.rows.push({ status, started_at: at, finished_at: at, details: { league, ...details } } as unknown as SystemRunRecord);
  };
  /** Checks every 5 minutes; `each` records what the ingestor did in that time. */
  const pass = async (minutes: number, each: () => void = () => {}) => {
    for (let elapsed = 0; elapsed < minutes; elapsed += 5) {
      world.at += 5 * MIN;
      each();
      await monitor.check();
    }
  };
  return { world, record, pass };
}

test('ingestion that is off on purpose reads nothing and alerts nobody', async () => {
  for (const env of [{}, { UNIT_TALK_INGESTOR_AUTORUN: 'false' }]) {
    const { world, pass } = setup(env as Record<string, string>);
    world.stop = { reason: 'object_limit', detail: 'x' };
    await pass(600);
    assert.deepEqual([world.reads, world.attempts], [0, 0]);
  }
});

test('good cycles alert nobody, with or without games', async () => {
  const { world, record, pass } = setup();
  await pass(300, () => record('succeeded', GOOD));
  await pass(300, () => record('succeeded', { eventsCount: 0, normalizedCount: 0 }));
  assert.deepEqual(world.sent, []);
});

test('no good cycle: one alert after the limit, a reminder every 6 hours, one all-clear', async () => {
  const { world, record, pass } = setup();
  await pass(10, () => record('succeeded', GOOD));
  await pass(30, () => record('failed', { error: 'SGO 503 for ?apiKey=SECRET&x=1' }));
  assert.deepEqual(world.sent, [], 'not before the limit');
  await pass(5);
  assert.equal(world.sent.length, 1);
  assert.match(world.sent[0]!, /^ALERT: no good NBA ingestion since 2026-12-20T18:10:00\.000Z\. Last error, .*SGO 503/);
  assert.doesNotMatch(world.sent[0]!, /SECRET/);
  await pass(355);
  assert.equal(world.sent.length, 1);
  await pass(5);
  assert.equal(world.sent.length, 2);
  await pass(20, () => record('succeeded', GOOD));
  assert.deepEqual(world.sent.slice(2), ['CLEARED: NBA ingestion is working again.']);
  // A new problem alerts at once; it is not held back by the old reminder clock.
  await pass(35);
  assert.equal(world.sent.length, 4);
});

test('cycles that do not count as good: failed, still running, results only, games without odds', async () => {
  for (const [status, details] of [
    ['failed', GOOD],
    ['running', {}],
    ['succeeded', { eventsCount: 0, normalizedCount: 0, resultsOnly: true }],
    ['succeeded', { eventsCount: 5, normalizedCount: 0 }],
  ] as const) {
    const { world, record, pass } = setup();
    await pass(60, () => record(status, details));
    assert.equal(world.sent.length, 1, `${status} ${JSON.stringify(details)}`);
  }
});

test('a succeeded cycle with a missing or odd count is not good', async () => {
  for (const details of [
    { eventsCount: 5 },
    { eventsCount: 0 },
    { normalizedCount: 900 },
    {},
    { eventsCount: 5, normalizedCount: null },
    { eventsCount: null, normalizedCount: 900 },
    { eventsCount: 5, normalizedCount: '900' },
    { eventsCount: '5', normalizedCount: 900 },
    { provider: 'odds-api', eventsCount: 5, offersCount: 900 },
  ]) {
    const { world, record, pass } = setup();
    await pass(60, () => record('succeeded', details));
    assert.equal(world.sent.length, 1, JSON.stringify(details));
  }
});

test('each league is judged on its own', async () => {
  const { world, record, pass } = setup({ ...ON, UNIT_TALK_INGESTOR_LEAGUES: 'nba, NHL' });
  await pass(60, () => { record('failed', { error: 'boom' }, 'NHL'); record('succeeded', GOOD); });
  assert.equal(world.sent.length, 1);
  assert.match(world.sent[0]!, /no good NHL ingestion\. Last error/);
});

test('an ingestor that records nothing at all is reported', async () => {
  const { world, pass } = setup();
  await pass(60);
  assert.match(world.sent.join(), /the ingestor may not be running/);
});

test('a database that fails or never answers is reported', async () => {
  for (const read of ['throw', 'hang'] as const) {
    const { world, record, pass } = setup(ON, 5);
    await pass(5, () => record('succeeded', GOOD));
    world.read = read;
    await pass(35);
    assert.equal(world.sent.length, 1, read);
    assert.match(world.sent[0]!, /The database could not be read/);
  }
});

test('an alert that is not delivered is tried again at the next check', async () => {
  const { world, record, pass } = setup();
  world.deliver = false;
  await pass(50);
  assert.ok(world.attempts >= 3);
  world.deliver = true;
  await pass(5);
  assert.equal(world.sent.length, 1);
  // The all-clear is retried too.
  world.deliver = false;
  await pass(10, () => record('succeeded', GOOD));
  world.deliver = true;
  await pass(10, () => record('succeeded', GOOD));
  assert.deepEqual(world.sent.slice(1), ['CLEARED: NBA ingestion is working again.']);
});

test('a problem nobody was told about clears silently', async () => {
  const { world, record, pass } = setup();
  world.deliver = false;
  await pass(40);
  world.deliver = true;
  await pass(10, () => record('succeeded', GOOD));
  assert.deepEqual(world.sent, []);
});

test('a recorded stop: one alert with its reason, no second one for missing data', async () => {
  const { world, record, pass } = setup();
  await pass(5, () => record('succeeded', GOOD));
  world.stop = { reason: 'storage_total', detail: 'the database is full' };
  await pass(5);
  assert.equal(world.sent.length, 1, 'at the first check, not after the limit');
  assert.match(world.sent[0]!, /storage_total\. the database is full/);
  await pass(60);
  // An unreadable database does not look like a cleared stop.
  world.read = 'throw';
  await pass(60);
  world.read = 'ok';
  assert.equal(world.sent.length, 1);
  // Clearing it gives the ingestor a full limit to start again, then judges it.
  world.stop = null;
  await pass(35);
  assert.deepEqual(world.sent.slice(1), ['CLEARED: the SGO ingestion stop was cleared.']);
  await pass(5);
  assert.equal(world.sent.length, 3);
});

test('the database becomes unreadable during a recorded stop: reminders still go out', async () => {
  for (const read of ['throw', 'hang'] as const) {
    const { world, pass } = setup(ON, 5);
    world.stop = { reason: 'storage_total', detail: 'the database is full' };
    await pass(5);
    world.read = read;
    await pass(355);
    assert.equal(world.sent.length, 1, read);
    await pass(5);
    assert.equal(world.sent.length, 2, read);
    assert.match(world.sent[1]!, /storage_total\. the database is full \(The database could not be read/);
    // Nothing is called cleared until the database says so.
    world.read = 'ok';
    world.stop = null;
    await pass(5);
    assert.deepEqual(world.sent.slice(2), ['CLEARED: the SGO ingestion stop was cleared.']);
  }
});

test('a stop alert that was not delivered is retried while the database is unreadable', async () => {
  const { world, pass } = setup();
  world.stop = { reason: 'object_limit', detail: 'x' };
  world.deliver = false;
  await pass(5);
  assert.equal(world.attempts, 1);
  world.read = 'throw';
  await pass(10);
  assert.equal(world.attempts, 3);
  world.deliver = true;
  await pass(60);
  assert.equal(world.sent.length, 1);
  assert.match(world.sent[0]!, /object_limit/);
});

test('a stop during an open alert does not report the league as working', async () => {
  const { world, record, pass } = setup();
  await pass(40);
  world.stop = { reason: 'provider_refused', detail: 'x' };
  await pass(10);
  world.stop = null;
  await pass(20);
  assert.deepEqual(world.sent.map((message) => message.split(':')[0]), ['ALERT', 'ALERT', 'CLEARED']);
  await pass(5, () => record('succeeded', GOOD));
  assert.equal(world.sent.at(-1), 'CLEARED: NBA ingestion is working again.');
});

const cycle = (status: string, at: number) => {
  const time = new Date(at).toISOString();
  return { status, started_at: time, finished_at: time, details: { league: 'NBA', ...GOOD } };
};

test('a process that keeps restarting still reports late odds, on time and without repeats', async (t) => {
  for (const database of ['readable', 'down']) {
    for (const lifeMinutes of [1, 20, 30, 10_000]) {
      const name = `${database}, restarted every ${lifeMinutes} minutes`;
      const { sent } = await restarting({
        statePath: stateFile(t),
        lifeMinutes,
        minutes: 420,
        read: (runType, minute, at) => {
          if (minute < 400 && database === 'down') throw new Error('database down');
          if (runType !== 'ingestor.cycle') return [];
          return minute < 400 ? [cycle('failed', at), cycle('succeeded', START)] : [cycle('succeeded', at)];
        },
      });
      const kinds = sent.map(({ text }) => /ALERT|CLEARED/.exec(text)?.[0]);
      assert.deepEqual(kinds, ['ALERT', 'ALERT', 'CLEARED'], name);
      // Not before the limit: the first start after a deploy still gets its full 30 minutes.
      assert.ok(sent[0]!.minute > 30 && sent[0]!.minute <= 40, `${name}: first at ${sent[0]!.minute}`);
      assert.ok(sent[1]!.minute - sent[0]!.minute >= 360, `${name}: reminder at ${sent[1]!.minute}`);
    }
  }
});

test('a recorded stop survives restarts: no repeats, reminders, one all-clear, then a full limit', async (t) => {
  for (const lifeMinutes of [1, 20]) {
    const { sent } = await restarting({
      statePath: stateFile(t),
      lifeMinutes,
      minutes: 480,
      read: (runType, minute) => {
        // The database is down for most of the stop, reminder included.
        if (minute >= 10 && minute < 400) throw new Error('database down');
        if (runType !== 'ingestor.sgo_budget') return [];
        return [{ details: { stop: minute < 400 ? { reason: 'object_limit', detail: 'x' } : null } }];
      },
    });
    assert.deepEqual(
      sent.map(({ text }) => /ALERT: SGO ingestion is stopped|CLEARED: the SGO|ALERT: no good NBA/.exec(text)?.[0]),
      ['ALERT: SGO ingestion is stopped', 'ALERT: SGO ingestion is stopped', 'CLEARED: the SGO', 'ALERT: no good NBA'],
    );
    assert.deepEqual(sent.slice(0, 3).map(({ minute }) => minute), [0, 360, 400]);
    assert.ok(sent[3]!.minute > 430 && sent[3]!.minute <= 440, `late at ${sent[3]!.minute}`);
  }
});

/** One process after another on one saved state. Each is killed a moment after its check starts. */
function lives() {
  let saved = 'null';
  return async (
    minute: number,
    read: (at: number) => Promise<Array<Record<string, unknown>>>,
    hangs: (message: string) => boolean = () => false,
  ) => {
    let alive = true;
    const at = START + minute * MIN;
    const sent: string[] = [];
    const monitor = new IngestionMonitor({
      config: { enabled: true, leagues: ['NBA', 'NHL'], lateAfterMs: 30 * MIN },
      now: () => at,
      readTimeoutMs: 1_000,
      runs: { listByType: async (type) => (type === 'ingestor.cycle' ? read(at) : []) as unknown as Promise<SystemRunRecord[]> },
      store: { load: () => JSON.parse(saved) as unknown, save: (state) => { if (alive) saved = JSON.stringify(state); } },
      send: async (message) => {
        if (!alive || hangs(message)) return new Promise<boolean>(() => {});
        sent.push(message.split(/[.\s]+/u).slice(0, 4).join(' '));
        return true;
      },
    });
    void monitor.check();
    await new Promise((resolve) => setTimeout(resolve, 20));
    alive = false;
    return sent;
  };
}
const bothGood = async (at: number) =>
  ['NBA', 'NHL'].map((league) => ({ ...cycle('succeeded', at), details: { league, ...GOOD } }));

test('a process killed in the middle of a check loses nothing it had settled', async () => {
  const life = lives();
  const nhlHangs = (message: string) => message.includes('NHL');
  // Killed while the first read hangs: the limit still counts from that first start.
  assert.deepEqual(await life(0, () => new Promise(() => {})), []);
  // Killed while the second league's message is being sent: the first one is not repeated.
  assert.deepEqual(await life(31, async () => [], nhlHangs), ['ALERT: no good NBA']);
  assert.deepEqual(await life(36, async () => []), ['ALERT: no good NHL']);
  assert.deepEqual(await life(41, bothGood, nhlHangs), ['CLEARED: NBA ingestion is']);
  assert.deepEqual(await life(46, bothGood), ['CLEARED: NHL ingestion is']);
});

test('the last good cycle is remembered when the database fails after a restart', async () => {
  const life = lives();
  const down = async () => { throw new Error('down'); };
  assert.deepEqual(await life(0, bothGood), []);
  assert.deepEqual(await life(60, bothGood), []);
  assert.deepEqual(await life(85, down), []);
  assert.deepEqual(await life(95, down), ['ALERT: no good NBA', 'ALERT: no good NHL']);
});

test('a damaged, odd or unwritable state file never throws or holds an alert back', async (t) => {
  const future = START + 1e12;
  const odd = JSON.stringify({
    graceFrom: future,
    stop: { openedAt: 'x', sentAt: START },
    leagues: [null, { name: 'NBA', lastGood: future, alert: { openedAt: null, sentAt: START } }],
  });
  for (const content of ['', '{"graceFrom":', 'null', '[]', '{"leagues":5}', odd, 'a folder']) {
    const statePath = stateFile(t);
    if (content === 'a folder') mkdirSync(statePath);
    else writeFileSync(statePath, content);
    const { sent, logs } = await restarting({ statePath, lifeMinutes: 10_000, minutes: 60, read: () => [] });
    assert.deepEqual(sent.map(({ minute }) => minute), [35], content);
    if (content === 'a folder') assert.match(logs.join(), /state file not read.*state file not saved/);
  }
});

test('the limit is 30 minutes or three polls, whichever is longer', () => {
  const limit = (poll?: string) =>
    readIngestionMonitorConfig({ ...ON, UNIT_TALK_INGESTOR_POLL_MS: poll }).lateAfterMs / MIN;
  assert.deepEqual([undefined, 'junk', '60000', '900000'].map(limit), [30, 30, 30, 45]);
  assert.deepEqual(readIngestionMonitorConfig({}).leagues, ['NBA', 'NFL', 'MLB', 'NHL']);
});

test('delivered means a success answer; the webhook address is never logged', async () => {
  const logs: string[] = [];
  const logger = { error: (line: string) => void logs.push(line) };
  const hook = 'https://discord.test/api/webhooks/1/SECRET';
  const send = (url: string | undefined, answer: () => Promise<Response>) =>
    sendIngestionAlert(url, 'x', answer as typeof fetch, logger);
  assert.equal(await send(hook, async () => new Response(null, { status: 204 })), true);
  assert.deepEqual(logs, []);
  assert.equal(await send(hook, async () => new Response(null, { status: 404 })), false);
  assert.equal(await send(hook, async () => { throw new Error(`failed ${hook}`); }), false);
  assert.equal(await send(undefined, async () => new Response()), false);
  assert.equal(logs.length, 3);
  assert.doesNotMatch(logs.join(), /SECRET/);
});

test('the loop survives faults, checks every 5 minutes, and says when it is off', async (t) => {
  const run = async (env: Record<string, string>, checks: number) => {
    const logs: string[] = [];
    const posts: string[] = [];
    const sleeps: number[] = [];
    let at = START;
    const done = new Error('done');
    await startIngestionMonitor({
      env,
      statePath: stateFile(t),
      now: () => at,
      logger: { info: (line: string) => void logs.push(line), error: (line: string) => void logs.push(line) },
      runs: { listByType: async () => { throw new Error('down'); } },
      fetchImpl: (async (_url: string, init: RequestInit) => { posts.push(String(init.body)); return new Response(null, { status: 204 }); }) as typeof fetch,
      sleep: async (ms) => { sleeps.push(ms); at += ms; if (sleeps.length === checks) throw done; },
    }).catch((error: unknown) => assert.equal(error, done));
    return { logs, posts, sleeps };
  };
  const on = await run({ ...ON, UNIT_TALK_OPS_ALERT_WEBHOOK_URL: 'https://discord.test/x' }, 10);
  assert.deepEqual(new Set(on.sleeps), new Set([5 * MIN]));
  assert.equal(on.posts.length, 1);
  assert.match(on.logs[0]!, /on for NBA; alerts after 30 minutes/);
  const noHook = await run(ON, 3);
  assert.equal(noHook.logs.filter((line) => /no alert can be sent/.test(line)).length, 3);
  const off = await run({}, 1);
  assert.deepEqual([off.sleeps.length, off.logs.length], [0, 1]);
  assert.match(off.logs[0]!, /off/);
});
