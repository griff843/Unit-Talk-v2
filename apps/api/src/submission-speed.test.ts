import assert from 'node:assert/strict';
import test from 'node:test';
import type { RepositoryBundle } from '@unit-talk/db';
import { cacheReferenceData } from './reference-data-cache.js';
import { shareSubmissionReads, startSubmissionReads } from './submission-reads.js';

function counted() {
  const calls: string[] = [];
  const read = (name: string, value: unknown) => async (...args: unknown[]) => {
    calls.push([name, ...args.map((arg) => JSON.stringify(arg))].join(' '));
    return value;
  };
  const offers = [
    { provider_key: 'sgo', over_odds: -110 },
    { provider_key: 'pinnacle', over_odds: -105 },
  ];
  const repositories = {
    referenceData: { getCatalog: read('catalog', {}), getEventBrowse: read('browse', {}) },
    events: { findById: read('event', { id: 'e' }), listByName: read('events', []) },
    participants: { findById: read('participant', { id: 'p' }) },
    providerOffers: {
      resolveProviderMarketKey: read('market', 'points'),
      listScopedOffers: read('offers', offers),
    },
    picks: { findPickById: read('pick', null) },
  } as unknown as RepositoryBundle;
  return { calls, repositories };
}

test('one submission reads the same game, player and price once', async () => {
  const { calls, repositories } = counted();
  const shared = shareSubmissionReads(repositories);
  startSubmissionReads(
    { source: 'smart-form', market: 'points', selection: 'x', metadata: { eventId: 'e', participantId: 'p' } } as never,
    shared,
  );
  await Promise.all([shared.events.findById('e'), shared.events.findById('e'), shared.participants.findById('p')]);
  await shared.referenceData.getEventBrowse('e', { prices: false });
  await shared.referenceData.getEventBrowse('e', { prices: false });
  assert.deepEqual([...calls].sort(), ['browse "e" {"prices":false}', 'event "e"', 'market "points" "sgo"', 'participant "p"']);
  // A read with prices is not answered by one without.
  await shared.referenceData.getEventBrowse('e');
  assert.equal(calls.filter((call) => call.startsWith('browse')).length, 2);
});

test('each provider still gets only its own price, from one read', async () => {
  const { calls, repositories } = counted();
  const { providerOffers } = shareSubmissionReads(repositories);
  const scope = { sportKey: 'NBA', providerEventId: 'e', providerMarketKey: 'm', providerParticipantId: null, line: 1.5 };
  const find = (providerKey?: string) =>
    providerOffers.findLatestScopedOffer({ ...scope, ...(providerKey ? { providerKey } : {}) } as never);
  assert.equal((await find('pinnacle'))?.over_odds, -105);
  assert.equal((await find('sgo'))?.over_odds, -110);
  assert.equal(await find('circa'), null);
  assert.equal((await find())?.provider_key, 'sgo');
  assert.equal(calls.length, 1);
});

test('picks are never shared, and another submission reads again', async () => {
  const { calls, repositories } = counted();
  const shared = shareSubmissionReads(repositories);
  await shared.picks.findPickById('a');
  await shared.picks.findPickById('a');
  await shared.events.findById('e');
  await shareSubmissionReads(repositories).events.findById('e');
  assert.deepEqual(calls, ['pick "a"', 'pick "a"', 'event "e"', 'event "e"']);
});

test('the kept lists are served at once, renewed behind the caller, and dropped when too old', async () => {
  let clock = 0;
  let version = 0;
  let broken = false;
  const cached = cacheReferenceData(
    { getCatalog: async () => { if (broken) throw new Error('down'); return ++version; } } as never,
    () => clock,
  ) as unknown as { getCatalog(): Promise<number> };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  assert.equal(await cached.getCatalog(), 1);
  clock = 59_000;
  assert.equal(await cached.getCatalog(), 1);
  clock = 61_000;
  assert.equal(await cached.getCatalog(), 1);
  await settle();
  assert.equal(await cached.getCatalog(), 2);
  // A failed renewal keeps the good copy for an hour, and then the failure is seen.
  broken = true;
  clock += 120_000;
  assert.equal(await cached.getCatalog(), 2);
  await settle();
  assert.equal(await cached.getCatalog(), 2);
  clock += 3_600_000;
  await assert.rejects(cached.getCatalog(), /down/);
  broken = false;
  assert.equal(await cached.getCatalog(), 3);
});

test('games are kept per sport and day, and a typed search or a game with prices is always read', async () => {
  const calls: string[] = [];
  const note = (name: string) => async (...args: unknown[]) => { calls.push(`${name}:${args.join(',')}`); return []; };
  const cached = cacheReferenceData({
    listMatchups: note('games'), searchPlayers: note('players'), searchTeams: note('teams'), getEventBrowse: note('browse'),
  } as never);
  for (let i = 0; i < 2; i += 1) {
    await cached.listMatchups('NBA', '2027-01-02');
    await cached.listMatchups('NFL', '2027-01-02');
    await cached.searchPlayers('NBA', '', 1);
    await cached.searchPlayers('NBA', 'bru', 20);
    await cached.getEventBrowse('e');
  }
  assert.deepEqual(calls, [
    'games:NBA,2027-01-02', 'games:NFL,2027-01-02', 'players:NBA,,1',
    'players:NBA,bru,20', 'browse:e', 'players:NBA,bru,20', 'browse:e',
  ]);
});
