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
} from '@unit-talk/db';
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

test('real database: grading saves one-sided and two-sided evidence, and no other label is allowed', options, async () => {
  const { client, repositories } = await connect();
  for (const [under, label] of [[null, 'FALLBACK_SINGLE_SIDED'], [-110, 'PAIRED']] as const) {
    const event = `work1518-${run}-${randomUUID().slice(0, 8)}`;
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
      return pick && { ...pick, metadata: { ...(pick.metadata as Record<string, never>), marketUniverseId: event } };
    };
    const marketUniverse = {
      findByIds: async () => [{
        closing_line: 8.5, closing_over_odds: -120, closing_under_odds: under, last_offer_snapshot_at: LAST,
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
