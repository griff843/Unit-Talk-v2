/**
 * WORK-2026121518: merge 3's closing-price code against a real database.
 *
 * Runs only in the live suite list: on CI's disposable database, and on staging after a merge.
 * It refuses any other database, and calls no provider.
 *
 * - Which price `findClosingLine` returns, including a tie, SGO's opening price and paging.
 * - Which row the closing marker marks, in both history tables.
 * - WORK-2026122844: that a late reply never moves a game's start back, so the close stays right.
 * - That grading saves evidence with both labels, and that the database enforces them (1528-AC11a).
 * - WORK-2026122511: that another feed's price under the same key is never the close, as in memory.
 * - WORK-2026122511: that moneyline and spread picks get their own team's close, graded or by hand.
 * - WORK-2026122722: that a game without a final is found among more than 1,000.
 * - WORK-2026122514: that a called-off game or a player who sat out saves a void, once.
 *
 * Offer rows are its own and are deleted. The picks stay, like those of the other live
 * suites, because settlement records can't be deleted. They are Track Only, so nothing is delivered.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseClientFromConnection,
  createDatabaseRepositoryBundle,
  createInMemoryRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  EPHEMERAL_PROOF_OPT_IN_VALUE,
  EPHEMERAL_PROOF_OPT_IN_VAR,
  isApprovedLiveProofTarget,
  type ClosingPriceRepository,
  type MarketUniverseUpsertInput,
} from '@unit-talk/db';
import { computeCLVOutcome } from './clv-service.js';
import { runClosingLineRecovery, runClosingPriceRebuild } from './closing-line-recovery-service.js';
import { submitPickController } from './controllers/submit-pick-controller.js';
import { PLAYER_DID_NOT_PLAY_RESULT_KEY, runGradingPass } from './grading-service.js';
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

test('real database: a late, older reply never replaces the current price', options, async (t) => {
  const { client, repositories } = await connect();
  const event = `work2845-${run}-${randomUUID().slice(0, 8)}`;
  t.after(async () => {
    const history = await client.from('provider_offer_history').delete().eq('provider_event_id', event).gte('snapshot_at', EARLIER).lte('snapshot_at', AFTER);
    const current = await client.from('provider_offer_current').delete().eq('provider_event_id', event);
    assert.deepEqual([history.error, current.error], [null, null]);
  });
  const price = (market: string, snapshotAt: string, line: number) => ({
    providerKey: 'sgo', providerEventId: event, providerMarketKey: market, providerParticipantId: null, sportKey: 'NBA',
    line, overOdds: -110, underOdds: -110, devigMode: 'PAIRED' as const, isOpening: false, isClosing: false,
    snapshotAt, idempotencyKey: `${event}:${market}:${line}:${snapshotAt}`, bookmakerKey: 'fanatics',
  });
  const save = repositories.providerOffers.upsertBatch.bind(repositories.providerOffers);
  const current = async () => {
    const pages = await Promise.all([0, 1000].map((from) => client.from('provider_offer_current').select('provider_market_key, line, snapshot_at')
      .eq('provider_event_id', event).order('provider_market_key').range(from, from + 999)));
    assert.deepEqual(pages.map((page) => page.error), [null, null]);
    return pages.flatMap((page) => page.data ?? []).map((row) => [row.provider_market_key, row.line, Date.parse(row.snapshot_at)]);
  };

  // More markets than one answer can hold, so the check has to read every page.
  const markets = Array.from({ length: 1050 }, (_, index) => `m${String(index).padStart(4, '0')}`);
  const all = (line: number) => markets.map((market) => [market, line, Date.parse(LAST)]);
  await save(markets.map((market) => price(market, LAST, 9.5)));
  await save([...markets.map((market) => price(market, EARLIER, 7.5)), price('only-in-the-late-reply', EARLIER, 7.5)]);
  assert.deepEqual(await current(), [...all(9.5), ['only-in-the-late-reply', 7.5, Date.parse(EARLIER)]]);

  // The older price is still saved to history, and a repeat of the same poll or a newer one still lands.
  const kept = await client.from('provider_offer_history').select('line').eq('provider_event_id', event).eq('provider_market_key', 'm0000').gte('snapshot_at', EARLIER).lte('snapshot_at', AFTER).order('snapshot_at');
  assert.deepEqual([kept.error, kept.data], [null, [{ line: 7.5 }, { line: 9.5 }]]);
  await save([price('m0000', LAST, 10.5), price('m0001', AFTER, 11.5)]);
  assert.deepEqual((await current()).slice(0, 3), [['m0000', 10.5, Date.parse(LAST)], ['m0001', 11.5, Date.parse(AFTER)], ['m0002', 9.5, Date.parse(LAST)]]);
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

test('real database: another feed\'s price under the same key is never the close, and never hides SGO\'s', options, async (t) => {
  const { client, repositories } = await connect();
  const startMs = Date.now() - 3 * 60 * 60 * 1000;
  const at = (minutesBefore: number) => new Date(startMs - minutesBefore * 60 * 1000).toISOString();
  const startsAt = at(0);
  const events: string[] = [];
  // Its own feed, so nothing else in the database has or keeps its rows.
  const otherFeed = `work2511-feed-${run}-${randomUUID().slice(0, 8)}`;
  const added = await client.from('sportsbooks').insert({ id: otherFeed, display_name: 'WORK-2026122511 proof feed' });
  assert.equal(added.error, null);
  t.after(async () => {
    for (const event of events) {
      const removed = [
        await client.from('provider_offer_history').delete().eq('provider_event_id', event).gte('snapshot_at', at(60)).lte('snapshot_at', startsAt),
        await client.from('provider_offer_current').delete().eq('provider_event_id', event),
      ];
      assert.deepEqual(removed.map((result) => result.error), [null, null]);
    }
    const feed = await client.from('sportsbooks').delete().eq('id', otherFeed);
    assert.equal(feed.error, null);
  });

  for (const [market, key, line] of [['spread', 'points-all-game-sp', 7.5], ['moneyline', 'points-all-game-ml', null]] as const) {
    // SGO's price is 5 minutes old. Each case: its book, then the other feed's book, age and row count.
    for (const [ownBook, foreignBook, foreignAge, rows] of [
      [null, null, 2, 1], [null, 'pinnacle', 2, 1], ['fanatics', 'pinnacle', 8, 1],
      ['pinnacle', 'pinnacle', 2, 1], ['pinnacle', 'pinnacle', 5, 1], ['pinnacle', 'pinnacle', 8, 1],
      // More rows from the other feed than one page of the database's answer holds.
      ['pinnacle', 'pinnacle', 2, 1100],
      ['none', 'pinnacle', 5, 1], ['none', null, 5, 1],
    ] as const) {
      const event = `work2511-feeds-${run}-${randomUUID().slice(0, 8)}`;
      events.push(event);
      const row = (providerKey: string, name: string, bookmakerKey: string | null, snapshotAt: string, away: number) => ({
        providerKey, providerEventId: event, providerMarketKey: key, providerParticipantId: null, sportKey: 'NBA',
        line, overOdds: -104, underOdds: away, devigMode: 'PAIRED' as const, isOpening: false, isClosing: false,
        snapshotAt, bookmakerKey, idempotencyKey: `${event}:${name}`,
      });
      const foreign = Array.from({ length: rows }, (_, index) =>
        // The first sorts before SGO's key and wins a tie on it.
        row(otherFeed, `a${index}`, foreignBook, at(foreignAge), -400));
      const saved = ownBook === 'none' ? foreign : [...foreign, row('sgo', 'own', ownBook, at(5), -116)];
      const memory = createInMemoryRepositoryBundle();
      await memory.providerOffers.upsertBatch(saved);
      // Straight into history: 1,100 rows of one market can't all be its current price.
      const inserted = await client.from('provider_offer_history').insert(saved.map((offer) => ({
        provider_key: offer.providerKey, provider_event_id: event, provider_market_key: key, provider_participant_id: null,
        sport_key: 'NBA', line, over_odds: offer.overOdds, under_odds: offer.underOdds, devig_mode: 'PAIRED',
        is_opening: false, is_closing: false, snapshot_at: offer.snapshotAt, bookmaker_key: offer.bookmakerKey,
        idempotency_key: offer.idempotencyKey,
      })));
      assert.equal(inserted.error, null);

      const pick = {
        id: event, market, selection: 'Visitors', line: line === null ? null : -line, odds: -110, metadata: { sport: 'NBA' },
      } as unknown as Parameters<typeof computeCLVOutcome>[0];
      for (const [where, bundle] of [['database', repositories], ['memory', memory]] as const) {
        const outcome = await computeCLVOutcome(pick, bundle, {
          preResolvedContext: { providerEventId: event, eventStartTime: startsAt, participantExternalId: null, participantSide: 'away' },
        });
        assert.deepEqual(
          [outcome.status, outcome.result?.closingOdds ?? null, outcome.closingSourceVerification?.providerKey ?? null, outcome.close?.source ?? null],
          ownBook === 'none'
            ? ['missing_closing_line', null, null, null]
            : ['computed', -116, 'sgo', ownBook === 'pinnacle' ? 'pinnacle_closing' : 'consensus_closing'],
          JSON.stringify({ where, market, ownBook, foreignBook, foreignAge, rows }),
        );
      }
    }
  }
});

test('real database: a moneyline or spread is compared with its own team\'s close, graded or looked up by hand', options, async (t) => {
  const { client, repositories } = await connect();
  const external = `work2511-${run}-${randomUUID().slice(0, 8)}`;
  // Its own game, teams, result and prices. Any catalog team could be another test's leftover.
  const addTeam = (name: string) => repositories.participants.upsertByExternalId({
    externalId: `${external}-${name}`, displayName: `Proof ${name} ${external}`, participantType: 'team', sport: 'NBA', league: 'NBA',
    metadata: { proof_issue: 'WORK-2026122511' },
  });
  const home = await addTeam('Hosts');
  const away = await addTeam('Visitors');
  const startMs = Date.now() - 3 * 60 * 60 * 1000;
  const startsAt = new Date(startMs).toISOString();
  const closeAt = new Date(startMs - 5 * 60 * 1000).toISOString();
  const eventName = `${away.display_name} @ ${home.display_name}`;
  const event = await repositories.events.upsertByExternalId({
    externalId: external, sportId: 'NBA', eventName, eventDate: new Date(startMs).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), status: 'completed',
    metadata: {
      starts_at: startsAt, proof_issue: 'WORK-2026122511',
      providerKey: 'sgo', ingestionCycleRunId: external, ingestionSource: 'ingestor.cycle',
    },
  });
  t.after(async () => {
    const removed = [
      await client.from('provider_offer_history').delete().eq('provider_event_id', external).gte('snapshot_at', closeAt).lte('snapshot_at', startsAt),
      await client.from('provider_offer_current').delete().eq('provider_event_id', external),
      await client.from('game_results').delete().eq('event_id', event.id),
      await client.from('events').delete().eq('id', event.id),
      await client.from('participants').delete().in('id', [home.id, away.id]),
    ];
    assert.deepEqual(removed.map((result) => result.error), [null, null, null, null, null]);
  });
  await repositories.eventParticipants.upsert({ eventId: event.id, participantId: home.id, role: 'home' });
  await repositories.eventParticipants.upsert({ eventId: event.id, participantId: away.id, role: 'away' });

  // As SGO's prices are saved: one row per game from the home team's side, home -3.5.
  const price = (key: string, line: number | null, home: number, away: number) => ({
    providerKey: 'sgo', providerEventId: external, providerMarketKey: key, providerParticipantId: null, sportKey: 'NBA',
    line, overOdds: home, underOdds: away, devigMode: 'PAIRED' as const, isOpening: false, isClosing: false,
    snapshotAt: closeAt, bookmakerKey: 'pinnacle', idempotencyKey: `${external}:${key}:last-live`,
  });
  await repositories.providerOffers.upsertBatch([
    price('points-all-game-ml', null, -160, 140),
    price('points-all-game-sp', -3.5, -125, 105),
  ]);
  // The home team won by 7.
  for (const [participantId, moneyline, margin] of [[home.id, 1, 7], [away.id, 0, -7]] as const) {
    for (const [marketKey, actualValue] of [['game_moneyline_win', moneyline], ['game_spread_margin', margin]] as const) {
      await repositories.gradeResults.insert({ eventId: event.id, participantId, marketKey, actualValue, source: 'sgo', sourcedAt: new Date().toISOString() });
    }
  }

  const submit = async (team: typeof home, market: 'moneyline' | 'spread', odds: number, line?: number) => {
    const response = await submitPickController({
      source: 'api', market, selection: `${team.display_name}${line === undefined ? '' : ` ${line > 0 ? '+' : ''}${line}`}`,
      ...(line === undefined ? {} : { line }), odds, stakeUnits: 1, confidence: 58, eventName,
      metadata: {
        distributionMode: 'track-only', proof_issue: 'WORK-2026122511', proof_note: external,
        eventId: event.id, eventName, eventStartTime: startsAt, sport: 'NBA', teamId: team.id, team: team.display_name,
      },
    }, repositories);
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const { pickId, outboxEnqueued } = (response.body as { data: { pickId: string; outboxEnqueued: boolean } }).data;
    assert.equal(outboxEnqueued, false);
    return pickId;
  };
  const graded = {
    homeMoneyline: await submit(home, 'moneyline', -150),
    awayMoneyline: await submit(away, 'moneyline', 150),
    homeSpread: await submit(home, 'spread', -110, -3.5),
    awaySpread: await submit(away, 'spread', -110, 3.5),
    // The home team's stored line is -3.5, so an away pick at -3.5 is not at the close.
    awayWrongSide: await submit(away, 'spread', 200, -3.5),
  };

  const pass = await runGradingPass(repositories, { restrictToPickIds: new Set(Object.values(graded)) });
  assert.deepEqual([pass.graded, pass.errors], [5, 0], JSON.stringify(pass.details));

  const settled = async (pickId: string) => {
    const record = await repositories.settlements.findLatestForPick(pickId);
    const payload = record?.payload as Record<string, unknown>;
    const clv = payload['clv'] as Record<string, unknown> | null;
    return [
      record?.result, payload['clvStatus'], clv && Number(clv['closingOdds']),
      clv && (clv['closingLine'] === null ? null : Number(clv['closingLine'])), clv && clv['beatsClosingLine'],
    ];
  };
  assert.deepEqual(await settled(graded.homeMoneyline), ['win', 'computed', -160, null, true]);
  assert.deepEqual(await settled(graded.awayMoneyline), ['loss', 'computed', 140, null, true]);
  assert.deepEqual(await settled(graded.homeSpread), ['win', 'computed', -125, -3.5, true]);
  assert.deepEqual(await settled(graded.awaySpread), ['loss', 'computed', 105, 3.5, false]);
  assert.deepEqual(await settled(graded.awayWrongSide), ['loss', 'closing_line_moved', null, null, null]);

  // A posted pick settled by hand finds its own game and side. A posted pick would be delivered,
  // so this reads the same saved picks the way that settlement does, and writes nothing.
  for (const [pickId, odds, line] of [
    [graded.homeMoneyline, -160, null], [graded.awayMoneyline, 140, null], [graded.awaySpread, 105, 3.5],
  ] as const) {
    const pick = await repositories.picks.findPickById(pickId);
    const { status, result } = await computeCLVOutcome(pick!, repositories);
    assert.deepEqual([status, result?.closingOdds, result?.closingLine], ['computed', odds, line]);
  }
});

test('real database: a called-off game or a player who sat out voids the pick, and a real 0 does not', options, async (t) => {
  const { client, repositories } = await connect();
  const prefix = `work2514-${run}-${randomUUID().slice(0, 8)}`;
  const gameIds: string[] = [];
  const participantIds: string[] = [];
  t.after(async () => {
    const removed = [
      await client.from('game_results').delete().in('event_id', gameIds),
      await client.from('events').delete().in('id', gameIds),
      await client.from('participants').delete().in('id', participantIds),
    ];
    assert.deepEqual(removed.map((result) => result.error), [null, null, null]);
  });
  // Its own teams and players, for the same reason as above.
  const add = async (participantType: 'team' | 'player', name: string) => {
    const added = await repositories.participants.upsertByExternalId({
      externalId: `${prefix}-${name}`, displayName: `Proof ${name} ${prefix}`, participantType, sport: 'NBA', league: 'NBA',
      metadata: { proof_issue: 'WORK-2026122514' },
    });
    participantIds.push(added.id);
    return added;
  };
  const home = await add('team', 'Hosts');
  const away = await add('team', 'Visitors');
  const satOut = await add('player', 'sat-out');
  const scoredZero = await add('player', 'scored-zero');
  const addGame = async (name: string, hoursAgo: number, status: 'cancelled' | 'completed') => {
    const start = new Date(Date.now() - hoursAgo * 60 * 60 * 1000);
    const event = await repositories.events.upsertByExternalId({
      externalId: `${prefix}-${name}`, sportId: 'NBA', eventName: `${prefix} ${name}`, status,
      eventDate: start.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }),
      metadata: {
        starts_at: start.toISOString(), proof_issue: 'WORK-2026122514',
        providerKey: 'sgo', ingestionCycleRunId: prefix, ingestionSource: 'ingestor.cycle',
      },
    });
    gameIds.push(event.id);
    for (const [participantId, role] of [[home.id, 'home'], [away.id, 'away'], [satOut.id, 'competitor'], [scoredZero.id, 'competitor']] as const) {
      await repositories.eventParticipants.upsert({ eventId: event.id, participantId, role });
    }
    return { ...event, start: start.toISOString() };
  };
  // Far enough apart that neither can be a relisting of another.
  const played = await addGame('played', 40, 'completed');
  const waiting = await addGame('cancelled-10h', 10, 'cancelled');
  const calledOff = await addGame('cancelled-200h', 200, 'cancelled');
  for (const [participantId, marketKey, actualValue] of [
    [satOut.id, PLAYER_DID_NOT_PLAY_RESULT_KEY, 1], [scoredZero.id, 'player_points_ou', 0],
  ] as const) {
    await repositories.gradeResults.insert({ eventId: played.id, participantId, marketKey, actualValue, source: 'sgo', sourcedAt: new Date().toISOString() });
  }

  const submit = async (game: typeof played, player?: typeof satOut) => {
    const response = await submitPickController({
      source: 'api', eventName: game.event_name, odds: -110, stakeUnits: 1, confidence: 58,
      ...(player
        ? { market: 'player.points', selection: `${player.display_name} Over 5.5`, line: 5.5 }
        : { market: 'game_total_ou', selection: 'Over 220.5', line: 220.5 }),
      metadata: {
        distributionMode: 'track-only', proof_issue: 'WORK-2026122514',
        eventId: game.id, eventName: game.event_name, eventStartTime: game.start, sport: 'NBA',
        ...(player ? { playerId: player.id, player: player.display_name } : {}),
      },
    }, repositories);
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return (response.body as { data: { pickId: string } }).data.pickId;
  };
  const picks = {
    calledOff: await submit(calledOff),
    satOut: await submit(played, satOut),
    scoredZero: await submit(played, scoredZero),
    waiting: await submit(waiting),
  };
  const grade = () => runGradingPass(repositories, { restrictToPickIds: new Set(Object.values(picks)) });
  const pass = await grade();
  assert.equal(pass.errors, 0, JSON.stringify(pass.details));
  const again = await grade();
  assert.deepEqual([again.graded, again.errors], [0, 0], 'each pick settles once');

  const saved = await client.from('settlement_records').select('pick_id, result, evidence_ref, payload').in('pick_id', Object.values(picks));
  assert.equal(saved.error, null);
  const settled = (pickId: string) =>
    (saved.data ?? []).filter((row) => row.pick_id === pickId).map(({ result, evidence_ref, payload }) => {
      const details = payload as { profitLossUnits: number; clv: unknown; gradingContext: { voidReason?: string } };
      return [result, evidence_ref?.split(':')[0], Number(details.profitLossUnits), details.clv, details.gradingContext.voidReason ?? null];
    });
  assert.deepEqual(settled(picks.calledOff), [['void', 'event', 0, null, 'event_called_off']]);
  assert.deepEqual(settled(picks.satOut), [['void', 'game-result', 0, null, 'player_did_not_play']]);
  assert.deepEqual(settled(picks.scoredZero), [['loss', 'game-result', -1, null, null]]);
  assert.deepEqual(settled(picks.waiting), [], 'a cancelled game waits its 48 hours');
  const outbox = await client.from('distribution_outbox').select('id').in('pick_id', Object.values(picks));
  assert.deepEqual([outbox.error, outbox.data], [null, []]);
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

test('real database: a late reply never moves a game\'s start back, so the close stays the right one', options, async (t) => {
  const { client, repositories } = await connect();
  const prefix = `work2844-${run}-${randomUUID().slice(0, 8)}`;
  const day = 24 * 60 * 60 * 1000;
  // Noon Eastern or so, 2 days ago: every time below is on one Eastern and one UTC day.
  const base = midnight - 2 * day + 17 * 60 * 60 * 1000;
  const iso = (minutes: number) => new Date(base + minutes * 60 * 1000).toISOString();
  const addTeam = (name: string) => repositories.participants.upsertByExternalId({
    externalId: `${prefix}-${name}`, displayName: `Proof ${name} ${prefix}`, participantType: 'team', sport: 'NBA', league: 'NBA',
    metadata: { proof_issue: 'WORK-2026122844' },
  });
  const home = await addTeam('Hosts');
  const away = await addTeam('Visitors');
  const externals: string[] = [];
  const gameIds: string[] = [];
  t.after(async () => {
    const removed = [
      await client.from('provider_offer_history').delete().in('provider_event_id', externals).gte('snapshot_at', iso(-120)).lte('snapshot_at', iso(120)),
      await client.from('provider_offer_current').delete().in('provider_event_id', externals),
      await client.from('system_runs').delete().in('idempotency_key', gameIds.map((id) => `closing-starts:${id}`)),
      await client.from('events').delete().in('external_id', externals),
      await client.from('participants').delete().in('id', [home.id, away.id]),
    ];
    assert.deepEqual(removed.map((result) => result.error), [null, null, null, null, null]);
  });

  /** A reply as the collector saves it: collected at `at`, saying the game starts at `start`. */
  const reply = (external: string, at: number, start: number, status: 'scheduled' | 'in_progress' | 'completed' | 'postponed' = 'scheduled') =>
    repositories.events.upsertByExternalId({
      externalId: external, sportId: 'NBA', eventName: `${away.display_name} vs. ${home.display_name}`,
      eventDate: new Date(base + start * 60 * 1000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), status,
      metadata: {
        source: 'sgo', providerKey: 'sgo', ingestionSource: 'ingestor.cycle', ingestionCycleRunId: `${external}:${at}`,
        ingestionMode: 'live', ingestedAt: iso(at), starts_at: iso(start), proof_issue: 'WORK-2026122844',
      },
    });
  const stored = async (external: string) => {
    const row = await repositories.events.findByExternalId(external);
    return [row?.metadata && (row.metadata as Record<string, unknown>)['starts_at'], row?.status];
  };

  // The start moved from 0 to 45, and in the second game from 45 to 0. The old start would take
  // a price from 50 minutes before the game in one, and one from during the game in the other.
  for (const [name, was, is] of [['later', 0, 45], ['earlier', 45, 0]] as const) {
    const external = `${prefix}-${name}`;
    externals.push(external);
    const game = await reply(external, -90, was);
    gameIds.push(game.id);
    await repositories.eventParticipants.upsert({ eventId: game.id, participantId: home.id, role: 'home' });
    await repositories.eventParticipants.upsert({ eventId: game.id, participantId: away.id, role: 'away' });
    const price = (at: number, over: number) => ({
      providerKey: 'sgo', providerEventId: external, providerMarketKey: 'points-all-game-ml', providerParticipantId: null, sportKey: 'NBA',
      line: null, overOdds: over, underOdds: 120, devigMode: 'PAIRED' as const, isOpening: false, isClosing: false,
      snapshotAt: iso(at), bookmakerKey: 'pinnacle', idempotencyKey: `${external}:${at}`,
    });
    await repositories.providerOffers.upsertBatch([price(-5, -125)]);
    await repositories.providerOffers.upsertBatch([price(40, -300)]);
    const closing = async () => {
      const outcome = await computeCLVOutcome({
        id: randomUUID(), market: 'moneyline', selection: home.display_name, line: null, odds: -110,
        metadata: { sport: 'NBA', eventId: game.id, teamId: home.id, team: home.display_name },
      } as unknown as Parameters<typeof computeCLVOutcome>[0], repositories);
      return [outcome.status, outcome.result?.closingOdds ?? null];
    };
    const right = ['computed', is === 45 ? -300 : -125];

    await reply(external, -60, is);
    assert.deepEqual(await stored(external), [iso(is), 'scheduled'], `${name}: a newer reply still moves the start`);
    assert.deepEqual(await closing(), right);

    await reply(external, -70, was, 'postponed');
    assert.deepEqual(await stored(external), [iso(is), 'scheduled'], `${name}: the late reply changes nothing`);
    assert.deepEqual(await closing(), right, `${name}: the close is still the last price before the real start`);
    // Recovery marks the close on the saved prices from the same start.
    await runClosingLineRecovery({ closingPrices: ownGamesOnly(repositories.closingPrices!, () => [game.id]) }, { now: () => new Date(iso(60)) });
    const marked = await client.from('provider_offer_history').select('over_odds').eq('provider_event_id', external)
      .gte('snapshot_at', iso(-120)).lte('snapshot_at', iso(120)).eq('is_closing', true);
    assert.deepEqual([marked.error, marked.data?.map((row) => row.over_odds)], [null, [right[1]]], `${name}: the marked close`);

    // Results read in the same cycle carry the same time and must be saved.
    await reply(external, -60, is, 'in_progress');
    assert.deepEqual(await stored(external), [iso(is), 'in_progress']);
    // A late final still finishes the game, without its old start.
    await reply(external, -65, was, 'completed');
    assert.deepEqual(await stored(external), [iso(is), 'completed']);
    assert.deepEqual(await closing(), right);
  }

  // Both replies on their way at the same moment: the newer one wins, whichever lands last.
  for (let round = 0; round < 10; round += 1) {
    const external = `${prefix}-race-${round}`;
    externals.push(external);
    await reply(external, -90, 0);
    await Promise.all(round % 2 ? [reply(external, -70, 0), reply(external, -60, 45)] : [reply(external, -60, 45), reply(external, -70, 0)]);
    assert.deepEqual(await stored(external), [iso(45), 'scheduled'], `round ${round}`);
  }

  // Without a time to compare, or from a backfill, a save works as before.
  const plain = `${prefix}-plain`;
  externals.push(plain);
  await reply(plain, -60, 45);
  await repositories.events.upsertByExternalId({
    externalId: plain, sportId: 'NBA', eventName: 'Backfill', eventDate: iso(0).slice(0, 10), status: 'scheduled',
    metadata: { providerKey: 'sgo', ingestionMode: 'historical', ingestedAt: iso(-80), starts_at: iso(0) },
  });
  assert.deepEqual(await stored(plain), [iso(0), 'scheduled']);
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
/** UTC midnight, `days` from the day this file started, so a run that crosses midnight keeps its days. */
const midnightIn = (days: number) => midnight + days * DAY_MS;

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

  // WORK-2026122722: the search for games without a final reads past 1,000 as well. This one is saved last.
  const last = await own.game('last', now - 6 * HOUR);
  const started = await repositories.events.listStartedBySnapshot(isoAt(now), isoAt(now - 2 * DAY_MS).slice(0, 10));
  assert.ok(started.length > 1000 && started.some((event) => event.id === last), 'the newest of more than 1,000 games is found');
  assert.equal(new Set(started.map((event) => event.id)).size, started.length, 'no game twice');
  assert.deepEqual(await repositories.events.listStartedBySnapshot('2001-01-02T00:00:00.000Z', '2001-01-01'), [], 'older games are left out');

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
  assert.deepEqual([record?.finished, record?.games, record?.closes], [true, 3, 6], 'the day is finished: 3 games, and one close per book in each');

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

// ---------------------------------------------------------------------------
// WORK-2026121554 AC10: speed, on CI's disposable database only.
//
// It needs query plans and a run with the game-and-time index missing, so it talks to Postgres
// directly through psql. It refuses, before connecting, unless this is the opted-in live run and
// the direct database URL points at a loopback host; on staging or anywhere else it is skipped.
// The index is dropped inside one transaction that is rolled back, so nothing persists. The URL
// and every credential stay out of the log: only times, plans and counts are printed.
// ---------------------------------------------------------------------------

function directDatabaseUrl(): string | null {
  const fromEnv = process.env['SUPABASE_DB_URL'];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  const file = [process.cwd(), resolve(process.cwd(), '..'), resolve(process.cwd(), '../..')]
    .map((dir) => resolve(dir, 'local.env')).find((candidate) => existsSync(candidate));
  if (!file) return null;
  const line = readFileSync(file, 'utf8').split(/\r?\n/).find((entry) => entry.startsWith('SUPABASE_DB_URL='));
  return line ? line.slice('SUPABASE_DB_URL='.length).trim() || null : null;
}

function isLoopbackDatabaseUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return host === '127.0.0.1' || host === '::1' || host === 'localhost';
  } catch {
    return false;
  }
}

function disposableOnlySkip(): string | false {
  if (!run) return 'runs only in the live suite list, which sets CI_FIXTURE_RUN_ID';
  if (process.env[EPHEMERAL_PROOF_OPT_IN_VAR] !== EPHEMERAL_PROOF_OPT_IN_VALUE) {
    return 'AC10 runs only on the opted-in disposable database, never on staging';
  }
  const url = directDatabaseUrl();
  if (!url) return 'AC10 needs the disposable database URL, and there is none';
  if (!isLoopbackDatabaseUrl(url)) return 'AC10 refuses a database URL whose host is not loopback';
  return false;
}

const ac10Skip = disposableOnlySkip();
if (ac10Skip && run) console.log(JSON.stringify({ ac10: 'skipped', reason: ac10Skip }));

const redact = (text: string) => text
  .replace(/postgres(?:ql)?:\/\/\S+/gi, '[database url]')
  .replace(/password=\S+/gi, 'password=[hidden]');

function psql(sql: string): string {
  const url = directDatabaseUrl();
  assert.ok(url && isLoopbackDatabaseUrl(url), 'AC10 refuses any database but the loopback disposable one');
  const out = spawnSync('psql', [url, '-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1'], {
    input: sql, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  // Never rethrow the spawn error itself: its arguments hold the URL.
  if (out.error) throw new Error(`psql could not start (${(out.error as NodeJS.ErrnoException).code ?? 'unknown'})`);
  if (out.status !== 0) throw new Error(`psql failed: ${redact(out.stderr ?? '').slice(0, 2000)}`);
  return out.stdout;
}

const sqlText = (value: string) => `'${value.replace(/'/g, "''")}'`;
const timed = async <T>(work: () => Promise<T>) => {
  const started = Date.now();
  const value = await work();
  return { value, ms: Date.now() - started };
};
/** Distinct daily partitions of provider_offer_history a plan reads. */
const partitionsIn = (plan: string) => [...new Set(plan.match(/provider_offer_history_p\d{8}/g) ?? [])];

const EVENT_SNAPSHOT_INDEXES = `
  select i.indexrelid::regclass::text
  from pg_index i
  where i.indrelid = 'public.provider_offer_history'::regclass
    and not i.indisunique
    and pg_get_indexdef(i.indexrelid) ~ 'provider_event_id.*snapshot_at'
  order by 1`;

test('real database AC10: recovery, the late pass and the postponed case stay fast, and each search reads at most two partitions', { skip: ac10Skip, timeout: 600_000 }, async (t) => {
  const connected = await connect();
  const { repositories } = connected;
  const prefix = `work1554-ac10-${run}-${randomUUID().slice(0, 8)}`;
  const report: Record<string, unknown> = { ac10: 'disposable CI database (loopback), not staging or production' };
  const failures: string[] = [];
  const logger = { info: () => undefined, warn: () => undefined, error: (line: string) => { failures.push(redact(String(line))); } };
  const failed = () => [...new Set(failures.map((line) => line.replace(/"unit":"[^"]*"/, '')))].slice(0, 3).join(' | ');

  const evening = midnightIn(5) + 19 * HOUR;
  const eveningDay = isoAt(evening).slice(0, 10);
  const oldStart = midnightIn(1) + 20 * HOUR;
  const newStart = oldStart + 40 * DAY_MS;
  t.after(() => {
    // Keep the deletes in a single psql session and measure each on the database clock.
    // Save the keys before deleting events. Clear price history first so each
    // system run's foreign key check has fewer visible price rows to examine.
    const eveningPartition = `public.provider_offer_history_p${eveningDay.replace(/-/g, '')}`;
    const cleanupStarted = Date.now();
    const cleanup = psql(`
      select array(select 'closing-starts:' || id from public.events
        where external_id like ${sqlText(`${prefix}-%`)}) as run_keys \\gset
      select extract(epoch from clock_timestamp()) * 1000;
      delete from public.provider_offer_history where provider_event_id like ${sqlText(`${prefix}-%`)}
        and snapshot_at >= ${sqlText(isoAt(midnightIn(1)))} and snapshot_at < ${sqlText(isoAt(midnightIn(2)))};
      select extract(epoch from clock_timestamp()) * 1000;
      delete from public.provider_offer_history where provider_event_id like ${sqlText(`${prefix}-%`)}
        and snapshot_at >= ${sqlText(isoAt(midnightIn(5)))} and snapshot_at < ${sqlText(isoAt(midnightIn(6)))};
      select extract(epoch from clock_timestamp()) * 1000;
      select pg_relation_size('${eveningPartition}');
      select extract(epoch from clock_timestamp()) * 1000;
      vacuum ${eveningPartition};
      select extract(epoch from clock_timestamp()) * 1000;
      select pg_relation_size('${eveningPartition}');
      select extract(epoch from clock_timestamp()) * 1000;
      delete from public.system_runs where idempotency_key in (
        select 'closing-starts:' || id from public.events where external_id like ${sqlText(`${prefix}-%`)});
      select extract(epoch from clock_timestamp()) * 1000;
      delete from public.events where external_id like ${sqlText(`${prefix}-%`)};
      select extract(epoch from clock_timestamp()) * 1000;
      select count(*) from public.provider_offer_history where provider_event_id like ${sqlText(`${prefix}-%`)};
      select count(*) from public.system_runs where idempotency_key = any(:'run_keys'::text[]);
      select count(*) from public.events where external_id like ${sqlText(`${prefix}-%`)};`);
    const total = Date.now() - cleanupStarted;
    const values = cleanup.trim().split(/\s+/).map(Number);
    assert.ok(values.length === 13 && values.every(Number.isFinite), 'expected eight times, two sizes and three counts');
    const [start, postponed, eveningDone, beforeBytes, vacuumStart, vacuumEnd, afterBytes,
      runsStart, runsEnd, eventsEnd, ...remaining] = values;
    console.log(JSON.stringify({ ac10CleanupMs: {
      postponedPrices: postponed! - start!,
      eveningPrices: eveningDone! - postponed!,
      vacuum: vacuumEnd! - vacuumStart!,
      systemRuns: runsEnd! - runsStart!,
      events: eventsEnd! - runsEnd!,
      total,
    }, beforeBytes, afterBytes, remaining }));
    assert.deepEqual(remaining, [0, 0, 0], 'no AC10 prices, system runs or events remain');
  });

  report['statementLimits'] = psql(`
    select rolname || '=' || coalesce((select setting from unnest(rolconfig) setting where setting like 'statement_timeout=%'), 'none')
    from pg_roles where rolname in ('authenticator', 'service_role', 'anon', 'authenticated') order by 1;`).trim().split('\n');

  // One full three-league evening: 46 games five minutes apart, 100 markets, 4 books, a poll
  // every 5 minutes for the 3 hours before each start. All in one daily partition.
  const seeded = await timed(async () => psql(`
    insert into public.events (external_id, sport_id, event_name, event_date, status, metadata)
    select ${sqlText(`${prefix}-e`)} || g, (select id from public.sports order by id limit 1), 'WORK-2026121554 SPEED ' || g,
      (s.start at time zone 'UTC')::date, 'scheduled',
      jsonb_build_object('starts_at', to_char(s.start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'proof_issue', 'WORK-2026121554')
    from (select g, ${sqlText(isoAt(evening))}::timestamptz + g * interval '5 minutes' as start from generate_series(0, 45) g) s;
    insert into public.provider_offer_history (id, provider_key, provider_event_id, provider_market_key, provider_participant_id,
      bookmaker_key, line, over_odds, under_odds, devig_mode, is_opening, is_closing, snapshot_at, idempotency_key)
    select gen_random_uuid(), 'sgo', e.external_id, 'speed-market-' || m, null, b.book, 220.5, -105 - (p % 9), -110, 'PAIRED',
      false, false, (e.metadata->>'starts_at')::timestamptz - p * interval '5 minutes', e.external_id || ':' || m || ':' || b.book || ':' || p
    from public.events e
    cross join generate_series(0, 99) m
    cross join (values ('pinnacle'), ('draftkings'), ('fanduel'), ('betmgm')) b(book)
    cross join generate_series(1, 36) p
    where e.external_id like ${sqlText(`${prefix}-e%`)};
    analyze public.provider_offer_history_p${eveningDay.replace(/-/g, '')};
    select count(*) from public.provider_offer_history where provider_event_id like ${sqlText(`${prefix}-e%`)}
      and snapshot_at >= ${sqlText(isoAt(midnightIn(5)))} and snapshot_at < ${sqlText(isoAt(midnightIn(6)))};`));
  const eveningIds = psql(`select id from public.events where external_id like ${sqlText(`${prefix}-e%`)} order by id;`).trim().split('\n');
  assert.equal(eveningIds.length, 46);
  report['eveningRows'] = Number(seeded.value.trim());
  report['seedMs'] = seeded.ms;
  report['partitionBytes'] = Number(psql(`select pg_relation_size('public.provider_offer_history_p${eveningDay.replace(/-/g, '')}');`).trim());
  let markCountMs = 0;
  const eveningMarks = () => {
    const started = Date.now();
    const count = Number(psql(`select count(*) from public.provider_offer_history where provider_event_id like ${sqlText(`${prefix}-e%`)}
      and snapshot_at >= ${sqlText(isoAt(midnightIn(5)))} and snapshot_at < ${sqlText(isoAt(midnightIn(6)))} and is_closing;`).trim());
    markCountMs += Date.now() - started;
    return count;
  };
  // One day of the late pass, with nothing marked.
  const lateStore = ownGamesWithDays(repositories.closingPrices!, () => eveningIds);
  const late = await timed(() => runClosingPriceRebuild({ closingPrices: lateStore.closingPrices }, { fromDay: eveningDay, toDay: eveningDay }, { now: clockAt(evening + 5 * DAY_MS), logger }));
  assert.equal(late.value.gamesFailed, 0, `no statement of the late pass failed or ran past its limit: ${failed()}`);
  assert.equal(eveningMarks(), 46 * 400, 'one mark per market and book');
  report['latePassDayMs'] = late.ms;

  // A full evening of recovery, from nothing marked.
  const eveningResetStarted = Date.now();
  psql(`update public.provider_offer_history set is_closing = false where provider_event_id like ${sqlText(`${prefix}-e%`)}
      and snapshot_at >= ${sqlText(isoAt(midnightIn(5)))} and snapshot_at < ${sqlText(isoAt(midnightIn(6)))} and is_closing;
    delete from public.system_runs where idempotency_key in (select 'closing-starts:' || id from public.events where external_id like ${sqlText(`${prefix}-e%`)});`);
  report['eveningResetMs'] = Date.now() - eveningResetStarted;
  assert.equal(eveningMarks(), 0);
  const recoveryStore = ownGamesWithDays(repositories.closingPrices!, () => eveningIds);
  const recovery = await timed(() => runClosingLineRecovery({ closingPrices: recoveryStore.closingPrices }, { now: clockAt(evening + 4 * HOUR), logger }));
  assert.equal(recovery.value.gamesFailed, 0, `no statement of recovery failed or ran past its limit: ${failed()}`);
  assert.equal(recovery.value.gamesChecked, 46);
  assert.equal(eveningMarks(), 46 * 400);
  assert.ok(recovery.ms < 5 * MIN, `recovery for a full evening took ${recovery.ms} ms, over its 5 minutes`);
  report['recoveryEveningMs'] = recovery.ms;

  // The postponed case: the old mark is 40 days back, and 45 days of saved starts are compared.
  const postponedSetupStarted = Date.now();
  psql(`
    insert into public.events (external_id, sport_id, event_name, event_date, status, metadata)
    select ${sqlText(`${prefix}-s`)} || g, (select id from public.sports order by id limit 1), 'WORK-2026121554 SAVED START ' || g,
      (s.start at time zone 'UTC')::date, 'scheduled',
      jsonb_build_object('starts_at', to_char(s.start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'proof_issue', 'WORK-2026121554')
    from (select g, ${sqlText(isoAt(midnightIn(1) + 18 * HOUR))}::timestamptz + (g % 45) * interval '1 day' + (g / 45) * interval '5 minutes' as start
          from generate_series(0, 2069) g) s;
    insert into public.events (external_id, sport_id, event_name, event_date, status, metadata)
    values (${sqlText(`${prefix}-postponed`)}, (select id from public.sports order by id limit 1), 'WORK-2026121554 POSTPONED',
      ${sqlText(isoAt(newStart).slice(0, 10))}::date, 'scheduled',
      jsonb_build_object('starts_at', ${sqlText(isoAt(newStart))}, 'proof_issue', 'WORK-2026121554'));
    insert into public.system_runs (run_type, status, idempotency_key, details)
    select 'closing_price.starts', 'succeeded', 'closing-starts:' || e.id,
      jsonb_build_object('eventId', e.id, 'providerEventId', e.external_id, 'version', 1,
        'starts', jsonb_build_array(jsonb_build_object('startsAt', e.metadata->>'starts_at', 'lastUsedAt', e.metadata->>'starts_at')),
        'checkedStart', e.metadata->>'starts_at', 'checks', 3, 'lastCheckedAt', e.metadata->>'starts_at')
    from public.events e where e.external_id like ${sqlText(`${prefix}-s%`)};
    insert into public.system_runs (run_type, status, idempotency_key, details)
    select 'closing_price.starts', 'succeeded', 'closing-starts:' || e.id,
      jsonb_build_object('eventId', e.id, 'providerEventId', e.external_id, 'version', 1,
        'starts', jsonb_build_array(jsonb_build_object('startsAt', ${sqlText(isoAt(oldStart))}, 'lastUsedAt', ${sqlText(isoAt(oldStart + MIN))})),
        'checkedStart', ${sqlText(isoAt(oldStart))}, 'checks', 3, 'lastCheckedAt', ${sqlText(isoAt(oldStart + 181 * MIN))})
    from public.events e where e.external_id = ${sqlText(`${prefix}-postponed`)};
    insert into public.provider_offer_history (id, provider_key, provider_event_id, provider_market_key, provider_participant_id,
      bookmaker_key, line, over_odds, under_odds, devig_mode, is_opening, is_closing, snapshot_at, idempotency_key)
    values
      (gen_random_uuid(), 'sgo', ${sqlText(`${prefix}-postponed`)}, 'speed-market-0', null, 'draftkings', 220.5, -110, -110, 'PAIRED',
        false, true, ${sqlText(isoAt(oldStart - 5 * MIN))}, ${sqlText(`${prefix}-postponed:old-close`)}),
      (gen_random_uuid(), 'sgo', ${sqlText(`${prefix}-postponed`)}, 'speed-market-0', null, 'draftkings', 220.5, -115, -110, 'PAIRED',
        false, false, ${sqlText(isoAt(oldStart - 20 * MIN))}, ${sqlText(`${prefix}-postponed:old-earlier`)});`);
  report['postponedSetupMs'] = Date.now() - postponedSetupStarted;
  const postponedIds = psql(`select id from public.events where external_id like ${sqlText(`${prefix}-s%`)} or external_id = ${sqlText(`${prefix}-postponed`)};`).trim().split('\n');
  assert.equal(postponedIds.length, 2071);
  const oldMark = () => psql(`select is_closing from public.provider_offer_history where idempotency_key = ${sqlText(`${prefix}-postponed:old-close`)}
    and snapshot_at = ${sqlText(isoAt(oldStart - 5 * MIN))};`).trim();
  assert.equal(oldMark(), 't');
  const postponedSet = new Set(postponedIds);
  const postponedStore = ownGamesWithDays(repositories.closingPrices!, () => [...postponedSet]);
  const postponed = await timed(() => runClosingLineRecovery({ closingPrices: postponedStore.closingPrices }, { now: clockAt(newStart - HOUR), logger }));
  assert.equal(postponed.value.gamesFailed, 0, `the postponed run failed: ${failed()}`);
  assert.equal(oldMark(), 'f', 'the old mark is gone before the new start');
  report['postponedRecoveryMs'] = postponed.ms;
  report['savedStartsCompared'] = 2071;
  const partitionsSpanned = Number(psql(`select count(*) from pg_class where relname in (
    select format('provider_offer_history_p%s', to_char(d, 'YYYYMMDD'))
    from generate_series(${sqlText(isoAt(midnightIn(1)).slice(0, 10))}::date, ${sqlText(isoAt(midnightIn(45)).slice(0, 10))}::date, interval '1 day') d);`).trim());
  assert.equal(partitionsSpanned, 45, 'the saved starts span 45 daily partitions, all present');
  report['dailyPartitionsSpanned'] = partitionsSpanned;

  // The searches recovery makes, planned with the indexes in place and with the game-and-time
  // index missing. The drop is rolled back, so it never persists.
  const searches = {
    eveningGame: [`${prefix}-e0`, evening - 30 * MIN, evening],
    postponedOld: [`${prefix}-postponed`, oldStart - 30 * MIN, oldStart],
    postponedNew: [`${prefix}-postponed`, newStart - 30 * MIN, newStart],
    acrossMidnight: [`${prefix}-e0`, midnightIn(5) - 15 * MIN, midnightIn(5) + 15 * MIN],
  } as const;
  const explain = Object.values(searches).map(([event, from, to]) => `
    explain (analyze, costs off, summary on)
    select * from public.provider_offer_history where provider_event_id = ${sqlText(event)}
      and snapshot_at >= ${sqlText(isoAt(from))} and snapshot_at <= ${sqlText(isoAt(to))}
    order by snapshot_at desc, idempotency_key asc limit 1000;
    select '-----';`).join('\n');
  const queryPlansStarted = Date.now();
  const indexesBefore = psql(EVENT_SNAPSHOT_INDEXES).trim();
  assert.ok(indexesBefore.length > 0, 'the game-and-time index exists before the check');
  const withIndex = psql(explain).split('-----');
  const withoutIndex = psql(`
    begin;
    do $drop$ declare r record; begin
      for r in ${EVENT_SNAPSHOT_INDEXES} loop execute format('drop index %s', r.indexrelid); end loop;
    end $drop$;
    ${explain}
    rollback;`).split('-----');
  assert.equal(psql(EVENT_SNAPSHOT_INDEXES).trim(), indexesBefore, 'the rollback left every index in place');
  report['queryPlansMs'] = Date.now() - queryPlansStarted;
  const plans: Record<string, unknown> = {};
  Object.keys(searches).forEach((name, i) => {
    for (const [label, output] of [['withIndex', withIndex[i] ?? ''], ['withoutIndex', withoutIndex[i] ?? '']] as const) {
      const partitions = partitionsIn(output);
      assert.ok(partitions.length >= 1 && partitions.length <= 2, `${name} ${label} reads ${partitions.length} partitions`);
      plans[`${name}.${label}`] = { partitions, plan: output.trim().split('\n') };
    }
  });
  report['indexes'] = indexesBefore.split('\n');
  report['closingMarkCountsMs'] = markCountMs;
  report['plans'] = plans;
  console.log(JSON.stringify(report, null, 1));
});
