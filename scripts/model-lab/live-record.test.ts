import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTempWorkspace } from '../ops/temp-workspace.js';
import { readLive, recordLive, type RecordOptions } from './live-record.js';

const T0 = Date.parse('2026-12-26T23:58:00Z');
const MINUTE = 60_000;
const START = T0 + 3 * 3600_000;

const event = (id: string, prices: Record<string, [number, number]>, startsAt = START) => ({
  eventID: id,
  status: { startsAt: new Date(startsAt).toISOString() },
  odds: {
    over: {
      betTypeID: 'ou', periodID: 'game', statID: 'points', playerID: 'A', sideID: 'over',
      byBookmaker: Object.fromEntries(Object.entries(prices).map(([book, [line, odds]]) => [book, { overUnder: String(line), odds: String(odds), available: true, lastUpdatedAt: '2026-12-26T23:57:00Z' }])),
    },
  },
});
type Reply = { status?: number; data?: unknown[]; nextCursor?: string } | 'offline';

function setup(replies: Reply[], extra: Partial<RecordOptions> = {}) {
  let clock = T0;
  const urls: URL[] = [];
  const waits: number[] = [];
  const options: RecordOptions = {
    apiKey: 'secret', outDir: join(createTempWorkspace('lab-'), 'sgo-live'), until: T0 + replies.length * MINUTE,
    now: () => clock,
    wait: async (ms) => { waits.push(ms); clock += ms; },
    fetchImpl: (async (url: URL, init: RequestInit) => {
      urls.push(url);
      assert.equal(new Headers(init.headers).get('x-api-key'), 'secret');
      const reply = replies[urls.length - 1] ?? { data: [] };
      if (reply === 'offline') throw new TypeError('fetch failed');
      const { status = 200, ...body } = reply;
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch,
    ...extra,
  };
  return { options, urls, waits };
}
const boards = (outDir: string) => Array.from(readLive(outDir), ({ t, board }) =>
  [(t - T0) / MINUTE, Object.fromEntries([...board.values()].map((price) => [`${price.event}/${price.book}`, `${price.line} ${price.odds}`]))]);

test('the full board can be rebuilt at every look, across midnight and when prices leave', async () => {
  const { options, urls } = setup([
    { data: [event('g', { x: [20.5, -110], y: [20.5, -105] })] },
    { data: [event('g', { x: [20.5, -110], y: [21.5, -115] })] },
    { data: [event('g', { x: [20.5, -110] })] },
    { status: 404 },
  ]);
  const report = await recordLive(options);
  assert.equal(report.stoppedBecause, 'end date');
  assert.equal(report.looks, 4);
  assert.equal(report.changes, 4); // two new, one move, then one price again at the start of the next day's file
  assert.equal(readdirSync(options.outDir).length, 2);
  assert.deepEqual(boards(options.outDir), [
    [0, { 'g/x': '20.5 -110', 'g/y': '20.5 -105' }],
    [1, { 'g/x': '20.5 -110', 'g/y': '21.5 -115' }],
    [2, { 'g/x': '20.5 -110' }],
    [3, {}],
  ]);
  assert.ok(urls.every((url) => !url.href.includes('secret')));
});

test('a price taken down is recorded, and a started game is left out', async () => {
  const { options } = setup([
    { data: [event('g', { x: [20.5, -110], y: [20.5, -105] }), event('live', { x: [9.5, 100] }, T0 - MINUTE)] },
    { data: [event('g', { x: [20.5, -110] })] },
  ]);
  await recordLive(options);
  assert.deepEqual(boards(options.outDir), [[0, { 'g/x': '20.5 -110', 'g/y': '20.5 -105' }], [1, { 'g/x': '20.5 -110' }]]);
});

test('an incomplete look is dropped, and it waits longer after each failure', async () => {
  const { options, waits } = setup([
    { data: [event('g', { x: [20.5, -110] })] },
    { data: [event('g', {})], nextCursor: 'n' },
    { status: 429 },
    'offline',
    { data: [event('g', { x: [20.5, -110] })] },
  ], { until: T0 + 8 * MINUTE });
  const report = await recordLive(options);
  assert.equal(report.failedLooks, 2);
  assert.deepEqual(waits.slice(0, 3), [MINUTE, 2 * MINUTE, 4 * MINUTE]);
  assert.deepEqual(boards(options.outDir), [[0, { 'g/x': '20.5 -110' }], [7, { 'g/x': '20.5 -110' }]]);
});

test('it stops at once on a refused key, at the request limit and at the size limit', async () => {
  const refused = setup([{ status: 403 }, { data: [] }]);
  assert.equal((await recordLive(refused.options)).stoppedBecause, 'refused');
  assert.equal(refused.urls.length, 1);
  const limited = setup([{ data: [] }, { data: [] }], { maxRequests: 1 });
  assert.equal((await recordLive(limited.options)).stoppedBecause, 'request limit');
  assert.equal(limited.urls.length, 1);
  const full = setup([{ data: [] }, { data: [] }], { maxBytes: 1 });
  assert.equal((await recordLive(full.options)).stoppedBecause, 'folder size');
  assert.equal(full.urls.length, 1);
});

test('a file cut off while writing keeps every look before the cut', async () => {
  const { options } = setup([{ data: [event('g', { x: [20.5, -110] })] }, { data: [event('g', { x: [21.5, -110] })] }]);
  await recordLive(options);
  const path = join(options.outDir, readdirSync(options.outDir)[0]!);
  writeFileSync(path, readFileSync(path).subarray(0, -30));
  assert.deepEqual(boards(options.outDir), [[0, { 'g/x': '20.5 -110' }]]);
});
