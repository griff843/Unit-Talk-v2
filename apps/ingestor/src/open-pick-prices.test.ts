import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test, { after } from 'node:test';
import { openPickCheckMs } from '@unit-talk/config';
import { createInMemoryIngestorRepositoryBundle } from '@unit-talk/db';
import { BookTimeMemory } from './book-time-memory.js';
import { runIngestorCycles } from './ingestor-runner.js';
import { createOpenPickReader, OpenPickChecks, type OpenPickGame } from './open-pick-prices.js';
import { DEFAULT_DB_WRITE_POLICY } from './provider-ingestion-policy.js';
import type { SgoUsageBudget } from './sgo-usage-budget.js';

const ownFolder = mkdtempSync(`${tmpdir()}/ingestor-test-`);
process.chdir(ownFolder);
after(() => {
  process.chdir(tmpdir());
  rmSync(ownFolder, { recursive: true, force: true });
});

const START = Date.parse('2027-01-02T00:00:00.000Z');
const HOUR = 3_600_000;
const POINTS = 'points-all-game-ou';
const BOOKER = 'DEVIN_BOOKER_1_NBA';
const prop = (providerEventId: string) => ({ providerEventId, marketKey: POINTS, providerParticipantId: BOOKER });
const game = (providerEventId: string, over: Partial<OpenPickGame> = {}): OpenPickGame => ({
  providerEventId, sportId: 'NBA', startsAt: new Date(START + HOUR).toISOString(), props: [], gameLines: false, ...over,
});

/** Every game answers with a total and with one player's points, whatever was asked for. */
function reply(url: URL, line = '27.5', odds = '-110'): Response {
  const market = (entity: string, value: string) =>
    Object.fromEntries(['over', 'under'].map((side) => {
      const oddID = `points-${entity}-game-ou-${side}`;
      return [oddID, {
        oddID, ...(entity === 'all' ? {} : { playerID: entity }), bookOverUnder: value, bookOdds: odds,
        byBookmaker: { fanduel: { odds, overUnder: value, available: true } },
      }];
    }));
  return Response.json({
    data: (url.searchParams.get('eventIDs') ?? '').split(',').filter(Boolean).map((eventID) => ({
      eventID, leagueID: url.searchParams.get('leagueID'),
      status: { oddsAvailable: true, startsAt: new Date(START + HOUR).toISOString() },
      odds: { ...market('all', '224.5'), ...market(BOOKER, line) },
    })),
  });
}

function setup(options: {
  games: () => OpenPickGame[];
  busy?: () => boolean;
  spare?: () => boolean;
  answer?: (url: URL) => Response | Promise<Response>;
  finishWaitMs?: number;
}) {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const urls: URL[] = [];
  const warnings: string[] = [];
  const clock = { now: START };
  const history: number[] = [];
  const checks = new OpenPickChecks({ intervalMs: 60_000, readOpenPicks: async () => options.games() }, {
    apiKey: 'test-key',
    leagues: ['NBA', 'NFL'],
    providerOffers: {
      upsertBatch: async (offers, how) => {
        const result = await repositories.providerOffers.upsertBatch(offers, how);
        history.push(result.historyCount);
        return result;
      },
    },
    // Only the share is asked here. Charging a request is the fetcher's own, tested with it.
    budget: options.spare
      ? ({ hasSpare: options.spare, reserve: async () => ({ at: 0, objects: 0 }), settle: () => {}, accessConfirmed: () => {} } as unknown as SgoUsageBudget)
      : undefined,
    bookTimes: new BookTimeMemory(() => clock.now),
    dbWritePolicy: DEFAULT_DB_WRITE_POLICY,
    isBusy: options.busy ?? (() => false),
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      urls.push(url);
      return (options.answer ?? reply)(url);
    },
    logger: { info: () => {}, warn: (message: string) => void warnings.push(message) },
    now: () => clock.now,
    finishWaitMs: options.finishWaitMs,
  });
  const current = (providerEventId: string, providerParticipantId: string | null) =>
    repositories.providerOffers.listCurrentMarketOffers!({
      providerKey: 'sgo', providerEventId, providerMarketKey: POINTS, providerParticipantId, bookmakerKeys: ['fanduel'],
    });
  return { checks, urls, warnings, clock, history, current };
}

test('one request reads every open game of a league, and each game keeps only what was picked in it', async () => {
  const { checks, urls, current } = setup({
    games: () => [game('a', { props: [prop('a')] }), game('b', { gameLines: true })],
  });
  await checks.pass();
  assert.equal(urls.length, 1, 'no request for a league without an open pick');
  assert.equal(urls[0]!.searchParams.get('eventIDs'), 'a,b');
  const ids = urls[0]!.searchParams.get('oddID')!.split(',');
  assert.equal(ids.length, 8);
  assert.ok(ids.includes(`points-${BOOKER}-game-ou-over`) && ids.includes('points-home-game-ml-home'));
  assert.equal(urls[0]!.searchParams.has('includeAltLines'), false);
  assert.equal((await current('a', BOOKER)).length, 1);
  assert.equal((await current('a', null)).length, 0);
  assert.equal((await current('b', null)).length, 1);
  assert.equal((await current('b', BOOKER)).length, 0);
});

test('every check updates the current price, and history gets a row only when the line or price changed', async () => {
  let line = '27.5';
  let odds = '-110';
  const { checks, clock, history, current } = setup({
    games: () => [game('a', { props: [prop('a')] })],
    answer: (url) => reply(url, line, odds),
  });
  const next = async () => { await checks.pass(); clock.now += 60_000; };
  await next();
  await next();
  assert.equal((await current('a', BOOKER))[0]!.snapshot_at, new Date(START + 60_000).toISOString());
  odds = '-125';
  await next();
  line = '28.5';
  await next();
  assert.equal(Number((await current('a', BOOKER))[0]!.line), 28.5);
  assert.ok(history[0]! > 0);
  assert.equal(history[1], 0);
  assert.ok(history[2]! > 0 && history[3]! > 0);
  // The league's own round may have saved another price since, so the same price is saved again.
  await checks.finish('NFL');
  await next();
  assert.equal(history[4], 0);
  await checks.finish('NBA');
  await next();
  assert.ok(history[5]! > 0);
});

test('nothing is asked for while the league is busy, the budget is half used, or the game is long over', async () => {
  const open = () => [game('a', { gameLines: true })];
  const busy = setup({ games: open, busy: () => true });
  await busy.checks.pass();
  assert.equal(busy.urls.length, 0);

  const full = setup({ games: open, spare: () => false });
  await full.checks.pass();
  assert.equal(full.urls.length, 0);
  assert.match(full.warnings.join(), /kept for the full rounds/);

  const over = setup({ games: () => [game('a', { gameLines: true, startsAt: new Date(START - 6 * HOUR).toISOString() })] });
  await over.checks.pass();
  assert.equal(over.urls.length, 0);
});

test('a failure is logged and the checks rest, then go on', async () => {
  let broken = true;
  const { checks, urls, clock, warnings } = setup({
    games: () => [game('a', { gameLines: true })],
    answer: (url) => (broken ? new Response('{}', { status: 400 }) : reply(url)),
  });
  await checks.pass();
  assert.match(warnings.join(), /check failed, resting 5 minutes/);
  broken = false;
  clock.now += 4 * 60_000;
  await checks.pass();
  assert.equal(urls.length, 1);
  clock.now += 60_000;
  await checks.pass();
  assert.equal(urls.length, 2);
});

test('a full round waits for a running check of its own league only, and checks never overlap', async () => {
  let answer!: () => void;
  const { checks, urls } = setup({
    games: () => [game('a', { gameLines: true })],
    answer: (url) => new Promise((done) => { answer = () => done(reply(url)); }),
  });
  const pass = checks.pass();
  await new Promise((done) => setTimeout(done, 20));
  await checks.pass();
  assert.equal(urls.length, 1);
  assert.equal(await checks.finish('NFL'), true);
  let finished = false;
  const waiting = checks.finish('NBA').then(() => { finished = true; });
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(finished, false);
  answer();
  await Promise.all([pass, waiting]);
  assert.equal(finished, true);
});

test('a league whose check does not stop is not free for its full round', async () => {
  let answer!: () => void;
  const { checks } = setup({
    games: () => [game('a', { gameLines: true })],
    answer: (url) => new Promise((done) => { answer = () => done(reply(url)); }),
    finishWaitMs: 20,
  });
  const pass = checks.pass();
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(await checks.finish('NBA'), false);
  answer();
  await pass;
  assert.equal(await checks.finish('NBA'), true);
});

test('the collector skips a league, and says so, while its price check has not stopped', async (t) => {
  t.mock.method(OpenPickChecks.prototype, 'finish', async (league: string) => league !== 'NBA');
  const alerts: string[] = [];
  const [cycle] = await runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(),
    leagues: ['NBA', 'NFL'], apiKey: 'test-key', maxCycles: 1, skipResults: true,
    fetchImpl: async () => Response.json({ data: [] }),
    logger: { info: () => {}, warn: () => {} },
    onStalenessAlert: async (message) => void alerts.push(message),
    openPickChecks: { intervalMs: 60_000, readOpenPicks: async () => [] },
  });
  assert.deepEqual(cycle!.results.map((result) => result.league), ['NFL']);
  assert.match(alerts.join(), /league=NBA SKIP/);
});

test('the collector runs the checks between rounds, and only when they are on', async () => {
  for (const on of [true, false]) {
    let checked = 0;
    await runIngestorCycles({
      repositories: createInMemoryIngestorRepositoryBundle(),
      leagues: ['NBA'], apiKey: 'test-key', maxCycles: 2, skipResults: true,
      // Only the wait between the two rounds, which needs the checks' timer to fire.
      sleep: () => new Promise((done) => setTimeout(done, 100)),
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.searchParams.get('eventIDs') === 'a') checked += 1;
        return url.searchParams.has('eventIDs') ? reply(url) : Response.json({ data: [] });
      },
      logger: { info: () => {}, warn: () => {} },
      ...(on ? {
        openPickChecks: {
          intervalMs: 20,
          readOpenPicks: async () => [game('a', { gameLines: true, startsAt: new Date(Date.now() + HOUR).toISOString() })],
        },
      } : {}),
    });
    assert.equal(checked > 0, on);
  }
});

test('the checks stop while the collector is paused by its budget check, and go on after a good one', async () => {
  let checked = 0;
  let cycle = 0;
  const during: number[] = [];
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const budget = {
    startCycle: () => void (cycle += 1), endCycle: async () => {}, renew: async () => {},
    gate: async () => ({ action: 'run' }),
    // One unreadable size pauses the second round.
    checkStorage: async () => (cycle === 2 ? { action: 'pause', reason: 'the database size could not be read' } : { action: 'run' }),
    recordAccountUsage: async () => ({ action: 'run' }),
    hasSpare: () => true, reserve: async () => ({ at: 0, objects: 0 }), settle: () => {}, accessConfirmed: () => {},
  } as unknown as SgoUsageBudget;
  await runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(),
    leagues: ['NBA'], apiKey: 'test-key', maxCycles: 4, skipResults: true, sgoBudget: budget,
    sleep: async () => {
      // A check already running when the round ended may still finish.
      await wait(30);
      const before = checked;
      await wait(120);
      during.push(checked - before);
    },
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.get('eventIDs') === 'a') checked += 1;
      return url.searchParams.has('eventIDs') ? reply(url) : Response.json({ data: [] });
    },
    logger: { info: () => {}, warn: () => {} },
    openPickChecks: {
      intervalMs: 20,
      readOpenPicks: async () => [game('a', { gameLines: true, startsAt: new Date(Date.now() + HOUR).toISOString() })],
    },
  });
  assert.deepEqual(during.map((count) => count > 0), [true, false, true]);
});

test('open picks are read by game, without Track Only ones, and a broken read throws', async () => {
  const originalFetch = globalThis.fetch;
  const requests: URL[] = [];
  const pick = (event_id: string, over = {}) => ({
    market: POINTS, market_type_id: null, event_id, mode: null, participants: { external_id: BOOKER }, ...over,
  });
  let picks: unknown = [
    pick('1'), pick('1', { market: 'moneyline', participants: { external_id: 'SUNS' } }),
    pick('2', { mode: 'track-only' }), pick('3', { market: 'game_total_ou', participants: null }),
  ];
  globalThis.fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);
    requests.push(url);
    if (url.pathname.endsWith('/picks')) return picks ? Response.json(picks) : new Response('{"message":"down"}', { status: 400 });
    return Response.json([
      { id: '1', external_id: 'a', sport_id: 'NBA', starts_at: '2027-01-02T01:00:00Z' },
      { id: '3', external_id: 'c', sport_id: 'NFL', starts_at: '2027-01-02T01:00:00Z' },
    ]);
  };
  try {
    const read = createOpenPickReader({ url: 'http://127.0.0.1:54321', key: 'loopback-key', role: 'service_role' }, async () => null);
    assert.deepEqual((await read()).map(({ providerEventId, props, gameLines }) => ({ providerEventId, props: props.length, gameLines })), [
      { providerEventId: 'a', props: 1, gameLines: true },
      { providerEventId: 'c', props: 0, gameLines: true },
    ]);
    assert.equal(requests[0]!.searchParams.get('status'), 'eq.posted');
    assert.equal(requests[1]!.searchParams.get('id'), 'in.(1,3)');
    picks = null;
    await assert.rejects(read, /Open picks could not be read/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('only a whole number from one to five minutes turns the checks on', () => {
  for (const value of [undefined, '', '0', 'true', '59999', '300001', '60000.5']) {
    assert.equal(openPickCheckMs({ UNIT_TALK_OPEN_PICK_CHECK_MS: value }), null, String(value));
  }
  assert.equal(openPickCheckMs({ UNIT_TALK_OPEN_PICK_CHECK_MS: ' 60000 ' }), 60_000);
});
