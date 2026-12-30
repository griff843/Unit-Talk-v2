import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  InMemoryClosingPriceRepository,
  InMemoryEventRepository,
  InMemoryMarketUniverseRepository,
  InMemoryProviderOfferRepository,
  type ClosingPriceRepository,
  type MarketUniverseUpsertInput,
} from '@unit-talk/db';
import {
  runClosingLineRecovery,
  runClosingPriceRebuild,
} from './closing-line-recovery-service.js';

// WORK-2026121554: recovery is the only writer of closing marks and market_universe closes.

const MIN = 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

interface OfferSpec {
  event: string;
  market?: string;
  book?: string | null;
  at: number;
  over?: number;
  under?: number;
  line?: number;
  sgoClose?: boolean;
}

function offer(spec: OfferSpec) {
  const market = spec.market ?? 'points-all-game-ou';
  const book = spec.book === undefined ? 'draftkings' : spec.book;
  const at = iso(spec.at);
  return {
    providerKey: 'sgo',
    providerEventId: spec.event,
    providerMarketKey: market,
    providerParticipantId: null,
    sportKey: 'NBA',
    line: spec.line ?? 220.5,
    overOdds: spec.over ?? -110,
    underOdds: spec.under ?? -110,
    devigMode: 'PAIRED' as const,
    isOpening: false,
    isClosing: spec.sgoClose ?? false,
    snapshotAt: at,
    idempotencyKey: `sgo:${spec.event}:${market}:${book ?? 'consensus'}:${spec.sgoClose ? 'close' : at}`.replace(/:close$/, ':close'),
    bookmakerKey: book,
  };
}

function eventRow(id: string, external: string, startsAt: string | null) {
  return {
    id,
    sport_id: 'NBA',
    event_name: `Event ${id}`,
    event_date: (startsAt ?? '2026-04-10').slice(0, 10),
    external_id: external,
    status: 'scheduled' as const,
    metadata: startsAt ? { starts_at: startsAt } : {},
    created_at: '2026-04-01T00:00:00.000Z',
    updated_at: '2026-04-01T00:00:00.000Z',
  };
}

function universeRow(event: string, market = 'points-all-game-ou', closing: number | null = null): MarketUniverseUpsertInput {
  return {
    provider_key: 'sgo',
    provider_event_id: event,
    provider_participant_id: null,
    provider_market_key: market,
    sport_key: 'NBA',
    league_key: 'NBA',
    event_id: null,
    participant_id: null,
    market_type_id: null,
    canonical_market_key: market,
    current_line: 220.5,
    current_over_odds: -110,
    current_under_odds: -110,
    opening_line: null,
    opening_over_odds: null,
    opening_under_odds: null,
    closing_line: closing,
    closing_over_odds: closing === null ? null : -110,
    closing_under_odds: closing === null ? null : -110,
    fair_over_prob: null,
    fair_under_prob: null,
    is_stale: false,
    last_offer_snapshot_at: '2026-04-10T00:00:00.000Z',
  };
}

/** Counts every write recovery makes. */
function counted(repo: ClosingPriceRepository) {
  const writes: string[] = [];
  const wrapped = new Proxy(repo, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (/^(set|write)/.test(String(prop))) writes.push(String(prop));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { repo: wrapped, writes };
}

function setup(events: ReturnType<typeof eventRow>[]) {
  const offers = new InMemoryProviderOfferRepository();
  const eventRepo = new InMemoryEventRepository(events);
  const universe = new InMemoryMarketUniverseRepository();
  const closingPrices = new InMemoryClosingPriceRepository(offers, eventRepo, universe);
  return { offers, eventRepo, universe, closingPrices };
}

async function marked(closingPrices: InMemoryClosingPriceRepository) {
  return closingPrices
    .historyRows()
    .filter((row) => row.is_closing)
    .map((row) => row.idempotency_key)
    .sort();
}

const START = Date.parse('2026-04-10T23:00:00.000Z');
const at = (ms: number) => () => new Date(ms);

test('AC4: marks the trusted close in history and in the current row; a second run writes nothing', async () => {
  const { offers, closingPrices } = setup([eventRow('e1', 'g1', iso(START))]);
  await offers.upsertBatch([offer({ event: 'g1', at: START - 20 * MIN }), offer({ event: 'g1', at: START - 5 * MIN, over: -120 })]);

  await runClosingLineRecovery({ closingPrices }, { now: at(START + 2 * MIN) });
  assert.deepEqual(await marked(closingPrices), [offer({ event: 'g1', at: START - 5 * MIN }).idempotencyKey]);
  const current = closingPrices.currentRow('sgo:g1:points-all-game-ou::draftkings');
  assert.equal(current?.is_closing, true, 'the current row is the same price row, so it is marked');

  const { repo, writes } = counted(closingPrices);
  await runClosingLineRecovery({ closingPrices: repo }, { now: at(START + 16 * MIN) });
  assert.deepEqual(
    writes.filter((name) => name !== 'writeSavedStarts'),
    [],
    'nothing but the check count changes on a second run',
  );
});

test('AC4: a newer price after the start leaves the current row unmarked', async () => {
  const { offers, closingPrices } = setup([eventRow('e1', 'g1', iso(START))]);
  await offers.upsertBatch([offer({ event: 'g1', at: START - 5 * MIN }), offer({ event: 'g1', at: START + MIN })]);
  await runClosingLineRecovery({ closingPrices }, { now: at(START + 2 * MIN) });
  assert.deepEqual(await marked(closingPrices), [offer({ event: 'g1', at: START - 5 * MIN }).idempotencyKey]);
  assert.equal(closingPrices.currentRow('sgo:g1:points-all-game-ou::draftkings')?.is_closing, false);
});

test('AC3: 30 minutes passes and 31 does not; a price after the start never counts', async () => {
  const { offers, closingPrices } = setup([
    eventRow('e1', 'g30', iso(START)),
    eventRow('e2', 'g31', iso(START)),
  ]);
  await offers.upsertBatch([offer({ event: 'g30', at: START - 30 * MIN }), offer({ event: 'g31', at: START - 31 * MIN })]);
  await runClosingLineRecovery({ closingPrices }, { now: at(START + MIN) });
  assert.deepEqual(await marked(closingPrices), [offer({ event: 'g30', at: START - 30 * MIN }).idempotencyKey]);
});

test('AC8: Pinnacle first; SGO\'s own closing row is never marked, cleared or used', async () => {
  const { offers, closingPrices, universe } = setup([eventRow('e1', 'g1', iso(START))]);
  await universe.upsertMarketUniverse([universeRow('g1')]);
  await offers.upsertBatch([
    offer({ event: 'g1', book: 'pinnacle', at: START - 10 * MIN, over: -105 }),
    offer({ event: 'g1', book: 'fanduel', at: START - 2 * MIN, over: -130 }),
    offer({ event: 'g1', book: null, at: START - 3 * MIN, sgoClose: true, over: -150 }),
  ]);
  await runClosingLineRecovery({ closingPrices }, { now: at(START + MIN) });
  const keys = await marked(closingPrices);
  assert.ok(keys.includes(offer({ event: 'g1', book: null, at: 0, sgoClose: true }).idempotencyKey), 'SGO close keeps its own flag');
  assert.ok(keys.includes(offer({ event: 'g1', book: 'pinnacle', at: START - 10 * MIN }).idempotencyKey));
  assert.ok(keys.includes(offer({ event: 'g1', book: 'fanduel', at: START - 2 * MIN }).idempotencyKey));
  const [row] = universe.allRows();
  assert.equal(row?.closing_over_odds, -105, 'market_universe takes Pinnacle over a fresher book');
});

test('AC6: market_universe is set, a wrong value replaced, cleared without a trusted close, and never inserted', async () => {
  const { offers, closingPrices, universe } = setup([
    eventRow('e1', 'g1', iso(START)),
    eventRow('e2', 'g2', iso(START)),
  ]);
  await universe.upsertMarketUniverse([universeRow('g1'), universeRow('g2')]);
  universe.setClosingValues({ ...universeRow('g1'), closing_line: 999, closing_over_odds: 999, closing_under_odds: 999 });
  universe.setClosingValues({ ...universeRow('g2'), closing_line: 888, closing_over_odds: 888, closing_under_odds: 888 });
  await offers.upsertBatch([
    offer({ event: 'g1', at: START - 5 * MIN, line: 221.5 }),
    offer({ event: 'g1', market: 'no-row-market', at: START - 5 * MIN }),
    offer({ event: 'g2', at: START - 6 * 60 * MIN }),
  ]);
  const result = await runClosingLineRecovery({ closingPrices }, { now: at(START + MIN) });
  const rows = new Map(universe.allRows().map((row) => [row.provider_event_id + row.provider_market_key, row]));
  assert.equal(rows.get('g1points-all-game-ou')?.closing_line, 221.5, 'replaced with the trusted close');
  assert.equal(rows.get('g2points-all-game-ou')?.closing_line, null, 'cleared: the only price is six hours old');
  assert.equal(rows.has('g1no-row-market'), false, 'recovery never inserts');
  assert.equal(result.marketsWithoutUniverseRow, 1);
});

test('AC6/AC11: the materializer\'s upsert neither sets nor undoes a close recovery saved', async () => {
  const { offers, closingPrices, universe } = setup([eventRow('e1', 'g1', iso(START))]);
  await universe.upsertMarketUniverse([universeRow('g1')]);
  const readByMaterializer = universeRow('g1', 'points-all-game-ou', 500);
  await offers.upsertBatch([offer({ event: 'g1', at: START - 5 * MIN, line: 223.5 })]);
  await runClosingLineRecovery({ closingPrices }, { now: at(START + MIN) });
  await universe.upsertMarketUniverse([readByMaterializer, universeRow('g-new', 'm', 400)]);
  const rows = new Map(universe.allRows().map((row) => [row.provider_event_id, row]));
  assert.equal(rows.get('g1')?.closing_line, 223.5, 'the close survives the upsert');
  assert.equal(rows.get('g-new')?.closing_line, null, 'a new row gets no closing value from the upsert');
});

test('AC7: a start that moves 45 minutes later leaves only the new close marked', async () => {
  const game = eventRow('e1', 'g1', iso(START));
  const { offers, closingPrices, universe } = setup([game]);
  await universe.upsertMarketUniverse([universeRow('g1')]);
  await offers.upsertBatch([offer({ event: 'g1', at: START - 5 * MIN, line: 220.5 })]);
  await runClosingLineRecovery({ closingPrices }, { now: at(START + MIN) });

  const NEW = START + 45 * MIN;
  game.metadata = { starts_at: iso(NEW) };
  await offers.upsertBatch([offer({ event: 'g1', at: NEW - 4 * MIN, line: 224.5 })]);
  await runClosingLineRecovery({ closingPrices }, { now: at(NEW + MIN) });
  assert.deepEqual(await marked(closingPrices), [offer({ event: 'g1', at: NEW - 4 * MIN }).idempotencyKey]);
  assert.equal(universe.allRows()[0]?.closing_line, 224.5);

  await runClosingLineRecovery({ closingPrices }, { now: at(NEW + 20 * MIN) });
  const saved = await closingPrices.readSavedStarts('e1');
  assert.deepEqual(saved?.starts.map((start) => start.startsAt), [iso(NEW)], 'the old start is dropped after 15 minutes unused');
});

test('AC7: a game postponed three weeks loses its old mark before the new start, and the finished day records it', async () => {
  const game = eventRow('e1', 'g1', iso(START));
  const { offers, closingPrices, universe } = setup([game]);
  await universe.upsertMarketUniverse([universeRow('g1')]);
  await offers.upsertBatch([offer({ event: 'g1', at: START - 5 * MIN })]);
  await runClosingPriceRebuild({ closingPrices }, { fromDay: '2026-04-10', toDay: '2026-04-10' }, { now: at(START + 5 * 24 * 60 * MIN) });
  assert.equal((await closingPrices.readDay('2026-04-10'))?.finished, true);

  game.metadata = { starts_at: iso(START + 21 * 24 * 60 * MIN) };
  // The change is recorded, and the day is handled again in the same run.
  await runClosingLineRecovery({ closingPrices }, { now: at(START + 6 * 24 * 60 * MIN) });
  assert.deepEqual(await marked(closingPrices), []);
  assert.equal(universe.allRows()[0]?.closing_line, null);
  const day = await closingPrices.readDay('2026-04-10');
  assert.equal(day?.changes.at(-1)?.reason, 'start moved', 'the change to that day is recorded');
  assert.equal(day?.games, 0, 'handled again: the game no longer belongs to that day');
});

test('AC7: a crash after the start is saved repairs itself on the next run', async () => {
  const { offers, closingPrices } = setup([eventRow('e1', 'g1', iso(START))]);
  await offers.upsertBatch([offer({ event: 'g1', at: START - 5 * MIN })]);
  let calls = 0;
  const crashing = new Proxy(closingPrices, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown;
      if (prop === 'setHistoryMarks') {
        return () => {
          calls += 1;
          throw new Error(`crash ${calls}`);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await runClosingLineRecovery({ closingPrices: crashing }, { now: at(START + MIN) });
  assert.deepEqual(await marked(closingPrices), []);
  assert.equal((await closingPrices.readSavedStarts('e1'))?.starts.length, 1, 'the start was saved first');
  await runClosingLineRecovery({ closingPrices }, { now: at(START + 2 * MIN) });
  assert.equal((await marked(closingPrices)).length, 1);
});

test('AC11: two recoveries during a start change still leave one mark, on the new close', async () => {
  const game = eventRow('e1', 'g1', iso(START));
  const { offers, closingPrices } = setup([game]);
  const NEW = START + 45 * MIN;
  await offers.upsertBatch([
    offer({ event: 'g1', at: START - 5 * MIN, line: 220.5 }),
    offer({ event: 'g1', at: NEW - 4 * MIN, line: 224.5 }),
  ]);

  let paused = false;
  const runA = new Proxy(closingPrices, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as (...a: unknown[]) => Promise<unknown>;
      if (prop === 'readHistoryWindow' && !paused) {
        return async (...args: unknown[]) => {
          paused = true;
          // A has saved the old start and read nothing yet. Meanwhile the start moves and B runs.
          game.metadata = { starts_at: iso(NEW) };
          await runClosingLineRecovery({ closingPrices }, { now: at(NEW + 20 * MIN) });
          return value.apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await runClosingLineRecovery({ closingPrices: runA }, { now: at(START + MIN) });
  // A marked for the old start after B had moved on; A kept that start saved, so the next run clears it.
  await runClosingLineRecovery({ closingPrices }, { now: at(NEW + 25 * MIN) });
  assert.deepEqual(await marked(closingPrices), [offer({ event: 'g1', at: NEW - 4 * MIN }).idempotencyKey]);
  const current = closingPrices.currentRow('sgo:g1:points-all-game-ou::draftkings');
  assert.equal(current?.is_closing, true);
});

test('AC5: the late pass gives the same closes as running on time, and finishes a day only when it is', async () => {
  const build = async () => {
    const s = setup([eventRow('e1', 'g1', '2026-04-10T00:10:00.000Z'), eventRow('e2', 'g2', '2026-04-10T19:00:00.000Z')]);
    const g1 = Date.parse('2026-04-10T00:10:00.000Z');
    const g2 = Date.parse('2026-04-10T19:00:00.000Z');
    await s.offers.upsertBatch([
      offer({ event: 'g1', at: g1 - 25 * MIN }),
      offer({ event: 'g1', at: g1 - 50 * MIN, book: 'pinnacle' }),
      offer({ event: 'g2', at: g2 - 12 * MIN, book: 'pinnacle' }),
      offer({ event: 'g2', at: g2 - 2 * MIN }),
    ]);
    return { ...s, g1, g2 };
  };

  const onTime = await build();
  for (const start of [onTime.g1, onTime.g2]) {
    for (const age of [MIN, 16 * MIN, 181 * MIN]) {
      await runClosingLineRecovery({ closingPrices: onTime.closingPrices }, { now: at(start + age) });
    }
  }
  const late = await build();
  const tooEarly = await runClosingPriceRebuild(
    { closingPrices: late.closingPrices },
    { fromDay: '2026-04-09', toDay: '2026-04-10' },
    { now: at(Date.parse('2026-04-12T00:00:00.000Z')) },
  );
  assert.deepEqual(tooEarly.daysFinished, [], 'not finished before 3 days have passed');
  assert.deepEqual(await marked(late.closingPrices), await marked(onTime.closingPrices), 'same closes, row for row');

  const done = await runClosingPriceRebuild(
    { closingPrices: late.closingPrices },
    { fromDay: '2026-04-09', toDay: '2026-04-10' },
    { now: at(Date.parse('2026-04-20T00:00:00.000Z')) },
  );
  assert.deepEqual(done.daysFinished, ['2026-04-09', '2026-04-10']);
  const dayBefore = await late.closingPrices.readDay('2026-04-09');
  assert.equal(dayBefore?.games, 1, 'a game at 00:10 UTC counts for the day before as well');
  const again = await runClosingPriceRebuild(
    { closingPrices: late.closingPrices },
    { fromDay: '2026-04-09', toDay: '2026-04-10' },
    { now: at(Date.parse('2026-04-21T00:00:00.000Z')) },
  );
  assert.deepEqual(again.daysFinished, [], 'running it again changes nothing');
  assert.equal((await late.closingPrices.readDay('2026-04-10'))?.version, (await late.closingPrices.readDay('2026-04-10'))?.version);
});

test('AC5: a game that fails during the late pass keeps its day unfinished until it has had its 3 checks', async () => {
  const g1Start = '2026-04-10T19:00:00.000Z';
  const g2Start = '2026-04-10T21:00:00.000Z';
  const { offers, closingPrices } = setup([eventRow('e1', 'g1', g1Start), eventRow('e2', 'g2', g2Start)]);
  await offers.upsertBatch([
    offer({ event: 'g1', at: Date.parse(g1Start) - 5 * MIN }),
    offer({ event: 'g2', at: Date.parse(g2Start) - 5 * MIN }),
  ]);
  // g1 fails once, after its close is marked and before its checks are recorded: the re-read of
  // its start. Its marks are then in place, so only the missing checks can keep the day open.
  let failedOnce = false;
  const failing = new Proxy(closingPrices, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown;
      if (prop === 'findGames') {
        return (ids: string[], ...rest: unknown[]) => {
          if (!failedOnce && ids.length === 1 && ids[0] === 'e1') {
            failedOnce = true;
            throw new Error('statement timeout');
          }
          return value.apply(target, [ids, ...rest]);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const now = at(Date.parse('2026-04-20T00:00:00.000Z'));
  const days = { fromDay: '2026-04-10', toDay: '2026-04-10' };

  const stopped = await runClosingPriceRebuild({ closingPrices: failing }, days, { now });
  assert.equal(stopped.gamesFailed, 1, 'the first game failed');
  assert.ok(failedOnce, 'the failure happened');
  assert.equal((await marked(closingPrices)).length, 2, 'both closes are marked, so nothing is pending');
  assert.deepEqual(stopped.daysFinished, [], 'a day with a failed game is not finished');
  assert.notEqual((await closingPrices.readDay('2026-04-10'))?.finished, true, 'and is not recorded as finished');
  const savedAfterFailure = await closingPrices.readSavedStarts('e1');
  assert.ok((savedAfterFailure?.checks ?? 0) < 3, 'the failed game has not had its checks');

  const finished = await runClosingPriceRebuild({ closingPrices }, days, { now });
  assert.deepEqual(finished.daysFinished, ['2026-04-10'], 'it finishes once that game has been checked');
  const saved = await closingPrices.readSavedStarts('e1');
  assert.equal(saved?.checkedStart, g1Start, 'checked at the same start');
  assert.equal(saved?.checks, 3, 'with all 3 checks');
  assert.equal((await closingPrices.readDay('2026-04-10'))?.finished, true);
});

test('AC7: no start, or only a date, gives no trusted close', async () => {
  const { offers, closingPrices } = setup([
    eventRow('e1', 'g1', null),
    { ...eventRow('e2', 'g2', null), metadata: { starts_at: '2026-04-10' } },
  ]);
  await offers.upsertBatch([offer({ event: 'g1', at: START - 5 * MIN }), offer({ event: 'g2', at: START - 5 * MIN })]);
  await runClosingLineRecovery({ closingPrices }, { now: at(START + MIN) });
  assert.deepEqual(await marked(closingPrices), []);
});

test('R1: one game that keeps failing does not stop the others, and is handled on a later run', async () => {
  const { offers, closingPrices } = setup([eventRow('e1', 'g1', iso(START)), eventRow('e2', 'g2', iso(START))]);
  await offers.upsertBatch([offer({ event: 'g1', at: START - 5 * MIN }), offer({ event: 'g2', at: START - 5 * MIN })]);
  const failing = new Proxy(closingPrices, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown;
      if (prop === 'readHistoryWindow') {
        return (event: string, ...rest: unknown[]) => {
          if (event === 'g1') throw new Error('statement timeout');
          return value.apply(target, [event, ...rest]);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const first = await runClosingLineRecovery({ closingPrices: failing }, { now: at(START + MIN) });
  assert.equal(first.gamesFailed, 1);
  assert.deepEqual(await marked(closingPrices), [offer({ event: 'g2', at: START - 5 * MIN }).idempotencyKey]);
  await runClosingLineRecovery({ closingPrices }, { now: at(START + 6 * MIN) });
  assert.equal((await marked(closingPrices)).length, 2);
});

test('R2: a start saved late in a long late pass carries the time it was saved, so a concurrent run keeps it', async () => {
  const game = eventRow('e1', 'g1', iso(START));
  const { offers, closingPrices } = setup([game]);
  await offers.upsertBatch([offer({ event: 'g1', at: START - 5 * MIN })]);
  const t0 = START + 5 * 24 * 60 * MIN;
  const later = t0 + 20 * MIN;
  let keptDuringPass: string[] | undefined;
  const pass = new Proxy(closingPrices, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as (...a: unknown[]) => Promise<unknown>;
      if (prop === 'readHistoryWindow' && keptDuringPass === undefined) {
        return async (...args: unknown[]) => {
          game.metadata = { starts_at: iso(START + 60 * MIN) };
          await runClosingLineRecovery({ closingPrices }, { now: at(later) });
          keptDuringPass = (await closingPrices.readSavedStarts('e1'))?.starts.map((start) => start.startsAt) ?? [];
          return value.apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await runClosingPriceRebuild({ closingPrices: pass }, { fromDay: '2026-04-10', toDay: '2026-04-10' }, { now: at(t0), clock: at(later) });
  assert.ok(keptDuringPass?.includes(iso(START)), 'the start the late pass is using was not dropped');
});

function noFinish(repo: InMemoryClosingPriceRepository): ClosingPriceRepository {
  return new Proxy(repo, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as (...a: unknown[]) => Promise<unknown>;
      if (prop === 'writeDay') {
        return async (...args: unknown[]) => ((args[0] as { finished: boolean }).finished ? false : value.apply(target, args));
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('R3: a start that moves between the finish check and its write keeps the day unfinished', async () => {
  const game = eventRow('e1', 'g1', iso(START));
  const { offers, closingPrices } = setup([game]);
  await offers.upsertBatch([offer({ event: 'g1', at: START - 5 * MIN })]);
  const now = START + 5 * 24 * 60 * MIN;
  let interfered = false;
  const pass = new Proxy(closingPrices, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as (...a: unknown[]) => Promise<unknown>;
      if (prop === 'writeDay') {
        return async (...args: unknown[]) => {
          if (!interfered && (args[0] as { finished: boolean }).finished) {
            interfered = true;
            // The late pass has read the day and its games. Now the start moves and recovery runs;
            // it may record the change but is kept from finishing the day itself.
            game.metadata = { starts_at: iso(START + 21 * 24 * 60 * MIN) };
            await runClosingLineRecovery({ closingPrices: noFinish(closingPrices) }, { now: at(now) });
          }
          return value.apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const result = await runClosingPriceRebuild({ closingPrices: pass }, { fromDay: '2026-04-10', toDay: '2026-04-10' }, { now: at(now) });
  assert.equal(interfered, true);
  assert.deepEqual(result.daysFinished, [], 'the stale finish was not written');
  const day = await closingPrices.readDay('2026-04-10');
  assert.equal(day?.finished, false, 'the change moved the version on, so the finish read before it failed');
  const next = await runClosingPriceRebuild({ closingPrices }, { fromDay: '2026-04-10', toDay: '2026-04-10' }, { now: at(now + MIN) });
  assert.deepEqual(next.daysFinished, ['2026-04-10']);
  assert.equal((await closingPrices.readDay('2026-04-10'))?.games, 0, 'finished later, with fresh counts');
});

const HOURS = 60 * MIN;
const DAYS = 24 * HOURS;

test('a corrected start outside the recovery window is saved, so a later postponement clears its close', async () => {
  const game = eventRow('e1', 'g1', iso(START));
  const { offers, closingPrices, universe } = setup([game]);
  await universe.upsertMarketUniverse([universeRow('g1')]);
  const CORRECTED = START + 45 * MIN;
  await offers.upsertBatch([
    offer({ event: 'g1', at: START - 5 * MIN, line: 220.5 }),
    offer({ event: 'g1', at: CORRECTED - 4 * MIN, line: 224.5 }),
  ]);
  await runClosingLineRecovery({ closingPrices }, { now: at(START + MIN) });

  // The correction arrives five hours after the game: the game loop no longer looks at it.
  game.metadata = { starts_at: iso(CORRECTED) };
  await runClosingLineRecovery({ closingPrices }, { now: at(CORRECTED + 5 * HOURS) });
  assert.deepEqual(await marked(closingPrices), [offer({ event: 'g1', at: CORRECTED - 4 * MIN }).idempotencyKey]);
  assert.deepEqual(
    (await closingPrices.readSavedStarts('e1'))?.starts.map((start) => start.startsAt),
    [iso(CORRECTED)],
    'the start whose close is marked is the one saved',
  );

  game.metadata = { starts_at: iso(START + 21 * DAYS) };
  await runClosingLineRecovery({ closingPrices }, { now: at(CORRECTED + 6 * HOURS) });
  assert.deepEqual(await marked(closingPrices), [], 'the corrected start\'s close is cleared');
  assert.equal(universe.allRows()[0]?.closing_line, null);
});

test('a crash while applying a corrected start leaves that start saved, so its marks can still be cleared', async () => {
  const game = eventRow('e1', 'g1', iso(START));
  const { offers, closingPrices } = setup([game]);
  const CORRECTED = START + 45 * MIN;
  await offers.upsertBatch([
    offer({ event: 'g1', at: START - 5 * MIN }),
    offer({ event: 'g1', at: CORRECTED - 4 * MIN }),
  ]);
  await runClosingLineRecovery({ closingPrices }, { now: at(START + MIN) });

  game.metadata = { starts_at: iso(CORRECTED) };
  const crashing = new Proxy(closingPrices, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown;
      if (prop === 'listUniverseCloses') {
        return () => {
          throw new Error('crash after the marks were written');
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await runClosingLineRecovery({ closingPrices: crashing }, { now: at(CORRECTED + 5 * HOURS) });
  assert.deepEqual(await marked(closingPrices), [offer({ event: 'g1', at: CORRECTED - 4 * MIN }).idempotencyKey]);

  game.metadata = { starts_at: iso(START + 21 * DAYS) };
  await runClosingLineRecovery({ closingPrices }, { now: at(CORRECTED + 6 * HOURS) });
  assert.deepEqual(await marked(closingPrices), []);
});

const DAY_ONE = { fromDay: '2026-04-10', toDay: '2026-04-10' };

/** A finished 2026-04-10 whose only game has no trusted close, so moving it changes no mark. */
async function finishedDayWithoutClose(finishedAt: number) {
  const game = eventRow('e1', 'g1', iso(START));
  const s = setup([game]);
  await runClosingPriceRebuild({ closingPrices: s.closingPrices }, DAY_ONE, { now: at(finishedAt) });
  const day = await s.closingPrices.readDay('2026-04-10');
  assert.deepEqual([day?.finished, day?.games, day?.gamesWithoutClose], [true, 1, 1]);
  return { ...s, game };
}

test('a finished day is counted again when a game without a close is postponed out of it', async () => {
  const { game, closingPrices } = await finishedDayWithoutClose(START + 5 * DAYS);
  game.metadata = { starts_at: iso(START + 21 * DAYS) };
  const result = await runClosingLineRecovery({ closingPrices }, { now: at(START + 6 * DAYS) });
  const day = await closingPrices.readDay('2026-04-10');
  assert.equal(result.startsMoved, 1);
  assert.deepEqual([day?.finished, day?.games, day?.gamesWithoutClose], [true, 0, 0]);
  assert.deepEqual(day?.changes.map((change) => change.reason), ['start moved']);
});

test('an old finished day is reopened once by a postponement, and a rebuild then finishes it for good', async () => {
  const t0 = START + 20 * DAYS;
  const { game, closingPrices } = await finishedDayWithoutClose(t0);
  game.metadata = { starts_at: iso(START + 40 * DAYS) };
  // The old start was used a minute ago, so it stays saved for several runs.
  await runClosingLineRecovery({ closingPrices }, { now: at(t0 + MIN) });
  assert.equal((await closingPrices.readDay('2026-04-10'))?.finished, false, 'recovery no longer reaches this day itself');

  await runClosingPriceRebuild({ closingPrices }, DAY_ONE, { now: at(t0 + 2 * MIN) });
  for (const later of [6, 11, 20, 25]) {
    await runClosingLineRecovery({ closingPrices }, { now: at(t0 + later * MIN) });
  }
  const day = await closingPrices.readDay('2026-04-10');
  assert.deepEqual([day?.finished, day?.games, day?.gamesWithoutClose], [true, 0, 0]);
  assert.equal(day?.changes.length, 1, 'one move is one change');
  assert.deepEqual((await closingPrices.readSavedStarts('e1'))?.starts, [], 'and the old start is dropped');
});

test('a start that moves after saved starts were compared still reopens the day it left', async () => {
  const { game, closingPrices } = await finishedDayWithoutClose(START + 5 * DAYS);
  const NEW = START + 20 * DAYS;
  const moving = new Proxy(closingPrices, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown;
      if (prop === 'listGamesStartingBetween') {
        return (...args: unknown[]) => {
          game.metadata = { starts_at: iso(NEW) };
          return value.apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await runClosingLineRecovery({ closingPrices: moving }, { now: at(NEW + MIN) });
  assert.equal((await closingPrices.readSavedStarts('e1'))?.checkedStart, iso(NEW), 'the game loop took the new start');
  assert.equal((await closingPrices.readDay('2026-04-10'))?.finished, false);
});

test('a finished day is reopened when a game without a close is moved into it', async () => {
  const game = eventRow('e1', 'g1', iso(START));
  const { closingPrices } = setup([game]);
  const both = { fromDay: '2026-04-10', toDay: '2026-04-12' };
  await runClosingPriceRebuild({ closingPrices }, both, { now: at(START + 20 * DAYS) });
  assert.equal((await closingPrices.readDay('2026-04-12'))?.finished, true);

  game.metadata = { starts_at: iso(START + 2 * DAYS) };
  await runClosingLineRecovery({ closingPrices }, { now: at(START + 20 * DAYS + HOURS) });
  assert.equal((await closingPrices.readDay('2026-04-12'))?.finished, false, 'its counts no longer hold');
  await runClosingPriceRebuild({ closingPrices }, both, { now: at(START + 20 * DAYS + 2 * HOURS) });
  assert.equal((await closingPrices.readDay('2026-04-10'))?.games, 0);
  assert.equal((await closingPrices.readDay('2026-04-12'))?.games, 1);
  assert.equal((await closingPrices.readDay('2026-04-12'))?.finished, true);
});

const THREE_DAYS = { fromDay: '2026-04-10', toDay: '2026-04-12' };

// The second move comes while the first old start is still saved, and after it has been dropped.
for (const { name, secondMove, dropRun } of [
  { name: 'while the old start is still saved', secondMove: 6 * MIN, dropRun: false },
  { name: 'after the old start was dropped', secondMove: 30 * MIN, dropRun: true },
]) {
  for (const priced of [false, true]) {
    test(`a game postponed and then corrected into a finished day is counted there once, ${name}, ${priced ? 'with' : 'without'} a close`, async () => {
      const first = Date.parse('2026-04-10T18:00:00.000Z');
      const final = Date.parse('2026-04-12T18:00:00.000Z');
      const t0 = Date.parse('2026-04-30T00:00:00.000Z');
      const game = eventRow('e1', 'g1', iso(first));
      const { offers, closingPrices, universe } = setup([game]);
      await universe.upsertMarketUniverse([universeRow('g1')]);
      if (priced) await offers.upsertBatch([offer({ event: 'g1', at: first - 5 * MIN }), offer({ event: 'g1', at: final - 5 * MIN })]);
      await runClosingPriceRebuild({ closingPrices }, THREE_DAYS, { now: at(t0) });

      game.metadata = { starts_at: '2026-05-01T18:00:00.000Z' };
      await runClosingLineRecovery({ closingPrices }, { now: at(t0 + MIN) });
      if (dropRun) {
        await runClosingLineRecovery({ closingPrices }, { now: at(t0 + 20 * MIN) });
        assert.deepEqual((await closingPrices.readSavedStarts('e1'))?.starts, []);
      }
      game.metadata = { starts_at: iso(final) };
      await runClosingLineRecovery({ closingPrices }, { now: at(t0 + secondMove) });
      assert.equal((await closingPrices.readDay('2026-04-12'))?.finished, false, 'the day it moved into is reopened at once');
      const closes = priced ? [offer({ event: 'g1', at: final - 5 * MIN }).idempotencyKey] : [];
      assert.deepEqual(await marked(closingPrices), closes);

      await runClosingPriceRebuild({ closingPrices }, THREE_DAYS, { now: at(t0 + 60 * MIN) });
      const days = async () => Promise.all(['2026-04-10', '2026-04-11', '2026-04-12'].map((day) => closingPrices.readDay(day)));
      const settled = await days();
      assert.deepEqual(settled.map((day) => [day?.finished, day?.games]), [[true, 0], [true, 0], [true, 1]]);
      assert.equal(settled[2]?.closes, closes.length);
      assert.deepEqual(await marked(closingPrices), closes);

      await runClosingPriceRebuild({ closingPrices }, THREE_DAYS, { now: at(t0 + 65 * MIN) });
      await runClosingLineRecovery({ closingPrices }, { now: at(t0 + 90 * MIN) });
      assert.deepEqual(await days(), settled, 'running again changes nothing');
      assert.deepEqual(await marked(closingPrices), closes);
    });
  }
}

test('a game that first appears in a finished day is counted by the next rebuild', async () => {
  const game = eventRow('e1', 'g1', null);
  const { closingPrices } = setup([game]);
  await runClosingPriceRebuild({ closingPrices }, DAY_ONE, { now: at(START + 20 * DAYS) });
  assert.equal((await closingPrices.readDay('2026-04-10'))?.finished, true);
  game.metadata = { starts_at: iso(START) };
  await runClosingPriceRebuild({ closingPrices }, DAY_ONE, { now: at(START + 21 * DAYS) });
  const day = await closingPrices.readDay('2026-04-10');
  assert.deepEqual([day?.finished, day?.games], [true, 1]);
});

for (const failing of ['setHistoryMarks', 'setUniverseCloses'] as const) {
  test(`a corrected start outside the recovery window is tried again when ${failing} fails, then left alone`, async () => {
    const game = eventRow('e1', 'g1', iso(START));
    const { offers, closingPrices, universe } = setup([game]);
    await universe.upsertMarketUniverse([universeRow('g1')]);
    const CORRECTED = START + 2 * DAYS;
    await offers.upsertBatch([offer({ event: 'g1', at: CORRECTED - 5 * MIN, line: 224.5 })]);
    await runClosingLineRecovery({ closingPrices }, { now: at(START + MIN) });
    game.metadata = { starts_at: iso(START + 21 * DAYS) };
    await runClosingLineRecovery({ closingPrices }, { now: at(START + 3 * DAYS) });
    assert.deepEqual((await closingPrices.readSavedStarts('e1'))?.starts, [], 'no saved start is left');

    game.metadata = { starts_at: iso(CORRECTED) };
    const t1 = START + 3 * DAYS + 5 * MIN;
    const broken = new Proxy(closingPrices, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown;
        if (prop === failing) {
          return () => {
            throw new Error('statement timeout');
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const first = await runClosingLineRecovery({ closingPrices: broken }, { now: at(t1) });
    assert.equal(first.gamesFailed, 1);
    assert.equal(universe.allRows()[0]?.closing_line, null);

    await runClosingLineRecovery({ closingPrices }, { now: at(t1 + 5 * MIN) });
    assert.deepEqual(await marked(closingPrices), [offer({ event: 'g1', at: CORRECTED - 5 * MIN }).idempotencyKey]);
    assert.equal(universe.allRows()[0]?.closing_line, 224.5);

    const { repo, writes } = counted(closingPrices);
    await runClosingLineRecovery({ closingPrices: repo }, { now: at(t1 + 10 * MIN) });
    assert.deepEqual(writes, [], 'once applied, later runs write nothing');
  });
}

/** Runs `meanwhile` once, just before the first call to this method reaches the store. */
function pausedAt(repo: InMemoryClosingPriceRepository, method: keyof ClosingPriceRepository, meanwhile: () => Promise<void>) {
  let paused = false;
  return new Proxy(repo, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown;
      if (prop === method && !paused) {
        return async (...args: unknown[]) => {
          paused = true;
          await meanwhile();
          return value.apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('a price that arrives late for a start already applied reopens that start\'s finished day, not only the old one', async () => {
  const first = Date.parse('2026-04-10T18:00:00.000Z');
  const final = Date.parse('2026-04-12T18:00:00.000Z');
  const t0 = Date.parse('2026-04-30T00:00:00.000Z');
  const game = eventRow('e1', 'g1', iso(first));
  const { offers, closingPrices } = setup([game]);

  // A slow run holds the first start while the game moves, that start is dropped and the days are finished.
  let clock = t0;
  const slow = pausedAt(closingPrices, 'readHistoryWindow', async () => {
    game.metadata = { starts_at: iso(final) };
    await runClosingLineRecovery({ closingPrices }, { now: at(t0 + MIN) });
    await runClosingLineRecovery({ closingPrices }, { now: at(t0 + 20 * MIN) });
    await runClosingPriceRebuild({ closingPrices }, THREE_DAYS, { now: at(t0 + 21 * MIN) });
    clock = t0 + 22 * MIN;
  });
  await runClosingPriceRebuild({ closingPrices: slow }, DAY_ONE, { now: at(t0), clock: () => new Date(clock) });
  const saved = await closingPrices.readSavedStarts('e1');
  assert.deepEqual([saved?.checkedStart, saved?.starts.some((start) => start.startsAt === iso(first))], [iso(final), true]);
  const before = await closingPrices.readDay('2026-04-12');
  assert.deepEqual([before?.finished, before?.games, before?.closes], [true, 1, 0]);

  const late = offer({ event: 'g1', at: final - 5 * MIN });
  await offers.upsertBatch([late]);
  await runClosingLineRecovery({ closingPrices }, { now: at(t0 + 25 * MIN) });
  assert.deepEqual(await marked(closingPrices), [late.idempotencyKey]);
  assert.equal((await closingPrices.readDay('2026-04-12'))?.finished, false, 'its count of closes no longer holds');

  await runClosingLineRecovery({ closingPrices }, { now: at(t0 + 40 * MIN) });
  await runClosingPriceRebuild({ closingPrices }, THREE_DAYS, { now: at(t0 + 41 * MIN) });
  const after = await closingPrices.readDay('2026-04-12');
  assert.deepEqual([after?.finished, after?.games, after?.closes], [true, 1, 1]);
});

test('a corrected start that another run drops while it is being applied stays saved, so its close can still be cleared', async () => {
  const game = eventRow('e1', 'g1', iso(START));
  const { offers, closingPrices, universe } = setup([game]);
  await universe.upsertMarketUniverse([universeRow('g1')]);
  const CORRECTED = START + 2 * DAYS;
  const POSTPONED = START + 21 * DAYS;
  const close = offer({ event: 'g1', at: CORRECTED - 5 * MIN, line: 224.5 });
  await offers.upsertBatch([close]);
  await runClosingLineRecovery({ closingPrices }, { now: at(START + MIN) });
  game.metadata = { starts_at: iso(POSTPONED) };
  await runClosingLineRecovery({ closingPrices }, { now: at(START + 3 * DAYS) });
  assert.deepEqual((await closingPrices.readSavedStarts('e1'))?.starts, [], 'no saved start is left');

  // One run applies the corrected start. Before it marks anything the game is postponed again, and
  // another run drops that start as unused.
  game.metadata = { starts_at: iso(CORRECTED) };
  const t1 = START + 3 * DAYS + 5 * MIN;
  let dropped = false;
  const slow = pausedAt(closingPrices, 'setHistoryMarks', async () => {
    game.metadata = { starts_at: iso(POSTPONED) };
    await runClosingLineRecovery({ closingPrices }, { now: at(t1 + 20 * MIN) });
    dropped = (await closingPrices.readSavedStarts('e1'))?.starts.length === 0;
  });
  await runClosingLineRecovery({ closingPrices: slow }, { now: at(t1), clock: () => new Date(dropped ? t1 + 21 * MIN : t1) });
  assert.equal(dropped, true, 'the other run dropped the start');
  assert.deepEqual(await marked(closingPrices), [close.idempotencyKey], 'and this run marked its close afterwards');

  await runClosingLineRecovery({ closingPrices }, { now: at(t1 + 25 * MIN) });
  assert.deepEqual(await marked(closingPrices), []);
  assert.equal(universe.allRows()[0]?.closing_line, null);
});
