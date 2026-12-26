import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTempWorkspace } from '../ops/temp-workspace.js';
import { openDuckDb } from '../warehouse/duckdb.js';
import { LocalObjectStore } from '../warehouse/object-store.js';
import { archiveLive } from './live-archive.js';
import { readLive, recordLive, type RecordOptions } from './live-record.js';

const T0 = Date.parse('2026-12-26T23:58:00Z');
const MINUTE = 60_000;
const START = T0 + 3 * 3600_000;

const event = (id: string, prices: Record<string, [number | null, number]>, startsAt = START) => ({
  eventID: id,
  status: { startsAt: new Date(startsAt).toISOString() },
  odds: {
    'points-A-game-ou-over': {
      byBookmaker: Object.fromEntries(Object.entries(prices).map(([book, [line, odds]]) =>
        [book, { ...(line === null ? {} : { overUnder: String(line) }), odds: String(odds), available: true, lastUpdatedAt: '2026-12-26T23:57:00Z' }])),
    },
  },
});
type Reply = { status?: number; data?: unknown[]; nextCursor?: string } | 'offline';

/** Replies are per league, in order. After the last one the league has no games. */
function setup(replies: Record<string, Reply[]>, extra: Partial<RecordOptions> = {}) {
  let clock = T0;
  const urls: URL[] = [];
  const waits: number[] = [];
  const options: RecordOptions = {
    apiKey: 'secret', outDir: join(createTempWorkspace('lab-'), 'sgo-live'), leagues: Object.keys(replies),
    until: T0 + Math.max(...Object.values(replies).map((list) => list.length)) * MINUTE,
    now: () => clock,
    wait: async (ms) => { waits.push(ms); clock += ms; },
    fetchImpl: (async (url: URL, init: RequestInit) => {
      urls.push(url);
      assert.equal(new Headers(init.headers).get('x-api-key'), 'secret');
      const reply = replies[url.searchParams.get('leagueID')!]!.shift() ?? { data: [] };
      if (reply === 'offline') throw new TypeError('fetch failed');
      const { status = 200, ...body } = reply;
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch,
    ...extra,
  };
  return { options, urls, waits };
}
async function boards(outDir: string, league = 'NBA') {
  const result: unknown[] = [];
  for await (const { t, board } of readLive(outDir, league)) {
    result.push([(t - T0) / MINUTE, Object.fromEntries([...board.values()].map((price) => [`${price.event}/${price.book}`, `${price.line} ${price.odds}`]))]);
  }
  return result;
}

test('the full board can be rebuilt at every look, across files and when prices leave', async () => {
  const { options, urls } = setup({ NBA: [
    { data: [event('g', { x: [20.5, -110], y: [20.5, -105] })] },
    { data: [event('g', { x: [20.5, -110], y: [21.5, -115] })] },
    { data: [event('g', { x: [20.5, -110] })] },
    { status: 404 },
  ] });
  const report = await recordLive(options);
  assert.equal(report.stoppedBecause, 'end date');
  // Two new, one move, then one price again at the start of the next file.
  assert.deepEqual(report.leagues, { NBA: { looks: 4, failedLooks: 0, changes: 4 } });
  assert.equal(readdirSync(options.outDir).length, 2);
  assert.deepEqual(await boards(options.outDir), [
    [0, { 'g/x': '20.5 -110', 'g/y': '20.5 -105' }],
    [1, { 'g/x': '20.5 -110', 'g/y': '21.5 -115' }],
    [2, { 'g/x': '20.5 -110' }],
    [3, {}],
  ]);
  assert.ok(urls.every((url) => !url.href.includes('secret')));
});

test('a price taken down is recorded, a moneyline has no line, and a started game is left out', async () => {
  const { options } = setup({ NBA: [
    { data: [event('g', { x: [null, -110], y: [20.5, -105] }), event('live', { x: [9.5, 100] }, T0 - MINUTE)] },
    { data: [event('g', { x: [null, -110] })] },
  ] });
  await recordLive(options);
  assert.deepEqual(await boards(options.outDir), [[0, { 'g/x': 'null -110', 'g/y': '20.5 -105' }], [1, { 'g/x': 'null -110' }]]);
});

test('leagues are kept apart: one failing or idle league does not slow another', async () => {
  const game = { data: [event('g', { x: [20.5, -110] })] };
  const { options, urls } = setup({ NBA: [game, game, game, game], NHL: [{ status: 500 }, game], NCAAB: [{ data: [] }] });
  const report = await recordLive(options);
  assert.equal(report.leagues['NBA']!.looks, 4);
  assert.deepEqual(report.leagues['NHL'], { looks: 2, failedLooks: 1, changes: 1 });
  assert.equal(urls.filter((url) => url.searchParams.get('leagueID') === 'NCAAB').length, 1);
  assert.equal((await boards(options.outDir, 'NHL')).length, 2);
});

test('an incomplete look is dropped, and it waits longer after each failure', async () => {
  const game = { data: [event('g', { x: [20.5, -110] })] };
  const { options, waits } = setup({ NBA: [game, { data: [event('g', {})], nextCursor: 'n' }, { status: 429 }, 'offline', game] }, { until: T0 + 8 * MINUTE });
  const report = await recordLive(options);
  assert.equal(report.leagues['NBA']!.failedLooks, 2);
  assert.deepEqual(waits.slice(0, 3), [MINUTE, 2 * MINUTE, 4 * MINUTE]);
  assert.deepEqual(await boards(options.outDir), [[0, { 'g/x': '20.5 -110' }], [7, { 'g/x': '20.5 -110' }]]);
});

test('it stops at once on a refused key, at the request limit and at the size limit', async () => {
  const cases = [
    [{ status: 403 }, {}, 'refused'],
    [{ data: [] }, { maxRequests: 1 }, 'request limit'],
    [{ data: [] }, { maxBytes: 1 }, 'folder size'],
  ] as const;
  for (const [reply, extra, reason] of cases) {
    const { options, urls } = setup({ NBA: [reply as Reply], NHL: [{ data: [] }] }, extra);
    assert.equal((await recordLive(options)).stoppedBecause, reason);
    assert.equal(urls.length, 1);
  }
});

test('a file cut off while writing keeps every look before the cut', async () => {
  const { options } = setup({ NBA: [{ data: [event('g', { x: [20.5, -110] })] }, { data: [event('g', { x: [21.5, -110] })] }] });
  await recordLive(options);
  const path = join(options.outDir, readdirSync(options.outDir)[0]!);
  writeFileSync(path, readFileSync(path).subarray(0, -30));
  assert.deepEqual(await boards(options.outDir), [[0, { 'g/x': '20.5 -110' }]]);
});

test('finished files move to the archive with every change and every look, and open ones stay', async () => {
  const { options } = setup({ NBA: [
    { data: [event('g', { x: [20.5, -110], y: [20.5, -105] })] },
    { data: [event('g', { x: [20.5, -110] })] },
    { data: [event('g', { x: [20.5, -110] })] },
  ] });
  await recordLive(options);
  const root = join(createTempWorkspace('lab-'), 'bucket');
  mkdirSync(root);
  const store = new LocalObjectStore(root);
  assert.equal((await archiveLive(options.outDir, store, T0 + 5 * MINUTE)).archived, 0);
  assert.deepEqual(await archiveLive(options.outDir, store, T0 + 3600_000 + 5 * MINUTE).then(({ archived, rows }) => ({ archived, rows })), { archived: 1, rows: 5 });
  assert.equal(readdirSync(options.outDir).length, 1);
  const [key] = await store.list('raw');
  assert.match(key!, /^raw\/sgo-live\/nba\/2026\/2026-12-26\/h18-\d+\.parquet$/);
  const db = await openDuckDb();
  const rows = await db.all(`SELECT look_at, odd_id, book, odds, full_board FROM read_parquet('${store.uriFor(key!)}') ORDER BY look_at, odd_id NULLS FIRST, book`);
  await db.close();
  assert.deepEqual(rows.map((row) => [row['book'], row['odds'], row['full_board']]), [[null, null, true], ['x', -110, true], ['y', -105, true], [null, null, false], ['y', null, false]]);
  assert.equal(rows[0]!['look_at'], new Date(T0).toISOString());
});

test('a local file is kept when the archived copy cannot be confirmed', async () => {
  const { options } = setup({ NBA: [{ data: [event('g', { x: [20.5, -110] })] }] });
  await recordLive(options);
  const root = join(createTempWorkspace('lab-'), 'bucket');
  mkdirSync(root);
  const store = new LocalObjectStore(root);
  store.get = async () => Buffer.from('other');
  await assert.rejects(archiveLive(options.outDir, store, T0 + 24 * 3600_000), /kept/);
  assert.equal(readdirSync(options.outDir).length, 1);
});
