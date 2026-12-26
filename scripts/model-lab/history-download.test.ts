import assert from 'node:assert/strict';
import { mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTempWorkspace } from '../ops/temp-workspace.js';
import { downloadHistory, readHistory, summarizeHistory, weeks } from './history-download.js';

const game = (id: string, closeOverUnder: string | undefined) => ({
  eventID: id,
  status: { startsAt: '2026-01-03T00:00:00.000Z' },
  players: { A: {} },
  results: { game: { A: { points: 27, minutesPlayed: 35 }, home: { points: 110 } } },
  odds: {
    'points-A-game-ou-over': { betTypeID: 'ou', periodID: 'game', statID: 'points', playerID: 'A', score: 27, byBookmaker: { x: { closeOdds: '-110', closeOverUnder } } },
    'points-A-1h-ou-over': { betTypeID: 'ou', periodID: '1h', statID: 'points', playerID: 'A', score: 12, byBookmaker: {} },
  },
});
const folder = () => join(createTempWorkspace('lab-'), 'sgo-nba');
const period = { from: '2026-01-01', to: '2026-01-10' };

function server(pages: { status?: number; data?: unknown[]; nextCursor?: string }[]) {
  const urls: URL[] = [];
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    urls.push(url);
    assert.equal(new Headers(init.headers).get('x-api-key'), 'secret');
    const { status = 200, ...body } = pages[urls.length - 1] ?? { data: [] };
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { urls, options: { apiKey: 'secret', pauseMs: 0, fetchImpl, ...period } };
}

test('weeks cover the period once, last day included', () => {
  assert.deepEqual(weeks('2026-01-01', '2026-01-10').map((w) => [w.start.slice(0, 10), w.end.slice(0, 10)]), [['2026-01-01', '2026-01-08'], ['2026-01-08', '2026-01-11']]);
});

test('it follows pages, keeps the key out of the address, and does not ask twice for a saved week', async () => {
  const outDir = folder();
  const first = server([{ data: [game('a', '25.5')], nextCursor: 'n' }, { data: [game('b', undefined)] }, { status: 404 }]);
  assert.deepEqual(await downloadHistory({ ...first.options, outDir }), { stoppedBecause: 'finished', httpStatus: 404, requests: 3, weeksSaved: 2 });
  assert.equal(first.urls[1]?.searchParams.get('cursor'), 'n');
  assert.ok(first.urls.every((url) => !url.href.includes('secret') && url.searchParams.get('includeOpenCloseOdds') === 'true'));
  const again = server([]);
  await downloadHistory({ ...again.options, outDir });
  assert.equal(again.urls.length, 0);
  assert.deepEqual([...readHistory(outDir, period.from, period.to)].map((g) => g['eventID']), ['a', 'b']);
});

test('a week that stops halfway is not kept as finished', async () => {
  for (const [pages, reason] of [
    [[{ data: [game('a', '1.5')], nextCursor: 'n' }, { status: 429 }], 'refused'],
    [[{ data: [game('a', '1.5')], nextCursor: 'n' }, { status: 404 }], 'refused'],
    [[{ data: [], nextCursor: 'n' }, { data: [], nextCursor: 'n' }], 'repeated page'],
  ] as const) {
    const outDir = folder();
    const report = await downloadHistory({ ...server(pages as never).options, outDir });
    assert.equal(report.stoppedBecause, reason);
    assert.deepEqual(readdirSync(outDir), []);
  }
});

test('it stops at the request limit', async () => {
  const { urls, options } = server([{ data: [] }]);
  assert.equal((await downloadHistory({ ...options, outDir: folder(), maxRequests: 1 })).stoppedBecause, 'request limit');
  assert.equal(urls.length, 1);
});

test('it refuses a repository or a folder that does not say it holds SGO data', async () => {
  const { urls, options } = server([]);
  const repo = createTempWorkspace('lab-');
  mkdirSync(join(repo, '.git'));
  await assert.rejects(downloadHistory({ ...options, outDir: join(repo, 'sgo-nba') }), /outside any git/);
  await assert.rejects(downloadHistory({ ...options, outDir: join(tmpdir(), 'nba') }), /must contain "sgo"/);
  assert.equal(urls.length, 0);
});

test('the summary counts usable sides and prints no values', () => {
  const summary = summarizeHistory([game('a', '25.5'), game('b', undefined)]);
  assert.deepEqual(summary.months, { '2026-01': { games: 2, gamesWithMinutes: 2, sides: 2, withResult: 2, usable: 1, usableAtThreeBooks: 0 } });
  assert.deepEqual(summary.fields['playerResult'], ['minutesPlayed', 'points']);
  assert.ok(!JSON.stringify(summary).includes('25.5'));
});

test('each league goes to its own folder and counts its own props', async () => {
  const { urls, options } = server([{ data: [] }, { data: [] }]);
  await assert.rejects(downloadHistory({ ...options, league: 'NHL', outDir: folder() }), /must contain "nhl"/);
  await assert.rejects(downloadHistory({ ...options, league: 'XFL', outDir: folder() }), /Use one of/);
  assert.equal(urls.length, 0);
  await downloadHistory({ ...options, league: 'NHL', outDir: join(createTempWorkspace('lab-'), 'sgo-nhl') });
  assert.ok(urls.every((url) => url.searchParams.get('leagueID') === 'NHL'));
  assert.equal(summarizeHistory([game('a', '25.5')], 'NFL').months['2026-01']!.sides, 0);
});

test('a period that ends or starts inside a saved week still reads its games, and only those', async () => {
  const outDir = folder();
  const at = (id: string, day: string) => ({ ...game(id, '25.5'), status: { startsAt: `${day}T20:00:00.000Z` } });
  await downloadHistory({ ...server([{ data: [at('a', '2026-01-02'), at('b', '2026-01-05')] }, { data: [at('c', '2026-01-08')] }]).options, outDir });
  const ids = (from: string, to: string) => [...readHistory(outDir, from, to)].map((g) => g['eventID']);
  assert.deepEqual(ids('2026-01-01', '2026-01-03'), ['a']);
  assert.deepEqual(ids('2026-01-05', '2026-01-08'), ['b', 'c']);
});
