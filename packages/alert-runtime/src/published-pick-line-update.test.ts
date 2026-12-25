import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProviderOfferRecord } from '@unit-talk/db';
import { detectLineMovement, type LineMovementDetection } from './alert-agent-service.js';
import {
  planPublishedPickLineUpdates,
  type PublishedPickInput,
  type PlannedPublishedPickUpdate,
} from './published-pick-line-update.js';

// Synthetic fixtures only: no database, provider, Discord or network.
const GUILD = '100000000000000001';
const CHANNEL_A = '200000000000000001';
const CHANNEL_B = '200000000000000002';

function offer(key: string, line: number | null, over: number, under: number, at: string, overrides: Partial<ProviderOfferRecord> = {}) {
  return {
    provider_key: 'sgo', provider_event_id: 'evt-1', provider_market_key: key, provider_participant_id: null,
    bookmaker_key: null, sport_key: 'MLB', line, over_odds: over, under_odds: under, snapshot_at: at,
    ...overrides,
  } as unknown as ProviderOfferRecord;
}

function moved(key: string, from: number | null, to: number | null, overrides: Partial<ProviderOfferRecord> = {}, prices: [number, number, number, number] = [-110, -110, -110, -110]) {
  const detection = detectLineMovement(
    offer(key, to, prices[2], prices[3], '2026-06-01T22:00:00.000Z', overrides),
    offer(key, from, prices[0], prices[1], '2026-06-01T21:00:00.000Z', overrides),
  );
  assert.ok(detection, `fixture ${key} must produce a detection`);
  return detection;
}

function pin(channelId: string, capperId: string, audience: 'members' | 'staff-canary' = 'members') {
  return { deliveryDestination: { version: 'capper-discord-routing/v1', audience, guildId: GUILD, channelId, capperId, source: 'capper-metadata' } };
}

function published(id: string, side: 'over' | 'under', line: number | null, payload: unknown, extra: Partial<PublishedPickInput> = {}, pickExtra: Partial<PublishedPickInput['pick']> = {}): PublishedPickInput {
  return {
    pick: { id, status: 'posted', metadata: { distributionMode: 'delivery-eligible' }, ...pickExtra },
    outbox: { pick_id: id, status: 'sent', payload },
    identity: { providerEventId: 'evt-1', providerMarketKey: 'points-all-game-ou', providerParticipantId: null },
    position: { marketType: 'total', side, line, odds: -110 },
    ...extra,
  };
}

const TOTAL_UP = () => moved('points-all-game-ou', 7.5, 9.5); // +2.0: notable for a total

test('WORK-2026122105: two cappers on the same total each get their own update, in their own pinned channel and audience', async () => {
  const picks = [
    published('pick-a', 'over', 7.5, pin(CHANNEL_A, 'capper-a')),
    published('pick-b', 'under', 7.5, pin(CHANNEL_B, 'capper-b', 'staff-canary')),
  ];
  const plan = await planPublishedPickLineUpdates(picks, [TOTAL_UP()]);
  assert.equal(plan.live, false);
  assert.equal(plan.sent, 0);
  assert.deepEqual(
    plan.updates.map((u) => [u.key, u.verdict.kind, u.destination.channelId, u.destination.capperId, u.destination.audience]),
    [
      ['pick-a:line-move:notable', 'helps', CHANNEL_A, 'capper-a', 'members'],
      ['pick-b:line-move:notable', 'hurts', CHANNEL_B, 'capper-b', 'staff-canary'],
    ],
  );
  assert.deepEqual(plan.updates[0]!.move, { oldLine: 7.5, newLine: 9.5, currentSnapshotAt: '2026-06-01T22:00:00.000Z', bookmaker: null });
});

test('WORK-2026122105: SGO spreads are judged as spreads from the pick team side', async () => {
  const picks = [
    published('home', 'over', -1.5, pin(CHANNEL_A, 'capper-a'), {
      identity: { providerEventId: 'evt-1', providerMarketKey: 'points-all-game-sp', providerParticipantId: null },
      position: { marketType: 'spread', side: 'over', line: -1.5, odds: -110 },
    }),
    published('away', 'under', 1.5, pin(CHANNEL_B, 'capper-b'), {
      identity: { providerEventId: 'evt-1', providerMarketKey: 'points-all-game-sp', providerParticipantId: null },
      position: { marketType: 'spread', side: 'under', line: 1.5, odds: -110 },
    }),
  ];
  const plan = await planPublishedPickLineUpdates(picks, [moved('points-all-game-sp', -1.5, -3.5)]);
  assert.deepEqual(plan.updates.map((u) => [u.pickId, u.tier, u.verdict.kind]), [['away', 'notable', 'hurts'], ['home', 'notable', 'helps']]);
});

test('WORK-2026122105: moneylines move by price; an SGO moneyline key gives no detection today', async () => {
  const ml = (key: string) => published('ml', 'over', null, pin(CHANNEL_A, 'capper-a'), {
    identity: { providerEventId: 'evt-1', providerMarketKey: key, providerParticipantId: null },
    position: { marketType: 'moneyline', side: 'over', line: null, odds: -110 },
  });
  // Home -110 to -135 (25 points: alert-worthy for a moneyline).
  const plan = await planPublishedPickLineUpdates([ml('moneyline')], [moved('moneyline', null, null, {}, [-110, -110, -135, 115])]);
  assert.deepEqual(plan.updates.map((u) => [u.tier, u.verdict.kind]), [['alert-worthy', 'helps']]);
  // Known gap: the shared detector reads `points-all-game-ml` as a line market with no line.
  assert.equal(
    detectLineMovement(offer('points-all-game-ml', null, -135, 115, '2026-06-01T22:00:00.000Z'), offer('points-all-game-ml', null, -110, -110, '2026-06-01T21:00:00.000Z')),
    null,
  );
});

test('WORK-2026122105: a move on another event, market, participant, or below the alert thresholds gives no update', async () => {
  const picks = [published('pick-a', 'over', 7.5, pin(CHANNEL_A, 'capper-a'))];
  const plan = await planPublishedPickLineUpdates(picks, [
    moved('points-all-game-ou', 7.5, 9.5, { provider_event_id: 'evt-2' }),
    moved('points-all-game-sp', 7.5, 9.5),
    moved('points-all-game-ou', 7.5, 9.5, { provider_participant_id: 'PLAYER_1' }),
    moved('points-all-game-ou', 7.5, 7.75), // 0.25: below the total watch threshold
    moved('points-all-game-ou', 7.5, 7.75, { bookmaker_key: 'pinnacle' }),
  ]);
  assert.deepEqual(plan.updates, []);
});

test('WORK-2026122105: settled, voided, Track Only, undelivered and unpinned picks get no update', async () => {
  const malformed = { deliveryDestination: { ...pin(CHANNEL_A, 'capper-a').deliveryDestination, channelId: 'general' } };
  const picks = [
    published('settled', 'over', 7.5, pin(CHANNEL_A, 'capper-a'), {}, { status: 'settled' }),
    published('voided', 'over', 7.5, pin(CHANNEL_A, 'capper-a'), {}, { status: 'voided' }),
    published('track-only', 'over', 7.5, pin(CHANNEL_A, 'capper-a'), {}, { metadata: { distributionMode: 'track-only' } }),
    published('no-pin', 'over', 7.5, {}),
    published('bad-pin', 'over', 7.5, malformed),
    published('not-sent', 'over', 7.5, pin(CHANNEL_A, 'capper-a'), { outbox: { pick_id: 'not-sent', status: 'pending', payload: pin(CHANNEL_A, 'capper-a') } }),
    published('other-row', 'over', 7.5, pin(CHANNEL_A, 'capper-a'), { outbox: { pick_id: 'someone-else', status: 'sent', payload: pin(CHANNEL_A, 'capper-a') } }),
    published('no-identity', 'over', 7.5, pin(CHANNEL_A, 'capper-a'), { identity: null }),
  ];
  const plan = await planPublishedPickLineUpdates(picks, [TOTAL_UP()]);
  assert.deepEqual(plan.updates, []);
  assert.deepEqual(plan.skipped.map((s) => s.pickId), picks.map((p) => p.pick.id));
});

test('WORK-2026122105: planning twice gives the same keys, and a rerun with those keys adds none', async () => {
  const picks = [published('pick-a', 'over', 7.5, pin(CHANNEL_A, 'capper-a')), published('pick-b', 'under', 7.5, pin(CHANNEL_B, 'capper-b'))];
  const detections = [TOTAL_UP(), TOTAL_UP(), moved('points-all-game-ou', 7.5, 8.0)];
  const first = await planPublishedPickLineUpdates(picks, detections);
  const again = await planPublishedPickLineUpdates(picks, detections);
  assert.deepEqual(again.updates, first.updates);
  assert.equal(new Set(first.updates.map((u) => u.key)).size, first.updates.length, 'no duplicate keys');
  assert.deepEqual(first.updates.map((u) => u.key), [
    'pick-a:line-move:notable', 'pick-a:line-move:watch', 'pick-b:line-move:notable', 'pick-b:line-move:watch',
  ]);
  const rerun = await planPublishedPickLineUpdates(picks, detections, { alreadyPlanned: new Set(first.updates.map((u) => u.key)) });
  assert.deepEqual(rerun.updates, []);
});

test('WORK-2026122105: with the switch anything but exactly "true", no sender is reached', async () => {
  const picks = [published('pick-a', 'over', 7.5, pin(CHANNEL_A, 'capper-a'))];
  const send = async () => { throw new Error('a sender was reached with the switch off'); };
  for (const liveSwitch of [undefined, null, '', 'false', 'TRUE', '1', 'yes', ' true']) {
    const plan = await planPublishedPickLineUpdates(picks, [TOTAL_UP()], { liveSwitch, send });
    assert.deepEqual([plan.live, plan.sent, plan.updates.length], [false, 0, 1], String(liveSwitch));
  }
  // Only exactly `true` reaches the sender (a recording stand-in here; nothing is posted).
  const recorded: PlannedPublishedPickUpdate[] = [];
  const live = await planPublishedPickLineUpdates(picks, [TOTAL_UP()], { liveSwitch: 'true', send: async (u) => void recorded.push(u) });
  assert.deepEqual([live.live, live.sent, recorded.map((u) => u.key)], [true, 1, ['pick-a:line-move:notable']]);
});

test('WORK-2026122105: a pick at the market line, or a detection with no usable line, gives no update', async () => {
  const picks = [published('pick-a', 'over', 9.5, pin(CHANNEL_A, 'capper-a'))];
  const plan = await planPublishedPickLineUpdates(picks, [TOTAL_UP()]);
  assert.deepEqual(plan.updates, []);
  const nan: LineMovementDetection = { ...TOTAL_UP(), newLine: Number.NaN };
  assert.deepEqual((await planPublishedPickLineUpdates([published('pick-b', 'over', 7.5, pin(CHANNEL_A, 'capper-a'))], [nan])).updates, []);
});
