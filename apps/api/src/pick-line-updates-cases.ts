import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createInMemoryRepositoryBundle, DatabaseEventRepository, DatabaseProviderOfferRepository, type PickRecord } from '@unit-talk/db';
import { gameTimeLabel, LINE_UPDATE_BOOKS } from '@unit-talk/domain';
import { newPickLineMemory, runPickLineUpdates, type PickLineMemory } from './pick-line-updates.js';

const NOW = new Date('2026-12-17T23:00:00.000Z');
const STARTS = '2026-12-18T00:00:00.000Z';

export async function game(startsAt: string | null = STARTS) {
  const base = createInMemoryRepositoryBundle();
  // The in-memory repository has no alias table. This is the stored alias.
  base.providerOffers.resolveProviderMarketKey = async (key) => ({ game_total_ou: 'points-all-game-ou', player_points_ou: 'points-all-game-ou' })[key] ?? null;
  const add = (name: string, participantType: 'team' | 'player' = 'team') => base.participants.upsertByExternalId({
    externalId: name.toUpperCase(), displayName: name, participantType, sport: 'NBA', league: 'NBA', metadata: {} });
  const [knicks, wizards, brunson] = [await add('Knicks'), await add('Wizards'), await add('Jalen Brunson', 'player')];
  const event = await base.events.upsertByExternalId({
    externalId: 'nyk-was', sportId: 'NBA', eventName: 'New York Knicks vs. Washington Wizards',
    eventDate: '2026-12-17', status: 'scheduled', metadata: startsAt ? { starts_at: startsAt } : {} });
  for (const [team, role] of [[knicks, 'away'], [wizards, 'home'], [brunson, 'competitor']] as const)
    await base.eventParticipants.upsert({ eventId: event.id, participantId: team.id, role });

  const picks: PickRecord[] = [];
  const sent = new Set<string>();
  const saved = new Map<string, { title: string; text: string; expiresAt: string; details?: Record<string, unknown> }>();
  const pick = (team: typeof knicks | null, overrides: Partial<PickRecord>, delivered = true, metadata: object = {}): string => {
    const id = `pick-${picks.length + 1}`;
    picks.push({
      id, submission_id: `s-${id}`, participant_id: null, player_id: null, capper_id: null, sport_id: 'NBA',
      market_type_id: overrides.market ?? null, odds: -110, stake_units: 1, confidence: 0.7, source: 'smart-form',
      approval_status: 'approved', promotion_status: 'qualified', promotion_target: 'best-bets', status: 'posted',
      posted_at: '2026-12-17T20:00:00.000Z', settled_at: null, idempotency_key: null,
      created_at: '2026-12-17T19:00:00.000Z', updated_at: '2026-12-17T20:00:00.000Z',
      metadata: {
        sport: 'NBA', date: '2026-12-17', eventName: 'Knicks @ Wizards', ...(team ? { teamId: team.id, team: team.display_name } : {}), player: '',
        participantResolution: { resolution: 'canonical', eventId: null, home: { participantId: wizards.id }, away: { participantId: knicks.id }, team: team && { participantId: team.id } },
        ...metadata,
      },
      ...overrides,
    } as unknown as PickRecord);
    if (delivered) sent.add(id);
    return id;
  };
  const offers = (market: string, line: number | null, over: number | null = -110, under = -110, player: string | null = null, at = '2026-12-17T22:58:00.000Z', providerKey = 'sgo', books = ['pinnacle', 'draftkings', 'fanduel']) =>
    base.providerOffers.upsertBatch(books.map((bookmakerKey) => ({
      providerKey, providerEventId: 'nyk-was', providerMarketKey: market, providerParticipantId: player, sportKey: 'NBA',
      line, overOdds: over, underOdds: under, devigMode: 'PAIRED' as const, isOpening: false, isClosing: false,
      snapshotAt: at, idempotencyKey: `${providerKey}:${market}:${player}:${bookmakerKey}:${line}:${at}`, bookmakerKey })));
  const repositories = {
    ...base,
    picks: { listByLifecycleStates: async (states: string[], limit: number, offset = 0) => {
      assert.deepEqual(states, ['posted']);
      return picks.slice(offset, offset + limit);
    } },
    outbox: { listByPickId: async (id: string) => [{ status: sent.has(id) ? 'sent' : 'pending' }] },
    pickNotices: { recordUpdate: async (input: { key: string; title: string; text: string; expiresAt: string; details?: Record<string, unknown> }) => {
      if (saved.has(input.key)) return false;
      saved.set(input.key, input);
      return true;
    } },
  } as unknown as Parameters<typeof runPickLineUpdates>[0];
  return { base, repositories, knicks, wizards, brunson, picks, pick, offers, saved, run: (now = NOW, hedges = false, memory?: PickLineMemory) => runPickLineUpdates(repositories, { now, hedges, ...(memory ? { memory } : {}) }) };
}

test('each side of a spread, a moneyline and a total is read from its own side', async () => {
  const g = await game();
  const away = g.pick(g.knicks, { market: 'spread', selection: 'Knicks -7.5', line: -7.5 });
  const home = g.pick(g.wizards, { market: 'spread', selection: 'Wizards +7.5', line: 7.5 });
  const money = g.pick(g.wizards, { market: 'moneyline', selection: 'Wizards', line: null, odds: 230 });
  const total = g.pick(null, { market: 'game_total_ou', selection: 'O 220.5', line: '220.50' as unknown as number });
  // The stored spread is the home line: Wizards +4.5, so Knicks -4.5.
  await g.offers('points-all-game-sp', 4.5);
  await g.offers('points-all-game-ml', null, 160, -190);
  await g.offers('points-all-game-ou', 224.5);
  assert.deepEqual(await g.run(), { open: 4, compared: 4, saved: 4, failed: 0 });
  assert.deepEqual([...g.saved].map(([key, value]) => [key, value.text.split('\n')[0]]), [
    [`${away}:line:worse`, 'Posted: -7.5 at -110. All 3 books we checked are easier now, such as -4.5 at -110 (FanDuel). No book we checked still has our number.'],
    [`${home}:line:better`, 'Posted: +7.5 at -110. Best of 3 books now: +4.5 at -110 (Pinnacle).'],
    [`${money}:line:better`, 'Posted: +230. Best of 3 books now: +160 (Pinnacle).'],
    [`${total}:line:better`, 'Posted: Over 220.5 at -110. Best of 3 books now: Over 224.5 at -110 (Pinnacle).'],
  ]);
  assert.equal(g.saved.get(`${away}:line:worse`)!.expiresAt, '2026-12-17T23:15:00.000Z');
  assert.equal((await g.run()).saved, 0, 'once for each direction');
});

test('a player over/under uses only that player\'s prices', async () => {
  const g = await game();
  const prop = (id: string) => ({ market: 'player_points_ou', selection: 'Jalen Brunson Under 28.5', line: 28.5, participant_id: id });
  const id = g.pick(null, prop(g.brunson.id), true, { player: 'Jalen Brunson' });
  await g.offers('points-all-game-ou', 224.5);
  assert.equal((await g.run()).saved, 0, 'the game total is not this player\'s line');
  await g.offers('points-all-game-ou', 27.5, 115, -140, 'JALEN BRUNSON');
  await g.offers('points-all-game-ou', 27.5, -135, 110, 'JALEN BRUNSON', '2026-12-17T22:58:30.000Z');
  assert.equal((await g.run()).saved, 0, 'the price pays for the point');
  await g.offers('points-all-game-ou', 25.5, -110, -110, 'JALEN BRUNSON', '2026-12-17T22:59:00.000Z');
  assert.equal((await g.run()).saved, 1);
  assert.match(g.saved.get(`${id}:line:better`)!.text, /^Posted: Under 28\.5 at -110\. Best of 3 books now: Under 25\.5/);
});

test('the capper\'s "Good down to" decides when it is too late, and the default is for picks without one', async () => {
  const g = await game();
  const past = g.pick(g.knicks, { market: 'spread', selection: 'Knicks -3.5', line: -3.5 }, true, { goodDownTo: { line: -4.5, odds: -115 } });
  const within = g.pick(g.knicks, { market: 'spread', selection: 'Knicks -3.5', line: -3.5 }, true, { goodDownTo: { line: -6.5, odds: -120 } });
  const none = g.pick(g.knicks, { market: 'spread', selection: 'Knicks -3.5', line: -3.5 });
  await g.offers('points-all-game-sp', 5.5, -104, -116);
  assert.equal((await g.run()).saved, 3);
  assert.deepEqual([...g.saved].map(([key, value]) => [key, value.title]), [
    [`${past}:line:past-limit`, 'Too late to bet · Knicks -3.5'],
    [`${within}:line:moved-harder`, 'Line moved · Knicks -3.5'],
    [`${none}:line:better`, 'Too late to bet · Knicks -3.5'],
  ]);
  assert.match(g.saved.get(`${within}:line:moved-harder`)!.text, /Haven't bet it\? The line is harder to beat now, but still inside the capper's limit of -6\.5 at -120\./);
  assert.equal((await g.run()).saved, 0, 'said once');
});

test('a line that moved is said plainly, once each way, only when no other update fits', async () => {
  const { offers, pick, knicks, repositories, saved } = await game();
  // The line is 3 harder and the price pays for it, so it is not called too late.
  const id = pick(knicks, { market: 'game_total_ou', selection: 'Over 220.5', line: 220.5 }, true, { marketType: 'total', overUnder: 'over' });
  const memory = newPickLineMemory();
  const pass = async (at: string) => (await runPickLineUpdates(repositories, { now: new Date(at), memory })).saved;
  await offers('points-all-game-ou', 223.5, 120, -150);
  assert.equal(await pass('2026-12-17T23:00:00.000Z'), 0, 'one reading');
  await offers('points-all-game-ou', 223.5, 120, -150, null, '2026-12-17T23:03:00.000Z');
  assert.equal(await pass('2026-12-17T23:04:00.000Z'), 1);
  assert.deepEqual([...saved.keys()], [`${id}:line:moved-harder`]);
  const update = [...saved.values()][0]!;
  assert.match(update.text, /^Posted: Over 220\.5 at -110\. Closest of 3 books now: Over 223\.5 at \+120/);
  assert.deepEqual([update.details?.['alert'], update.details?.['pickId']], ['moved', id]);
  assert.ok(gameTimeLabel(update.details?.['startsAt']), 'members are told when the game starts');
  await offers('points-all-game-ou', 224.5, 125, -155, null, '2026-12-17T23:06:00.000Z');
  assert.equal(await pass('2026-12-17T23:07:00.000Z'), 0, 'said once');
});

test('an update waits for a second, newer price that says the same', async () => {
  const g = await game();
  const id = g.pick(null, { market: 'game_total_ou', selection: 'O 220.5', line: 220.5 });
  const memory = newPickLineMemory();
  const at = (minute: string) => `2026-12-17T22:${minute}:00.000Z`;
  const pass = async () => (await g.run(NOW, false, memory)).saved;
  await g.offers('points-all-game-ou', 224.5, -110, -110, null, at('50'));
  assert.equal(await pass(), 0, 'first reading');
  assert.equal(await pass(), 0, 'the same price again is not a second reading');
  await g.offers('points-all-game-ou', 220.5, -110, -110, null, at('52'));
  assert.equal(await pass(), 0, 'it came back');
  await g.offers('points-all-game-ou', 224.5, -110, -110, null, at('54'));
  assert.equal(await pass(), 0, 'so it starts again');
  await g.offers('points-all-game-ou', 224.5, null, -110, null, at('55'), 'sgo', ['bet365']);
  assert.equal(await pass(), 0, 'a newer price for the other side only is not a second reading');
  await g.offers('points-all-game-ou', 224.5, -110, -110, null, at('56'));
  assert.equal(await pass(), 1);
  assert.deepEqual([...g.saved.keys()], [`${id}:line:better`]);
  assert.match(g.saved.get(`${id}:line:better`)!.text, /\nSeveral books moved together\. That can mean respected money or news\. We can't tell which\.$/);
});

test('with prices every minute, the second price must be at least as much newer as asked', async () => {
  const g = await game();
  g.pick(null, { market: 'game_total_ou', selection: 'O 220.5', line: 220.5 });
  const memory = newPickLineMemory();
  const saved: number[] = [];
  for (const minute of ['50', '51', '52']) {
    await g.offers('points-all-game-ou', 224.5, -110, -110, null, `2026-12-17T22:${minute}:00.000Z`);
    saved.push((await runPickLineUpdates(g.repositories, { now: NOW, memory, confirmAfterMs: 90_000 })).saved);
  }
  assert.deepEqual(saved, [0, 0, 1]);
});

test('a plain line move waits just as long for its second reading when prices are checked often', async () => {
  const g = await game();
  const id = g.pick(null, { market: 'game_total_ou', selection: 'O 220.5', line: 220.5 });
  const memory = newPickLineMemory();
  const saved: number[] = [];
  for (const minute of ['50', '51', '52']) {
    await g.offers('points-all-game-ou', 223.5, 120, -150, null, `2026-12-17T22:${minute}:00.000Z`);
    saved.push((await runPickLineUpdates(g.repositories, { now: NOW, memory, confirmAfterMs: 90_000 })).saved);
  }
  assert.deepEqual(saved, [0, 0, 1]);
  assert.deepEqual([...g.saved.keys()], [`${id}:line:moved-harder`]);
});

test('no reason is given when the readings are too far apart to show books moving together', async () => {
  const g = await game();
  const id = g.pick(null, { market: 'game_total_ou', selection: 'O 220.5', line: 220.5 });
  const memory = newPickLineMemory();
  for (const [line, minute] of [[220.5, '30'], [217.5, '53'], [217.5, '58']] as const) {
    const at = `2026-12-17T22:${minute}:00.000Z`;
    await g.offers('points-all-game-ou', line, -110, -110, null, at);
    await g.run(new Date(Date.parse(at) + 30_000), false, memory);
  }
  assert.match(g.saved.get(`${id}:line:worse`)!.text, /Check the news first\. We don't know why it moved\./);
});

test('books that moved together are said once, after a second price, and only when switched on and nothing stronger fits', async () => {
  const play = async (steam: boolean, moves: [number, string, string[]?][], behind = 13.5) => {
    const g = await game();
    const id = g.pick(null, { market: 'player_points_ou', selection: 'Jalen Brunson Over 13.5', line: 13.5, participant_id: g.brunson.id }, true, { player: 'Jalen Brunson' });
    const memory = newPickLineMemory();
    const saved: number[] = [];
    for (const [line, minute, books = ['pinnacle', 'draftkings', 'fanduel']] of moves) {
      const at = `2026-12-17T22:${minute}:00.000Z`;
      await g.offers('points-all-game-ou', 13.5, -110, -110, 'JALEN BRUNSON', at, 'sgo', ['pinnacle', 'draftkings', 'fanduel'].filter((book) => !books.includes(book)));
      await g.offers('points-all-game-ou', line, -110, -110, 'JALEN BRUNSON', at, 'sgo', books);
      await g.offers('points-all-game-ou', behind, -110, -110, 'JALEN BRUNSON', at, 'sgo', ['bovada']);
      saved.push((await runPickLineUpdates(g.repositories, { now: new Date(Date.parse(at) + 10_000), memory, steam, confirmAfterMs: 90_000 })).saved);
    }
    return { id, saved, updates: [...g.saved].map(([key, value]) => ({ key, ...value })) };
  };
  const moves: [number, string, string[]?][] = [[13.5, '30'], [15.5, '31', ['pinnacle']], [15.5, '32', ['pinnacle', 'draftkings']], [15.5, '33'], [15.5, '34'], [15.5, '35'], [15.5, '36']];
  const on = await play(true, moves);
  assert.deepEqual(on.saved, [0, 0, 0, 0, 0, 1, 0], 'one book a minute still counts as together');
  assert.deepEqual(on.updates.map((update) => update.key), [`${on.id}:line:steam-with`]);
  assert.match(on.updates[0]!.text, /^Posted: Over 13\.5 at -110\. Best of 4 books now: Over 13\.5 at -110 \(Bovada\)\.\n3 books moved towards our side/);
  const details = on.updates[0]!.details as { alert: string; pickId: string; steam: { moved: string[]; direction: string } };
  assert.deepEqual([details.alert, details.pickId, details.steam.direction, details.steam.moved.length], ['steam', on.id, 'with', 3]);
  assert.deepEqual((await play(false, moves)).updates, [], 'off');
  assert.deepEqual((await play(true, [[13.5, '30'], [14.5, '32'], [13.5, '34'], [13.5, '36']])).updates, [], 'it came back');
  const late = await play(true, [[13.5, '30'], [16.5, '32'], [16.5, '34']], 16.5);
  assert.deepEqual(late.updates.map((update) => update.key), [`${late.id}:line:better`], 'one move, one update');
  assert.match(late.updates[0]!.text, /Several books moved together/);
});

test('a hedge is silent unless switched on, and takes the line update\'s place only once members are shown hedges', async () => {
  const g = await game();
  const id = g.pick(null, { market: 'player_points_ou', selection: 'Jalen Brunson Over 13.5', line: 13.5, participant_id: g.brunson.id }, true, { player: 'Jalen Brunson' });
  await g.offers('points-all-game-ou', 16.5, -110, -110, 'JALEN BRUNSON');
  assert.equal((await g.run()).saved, 1);
  assert.deepEqual([...g.saved.keys()], [`${id}:line:better`]);
  g.saved.clear();
  assert.equal((await g.run(NOW, true)).saved, 2);
  assert.deepEqual([...g.saved.keys()], [`${id}:line:hedge`, `${id}:line:better`], 'while hedges are closed the line update is still saved');
  g.saved.clear();
  g.repositories.killSwitch = { isKilled: async () => { throw new Error('unreadable'); } } as unknown as NonNullable<typeof g.repositories.killSwitch>;
  assert.equal((await g.run(NOW, true)).saved, 2, 'an unreadable switch counts as closed');
  g.saved.clear();
  g.repositories.killSwitch = { isKilled: async (key: string) => key !== 'hedge-updates' } as unknown as NonNullable<typeof g.repositories.killSwitch>;
  assert.equal((await g.run(NOW, true)).saved, 1);
  assert.deepEqual([...g.saved].map(([key, value]) => [key, value.title]), [[`${id}:line:hedge`, 'Both can win · Jalen Brunson Over 13.5']]);
  assert.match(g.saved.get(`${id}:line:hedge`)!.text, /too late for that side now\.$/);
  const details = g.saved.get(`${id}:line:hedge`)!.details as { alert: string; late: boolean; position: { line: number }; quotes: { line: number }[]; otherQuotes: { line: number; odds: number }[]; hedge: { state: string } };
  assert.deepEqual([details.alert, details.late, details.position.line, details.hedge.state], ['hedge', true, 13.5, 'both']);
  assert.equal((details as unknown as { pickId: string }).pickId, id, 'the card needs the pick it is about');
  assert.deepEqual([details.quotes[0]!.line, details.otherQuotes[0]!.line, details.otherQuotes[0]!.odds], [16.5, 16.5, -110], 'both sides are kept as they were');
  assert.equal((await g.run(NOW, true)).saved, 0, 'said once, and the line update stays quiet');
});

test('another feed\'s prices under the same keys are not used', async () => {
  const g = await game();
  g.pick(g.knicks, { market: 'spread', selection: 'Knicks -7.5', line: -7.5 });
  await g.offers('points-all-game-sp', -4.5, -110, -110, null, undefined, 'odds-api');
  assert.deepEqual(await g.run(), { open: 1, compared: 1, saved: 0, failed: 0 });
});

test('quiet when the pick was not delivered, is Track Only, or the game has started or has no known start', async () => {
  const g = await game();
  g.pick(null, { market: 'game_total_ou', selection: 'Over 220.5', line: 220.5 }, false);
  g.pick(null, { market: 'game_total_ou', selection: 'Over 220.5', line: 220.5 }, true, { distributionMode: 'track-only' });
  await g.offers('points-all-game-ou', 224.5);
  assert.deepEqual(await g.run(), { open: 0, compared: 0, saved: 0, failed: 0 });
  g.pick(null, { market: 'game_total_ou', selection: 'Over 220.5', line: 220.5 });
  assert.deepEqual(await g.run(new Date(STARTS)), { open: 1, compared: 0, saved: 0, failed: 0 });

  const unknown = await game(null);
  unknown.pick(null, { market: 'game_total_ou', selection: 'Over 220.5', line: 220.5 });
  await unknown.offers('points-all-game-ou', 224.5);
  assert.equal((await unknown.run()).saved, 0);
});

test('an update never outlives the start of the game', async () => {
  const g = await game();
  const id = g.pick(null, { market: 'game_total_ou', selection: 'Over 220.5', line: 220.5 });
  await g.offers('points-all-game-ou', 224.5, -110, -110, null, '2026-12-17T23:54:00.000Z');
  await g.run(new Date('2026-12-17T23:55:00.000Z'));
  assert.equal(g.saved.get(`${id}:line:better`)!.expiresAt, STARTS);
});

test('one pick that cannot be read does not stop the others', async () => {
  const g = await game();
  const bad = g.pick(null, { market: 'game_total_ou', selection: 'Over 220.5', line: 220.5 });
  const good = g.pick(null, { market: 'game_total_ou', selection: 'Under 220.5', line: 220.5 });
  await g.offers('points-all-game-ou', 224.5);
  const { listByPickId } = g.repositories.outbox;
  g.repositories.outbox.listByPickId = async (id) => { if (id === bad) throw new Error('no answer'); return listByPickId(id); };
  assert.deepEqual(await g.run(), { open: 1, compared: 1, saved: 1, failed: 1 });
  assert.deepEqual([...g.saved.keys()], [`${good}:line:worse`]);
});

test('the price lookup names each stored key, so it never reads the whole price table', async () => {
  const calls: unknown[][] = [];
  const query = {
    select: (...args: unknown[]) => { calls.push(['select', ...args]); return query; },
    in: async (...args: unknown[]) => { calls.push(['in', ...args]); return { data: [], error: null }; },
  };
  const offers = Object.create(DatabaseProviderOfferRepository.prototype) as DatabaseProviderOfferRepository;
  Reflect.set(offers, 'client', { from: (table: string) => { calls.push(['from', table]); return query; } });
  await offers.listCurrentMarketOffers({
    providerKey: 'sgo', providerEventId: 'nyk-was', providerMarketKey: 'points-all-game-ou', providerParticipantId: null,
    bookmakerKeys: ['pinnacle', 'bovada'],
  });
  assert.deepEqual(calls, [
    ['from', 'provider_offer_current'],
    ['select', '*'],
    ['in', 'identity_key', ['sgo:nyk-was:points-all-game-ou::pinnacle', 'sgo:nyk-was:points-all-game-ou::bovada']],
  ]);
});

test('the game is looked up within the pick\'s sport and date, not across every game', async () => {
  const g = await game();
  const name = 'New York Knicks vs. Washington Wizards';
  const total = { market: 'game_total_ou', selection: 'O 220.5', line: 220.5 };
  g.pick(null, total, true, { eventName: name });
  g.pick(null, total, true, { eventName: name, date: undefined, eventStartTime: STARTS });
  g.pick(null, total, true, { eventName: name, date: undefined });
  const asked: unknown[] = [];
  const listByName = g.base.events.listByName.bind(g.base.events);
  g.base.events.listByName = async (eventName, within) => (asked.push(within), listByName(eventName, within));
  await g.offers('points-all-game-ou', 224.5);
  assert.equal((await g.run()).saved, 2);
  assert.deepEqual(asked, [
    { sportId: 'NBA', from: '2026-12-17', to: '2026-12-17' },
    { sportId: 'NBA', from: '2026-12-15', to: '2026-12-19' },
  ]);

  let url = '';
  const events = new DatabaseEventRepository({
    url: 'http://127.0.0.1:1', key: 'k', role: 'service_role',
  } as unknown as ConstructorParameters<typeof DatabaseEventRepository>[0]);
  const real = globalThis.fetch;
  globalThis.fetch = async (input) => {
    url = decodeURIComponent(String(input instanceof Request ? input.url : input));
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await events.listByName(name, { sportId: 'NBA', from: '2026-12-15', to: '2026-12-19' });
  } finally {
    globalThis.fetch = real;
  }
  assert.match(url, /sport_id=eq\.NBA/);
  assert.match(url, /event_date=gte\.2026-12-15/);
  assert.match(url, /event_date=lte\.2026-12-19/);
});

test('the books compared are the books the collector stores', () => {
  const fetcher = readFileSync(new URL('../../ingestor/src/sgo-fetcher.ts', import.meta.url), 'utf8');
  const stored = /const PRIORITY_BOOKMAKERS = \[([^\]]+)\]/.exec(fetcher)?.[1]?.match(/[a-z0-9]+/g);
  assert.deepEqual([...LINE_UPDATE_BOOKS], stored);
});
