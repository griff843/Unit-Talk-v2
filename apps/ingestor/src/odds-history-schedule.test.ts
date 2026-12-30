import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createInMemoryIngestorRepositoryBundle,
  InMemoryProviderOfferRepository,
  type ProviderOfferUpsertInput,
} from '@unit-talk/db';
import { ingestLeague } from './ingest-league.js';
import { runIngestorCycles } from './ingestor-runner.js';
import { HISTORY_STATE_KEY, historySaveIntervalMs, OddsHistorySchedule } from './odds-history-schedule.js';
import { buildProviderOfferIdempotencyKey } from './sgo-normalizer.js';

// WORK-2026121528: far-off games go to history less often; nothing that matters is lost.

const T0 = Date.parse('2026-12-15T12:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (minute: number) => new Date(T0 + minute * MINUTE).toISOString();

interface Price {
  game?: string; sport?: string; market?: string; player?: string | null; book?: string | null;
  line?: number; over?: number; type?: 'current' | 'open' | 'close'; isOpening?: boolean;
}

function offer(minute: number, price: Price = {}): ProviderOfferUpsertInput {
  const { game = 'g1', sport = 'NBA', market = 'points', player = 'p1', book = 'fanduel', line = 20.5, over = -110, type = 'current' } = price;
  return {
    providerKey: 'sgo', providerEventId: game, providerMarketKey: market, providerParticipantId: player,
    sportKey: sport, line, overOdds: over, underOdds: -110, devigMode: 'PAIRED',
    isOpening: price.isOpening ?? type === 'open', isClosing: type === 'close', snapshotAt: at(minute), bookmakerKey: book,
    idempotencyKey: buildProviderOfferIdempotencyKey({
      providerKey: 'sgo', providerEventId: game, providerMarketKey: market, providerParticipantId: player,
      line, snapshotAt: at(minute), bookmakerKey: book, priceSource: type,
    }),
  };
}

/** One league with its database. `poll` does what the save step does. */
function league(start: string | null | ((minute: number) => string | null), repository = new InMemoryProviderOfferRepository(), name = 'NBA') {
  const ownGame = name === 'NBA' ? 'g1' : `g1-${name}`;
  const warnings: string[] = [];
  const create = () => new OddsHistorySchedule(repository, 'sgo', name, (message) => warnings.push(message));
  let schedule = create();
  const startsAt = typeof start === 'function' ? start : () => start;
  return {
    repository,
    warnings,
    restart: () => { schedule = create(); },
    games: () => Object.keys(schedule.state()),
    /** SGO answered, but with no offers for this league. */
    empty: (minute: number, events: string[] = ['g1']) =>
      schedule.noOffers(at(minute), events.map((providerEventId) => ({ providerEventId, startsAt: startsAt(minute) }))),
    async closing(start: number, market = 'points') {
      return (await repository.findClosingLine({
        providerEventId: ownGame, providerMarketKey: market, providerParticipantId: 'p1', bookmakerKey: 'fanduel', before: at(start),
      }))?.snapshot_at ?? null;
    },
    async poll(minute: number, prices: Price[] = [{}], options: { fails?: boolean; failsLater?: boolean; signal?: AbortSignal; events?: string[]; metadata?: Record<string, unknown> } = {}) {
      const events = (options.events ?? [ownGame]).map((providerEventId) => ({ providerEventId, startsAt: startsAt(minute) }));
      await schedule.startCycle(at(minute), events, options.signal);
      const rows = prices.map((price) => offer(minute, { game: ownGame, sport: name, ...price }));
      // As the save step does: a game whose skipped prices were not copied keeps its current offers.
      const result = await repository.upsertBatch(rows.filter((row) => !schedule.keepsCurrent(row.providerEventId)), {
        saveToHistory: (row) => schedule.shouldSave(row),
      });
      await repository.upsertCycleStatus({
        runId: `run-${name}-${minute}`, providerKey: 'sgo', league: name, cycleSnapshotAt: at(minute),
        stageStatus: options.fails ? 'failed' : 'merged',
        metadata: options.metadata ?? { [HISTORY_STATE_KEY]: schedule.state() },
      });
      if (!options.fails) schedule.cycleStored();
      // A step after the save failed: the failure path rewrites the same row.
      if (options.failsLater) {
        await repository.upsertCycleStatus({
          runId: `run-${name}-${minute}`, providerKey: 'sgo', league: name, cycleSnapshotAt: at(minute), stageStatus: 'failed', metadata: {},
        });
      }
      return result.historyCount;
    },
    async saved(filter: (row: { provider_market_key: string | null; provider_event_id: string | null }) => boolean = () => true) {
      const rows = (await repository.listAll()).filter(filter);
      return rows.map((row) => (Date.parse(row.snapshot_at ?? '') - T0) / MINUTE).sort((a, b) => a - b);
    },
    async current(market = 'points') {
      return repository.findLatestScopedOffer({ sportKey: 'NBA', providerEventId: 'g1', providerMarketKey: market, providerParticipantId: 'p1', line: 20.5 });
    },
  };
}

const gaps = (minutes: number[]) => [...new Set(minutes.slice(1).map((minute, index) => minute - minutes[index]!))];

test('the interval follows the time to the start, and an unknown start saves every poll', () => {
  const start = at(0);
  const before = (ms: number) => historySaveIntervalMs(start, new Date(T0 - ms).toISOString()) / MINUTE;
  assert.equal(before(24 * HOUR + 1), 30);
  assert.equal(before(24 * HOUR), 15);
  assert.equal(before(3 * HOUR), 15);
  assert.equal(before(3 * HOUR - 1), 0);
  assert.equal(before(0), 0);
  assert.equal(before(-2 * HOUR), 0);
  for (const unknown of [null, '', 'soon']) assert.equal(historySaveIntervalMs(unknown, start), 0);
});

test('over a whole game, history thins out far from the start and the current offer moves on every poll', async () => {
  const nba = league(at(36 * 60));
  for (let minute = 0; minute <= 38 * 60; minute += 5) {
    await nba.poll(minute, [{ over: -110 - (minute / 5) }]);
    assert.equal((await nba.current())?.snapshot_at, at(minute));
    assert.equal((await nba.current())?.over_odds, -110 - (minute / 5));
  }
  const saved = await nba.saved();
  assert.deepEqual(gaps(saved.filter((minute) => minute < 12 * 60)), [30]);
  assert.deepEqual(gaps(saved.filter((minute) => minute >= 12 * 60 && minute <= 33 * 60)), [15]);
  assert.deepEqual(gaps(saved.filter((minute) => minute > 33 * 60)), [5]);
  assert.ok(saved.includes(38 * 60));
  assert.equal(saved.length, 24 + 85 + 60);
});

test('a poll that comes late does not shift into saving more often than allowed', async () => {
  const nba = league(at(40 * 60));
  for (const minute of [0, 29, 31, 60, 61]) await nba.poll(minute);
  assert.deepEqual(await nba.saved(), [0, 31, 61]);
});

test('a game without a start time is saved on every poll', async () => {
  const nba = league(null);
  for (const minute of [0, 5, 10]) await nba.poll(minute);
  assert.deepEqual(await nba.saved(), [0, 5, 10]);
});

test('a line seen for the first time is saved at once, and its repeats wait their turn', async () => {
  const nba = league(at(40 * 60));
  await nba.poll(0);
  // Two lines of one new market in one poll are both new.
  await nba.poll(5, [{}, { market: 'rebounds', line: 8.5 }, { market: 'rebounds', line: 9.5 }]);
  await nba.poll(10, [{}, { market: 'rebounds', line: 8.5 }, { market: 'rebounds', line: 9.5 }]);
  await nba.poll(15, [{ book: 'draftkings' }, { player: 'p2' }]);
  assert.deepEqual(await nba.saved((row) => row.provider_market_key === 'rebounds'), [5, 5]);
  assert.deepEqual(await nba.saved((row) => row.provider_market_key === 'points'), [0, 15, 15]);
});

test('each opening and closing price is saved when it first appears, and when it changes', async () => {
  const nba = league(at(40 * 60));
  const count = async (minute: number, prices: Price[]) => nba.poll(minute, [{}, ...prices]);
  assert.equal(await count(0, []), 1);
  assert.equal(await count(5, [{ type: 'open' }]), 1);
  assert.equal(await count(10, [{ type: 'open' }]), 0);
  assert.equal(await count(15, [{ type: 'open', line: 21.5 }]), 1);
  assert.equal(await count(20, [{ type: 'open', line: 21.5 }, { type: 'close' }]), 1);
  assert.equal(await count(25, [{ type: 'open', line: 21.5, over: -120 }, { type: 'close' }]), 1);
  // A live price the ingestor wrongly marks as opening again is still a repeat.
  assert.equal(await nba.poll(29, [{ isOpening: true }]), 0);
});

test('a price withdrawn between saves reaches history, with its own time, when the game gets close', async () => {
  const nba = league(at(40 * 60));
  await nba.poll(0, [{}, { market: 'assists', over: -101 }]);
  await nba.poll(5, [{}, { market: 'assists', over: -105 }]);
  for (let minute = 10; minute < 37 * 60; minute += 5) await nba.poll(minute);
  assert.deepEqual(await nba.saved((row) => row.provider_market_key === 'assists'), [0]);
  await nba.poll(37 * 60 + 5);
  assert.deepEqual(await nba.saved((row) => row.provider_market_key === 'assists'), [0, 5]);
  const closing = await nba.repository.findClosingLine({
    providerEventId: 'g1', providerMarketKey: 'assists', providerParticipantId: 'p1', bookmakerKey: 'fanduel', before: at(40 * 60),
  });
  assert.equal(closing?.over_odds, -105);
});

test('the last price before the start survives a gap in polling, an early start, and a game that leaves the feed', async () => {
  const outage = league(at(4 * 60));
  await outage.poll(0);
  await outage.poll(10, [{ over: -130 }]);
  await outage.poll(5 * 60, [{ over: 400 }]); // next good poll: the game is on
  assert.deepEqual(await outage.saved(), [0, 10, 300]);

  const early = league((minute) => (minute < 15 ? at(10 * 60) : at(14)));
  await early.poll(0);
  await early.poll(10);
  await early.poll(15);
  assert.deepEqual(await early.saved(), [0, 10, 15]);

  const gone = league(at(4 * 60));
  await gone.poll(0);
  await gone.poll(10);
  for (const minute of [60, 70, 80]) await gone.poll(minute, [{ game: 'g2' }], { events: ['g2'] });
  const copied = [0, 10];
  assert.deepEqual(await gone.saved((row) => row.provider_event_id === 'g1'), copied, 'the stored start time is enough');
});

test('a moved start time changes the schedule from the next poll', async () => {
  const nba = league((minute) => (minute < 30 ? at(40 * 60) : minute < 60 ? at(60 + 60) : at(48 * 60)));
  for (let minute = 0; minute <= 90; minute += 5) await nba.poll(minute);
  // 30 minutes apart, then every poll (25 is copied as the last skipped price), then 30 again.
  assert.deepEqual(await nba.saved(), [0, 25, 30, 35, 40, 45, 50, 55, 85]);
});

test('a process restarted before every poll writes exactly the same history', async () => {
  const history = async (restarts: boolean) => {
    const nba = league(at(30 * 60));
    for (let minute = 0; minute <= 31 * 60; minute += 5) {
      if (restarts) nba.restart();
      await nba.poll(minute, [
        { over: -110 - (minute % 7) },
        { type: 'open' },
        ...(minute >= 20 ? [{ market: 'rebounds' }] : []),
        ...(minute >= 500 && minute < 900 ? [{ market: 'assists', over: -100 - (minute % 11) }] : []),
      ]);
    }
    return (await nba.repository.listAll()).map((row) => row.idempotency_key).sort();
  };
  const steady = await history(false);
  assert.ok(steady.length > 200);
  assert.deepEqual(await history(true), steady);
});

test('after a restart each game is read back from its own last save, so no save is read twice', async () => {
  const repository = new InMemoryProviderOfferRepository();
  const games = [{ providerEventId: 'far', startsAt: at(40 * 60) }, { providerEventId: 'g1', startsAt: at(10 * 60) }, { providerEventId: 'g2', startsAt: at(10 * 60) }];
  const reads: Array<[string[], string, number]> = [];
  const list = repository.listSavedOffers.bind(repository);
  repository.listSavedOffers = async (input) => {
    const rows = await list(input);
    reads.push([input.providerEventIds, input.snapshotAtOrAfter, rows.length]);
    return rows;
  };
  let schedule = new OddsHistorySchedule(repository, 'sgo', 'NBA');
  const poll = async (minute: number) => {
    await schedule.startCycle(at(minute), games);
    const { historyCount } = await repository.upsertBatch(games.map((game) => offer(minute, { game: game.providerEventId })), { saveToHistory: (row) => schedule.shouldSave(row) });
    await repository.upsertCycleStatus({
      runId: `run-${minute}`, providerKey: 'sgo', league: 'NBA', cycleSnapshotAt: at(minute), stageStatus: 'merged',
      metadata: { [HISTORY_STATE_KEY]: schedule.state() },
    });
    return historyCount;
  };
  assert.deepEqual([await poll(0), await poll(15)], [3, 2]);
  schedule = new OddsHistorySchedule(repository, 'sgo', 'NBA');
  reads.length = 0;
  assert.equal(await poll(20), 0, 'every line is recognised');
  assert.deepEqual(reads, [[['far'], at(0), 1], [['g1', 'g2'], at(15), 2]]);
});

test('a poll that was not stored does not use up the turn, and its new lines still count as new', async () => {
  const nba = league(at(40 * 60));
  await nba.poll(0);
  assert.equal(await nba.poll(30, [{}], { fails: true }), 1);
  assert.equal(await nba.poll(35), 1, 'due since 30');
  assert.equal(await nba.poll(40), 0);
});

test('polls that keep failing after the save write the same history, with no more work, as polls that work', async () => {
  const run = async (failsLater: boolean) => {
    const nba = league(at(26 * 60));
    let copies = 0;
    const copy = nba.repository.saveSkippedOffers.bind(nba.repository);
    nba.repository.saveSkippedOffers = async (input) => { copies += 1; return copy(input); };
    for (let minute = 0; minute <= 28 * 60; minute += 5) {
      // Steals are withdrawn between two saves, so their last price must be copied.
      await nba.poll(minute, [{ over: -110 - minute }, ...(minute <= 40 ? [{ market: 'steals', over: -110 - minute }] : [])], { failsLater });
    }
    return { points: await nba.saved((row) => row.provider_market_key === 'points'), steals: await nba.saved((row) => row.provider_market_key === 'steals'), copies };
  };
  const working = await run(false);
  assert.ok(working.steals.includes(40));
  assert.deepEqual(await run(true), working);
});

test('after failures of both kinds and a success, the last price before the start is in history', async () => {
  for (const restartAt of [null, 10, 20, 25]) {
    const nba = league(at(4 * 60));
    await nba.poll(0);
    await nba.poll(5, [{}], { failsLater: true });
    await nba.poll(10, [{}], { failsLater: true });
    if (restartAt === 10) nba.restart();
    await nba.poll(20, [{}], { fails: true });
    if (restartAt === 20) nba.restart();
    await nba.poll(25, [{}], { failsLater: true });
    if (restartAt === 25) nba.restart();
    await nba.poll(30, [{}], { failsLater: true });
    await nba.poll(65, []);
    assert.equal(await nba.closing(4 * 60), at(30), `restart after ${restartAt}`);
  }
});

test('the last poll before the start is always in history, in each league, after a failure or a restart', async () => {
  const names = ['NBA', 'NHL', 'NFL'];
  // Polling stops 5 minutes before the start, or already while the game is thinned.
  for (const last of [235, 55]) {
    for (const hit of names) {
      for (const event of ['failure', 'restart', 'failure and restart']) {
        const repository = new InMemoryProviderOfferRepository();
        const leagues = names.map((name) => ({ name, games: league(at(240), repository, name) }));
        for (let minute = 0; minute <= 245; minute += 5) {
          if (minute > last && minute <= 240) continue;
          for (const { name, games } of leagues) {
            const struck = name === hit && (minute === last - 5 || minute === last);
            await games.poll(minute, minute > 240 ? [] : [{}], { failsLater: struck && event.includes('failure') });
            if (struck && event.includes('restart')) games.restart();
          }
        }
        for (const { name, games } of leagues) {
          const label = `${name}, last poll at ${last}, ${event} in ${hit}`;
          assert.equal(await games.closing(240), at(last), label);
          if (last !== 55) continue;
          const own = await games.saved((row) => row.provider_event_id === (name === 'NBA' ? 'g1' : `g1-${name}`));
          assert.deepEqual(own, [0, 15, 30, 45, 55], label);
        }
      }
    }
  }
});

test('a restart while polls keep failing costs one more save, not one on every poll', async () => {
  const nba = league(at(40 * 60));
  await nba.poll(0);
  await nba.poll(30, [{}], { failsLater: true });
  await nba.poll(35, [{}], { failsLater: true });
  assert.deepEqual(await nba.saved(), [0, 30]);
  nba.restart();
  // The first poll after the restart may save everything. The next ones use the schedule it kept.
  for (const minute of [40, 45, 50]) await nba.poll(minute, [{}], { failsLater: true });
  assert.deepEqual(await nba.saved(), [0, 30, 40]);
});

test('a poll that fails while planning does not change the schedule in memory', async () => {
  const nba = league(at(40 * 60));
  await nba.poll(0);
  await nba.poll(5, [{}], { failsLater: true });
  // Planning counts the game as saved at 30, and then the cycle stops.
  await assert.rejects(nba.poll(30, [{}], { signal: AbortSignal.abort() }));
  assert.equal(await nba.poll(35, [{}], { failsLater: true }), 1, 'still due since 30');
  assert.deepEqual(await nba.saved(), [0, 35]);
});

test('a newer stored cycle wins over the one in memory', async () => {
  const nba = league(at(40 * 60));
  await nba.poll(0);
  await league(at(40 * 60), nba.repository).poll(30);
  assert.equal(await nba.poll(35), 0, 'saved at 30 by another process');
});

test('the schedule in memory forgets finished games too', async () => {
  const nba = league(at(5 * 24 * 60));
  const copied: string[] = [];
  const copy = nba.repository.saveSkippedOffers.bind(nba.repository);
  nba.repository.saveSkippedOffers = async (input) => { copied.push(input.providerEventId); return copy(input); };
  await nba.poll(0, [{}], { failsLater: true });
  const later = (minute: number) => nba.poll(minute, [{ game: 'g2' }], { events: ['g2'], failsLater: true });
  await later(5);
  assert.deepEqual(nba.games(), ['g1', 'g2']);
  await later(72 * 60);
  await later(72 * 60 + 5);
  assert.deepEqual(nba.games(), ['g2']);
  assert.deepEqual(copied, ['g1'], 'copied once, then gone');
});

test('a stored schedule that cannot be read saves everything', async () => {
  for (const broken of [{}, { [HISTORY_STATE_KEY]: 'x' }, { [HISTORY_STATE_KEY]: { g1: 5 } }, { [HISTORY_STATE_KEY]: { g1: { savedAt: 'x' } } }, { [HISTORY_STATE_KEY]: { g1: { savedAt: at(0) } } }, { [HISTORY_STATE_KEY]: { g1: { savedAt: at(60), seenAt: at(60) } } }]) {
    const nba = league(at(40 * 60));
    await nba.poll(0, [{}], { metadata: broken });
    assert.equal(await nba.poll(5), 1, JSON.stringify(broken));
  }
});

test('one game whose skipped prices cannot be copied does not stop the poll, and is tried again', async () => {
  const nba = league(at(4 * 60));
  const both = { events: ['g1', 'g2'] };
  await nba.poll(0, [{}, { game: 'g2' }], both);
  await nba.poll(10, [{ over: -130 }, { game: 'g2', over: -140 }], both);
  const real = nba.repository.saveSkippedOffers.bind(nba.repository);
  nba.repository.saveSkippedOffers = async (input) => {
    if (input.providerEventId === 'g1') throw new Error('refused');
    return real(input);
  };
  assert.equal(await nba.poll(65, [{ game: 'g2' }], both), 1, 'the poll is stored');
  assert.deepEqual(await nba.saved((row) => row.provider_event_id === 'g2'), [0, 10, 65]);
  assert.deepEqual(await nba.saved((row) => row.provider_event_id === 'g1'), [0]);
  assert.match(nba.warnings.join(), /g1 not copied.*refused/);
  nba.repository.saveSkippedOffers = async (input) => ({ ...(await real(input)), tooOld: 3 });
  await nba.poll(70, [{ game: 'g2' }], both);
  assert.deepEqual(await nba.saved((row) => row.provider_event_id === 'g1'), [0, 10]);
  assert.match(nba.warnings.join(), /3 skipped price\(s\) of g1 are older/);
});

test('a failed copy on the first poll after an outage keeps the last price before the start', async () => {
  // No poll in the last 3 hours before the start, so the price from minute 10 is only in the current offers.
  const nba = league(at(4 * 60));
  await nba.poll(0);
  await nba.poll(10, [{ over: -130 }]);
  const real = nba.repository.saveSkippedOffers.bind(nba.repository);
  let failures = 1;
  nba.repository.saveSkippedOffers = async (input) => {
    if (failures-- > 0) throw new Error('refused');
    return real(input);
  };
  await nba.poll(241, [{ over: 400 }]);
  assert.equal((await nba.current())?.over_odds, -130, 'the current offer is kept while its copy is pending');
  await nba.poll(246, [{ over: 410 }]);
  assert.deepEqual(await nba.saved(), [0, 10, 246]);
  assert.equal(await nba.closing(4 * 60), at(10));
  assert.equal((await nba.current())?.over_odds, 410, 'and moves on once the copy is done');
});

test('a timed-out cycle stops before the next copy, and the next poll copies the rest', async () => {
  const repository = new InMemoryProviderOfferRepository();
  const games = ['g1', 'g2', 'g3'].map((providerEventId) => ({ providerEventId, startsAt: at(5 * 60) }));
  const warnings: string[] = [];
  const schedule = new OddsHistorySchedule(repository, 'sgo', 'NBA', (message) => warnings.push(message));
  for (const minute of [0, 5]) {
    await schedule.startCycle(at(minute), games);
    await repository.upsertBatch(games.map((game) => offer(minute, { game: game.providerEventId })), { saveToHistory: (row) => schedule.shouldSave(row) });
    await repository.upsertCycleStatus({
      runId: `run-${minute}`, providerKey: 'sgo', league: 'NBA', cycleSnapshotAt: at(minute), stageStatus: 'merged',
      metadata: { [HISTORY_STATE_KEY]: schedule.state() },
    });
  }
  const copy = repository.saveSkippedOffers.bind(repository);
  const copied: string[] = [];
  let timeOut = new AbortController();
  repository.saveSkippedOffers = async (input) => {
    copied.push(input.providerEventId);
    timeOut.abort(new Error('timed out'));
    return copy(input);
  };
  await assert.rejects(schedule.startCycle(at(150), games, timeOut.signal), /timed out/);
  assert.deepEqual(copied, ['g1']);
  // A poll without offers stops there too. It never fails the cycle by itself.
  timeOut = new AbortController();
  await schedule.noOffers(at(155), games, timeOut.signal);
  assert.deepEqual(copied, ['g1', 'g2']);
  assert.match(warnings.join(), /not checked for NBA: timed out/);
  timeOut = new AbortController();
  await assert.rejects(schedule.startCycle(at(160), games, timeOut.signal), /timed out/);
  await schedule.startCycle(at(165), games);
  assert.deepEqual(copied, ['g1', 'g2', 'g3']);
  assert.equal((await repository.listAll()).length, 6, 'every skipped price is in history, once');
});

test('polls that bring no offers still copy the skipped prices, once', async () => {
  const nba = league(at(4 * 60));
  await nba.poll(0);
  await nba.poll(10);
  let copies = 0;
  const real = nba.repository.saveSkippedOffers.bind(nba.repository);
  nba.repository.saveSkippedOffers = (input) => { copies += 1; return real(input); };
  await nba.empty(30);
  assert.equal(copies, 0, 'still more than 3 hours away');
  await nba.empty(65);
  await nba.empty(70, []);
  assert.equal(copies, 1);
  assert.equal(await nba.closing(4 * 60), at(10));

  nba.repository.getLatestMergedCycleStatus = async () => { throw new Error('database down'); };
  await nba.empty(75);
  assert.match(nba.warnings.join(), /not checked for NBA: database down/);
});

test('a game copied by a poll without offers is copied again after its start moved away and back', async () => {
  const nba = league((minute) => (minute >= 70 && minute < 80 ? at(40 * 60) : at(4 * 60)));
  await nba.poll(0);
  await nba.poll(10);
  await nba.empty(65);
  await nba.poll(70);
  await nba.poll(75);
  assert.deepEqual(await nba.saved(), [0, 10, 70]);
  await nba.poll(80, []);
  assert.equal(await nba.closing(4 * 60), at(75));
});

test('prices from a poll that failed after storing them are copied too', async () => {
  for (const restarts of [false, true]) {
    for (const minutes of [[0, 5, 10], [0, 5]]) {
      const nba = league(at(4 * 60));
      const last = minutes.at(-1)!;
      for (const minute of minutes) await nba.poll(minute, [{}], { fails: minute === last });
      if (restarts) nba.restart();
      await nba.poll(65, []);
      assert.equal(await nba.closing(4 * 60), at(last), `${minutes.join()} restarts=${restarts}`);
    }
  }
  // The start moved away and back, and only the failed poll in between skipped anything.
  const moved = league((minute) => (minute === 5 ? at(40 * 60) : at(60)));
  await moved.poll(0);
  await moved.poll(5, [{}], { fails: true });
  await moved.poll(10, []);
  assert.equal(await moved.closing(60), at(5));
});

test('a game that left the feed is copied before it is forgotten', async () => {
  const other = { events: ['g2'] };
  const forgotten = async (refuse: boolean) => {
    const nba = league(at(5 * 24 * 60));
    await nba.poll(0);
    await nba.poll(10);
    if (refuse) nba.repository.saveSkippedOffers = async () => { throw new Error('refused'); };
    const left = async (hours: number) => {
      await nba.poll(10 + hours * 60, [{ game: 'g2' }], other);
      return 'g1' in ((await nba.repository.getLatestMergedCycleStatus('sgo', 'NBA'))?.metadata[HISTORY_STATE_KEY] as object);
    };
    return { nba, left };
  };
  const { nba, left } = await forgotten(false);
  assert.equal(await left(71), true);
  assert.equal(await nba.closing(5 * 24 * 60), at(0));
  assert.equal(await left(72), false);
  assert.equal(await nba.closing(5 * 24 * 60), at(10));

  const refused = await forgotten(true);
  assert.equal(await refused.left(72), true, 'kept while it cannot be copied');
  assert.equal(await refused.left(7 * 24), false, 'but not for ever');
});

test('a game is forgotten 72 hours after it left the feed', async () => {
  const nba = league(null);
  await nba.poll(0);
  const keys = async (minute: number) => {
    await nba.poll(minute, [], { events: [] });
    return Object.keys((await nba.repository.getLatestMergedCycleStatus('sgo', 'NBA'))?.metadata[HISTORY_STATE_KEY] as object);
  };
  assert.deepEqual(await keys(72 * 60 - 1), ['g1']);
  assert.deepEqual(await keys(72 * 60), []);
});

// ── The real ingestor, from SGO's reply to the stored rows ───────────────────

function sgoReply(startsAt: string, over: number, withRebounds: boolean) {
  const book = (side: number) => ({ odds: String(side), overUnder: '20.5', openOdds: '-115', openOverUnder: '19.5', available: true });
  const market = (stat: string) => Object.fromEntries((['over', 'under'] as const).map((side) => [
    `${stat}-LEBRON_JAMES_1_NBA-game-ou-${side}`,
    {
      oddID: `${stat}-LEBRON_JAMES_1_NBA-game-ou-${side}`, statID: stat, statEntityID: 'LEBRON_JAMES_1_NBA', periodID: 'game',
      betTypeID: 'ou', sideID: side, playerID: 'LEBRON_JAMES_1_NBA', bookOdds: String(over), bookOverUnder: '20.5',
      byBookmaker: { fanduel: book(over) },
    },
  ]));
  return { data: [{
    eventID: 'evt-1', leagueID: 'NBA', sportID: 'BASKETBALL', type: 'match',
    teams: { home: { teamID: 'H', names: { long: 'Home' } }, away: { teamID: 'A', names: { long: 'Away' } } },
    status: { startsAt, started: false, completed: false, cancelled: false, ended: false, live: false, delayed: false },
    players: { LEBRON_JAMES_1_NBA: { playerID: 'LEBRON_JAMES_1_NBA', name: 'LeBron James', teamID: 'H' } },
    odds: { ...market('points'), ...(withRebounds ? market('rebounds') : {}) },
  }] };
}

function ingestor() {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const schedule = new OddsHistorySchedule(repositories.providerOffers, 'sgo', 'NBA');
  const run = (minute: number, options: Record<string, unknown> = {}) => ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: at(minute), historySchedule: schedule, skipResults: true, sleep: async () => undefined,
    fetchImpl: async () => new Response(JSON.stringify(sgoReply(at(40 * 60), -110 - minute, minute >= 10))),
    ...options,
  });
  const status = async () => (await repositories.providerOffers.getLatestMergedCycleStatus('sgo', 'NBA'))!;
  const times = async () => [...new Set((await repositories.providerOffers.listAll()).map((row) => row.snapshot_at))].sort();
  return { repositories, run, status, times };
}

test('ingestLeague thins history, keeps the current offer fresh, and records what it saved', async () => {
  const { repositories, run, status, times } = ingestor();
  await run(0);
  const first = (await status()).metadata['historyCount'] as number;
  assert.ok(first >= 3, 'consensus, book and opening rows');
  await run(5);
  assert.equal((await status()).metadata['historyCount'], 0);
  assert.equal((await status()).merged_count, first, 'a thinned poll still counts as stored offers');
  // The ingestion monitor (WORK-2026121518, Part 3) reads these three. With history thinned to nothing,
  // the poll must still report every price it brought, or a healthy poll would look like an outage.
  const cycles = await repositories.runs.listByType('ingestor.cycle', 10);
  assert.equal(cycles.length, 2);
  for (const cycle of cycles) {
    const { eventsCount, normalizedCount } = cycle.details as Record<string, unknown>;
    assert.deepEqual([cycle.status, eventsCount, normalizedCount], ['succeeded', 1, first]);
  }
  await run(10); // rebounds appear
  assert.equal((await status()).metadata['historyCount'], first);
  const current = await repositories.providerOffers.findLatestScopedOffer({
    sportKey: 'NBA', providerEventId: 'evt-1', providerMarketKey: 'points-all-game-ou', providerParticipantId: 'LEBRON_JAMES_1_NBA', line: 20.5,
  });
  assert.equal(current?.snapshot_at, at(10));
  assert.equal(current?.over_odds, -120);
  assert.deepEqual(await times(), [at(0), at(10)]);
});

test('ingestLeague copies the skipped prices when a poll brings no offers', async () => {
  const { run, times } = ingestor();
  const start = at(40 * 60);
  const reply = (empty: boolean) => async () => {
    const body = sgoReply(start, -110, false);
    if (empty) body.data[0]!.odds = {};
    return new Response(JSON.stringify(body));
  };
  await run(0, { fetchImpl: reply(false) });
  await run(5, { fetchImpl: reply(false) });
  assert.deepEqual(await times(), [at(0)]);
  await run(37 * 60 + 5, { fetchImpl: reply(true), historical: true });
  assert.deepEqual(await times(), [at(0)], 'a historical load has no schedule');
  await run(37 * 60 + 5, { fetchImpl: reply(true) });
  assert.deepEqual(await times(), [at(0), at(5)]);
});

test('ingestLeague leaves a game\'s current offers alone while its skipped prices cannot be copied', async () => {
  const { repositories, run, times } = ingestor();
  const reply = (over: number) => async () => new Response(JSON.stringify(sgoReply(at(4 * 60), over, false)));
  await run(0, { fetchImpl: reply(-110) });
  await run(10, { fetchImpl: reply(-130) });
  const real = repositories.providerOffers.saveSkippedOffers.bind(repositories.providerOffers);
  let failures = 1;
  repositories.providerOffers.saveSkippedOffers = async (input) => {
    if (failures-- > 0) throw new Error('refused');
    return real(input);
  };
  // The first poll after an outage comes after the start, and its copy fails once.
  await run(241, { fetchImpl: reply(400) });
  await run(246, { fetchImpl: reply(410) });
  assert.deepEqual(await times(), [at(0), at(10), at(246)]);
});

test('ingestLeague raises a held game as a partial failure in the cycle status, and clears it once the copy works', async () => {
  const { repositories, run, status } = ingestor();
  const reply = (over: number) => async () => new Response(JSON.stringify(sgoReply(at(4 * 60), over, false)));
  await run(0, { fetchImpl: reply(-110) });
  await run(10, { fetchImpl: reply(-130) });
  const real = repositories.providerOffers.saveSkippedOffers.bind(repositories.providerOffers);
  let failures = 1;
  repositories.providerOffers.saveSkippedOffers = async (input) => {
    if (failures-- > 0) throw new Error('refused');
    return real(input);
  };
  await run(181, { fetchImpl: reply(-140) }); // inside the last 3 hours, before the start
  const held = await status();
  assert.match(held.last_error ?? '', /Odds history: 1 game\(s\) kept their current offers/);
  assert.equal(held.failure_category, 'partial_market_failure');
  assert.deepEqual(held.metadata['heldGames'], { count: 1, eventIds: ['evt-1'] });
  await run(186, { fetchImpl: reply(-150) });
  const clear = await status();
  // These polls are dated in the past, so the freshness check may still flag them, but not as a hold.
  assert.doesNotMatch(clear.last_error ?? '', /kept their current offers/);
  assert.notEqual(clear.failure_category, 'partial_market_failure');
  assert.deepEqual(clear.metadata['heldGames'], { count: 0, eventIds: [] });
});

test('an ingest that fails while storing odds leaves the turn open', async () => {
  const { repositories, run, times } = ingestor();
  await run(0);
  const real = repositories.providerOffers.upsertBatch.bind(repositories.providerOffers);
  repositories.providerOffers.upsertBatch = async () => { throw new Error('database down'); };
  await run(30).catch(() => undefined);
  repositories.providerOffers.upsertBatch = real;
  await run(35);
  assert.deepEqual(await times(), [at(0), at(35)]);
});

test('an ingest that keeps failing after the odds are stored keeps to the schedule and loses no price', async () => {
  const start = at(40 * 60);
  const reply = (empty: boolean) => async () => {
    const body = sgoReply(start, -110, false);
    if (empty) body.data[0]!.odds = {};
    return new Response(JSON.stringify(body));
  };
  for (const failure of ['run record down', 'timed out'] as const) {
    const { repositories, run, status, times } = ingestor();
    await run(0, { fetchImpl: reply(false) });
    const { runs } = repositories;
    const completeRun = runs.completeRun.bind(runs);
    let deadline = new AbortController();
    if (failure === 'run record down') {
      // The odds are stored, then recording the successful run fails.
      runs.completeRun = async (input) => {
        if (input.status === 'succeeded') throw new Error(failure);
        return completeRun(input);
      };
    } else {
      // Success is recorded, but the answer arrives after the deadline.
      runs.completeRun = async (input) => {
        const stored = await completeRun(input);
        if (input.status === 'succeeded') deadline.abort(new Error(failure));
        return stored;
      };
    }
    for (const minute of [5, 10, 30, 35, 40]) {
      deadline = new AbortController();
      await assert.rejects(run(minute, { fetchImpl: reply(false), signal: deadline.signal }), new RegExp(failure));
    }
    assert.equal((await status()).cycle_snapshot_at, at(0), 'the database only knows the last good cycle');
    assert.deepEqual(await times(), [at(0), at(30)], failure);
    runs.completeRun = completeRun;
    await run(37 * 60 + 5, { fetchImpl: reply(true) });
    assert.deepEqual(await times(), [at(0), at(30), at(40)], failure);
  }
});

test('a cycle whose status row is refused is not kept in memory, and no price is lost', async () => {
  const start = at(40 * 60);
  const reply = (empty: boolean) => async () => {
    const body = sgoReply(start, -110, false);
    if (empty) body.data[0]!.odds = {};
    return new Response(JSON.stringify(body));
  };
  const { repositories, run, times } = ingestor();
  const { providerOffers } = repositories;
  await run(0, { fetchImpl: reply(false) });
  const write = providerOffers.upsertCycleStatus.bind(providerOffers);
  providerOffers.upsertCycleStatus = async (input) => {
    if (input.stageStatus === 'merged') throw new Error('status refused');
    return write(input);
  };
  await assert.rejects(run(30, { fetchImpl: reply(false) }), /status refused/);
  providerOffers.upsertCycleStatus = write;
  await run(35, { fetchImpl: reply(false) });
  assert.deepEqual(await times(), [at(0), at(30), at(35)], 'the turn at 30 is still open');
  await run(40, { fetchImpl: reply(false) });
  await run(37 * 60 + 5, { fetchImpl: reply(true) });
  assert.deepEqual(await times(), [at(0), at(30), at(35), at(40)]);
});

test('a historical load and a caller without a schedule save every row', async () => {
  for (const options of [{ historical: true }, { historySchedule: undefined }]) {
    const { run, times } = ingestor();
    await run(0, options);
    await run(5, options);
    assert.deepEqual(await times(), [at(0), at(5)], JSON.stringify(options));
  }
});

test('the polling loop uses the schedule', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const start = new Date(Date.now() + 40 * HOUR).toISOString();
  await runIngestorCycles({
    repositories, leagues: ['NBA'], apiKey: 'test-key', maxCycles: 3, skipResults: true, sleep: async () => undefined,
    fetchImpl: async () => { await new Promise((done) => setTimeout(done, 5)); return new Response(JSON.stringify(sgoReply(start, -110, false))); },
    logger: { warn: () => undefined, info: () => undefined },
  });
  const rows = await repositories.providerOffers.listAll();
  assert.ok(rows.length > 0);
  assert.equal(new Set(rows.map((row) => row.snapshot_at)).size, 1, 'three polls seconds apart are one save');
});

test('two leagues each keep their own schedule, also when they keep failing after the save', async () => {
  for (const fails of [true, false]) {
    const repositories = createInMemoryIngestorRepositoryBundle();
    if (fails) {
      const completeRun = repositories.runs.completeRun.bind(repositories.runs);
      repositories.runs.completeRun = async (input) => {
        if (input.status === 'succeeded') throw new Error('run record down');
        return completeRun(input);
      };
    }
    const start = new Date(Date.now() + 40 * HOUR).toISOString();
    await runIngestorCycles({
      repositories, leagues: ['NBA', 'MLB'], apiKey: 'test-key', maxCycles: 3, skipResults: true, sleep: async () => undefined,
      fetchImpl: async (url) => {
        await new Promise((done) => setTimeout(done, 5));
        const name = String(url).includes('MLB') ? 'MLB' : 'NBA';
        return new Response(JSON.stringify(sgoReply(start, -110, false)).replaceAll('NBA', name).replaceAll('evt-1', `evt-${name}`));
      },
      logger: { warn: () => undefined, info: () => undefined },
    });
    const rows = await repositories.providerOffers.listAll();
    for (const name of ['NBA', 'MLB']) {
      const times = rows.filter((row) => row.provider_event_id === `evt-${name}`).map((row) => row.snapshot_at);
      assert.equal(new Set(times).size, 1, `${name}: three polls seconds apart are one save`);
      if (fails) continue;
      // A shared schedule would put one league's games in the other's row.
      const stored = await repositories.providerOffers.getLatestMergedCycleStatus('sgo', name);
      const { historySchedule } = stored!.metadata as { historySchedule: Record<string, unknown> };
      assert.deepEqual(Object.keys(historySchedule), [`evt-${name}`], `${name}: only its own games`);
    }
  }
});

test('thinned history gives the same closing price as full history, with opening prices on every poll', async () => {
  const closings: unknown[][] = [];
  for (const thinned of [true, false]) {
    const result: unknown[] = [];
    // The start, and the minute each line's live price was last offered.
    for (const [start, lastOffered] of [[40 * 60, 40 * 60 - 5], [40 * 60, 7 * 60 + 5], [5 * 60, 70]] as const) {
      const nba = league(thinned ? at(start) : null);
      for (let minute = 0; minute <= start + 10; minute += 5) {
        const live = minute <= lastOffered ? [{ over: -110 - (minute % 37) }] : [];
        await nba.poll(minute, [{ type: 'open', over: 250 }, ...live, { market: 'rebounds', type: 'open', over: 250 }]);
      }
      const closing = (market: string) => nba.repository.findClosingLine({
        providerEventId: 'g1', providerMarketKey: market, providerParticipantId: 'p1', bookmakerKey: 'fanduel', before: at(start),
      });
      const price = await closing('points');
      assert.equal(price?.snapshot_at, at(lastOffered));
      assert.equal(price?.over_odds, -110 - (lastOffered % 37));
      assert.equal(await closing('rebounds'), null, 'only an opening price');
      result.push(price?.idempotency_key);
    }
    closings.push(result);
  }
  assert.deepEqual(closings[0], closings[1]);
});

test('in 100 random games, thinned and full history give the same closing price', async () => {
  let seed = 1528;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let game = 0; game < 100; game += 1) {
    const first = Math.round(random() * 100) * 60 + 4 * 60;
    const moved = random() < 0.4 ? Math.round(random() * 100) * 60 + 4 * 60 : first;
    const movedAt = Math.round(random() * Math.min(first, moved));
    const start = (minute: number) => (minute < movedAt ? first : moved);
    const withdrawn = Math.round(random() * moved);
    const leaves = random() < 0.3 ? Math.round(random() * moved) : Infinity;
    const leagues = [league((minute) => at(start(minute))), league(null)];
    for (let minute = 0; ; minute += 5 + Math.floor(random() * 4) * 5) {
      const last = minute > moved;
      const kind = random();
      const inFeed = minute < leaves;
      const restarts = random() < 0.05;
      for (const nba of leagues) {
        if (restarts) nba.restart();
        if (!last && kind < 0.1) await nba.empty(minute, inFeed ? ['g1'] : []);
        else await nba.poll(minute, [
          ...(inFeed ? [{ over: -110 - (minute % 37) }] : []),
          ...(inFeed && minute <= withdrawn ? [{ market: 'assists', over: -110 - (minute % 41) }] : []),
        ], { fails: !last && kind > 0.85, events: inFeed ? ['g1'] : [] });
      }
      if (last) break;
    }
    for (const market of ['points', 'assists']) {
      const [thin, full] = await Promise.all(leagues.map((nba) => nba.closing(moved, market)));
      assert.equal(thin, full, `game ${game} ${market}: starts ${first} then ${moved} from ${movedAt}, withdrawn ${withdrawn}, leaves ${leaves}`);
    }
  }
});
