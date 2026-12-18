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
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseClientFromConnection,
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  isApprovedLiveProofTarget,
  type ClosingPriceRepository,
} from '@unit-talk/db';
import { runClosingLineRecovery } from './closing-line-recovery-service.js';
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
    // The normal save path, 5 minutes before the start: a trusted close.
    await repositories.providerOffers.upsertBatch([{
      providerKey: 'sgo', providerEventId: event, providerMarketKey: MARKET, providerParticipantId: null, sportKey: 'NBA',
      line: 8.5, overOdds: -120, underOdds: under, devigMode: under === null ? 'FALLBACK_SINGLE_SIDED' : 'PAIRED',
      isOpening: false, isClosing: false, snapshotAt: closeAt, bookmakerKey: 'draftkings', idempotencyKey: `${event}:close`,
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
