import assert from 'node:assert/strict';
import test from 'node:test';

import { detectInjuryChanges } from './injury-detector.js';
import type { InjuryChange, InjuryStatus, NormalizedInjuryReport } from './injury-types.js';
import {
  planPublishedPickAvailabilityUpdates,
  type AvailabilityChange,
  type LineupStatus,
  type PublishedPickAvailabilityInput,
} from './published-pick-availability-update.js';

// Synthetic fixtures only: no database, provider, Discord or network.
const GUILD = '100000000000000001';
const CHANNEL_A = '200000000000000001';
const CHANNEL_B = '200000000000000002';
const NOW = new Date('2026-12-24T18:00:00.000Z');
const RECENT = '2026-12-24T17:30:00.000Z';

function pin(channelId: string, capperId: string, audience: 'members' | 'staff-canary' = 'members') {
  return { deliveryDestination: { version: 'capper-discord-routing/v1', audience, guildId: GUILD, channelId, capperId, source: 'capper-metadata' } };
}

function published(
  id: string,
  participantIds: string[],
  payload: unknown,
  pickExtra: Partial<PublishedPickAvailabilityInput['pick']> = {},
  outboxExtra: Partial<NonNullable<PublishedPickAvailabilityInput['outbox']>> | null = {},
): PublishedPickAvailabilityInput {
  return {
    pick: { id, status: 'posted', metadata: { distributionMode: 'delivery-eligible' }, ...pickExtra },
    outbox: outboxExtra === null ? null : { pick_id: id, status: 'sent', payload, ...outboxExtra },
    participantIds,
  };
}

function injury(participantId: string, previous: InjuryStatus | null, current: InjuryStatus, reportedAt = RECENT): AvailabilityChange {
  const change: InjuryChange = {
    participantId, playerName: `Player ${participantId}`, sport: 'NBA', previousStatus: previous, currentStatus: current,
    sourceTier: 'official', reportedAt, fetchedAt: reportedAt, affectedPickIds: [],
  };
  return { kind: 'injury', change };
}

function lineup(participantId: string, previous: LineupStatus | null, current: LineupStatus, reportedAt = RECENT): AvailabilityChange {
  return { kind: 'lineup', change: { participantId, playerName: `Player ${participantId}`, previousStatus: previous, currentStatus: current, reportedAt } };
}

test('WORK-2026122401: two cappers with picks on the same injured player each get the update in their own pinned channel and audience', async () => {
  const picks = [
    published('pick-a', ['p-1'], pin(CHANNEL_A, 'capper-a')),
    published('pick-b', ['p-1'], pin(CHANNEL_B, 'capper-b', 'staff-canary')),
  ];
  const plan = await planPublishedPickAvailabilityUpdates(picks, [injury('p-1', 'probable', 'out')], { now: NOW });
  assert.equal(plan.live, false);
  assert.equal(plan.sent, 0);
  assert.deepEqual(
    plan.updates.map((u) => [u.key, u.direction, u.destination.channelId, u.destination.capperId, u.destination.audience]),
    [
      ['pick-a:injury:p-1:out', 'risk', CHANNEL_A, 'capper-a', 'members'],
      ['pick-b:injury:p-1:out', 'risk', CHANNEL_B, 'capper-b', 'staff-canary'],
    ],
  );
});

test('WORK-2026122401: the destination comes only from the pick own delivered row, never from an injuries channel setting', async () => {
  const saved = process.env['DISCORD_INJURIES_CHANNEL_ID'];
  process.env['DISCORD_INJURIES_CHANNEL_ID'] = '999999999999999999';
  try {
    const plan = await planPublishedPickAvailabilityUpdates([published('pick-a', ['p-1'], pin(CHANNEL_A, 'capper-a'))], [injury('p-1', null, 'questionable')], { now: NOW });
    assert.deepEqual(plan.updates.map((u) => u.destination.channelId), [CHANNEL_A]);
  } finally {
    if (saved === undefined) delete process.env['DISCORD_INJURIES_CHANNEL_ID'];
    else process.env['DISCORD_INJURIES_CHANNEL_ID'] = saved;
  }
});

test('WORK-2026122401: direction: worse is a risk, back from a risk is cleared, and unknown or unchanged statuses plan nothing', async () => {
  const picks = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((p) => published(`pick-${p}`, [`p-${p}`], pin(CHANNEL_A, 'capper-a')));
  const plan = await planPublishedPickAvailabilityUpdates(picks, [
    injury('p-a', 'questionable', 'doubtful'),
    injury('p-b', 'out', 'probable'),
    injury('p-c', 'questionable', 'unknown'),
    injury('p-d', 'unknown', 'out'),
    injury('p-e', null, 'available'),
    injury('p-f', 'available', 'confirmed'),
    lineup('p-g', 'starting', 'bench'),
    lineup('p-h', 'inactive', 'starting'),
  ], { now: NOW });
  assert.deepEqual(plan.updates.map((u) => [u.pickId, u.kind, u.direction]), [
    ['pick-a', 'injury', 'risk'],
    ['pick-b', 'injury', 'cleared'],
    ['pick-g', 'lineup', 'risk'],
    ['pick-h', 'lineup', 'cleared'],
  ]);
  assert.deepEqual(plan.ignored.map((i) => [i.participantId, i.reason]), [
    ['p-c', 'the new injury status is unknown'],
    ['p-d', 'the earlier injury status is unknown'],
    ['p-e', 'a first injury report of a player who plays'],
    ['p-f', 'the injury status did not change'],
  ]);
});

test('WORK-2026122401: settled, voided, Track Only, undelivered, someone else row, unpinned and unlinked picks get nothing, each with its reason', async () => {
  const good = pin(CHANNEL_A, 'capper-a');
  const picks = [
    published('settled', ['p-1'], good, { status: 'settled' }),
    published('voided', ['p-1'], good, { status: 'voided' }),
    published('track-only', ['p-1'], good, { metadata: { distributionMode: 'track-only' } }),
    published('no-row', ['p-1'], good, {}, null),
    published('pending-row', ['p-1'], good, {}, { status: 'pending' }),
    published('other-row', ['p-1'], good, {}, { pick_id: 'someone-else' }),
    published('no-pin', ['p-1'], {}),
    published('bad-pin', ['p-1'], { deliveryDestination: { version: 'capper-discord-routing/v1', guildId: GUILD } }),
    published('no-player', [], good),
  ];
  const plan = await planPublishedPickAvailabilityUpdates(picks, [injury('p-1', 'probable', 'out')], { now: NOW });
  assert.deepEqual(plan.updates, []);
  assert.deepEqual(plan.skipped.map((s) => [s.pickId, s.reason]), [
    ['settled', 'the pick is settled, not published and open'],
    ['voided', 'the pick is voided, not published and open'],
    ['track-only', 'the pick is Track Only'],
    ['no-row', 'the pick has no delivered outbox row'],
    ['pending-row', 'the pick has no delivered outbox row'],
    ['other-row', 'the pick has no delivered outbox row'],
    ['no-pin', 'the delivered row has no readable pinned destination'],
    ['bad-pin', 'the delivered row has no readable pinned destination'],
    ['no-player', 'the pick depends on no known participant'],
  ]);
});

test('WORK-2026122401: stale or undated reports are not posted (the existing staleness guard)', async () => {
  const plan = await planPublishedPickAvailabilityUpdates(
    [published('pick-a', ['p-1', 'p-2'], pin(CHANNEL_A, 'capper-a'))],
    [injury('p-1', 'probable', 'out', '2026-12-20T00:00:00.000Z'), injury('p-2', 'probable', 'out', '')],
    { now: NOW },
  );
  assert.deepEqual(plan.updates, []);
  assert.deepEqual(plan.ignored.map((i) => i.reason), ['the report is stale', 'the report is undated']);
});

test('WORK-2026122401: only the newest report per player counts, and a rerun with the first keys adds nothing', async () => {
  const picks = [published('pick-a', ['p-1'], pin(CHANNEL_A, 'capper-a'))];
  // Newest first on purpose: arrival order must not decide.
  const changes = [injury('p-1', 'questionable', 'out', RECENT), injury('p-1', 'probable', 'questionable', '2026-12-24T17:00:00.000Z')];
  const first = await planPublishedPickAvailabilityUpdates(picks, changes, { now: NOW });
  assert.deepEqual(first.updates.map((u) => u.key), ['pick-a:injury:p-1:out']);
  const second = await planPublishedPickAvailabilityUpdates(picks, changes, { now: NOW, alreadyPlanned: new Set(first.updates.map((u) => u.key)) });
  assert.deepEqual(second.updates, []);
});

test('WORK-2026122401: the sender is reached only when the switch is exactly true', async () => {
  const picks = [published('pick-a', ['p-1'], pin(CHANNEL_A, 'capper-a'))];
  const changes = [injury('p-1', 'probable', 'out')];
  const refuse = async () => { throw new Error('sender must not be reached'); };
  for (const liveSwitch of [undefined, null, '', 'false', 'TRUE', '1', 'yes', ' true']) {
    const plan = await planPublishedPickAvailabilityUpdates(picks, changes, { now: NOW, liveSwitch, send: refuse });
    assert.equal(plan.sent, 0, String(liveSwitch));
    assert.equal(plan.updates.length, 1);
  }
  const sentTo: string[] = [];
  const plan = await planPublishedPickAvailabilityUpdates(picks, changes, {
    now: NOW, liveSwitch: 'true', send: async (u) => { sentTo.push(u.destination.channelId); },
  });
  assert.equal(plan.sent, 1);
  assert.deepEqual(sentTo, [CHANNEL_A]);
});

test('WORK-2026122401: changes from the existing injury detector plan updates unchanged', async () => {
  const report = (status: InjuryStatus): NormalizedInjuryReport => ({
    participantId: 'p-1', playerName: 'Player One', sport: 'NBA', status, sourceTier: 'official', reportedAt: RECENT, fetchedAt: RECENT,
  });
  const detection = detectInjuryChanges({
    reports: [report('doubtful')],
    previousStatuses: new Map([['p-1', 'probable' as InjuryStatus]]),
    activePickParticipants: new Set(['p-1']),
    nowIso: NOW.toISOString(),
  });
  assert.equal(detection.changes.length, 1);
  const plan = await planPublishedPickAvailabilityUpdates(
    [published('pick-a', ['p-1'], pin(CHANNEL_A, 'capper-a'))],
    detection.changes.map((change) => ({ kind: 'injury' as const, change })),
    { now: NOW },
  );
  assert.deepEqual(plan.updates.map((u) => [u.key, u.direction, u.previousStatus, u.currentStatus]), [['pick-a:injury:p-1:doubtful', 'risk', 'probable', 'doubtful']]);
});
