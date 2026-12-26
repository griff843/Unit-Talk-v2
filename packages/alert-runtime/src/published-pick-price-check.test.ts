import assert from 'node:assert/strict';
import test from 'node:test';

import {
  planPublishedPickPriceChecks,
  type CurrentPriceRow,
  type PublishedPickPriceInput,
} from './published-pick-price-check.js';

// Synthetic fixtures only: no database, provider, Discord or network.
const OPTIONS = { now: new Date('2026-06-01T22:00:00.000Z'), maxAgeMs: 10 * 60_000 };
const CHANNEL_A = '200000000000000001';
const CHANNEL_B = '200000000000000002';

function row(extra: Partial<CurrentPriceRow> = {}): CurrentPriceRow {
  return {
    provider_event_id: 'evt-1', provider_market_key: 'points-all-game-ou', provider_participant_id: null,
    bookmaker_key: 'fanduel', line: 7.5, over_odds: -110, under_odds: -110, snapshot_at: '2026-06-01T21:58:00.000Z', ...extra,
  };
}

function published(id: string, side: 'over' | 'under', channelId: string, extra: Partial<PublishedPickPriceInput> = {}): PublishedPickPriceInput {
  return {
    pick: { id, status: 'posted', metadata: { distributionMode: 'delivery-eligible' } },
    outbox: { pick_id: id, status: 'sent', payload: { deliveryDestination: {
      version: 'capper-discord-routing/v1', audience: 'members', guildId: '100000000000000001', channelId, capperId: id, source: 'capper-metadata',
    } } },
    identity: { providerEventId: 'evt-1', providerMarketKey: 'points-all-game-ou', providerParticipantId: null },
    position: { marketType: 'total', side, line: 7.5, odds: -110 },
    startsAt: '2026-06-01T23:00:00.000Z',
    limit: null,
    ...extra,
  };
}

test('WORK-2026122531: each pick is judged from its own side and addressed to its own channel', () => {
  const plan = planPublishedPickPriceChecks(
    [published('a', 'over', CHANNEL_A), published('b', 'under', CHANNEL_B)], [row({ line: 8.5 })], OPTIONS,
  );
  assert.deepEqual(
    plan.checks.map((check) => [check.pickId, check.status.state, check.destination.channelId]),
    [['a', 'moved', CHANNEL_A], ['b', 'still-good', CHANNEL_B]],
  );
});

test('WORK-2026122531: another event, market or player, and the consensus row, are not this pick\'s price', () => {
  const plan = planPublishedPickPriceChecks([published('a', 'over', CHANNEL_A)], [
    row({ provider_event_id: 'evt-2' }),
    row({ provider_market_key: 'points-all-1h-ou' }),
    row({ provider_participant_id: 'PLAYER_1' }),
    row({ bookmaker_key: null }),
  ], OPTIONS);
  assert.equal(plan.checks[0]!.status.state, 'unavailable');
  assert.equal(plan.checks[0]!.text, 'Current price unavailable.');
});

test('WORK-2026122531: an unchanged status is not planned again, and a newer sighting of it is no change', () => {
  const picks = [published('a', 'over', CHANNEL_A)];
  const first = planPublishedPickPriceChecks(picks, [row()], OPTIONS).checks[0]!;
  const lastShown = new Map([[first.pickId, first.fingerprint]]);
  const again = (rows: CurrentPriceRow[]) => planPublishedPickPriceChecks(picks, rows, { ...OPTIONS, lastShown }).checks;
  assert.equal(again([row({ snapshot_at: '2026-06-01T21:59:30.000Z' })]).length, 0);
  assert.equal(again([row({ over_odds: -130 })])[0]!.status.state, 'moved');
  assert.equal(again([row({ snapshot_at: '2026-06-01T20:00:00.000Z' })])[0]!.status.state, 'unavailable', 'a price that goes stale replaces "still good"');
});

test('WORK-2026122531: settled, Track Only, undelivered, unpinned and unresolved picks get nothing', () => {
  const base = published('a', 'over', CHANNEL_A);
  const plan = planPublishedPickPriceChecks([
    { ...base, pick: { ...base.pick, status: 'settled' } },
    { ...base, pick: { ...base.pick, metadata: { distributionMode: 'track-only' } } },
    { ...base, outbox: { ...base.outbox!, status: 'pending' } },
    { ...base, outbox: { ...base.outbox!, payload: {} } },
    { ...base, identity: null },
  ], [row()], OPTIONS);
  assert.equal(plan.checks.length, 0);
  assert.equal(plan.skipped.length, 5);
});
