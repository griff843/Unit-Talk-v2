/**
 * WORK-2026121518: merge 3's closing-price code against a real database.
 *
 * Runs only in the live suite list: on CI's disposable database, and on staging after a merge.
 * It refuses any other database, and calls no provider.
 *
 * - Which price `findClosingLine` returns, including a tie, SGO's opening price and paging.
 * - Which row the closing marker marks, in both history tables.
 * - That grading saves evidence with both labels, and that the database enforces them (1528-AC11a).
 *
 * Offer rows are its own and are deleted. The two picks stay, like those of the other live
 * suites, because settlement records can't be deleted. They are Track Only, so nothing is delivered.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseClientFromConnection,
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  isApprovedLiveProofTarget,
  type ClosingPriceRepository,
  type MarketUniverseUpsertInput,
} from '@unit-talk/db';
import { runClosingLineRecovery, runClosingPriceRebuild } from './closing-line-recovery-service.js';
import { submitPickController } from './controllers/submit-pick-controller.js';
import { recordEvidenceSettlement } from './settlement-service.js';

const run = process.env['CI_FIXTURE_RUN_ID'];
const skip = run ? false : 'runs only in the live suite list, which sets CI_FIXTURE_RUN_ID';
const options = { skip, timeout: 120_000 };
const MARKET = 'work1518-proof-market';

async function connect() {
  const environment = loadEnvironment();
  assert.ok(isApprovedLiveProofTarget(environment.SUPABASE_URL ?? '', process.env), 'refusing any target other than approved staging or an opted-in disposable database');
  const connection = createServiceRoleDatabaseConnectionConfig(environment);
  const client = createDatabaseClientFromConnection(connection);
  const book = await client.from('sportsbooks').upsert({ id: 'sgo', display_name: 'SGO' }, { onConflict: 'id', ignoreDuplicates: true });
  assert.equal(book.error, null);
  return { client, repositories: createDatabaseRepositoryBundle(connection) };
}

// The first seconds of today (UTC): in the past, and always in one daily partition.
const midnight = new Date().setUTCHours(0, 0, 0, 0);
const at = (second: number) => new Date(midnight + second * 1000).toISOString();
const EARLIER = at(1);
const LAST = at(2);
const START = at(3);
const AFTER = at(4);

function offer(event: string, name: string, snapshotAt: string, values: { over_odds?: number | null; under_odds?: number | null; bookmaker_key?: string | null } = {}) {
  return {
    id: randomUUID(),
    provider_key: 'sgo',
    provider_event_id: event,
    provider_market_key: MARKET,
    provider_participant_id: null,
    bookmaker_key: null,
    line: 8.5,
    over_odds: -110 as number | null,
    under_odds: -110 as number | null,
    devig_mode: values.under_odds === null ? 'FALLBACK_SINGLE_SIDED' : 'PAIRED',
    is_opening: false,
    is_closing: false,
    snapshot_at: snapshotAt,
    idempotency_key: `${event}:${name}`,
    ...values,
  };
}

test('real database: the closing price follows the written rule', options, async (t) => {
  const { client, repositories } = await connect();
  const prefix = `work1518-${run}-${randomUUID().slice(0, 8)}`;
  const [tie, keys, openOnly, paged, marked] = ['tie', 'keys', 'open-only', 'paged', 'marked'].map((name) => `${prefix}-${name}`) as [string, string, string, string, string];
  const events = [tie, keys, openOnly, paged, marked];

  t.after(async () => {
    const removed = await client.from('provider_offer_history').delete().in('provider_event_id', events).gte('snapshot_at', EARLIER).lte('snapshot_at', AFTER);
    const removedCompact = await client.from('provider_offer_history_compact').delete().in('provider_event_id', events);
    assert.deepEqual([removed.error, removedCompact.error], [null, null]);
    const left = await client.from('provider_offer_history').select('id').in('provider_event_id', events).gte('snapshot_at', EARLIER).lte('snapshot_at', AFTER);
    assert.deepEqual([left.error, left.data], [null, []], 'nothing may be left behind');
  });

  const markedRows = [
    offer(marked, 'a:open', LAST),
    offer(marked, 'b:close', LAST),
    offer(marked, 'c:current', LAST),
    offer(marked, 'd:current', EARLIER),
  ];
  const history = await client.from('provider_offer_history').insert([
    // Five rows share the last time. The right one has the last key, so key order alone would miss it.
    offer(tie, 'a:open', LAST),
    offer(tie, 'b:current', LAST, { under_odds: null }),
    offer(tie, 'c:close', LAST),
    offer(tie, 'd:current', LAST, { bookmaker_key: 'fanduel' }),
    offer(tie, 'e:current', LAST),
    offer(tie, 'f:current', EARLIER),
    offer(tie, 'g:current', AFTER),
    // Two rows that only the key can separate.
    offer(keys, 'b:current', LAST),
    offer(keys, 'a:current', LAST),
    offer(openOnly, 'a:open', LAST),
    // More opening prices than two pages hold, all later than the live price.
    ...Array.from({ length: 450 }, (_, index) => offer(paged, `${index}:open`, LAST)),
    offer(paged, 'live:current', EARLIER),
    ...markedRows,
  ]);
  assert.equal(history.error, null);
  const compact = await client.from('provider_offer_history_compact').insert(
    markedRows.map(({ id, ...row }) => ({ ...row, snapshot_id: id, identity_key: `${marked}:line`, change_reason: 'odds_change' })),
  );
  assert.equal(compact.error, null);

  const closing = async (event: string, bookmakerKey?: string) =>
    (await repositories.providerOffers.findClosingLine({
      providerEventId: event, providerMarketKey: MARKET, providerParticipantId: null, before: START,
      ...(bookmakerKey === undefined ? {} : { bookmakerKey }),
    }))?.idempotency_key ?? null;

  assert.equal(await closing(tie), `${tie}:e:current`, 'both sides, live, no book, at the last time before the start');
  assert.equal(await closing(tie, 'fanduel'), `${tie}:d:current`);
  assert.equal(await closing(keys), `${keys}:a:current`);
  assert.equal(await closing(openOnly), null, 'an opening price is never the closing price');
  assert.equal(await closing(paged), `${paged}:live:current`);

  await repositories.providerOffers.markClosingLines([{ providerEventId: marked, commenceTime: START }], AFTER, { includeBookmakerKey: true });
  const inHistory = await client.from('provider_offer_history').select('idempotency_key').eq('provider_event_id', marked).gte('snapshot_at', EARLIER).lte('snapshot_at', AFTER).eq('is_closing', true);
  const inCompact = await client.from('provider_offer_history_compact').select('idempotency_key').eq('provider_event_id', marked).eq('is_closing', true);
  assert.deepEqual([inHistory.error, inCompact.error], [null, null]);
  const expected = [{ idempotency_key: `${marked}:c:current` }];
  assert.deepEqual([inHistory.data, inCompact.data], [expected, expected], 'the marker marks the live price, never the opening one');
});

test('real database: grading saves one-sided and two-sided evidence, and no other label is allowed', options, async (t) => {
  const { client, repositories } = await connect();
  // WORK-2026121554: the close comes from saved prices before a known start, never from the
  // market_universe row's own closing values. The game started 2 minutes ago, so its prices
  // lie in today's partition or yesterday's.
  const startMs = Date.now() - 2 * 60 * 1000;
  const startsAt = new Date(startMs).toISOString();
  const events: string[] = [];
  t.after(async () => {
    for (const event of events) {
      const removed = await client.from('provider_offer_history').delete().eq('provider_event_id', event)
        .gte('snapshot_at', new Date(startMs - 60 * 60 * 1000).toISOString()).lte('snapshot_at', startsAt);
      assert.equal(removed.error, null);
      const current = await client.from('provider_offer_current').delete().eq('provider_event_id', event);
      assert.equal(current.error, null);
    }
  });
  for (const [under, label] of [[null, 'FALLBACK_SINGLE_SIDED'], [-110, 'PAIRED']] as const) {
    const event = `work1518-${run}-${randomUUID().slice(0, 8)}`;
    events.push(event);
    const closeAt = new Date(startMs - 5 * 60 * 1000).toISOString();
    // The normal save path, 5 minutes before the start: a trusted close. Its key must not end
    // in `:close`, which marks SGO's own closing price, never used for CLV.
    await repositories.providerOffers.upsertBatch([{
      providerKey: 'sgo', providerEventId: event, providerMarketKey: MARKET, providerParticipantId: null, sportKey: 'NBA',
      line: 8.5, overOdds: -120, underOdds: under, devigMode: under === null ? 'FALLBACK_SINGLE_SIDED' : 'PAIRED',
      isOpening: false, isClosing: false, snapshotAt: closeAt, bookmakerKey: 'draftkings', idempotencyKey: `${event}:last-live`,
    }]);
    const response = await submitPickController({
      source: 'api', market: 'nba-spread', selection: `Over 8.5 WORK-2026121518 PROOF ${event}`, line: 8.5, odds: -120,
      stakeUnits: 1, confidence: 58, metadata: { distributionMode: 'track-only', proof_issue: 'WORK-2026121518' },
    }, repositories);
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const { pickId, outboxEnqueued } = (response.body as { data: { pickId: string; outboxEnqueued: boolean } }).data;
    assert.equal(outboxEnqueued, false);

    // Only the closing price is given. The pick, the grade and the evidence are real rows.
    const picks = Object.create(repositories.picks) as typeof repositories.picks;
    picks.findPickById = async (id) => {
      const pick = await repositories.picks.findPickById(id);
      return pick && { ...pick, metadata: { ...(pick.metadata as Record<string, never>), marketUniverseId: event, eventStartTime: startsAt } };
    };
    // The row only names the market. Its closing values are not read (WORK-2026121554).
    const marketUniverse = {
      findByIds: async () => [{
        provider_key: 'sgo', provider_market_key: MARKET, provider_event_id: event, provider_participant_id: null,
      }],
    } as never;
    const { settlementRecord } = await recordEvidenceSettlement(
      pickId, 'win', { actualValue: 9, marketKey: 'nba-spread', eventId: randomUUID(), gameResultId: randomUUID() },
      { ...repositories, picks, marketUniverse },
    );

    // Grading does not wait for the evidence, so the test does.
    const read = () => client.from('pick_offer_snapshots').select('devig_mode, under_odds, settlement_record_id').eq('pick_id', pickId);
    let saved = await read();
    for (let tries = 0; tries < 40 && saved.data?.length === 0; tries += 1) {
      await wait(250);
      saved = await read();
    }
    assert.equal(saved.error, null);
    assert.deepEqual(saved.data, [{ devig_mode: label, under_odds: under, settlement_record_id: settlementRecord.id }]);

    // The rule is real: the label used before this change is refused.
    const refused = await client.from('pick_offer_snapshots').insert({
      pick_id: pickId, snapshot_kind: 'settlement_proof', provider_key: 'sgo', provider_event_id: event, provider_market_key: MARKET,
      identity_key: event, devig_mode: 'proportional', captured_at: LAST,
    });
    assert.match(refused.error?.message ?? '', /pick_offer_snapshots_devig_mode_check/);
  }
});

// ---------------------------------------------------------------------------
// WORK-2026121554: recovery on real saves. It sees only this test's own games and writes no
// day record, so no other row in the database is read for marking or changed.
// ---------------------------------------------------------------------------

function ownGamesOnly(repo: ClosingPriceRepository, eventIds: () => string[]): ClosingPriceRepository {
  const own = (id: string) => eventIds().includes(id);
  return {
    ...bindAll(repo),
    listGamesStartingBetween: async (from, to) => (await repo.listGamesStartingBetween(from, to)).filter((game) => own(game.eventId)),
    findGames: async (ids) => repo.findGames(ids.filter(own)),
    listSavedStartsSince: async (since) => (await repo.listSavedStartsSince(since)).filter((saved) => own(saved.eventId)),
    // Pretend every day is finished, so the test never records a real day.
    readDay: async (day) => ({ day, version: 1, finished: true, finishedAt: null, games: 0, closes: 0, gamesWithoutClose: 0, marketsWithoutUniverseRow: 0, changes: [] }),
    writeDay: async () => false,
  };
}

function bindAll(repo: ClosingPriceRepository): ClosingPriceRepository {
  const bound = {} as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(repo))) {
    const value = (repo as unknown as Record<string, unknown>)[name];
    if (name !== 'constructor' && typeof value === 'function') bound[name] = (value as (...a: unknown[]) => unknown).bind(repo);
  }
  return bound as unknown as ClosingPriceRepository;
}

test('real database: recovery marks the trusted close on real saves, writes nothing twice, and follows a moved start', options, async (t) => {
  const { client, repositories } = await connect();
  assert.ok(repositories.closingPrices, 'the database bundle has the closing repository');
  const prefix = `work1554-${run}-${randomUUID().slice(0, 8)}`;
  const external = `${prefix}-game`;
  const sports = await client.from('sports').select('id').limit(1);
  assert.equal(sports.error, null);
  // Today's game, started 2 minutes ago, so its window lies in today's partition or yesterday's.
  const start = Date.now() - 2 * 60 * 1000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const game = await repositories.events.upsertByExternalId({
    externalId: external, sportId: sports.data![0]!.id, eventName: `WORK-2026121554 PROOF ${prefix}`,
    eventDate: iso(start).slice(0, 10), status: 'scheduled', metadata: { starts_at: iso(start), proof_issue: 'WORK-2026121554' },
  });
  const ids = [game.id];
  const window = [iso(start - 3 * 60 * 60 * 1000), iso(start + 60 * 60 * 1000)] as const;

  t.after(async () => {
    const results = await Promise.all([
      client.from('provider_offer_history').delete().eq('provider_event_id', external).gte('snapshot_at', window[0]).lte('snapshot_at', window[1]),
      client.from('provider_offer_current').delete().eq('provider_event_id', external),
      client.from('market_universe').delete().eq('provider_event_id', external),
      client.from('system_runs').delete().eq('idempotency_key', `closing-starts:${game.id}`),
    ]);
    assert.deepEqual(results.map((result) => result.error), [null, null, null, null]);
    const removed = await client.from('events').delete().eq('id', game.id);
    assert.equal(removed.error, null);
  });

  const save = (minutesBefore: number, over: number, startMs = start) => ({
    providerKey: 'sgo', providerEventId: external, providerMarketKey: MARKET, providerParticipantId: null, sportKey: 'NBA',
    line: 8.5, overOdds: over, underOdds: -110, devigMode: 'PAIRED' as const, isOpening: false, isClosing: false,
    snapshotAt: iso(startMs - minutesBefore * 60 * 1000), bookmakerKey: 'draftkings',
    idempotencyKey: `${external}:draftkings:${startMs - minutesBefore * 60 * 1000}`,
  });
  // The normal save path, not rows inserted by the test.
  await repositories.providerOffers.upsertBatch([save(20, -105), save(5, -125)]);
  const universe = await client.from('market_universe').insert({
    provider_key: 'sgo', provider_event_id: external, provider_participant_id: null, provider_market_key: MARKET,
    sport_key: 'NBA', league_key: 'NBA', canonical_market_key: MARKET, last_offer_snapshot_at: iso(start),
    closing_line: 99, closing_over_odds: 999, closing_under_odds: 999,
  });
  assert.equal(universe.error, null);

  const closingPrices = ownGamesOnly(repositories.closingPrices!, () => ids);
  const markedKeys = async () => {
    const rows = await client.from('provider_offer_history').select('idempotency_key')
      .eq('provider_event_id', external).gte('snapshot_at', window[0]).lte('snapshot_at', window[1]).eq('is_closing', true);
    assert.equal(rows.error, null);
    return (rows.data ?? []).map((row) => row.idempotency_key).sort();
  };
  const current = async () => {
    const rows = await client.from('provider_offer_current').select('idempotency_key, is_closing').eq('provider_event_id', external);
    assert.equal(rows.error, null);
    return rows.data;
  };
  const closingOver = async () => {
    const rows = await client.from('market_universe').select('closing_line, closing_over_odds').eq('provider_event_id', external);
    assert.equal(rows.error, null);
    return rows.data;
  };

  await runClosingLineRecovery({ closingPrices }, { now: () => new Date(start + 60 * 1000) });
  assert.deepEqual(await markedKeys(), [save(5, -125).idempotencyKey]);
  assert.deepEqual(await current(), [{ idempotency_key: save(5, -125).idempotencyKey, is_closing: true }]);
  assert.deepEqual(await closingOver(), [{ closing_line: 8.5, closing_over_odds: -125 }], 'a wrong value from before is replaced');

  let writes = 0;
  const counting = new Proxy(closingPrices, {
    get(target, prop) {
      const value = target[prop as keyof ClosingPriceRepository] as (...a: unknown[]) => unknown;
      if (/^set/.test(String(prop))) return (...args: unknown[]) => { writes += 1; return value(...args); };
      return value;
    },
  });
  await runClosingLineRecovery({ closingPrices: counting }, { now: () => new Date(start + 16 * 60 * 1000) });
  assert.equal(writes, 0, 'a second run writes no mark');

  // The start moves 45 minutes later and polls continue.
  const moved = start + 45 * 60 * 1000;
  await repositories.events.upsertByExternalId({
    externalId: external, sportId: sports.data![0]!.id, eventName: `WORK-2026121554 PROOF ${prefix}`,
    eventDate: iso(moved).slice(0, 10), status: 'scheduled', metadata: { starts_at: iso(moved), proof_issue: 'WORK-2026121554' },
  });
  await repositories.providerOffers.upsertBatch([save(4, -140, moved)]);
  await runClosingLineRecovery({ closingPrices }, { now: () => new Date(moved + 60 * 1000) });
  assert.deepEqual(await markedKeys(), [save(4, -140, moved).idempotencyKey], 'only the new close is marked');
  assert.deepEqual(await closingOver(), [{ closing_line: 8.5, closing_over_odds: -140 }]);
});

// ---------------------------------------------------------------------------
// WORK-2026121554 AC4, AC5 and AC11 on the real database. Each test reads and marks only its own
// games, keeps day records in memory (so no real day is ever recorded as finished), and deletes
// every row it wrote. Games after today lie in the daily partitions the forward provisioner keeps
// ahead; the service's own clock option places "now" after them.
// ---------------------------------------------------------------------------

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY_MS = 24 * HOUR;
const isoAt = (ms: number) => new Date(ms).toISOString();
const clockAt = (ms: number) => () => new Date(ms);
/** UTC midnight, `days` from today. */
const midnightIn = (days: number) => new Date().setUTCHours(0, 0, 0, 0) + days * DAY_MS;

type Connected = Awaited<ReturnType<typeof connect>>;
type DayRecord = Parameters<ClosingPriceRepository['writeDay']>[0];

/** Own games only, with day records kept in this map instead of the database. */
function ownGamesWithDays(repo: ClosingPriceRepository, eventIds: () => string[]) {
  const days = new Map<string, DayRecord>();
  const closingPrices: ClosingPriceRepository = {
    ...ownGamesOnly(repo, eventIds),
    readDay: async (day) => structuredClone(days.get(day) ?? null),
    writeDay: async (next, expectedVersion) => {
      if ((days.get(next.day)?.version ?? null) !== expectedVersion) return false;
      days.set(next.day, structuredClone(next));
      return true;
    },
  };
  return { closingPrices, days };
}

/** One test's games and prices, all removed afterwards. */
function proofGames(t: TestContext, { client, repositories }: Connected, label: string) {
  const prefix = `work1554-${label}-${run}-${randomUUID().slice(0, 8)}`;
  const games = new Map<string, string>();
  const extraIds: string[] = [];
  const spans = new Map<string, { from: number; to: number }>();
  let sportId: string | null = null;

  t.after(async () => {
    for (const [external, span] of spans) {
      const history = await client.from('provider_offer_history').delete().eq('provider_event_id', external)
        .gte('snapshot_at', isoAt(span.from)).lte('snapshot_at', isoAt(span.to));
      assert.equal(history.error, null);
    }
    const externals = [...games.keys()];
    for (let i = 0; i < externals.length; i += 100) {
      const chunk = externals.slice(i, i + 100);
      const results = await Promise.all([
        client.from('provider_offer_current').delete().in('provider_event_id', chunk),
        client.from('market_universe').delete().in('provider_event_id', chunk),
      ]);
      assert.deepEqual(results.map((result) => result.error), [null, null]);
    }
    const ids = [...games.values(), ...extraIds];
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const runs = await client.from('system_runs').delete().in('idempotency_key', chunk.map((id) => `closing-starts:${id}`));
      assert.equal(runs.error, null);
      const events = await client.from('events').delete().in('id', chunk);
      assert.equal(events.error, null);
    }
  });

  const sport = async (): Promise<string> => {
    if (sportId) return sportId;
    const sports = await client.from('sports').select('id').limit(1);
    assert.equal(sports.error, null);
    const id = String(sports.data![0]!.id);
    sportId = id;
    return id;
  };
  const external = (name: string) => `${prefix}-${name}`;

  return {
    prefix,
    external,
    ids: () => [...games.values()],
    /** Creates the game, or moves its start. */
    async game(name: string, startMs: number) {
      const game = await repositories.events.upsertByExternalId({
        externalId: external(name), sportId: await sport(), eventName: `WORK-2026121554 PROOF ${external(name)}`,
        eventDate: isoAt(startMs).slice(0, 10), status: 'scheduled',
        metadata: { starts_at: isoAt(startMs), proof_issue: 'WORK-2026121554' },
      });
      games.set(external(name), game.id);
      return game.id;
    },
    /** Many games at once, outside the recovery window; only their count matters. */
    async fillers(count: number, startOf: (i: number) => number) {
      const rows = Array.from({ length: count }, (_, i) => ({
        external_id: `${prefix}-filler-${i}`, sport_id: sportId, event_name: `WORK-2026121554 PROOF filler ${i}`,
        event_date: isoAt(startOf(i)).slice(0, 10), status: 'scheduled',
        metadata: { starts_at: isoAt(startOf(i)), proof_issue: 'WORK-2026121554' },
      }));
      await sport();
      for (const row of rows) row.sport_id = sportId;
      for (let i = 0; i < rows.length; i += 500) {
        const inserted = await client.from('events').insert(rows.slice(i, i + 500) as never).select('id');
        assert.equal(inserted.error, null);
        extraIds.push(...(inserted.data ?? []).map((row) => (row as { id: string }).id));
      }
    },
    /** A price for this game, saved through the normal save path. */
    price(name: string, atMs: number, values: { book?: string; over?: number; line?: number } = {}) {
      const book = values.book ?? 'draftkings';
      return {
        providerKey: 'sgo', providerEventId: external(name), providerMarketKey: MARKET, providerParticipantId: null,
        sportKey: 'NBA', line: values.line ?? 220.5, overOdds: values.over ?? -110, underOdds: -110,
        devigMode: 'PAIRED' as const, isOpening: false, isClosing: false, snapshotAt: isoAt(atMs),
        bookmakerKey: book, idempotencyKey: `${external(name)}:${book}:${atMs}`,
      };
    },
    async save(prices: Array<{ providerEventId: string; snapshotAt: string }>) {
      for (const price of prices) {
        const at = Date.parse(price.snapshotAt);
        const span = spans.get(price.providerEventId) ?? { from: at, to: at };
        spans.set(price.providerEventId, { from: Math.min(span.from, at), to: Math.max(span.to, at) });
      }
      await repositories.providerOffers.upsertBatch(prices as never);
    },
    /** Marked history rows of these games, with each game's own prefix replaced by its name. */
    async marked(names: string[]) {
      const keys: string[] = [];
      for (const name of names) {
        const span = spans.get(external(name));
        if (!span) continue;
        const rows = await client.from('provider_offer_history').select('idempotency_key')
          .eq('provider_event_id', external(name)).gte('snapshot_at', isoAt(span.from)).lte('snapshot_at', isoAt(span.to))
          .eq('is_closing', true);
        assert.equal(rows.error, null);
        keys.push(...(rows.data ?? []).map((row) => row.idempotency_key.replace(external(name), name)));
      }
      return keys.sort();
    },
    async currentMarks(names: string[]) {
      const rows = await client.from('provider_offer_current').select('provider_event_id, idempotency_key, is_closing')
        .in('provider_event_id', names.map(external));
      assert.equal(rows.error, null);
      return (rows.data ?? []).map((row) => ({
        game: row.provider_event_id.replace(`${prefix}-`, ''),
        price: row.idempotency_key.replace(row.provider_event_id, ''),
        isClosing: row.is_closing,
      })).sort((a, b) => a.game.localeCompare(b.game) || a.price.localeCompare(b.price));
    },
  };
}

test('real database AC4: today\'s game is found among more than 1,000 older games, and a newer price after the start leaves the current row unmarked', options, async (t) => {
  const connected = await connect();
  const { client, repositories } = connected;
  const own = proofGames(t, connected, 'ac4');
  const now = Date.now();
  const start = now - 2 * MIN;
  const target = await own.game('today', start);
  // 1,050 older games on the same dates, started 5 to 10 hours ago, outside the 4-hour window.
  await own.fillers(1050, (i) => now - 5 * HOUR - (i % 300) * MIN);
  const from = isoAt(now - 4 * HOUR);
  const to = isoAt(now);
  const inRange = await client.from('events').select('id', { count: 'exact', head: true })
    .gte('event_date', isoAt(Date.parse(from) - DAY_MS).slice(0, 10)).lte('event_date', isoAt(Date.parse(to) + DAY_MS).slice(0, 10));
  assert.equal(inRange.error, null);
  assert.ok((inRange.count ?? 0) > 1000, `the listing must page: ${inRange.count} games on these dates`);
  const listed = await repositories.closingPrices!.listGamesStartingBetween(from, to);
  assert.deepEqual(listed.filter((game) => game.providerEventId.startsWith(own.prefix)).map((game) => game.eventId), [target]);

  // The close 5 minutes before the start, then a newer price after the start, before recovery runs.
  await own.save([own.price('today', start - 5 * MIN, { over: -125 })]);
  await own.save([own.price('today', start + MIN, { over: -140 })]);
  const { closingPrices } = ownGamesWithDays(repositories.closingPrices!, own.ids);
  await runClosingLineRecovery({ closingPrices }, { now: clockAt(start + 3 * MIN) });
  assert.deepEqual(await own.marked(['today']), [`today:draftkings:${start - 5 * MIN}`]);
  assert.deepEqual(await own.currentMarks(['today']), [{ game: 'today', price: `:draftkings:${start + MIN}`, isClosing: false }],
    'the current row holds the newer price, so it is not marked');
});

/** The day's games for AC5: each one of the cases the order names. */
async function buildLateDay(own: ReturnType<typeof proofGames>, day: number) {
  const starts = {
    early: day + 10 * MIN, // 00:10 UTC: counted for the day before as well
    steady: day + 19 * HOUR,
    moved: day + 15 * HOUR, // moves 45 minutes later
    gap: day + 12 * HOUR, // the last poll before the start failed
    outage: day + 9 * HOUR, // nothing for 40 minutes before the start
  };
  const movedTo = starts.moved + 45 * MIN;
  for (const [name, start] of Object.entries(starts)) await own.game(name, start);
  await own.save([
    own.price('early', starts.early - 25 * MIN), own.price('early', starts.early - 50 * MIN, { book: 'pinnacle' }),
    own.price('steady', starts.steady - 12 * MIN, { book: 'pinnacle' }), own.price('steady', starts.steady - 2 * MIN),
    own.price('moved', starts.moved - 5 * MIN, { over: -120 }), own.price('moved', movedTo - 4 * MIN, { over: -150 }),
    own.price('gap', starts.gap - 35 * MIN), own.price('gap', starts.gap - 20 * MIN, { over: -130 }),
    own.price('outage', starts.outage - 40 * MIN),
  ]);
  return { starts, movedTo, names: Object.keys(starts) };
}

test('real database AC5: the late pass gives the same closes, row for row, as running on time, after a stop halfway', options, async (t) => {
  const connected = await connect();
  const { repositories } = connected;
  const day = midnightIn(2);
  const dayKey = isoAt(day).slice(0, 10);
  const dayBefore = isoAt(day - DAY_MS).slice(0, 10);

  // On time: every check at its own age, twice where a restart repeats it, and the start moved
  // after its first close was marked.
  const onTime = proofGames(t, connected, 'ac5a');
  const a = await buildLateDay(onTime, day);
  const timed = ownGamesWithDays(repositories.closingPrices!, onTime.ids);
  const runs: Array<{ at: number; move?: true }> = [];
  for (const [name, start] of Object.entries(a.starts)) {
    const ages = name === 'moved' ? [MIN, 16 * MIN] : [MIN, MIN, 16 * MIN, 181 * MIN];
    for (const age of ages) runs.push({ at: start + age });
  }
  runs.push({ at: a.starts.moved + 30 * MIN, move: true });
  for (const age of [MIN, 16 * MIN, 181 * MIN]) runs.push({ at: a.movedTo + age });
  runs.sort((left, right) => left.at - right.at);
  for (const step of runs) {
    if (step.move) await onTime.game('moved', a.movedTo);
    else await runClosingLineRecovery({ closingPrices: timed.closingPrices }, { now: clockAt(step.at) });
  }
  const expected = await onTime.marked(a.names);
  assert.deepEqual(expected, [
    `early:draftkings:${a.starts.early - 25 * MIN}`,
    `gap:draftkings:${a.starts.gap - 20 * MIN}`,
    `moved:draftkings:${a.movedTo - 4 * MIN}`,
    `steady:draftkings:${a.starts.steady - 2 * MIN}`,
    `steady:pinnacle:${a.starts.steady - 12 * MIN}`,
  ].sort(), 'on time: one trusted close per book, a stale Pinnacle is not marked, the outage has no close');

  // Late: the same games, nothing marked, the start already moved. Four days later.
  const late = proofGames(t, connected, 'ac5b');
  const b = await buildLateDay(late, day);
  await late.game('moved', b.movedTo);
  const lateRun = ownGamesWithDays(repositories.closingPrices!, late.ids);
  const lateNow = clockAt(day + 5 * DAY_MS);
  let historyWrites = 0;
  const stopping: ClosingPriceRepository = {
    ...lateRun.closingPrices,
    setHistoryMarks: async (marks) => {
      historyWrites += 1;
      if (historyWrites === 2) throw new Error('stopped halfway');
      return lateRun.closingPrices.setHistoryMarks(marks);
    },
  };
  const stopped = await runClosingPriceRebuild({ closingPrices: stopping }, { fromDay: dayBefore, toDay: dayKey }, { now: lateNow });
  assert.ok(stopped.gamesFailed > 0, 'the stop is counted');
  assert.ok(!stopped.daysFinished.includes(dayKey), 'a day with a stopped game is not finished');
  assert.equal(lateRun.days.get(dayKey)?.finished ?? false, false);

  const resumed = await runClosingPriceRebuild({ closingPrices: lateRun.closingPrices }, { fromDay: dayBefore, toDay: dayKey }, { now: lateNow });
  assert.equal(resumed.gamesFailed, 0);
  assert.deepEqual([...stopped.daysFinished, ...resumed.daysFinished].sort(), [dayBefore, dayKey], 'each day is finished once, when it is');
  assert.equal(lateRun.days.get(dayKey)?.finished, true);
  assert.equal(lateRun.days.get(dayBefore)?.games, 1, 'a game at 00:10 UTC counts for the day before as well');
  assert.deepEqual(await late.marked(b.names), expected, 'same closes, row for row');
  assert.deepEqual(await late.currentMarks(b.names), await onTime.currentMarks(a.names), 'the same current rows are marked');
});

test('real database AC11: recovery and the late pass at once, two recoveries at once, and two recoveries across a start change', options, async (t) => {
  const connected = await connect();
  const { repositories } = connected;
  const day = midnightIn(3);
  const own = proofGames(t, connected, 'ac11');
  const starts = { one: day + 18 * HOUR, two: day + 18 * HOUR + 30 * MIN, three: day + 19 * HOUR };
  for (const [name, start] of Object.entries(starts)) {
    await own.game(name, start);
    await own.save([own.price(name, start - 20 * MIN), own.price(name, start - 3 * MIN, { over: -115 }), own.price(name, start - 9 * MIN, { book: 'pinnacle' })]);
  }
  const names = Object.keys(starts);
  const expected = names.flatMap((name) => {
    const start = starts[name as keyof typeof starts];
    return [`${name}:draftkings:${start - 3 * MIN}`, `${name}:pinnacle:${start - 9 * MIN}`];
  }).sort();
  const shared = ownGamesWithDays(repositories.closingPrices!, own.ids);
  const dayKey = isoAt(day).slice(0, 10);

  await Promise.all([
    runClosingLineRecovery({ closingPrices: shared.closingPrices }, { now: clockAt(starts.three + 16 * MIN) }),
    runClosingPriceRebuild({ closingPrices: shared.closingPrices }, { fromDay: dayKey, toDay: dayKey }, { now: clockAt(day + 5 * DAY_MS) }),
  ]);
  assert.deepEqual(await own.marked(names), expected, 'one mark per market, player and book');
  await Promise.all([
    runClosingLineRecovery({ closingPrices: shared.closingPrices }, { now: clockAt(starts.three + 17 * MIN) }),
    runClosingLineRecovery({ closingPrices: shared.closingPrices }, { now: clockAt(starts.three + 17 * MIN) }),
  ]);
  assert.deepEqual(await own.marked(names), expected, 'two recoveries at once leave the same single marks');
  const record = shared.days.get(dayKey);
  assert.deepEqual([record?.finished, record?.games, record?.closes], [true, 3, 3], 'the day is finished with every game counted');

  // Across a start change: run A has saved the old start and read nothing yet when the start
  // moves and run B handles the new one. The next run leaves only the new close marked.
  const moving = proofGames(t, connected, 'ac11m');
  const oldStart = day + 12 * HOUR;
  const newStart = oldStart + 45 * MIN;
  await moving.game('game', oldStart);
  await moving.save([moving.price('game', oldStart - 5 * MIN, { line: 220.5 }), moving.price('game', newStart - 4 * MIN, { line: 224.5 })]);
  const store = ownGamesWithDays(repositories.closingPrices!, moving.ids);
  let paused = false;
  const runA: ClosingPriceRepository = {
    ...store.closingPrices,
    readHistoryWindow: async (...args) => {
      if (!paused) {
        paused = true;
        await moving.game('game', newStart);
        await runClosingLineRecovery({ closingPrices: store.closingPrices }, { now: clockAt(newStart + 20 * MIN) });
      }
      return store.closingPrices.readHistoryWindow(...args);
    },
  };
  await runClosingLineRecovery({ closingPrices: runA }, { now: clockAt(oldStart + MIN) });
  await runClosingLineRecovery({ closingPrices: store.closingPrices }, { now: clockAt(newStart + 25 * MIN) });
  assert.ok(paused, 'run A reached its history read');
  assert.deepEqual(await moving.marked(['game']), [`game:draftkings:${newStart - 4 * MIN}`]);
  assert.deepEqual((await moving.currentMarks(['game'])).map((row) => row.isClosing), [true]);
});

test('real database AC11: the materializer\'s write after recovery, and after the late pass, leaves the close in place', options, async (t) => {
  const connected = await connect();
  const { client, repositories } = connected;
  const own = proofGames(t, connected, 'ac11u');
  const universeRow = (name: string): MarketUniverseUpsertInput => ({
    provider_key: 'sgo', provider_event_id: own.external(name), provider_participant_id: null, provider_market_key: MARKET,
    sport_key: 'NBA', league_key: 'NBA', event_id: null, participant_id: null, market_type_id: null, canonical_market_key: MARKET,
    current_line: 220.5, current_over_odds: -110, current_under_odds: -110, opening_line: null, opening_over_odds: null,
    opening_under_odds: null, closing_line: null, closing_over_odds: null, closing_under_odds: null, fair_over_prob: null,
    fair_under_prob: null, is_stale: false, last_offer_snapshot_at: isoAt(Date.now()),
  });
  const closing = async (name: string) => {
    const rows = await client.from('market_universe').select('closing_line, closing_over_odds').eq('provider_event_id', own.external(name));
    assert.equal(rows.error, null);
    return rows.data;
  };

  // Recovery saves a close after the materializer has read its rows and before it writes them.
  const now = Date.now();
  const start = now - 2 * MIN;
  await own.game('recovery', start);
  await own.save([own.price('recovery', start - 6 * MIN, { line: 223.5, over: -118 })]);
  await repositories.marketUniverse.upsertMarketUniverse([universeRow('recovery')]);
  const readByMaterializer = universeRow('recovery');
  const store = ownGamesWithDays(repositories.closingPrices!, own.ids);
  await runClosingLineRecovery({ closingPrices: store.closingPrices }, { now: clockAt(start + MIN) });
  assert.deepEqual(await closing('recovery'), [{ closing_line: 223.5, closing_over_odds: -118 }]);
  await repositories.marketUniverse.upsertMarketUniverse([readByMaterializer]);
  assert.deepEqual(await closing('recovery'), [{ closing_line: 223.5, closing_over_odds: -118 }], 'the close survives the write');

  // The same for a past day after the late pass.
  const day = midnightIn(4);
  const past = day + 20 * HOUR;
  await own.game('past', past);
  await own.save([own.price('past', past - 7 * MIN, { line: 6.5, over: -105 })]);
  await repositories.marketUniverse.upsertMarketUniverse([universeRow('past')]);
  const readLate = universeRow('past');
  const dayKey = isoAt(day).slice(0, 10);
  await runClosingPriceRebuild({ closingPrices: store.closingPrices }, { fromDay: dayKey, toDay: dayKey }, { now: clockAt(day + 5 * DAY_MS) });
  assert.deepEqual(await closing('past'), [{ closing_line: 6.5, closing_over_odds: -105 }]);
  await repositories.marketUniverse.upsertMarketUniverse([readLate]);
  assert.deepEqual(await closing('past'), [{ closing_line: 6.5, closing_over_odds: -105 }], 'the close survives the write');
});
