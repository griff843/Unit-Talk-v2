import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseProviderOfferRepository } from '@unit-talk/db';
import { newMarketSteamMemory, runMarketSteamCount } from './market-steam.js';
import { game } from './pick-line-updates-cases.js';

const at = (minute: number) => new Date(Date.parse('2026-12-17T22:00:00.000Z') + minute * 60_000).toISOString();
const MOVERS = ['pinnacle', 'draftkings', 'fanduel'];

async function rig(startsAt = '2026-12-18T00:00:00.000Z') {
  const g = await game(startsAt);
  const events = [(await g.base.events.findByExternalId('nyk-was'))!];
  // The real one reads by today's date. These games are in the past.
  g.repositories.events.listUpcoming = async (sport) => (sport === 'NBA' ? events : []);
  const memory = newMarketSteamMemory();
  const repositories = g.repositories as unknown as Parameters<typeof runMarketSteamCount>[0];
  const round = async (minute: number, line: number, behind: number | null, market = 'points-all-game-ou', player: string | null = 'JALEN BRUNSON') => {
    await g.offers(market, line, -110, -110, player, at(minute), 'sgo', MOVERS);
    if (behind !== null) await g.offers(market, behind, -110, -110, player, at(minute), 'sgo', ['bovada']);
  };
  return {
    ...g, round,
    run: (minute: number) => runMarketSteamCount(repositories, { memory, now: new Date(Date.parse(at(minute)) + 30_000) }),
    rows: () => g.base.alertDetections.listRecent(50),
  };
}

test('steam is saved once for a player, after a later price still shows it, and is never marked for sending', async () => {
  const g = await rig();
  for (const [minute, line] of [[0, 20.5], [8, 22.5], [16, 22.5], [24, 23.5], [32, 23.5]] as const) {
    await g.round(minute, line, 20.5);
    await g.round(minute, line + 10, 30.5, 'points+rebounds-all-game-ou');
    await g.run(minute);
    assert.equal((await g.run(minute)).seen, 0, 'the same prices again are not a new reading');
    assert.equal((await g.rows()).length, minute < 16 ? 0 : 1, `minute ${minute}`);
  }
  const [row] = await g.rows();
  const metadata = row!.metadata as Record<string, unknown>;
  assert.deepEqual([row!.steam_detected, row!.notified, row!.tier, row!.participant_id, row!.direction], [false, false, 'watch', 'JALEN BRUNSON', 'up']);
  assert.deepEqual([metadata['kind'], metadata['sameMove'], metadata['onPick'], metadata['moved']], ['market-steam', 2, false, ['draftkings', 'fanduel', 'pinnacle']]);
  assert.equal((metadata['open'] as { bookmakerKey: string }).bookmakerKey, 'bovada');
  assert.equal((metadata['openWhenFirstSeen'] as { bookmakerKey: string }).bookmakerKey, 'bovada');
  assert.equal(row!.old_line < row!.new_line && row!.time_elapsed_minutes === 16, true);
});

test('a move that comes back is not saved, and one with nothing left is saved as gone', async () => {
  const back = await rig();
  for (const [minute, line] of [[0, 20.5], [8, 22.5], [16, 20.5], [24, 20.5]] as const) { await back.round(minute, line, 20.5); await back.run(minute); }
  assert.deepEqual(await back.rows(), []);
  const gone = await rig();
  for (const [minute, line] of [[0, 20.5], [8, 22.5], [16, 22.5]] as const) { await gone.round(minute, line, line); await gone.run(minute); }
  const [row] = await gone.rows();
  assert.equal((row!.metadata as Record<string, unknown>)['open'], null);
});

test('a bet that is a published pick is marked, and games far off or started are left alone', async () => {
  const g = await rig();
  g.pick(null, { market: 'player_points_ou', selection: 'Jalen Brunson Over 20.5', line: 20.5, participant_id: g.brunson.id }, true, { player: 'Jalen Brunson' });
  for (const [minute, line] of [[0, 20.5], [8, 22.5], [16, 22.5]] as const) { await g.round(minute, line, 20.5); await g.run(minute); }
  assert.equal(((await g.rows())[0]!.metadata as Record<string, unknown>)['onPick'], true);
  for (const startsAt of ['2026-12-18T03:00:00.000Z', '2026-12-17T21:59:00.000Z']) {
    const other = await rig(startsAt);
    for (const [minute, line] of [[0, 20.5], [8, 22.5], [16, 22.5]] as const) { await other.round(minute, line, 20.5); assert.equal((await other.run(minute)).games, 0); }
  }
});

test('the game itself is one bet: its spread, total and moneyline together are saved once', async () => {
  const g = await rig();
  for (const [minute, move] of [[0, 0], [8, 3], [16, 3]] as const) {
    await g.round(minute, 220.5 + move, 220.5, 'points-all-game-ou', null);
    await g.round(minute, -3.5 - move, -3.5, 'points-all-game-sp', null);
    await g.run(minute);
  }
  const rows = await g.rows();
  assert.deepEqual([rows.length, (rows[0]!.metadata as Record<string, unknown>)['sameMove'], rows[0]!.participant_id], [1, 2, null]);
});

test('the database is asked for these games and minutes only, page by page', async () => {
  const offers = new DatabaseProviderOfferRepository({ url: 'http://127.0.0.1:1', key: 'k', role: 'service_role' } as unknown as ConstructorParameters<typeof DatabaseProviderOfferRepository>[0]);
  const urls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (input) => {
    urls.push(decodeURIComponent(String(input instanceof Request ? input.url : input)));
    return new Response(JSON.stringify(Array(urls.length === 1 ? 1000 : 3).fill({ line: 1 })), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    assert.equal((await offers.listCurrentGameOffers({ providerKey: 'sgo', providerEventIds: [], bookmakerKeys: ['bovada'], since: at(0) })).length, 0);
    assert.equal(urls.length, 0, 'no games, no question');
    assert.equal((await offers.listCurrentGameOffers({ providerKey: 'sgo', providerEventIds: ['a', 'b'], bookmakerKeys: ['bovada'], since: at(0) })).length, 1003);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(urls.length, 2);
  for (const part of ['provider_offer_current', 'snapshot_at=gt.2026-12-17T22:00:00.000Z', 'provider_event_id=in.(a,b)', 'bookmaker_key=in.(bovada)', 'provider_market_key=ilike.%-all-game-%', 'over_odds=not.is.null']) assert.ok(urls[1]!.includes(part), `${part} ${urls[1]}`);
  assert.match(urls[1]!, /offset=1000/);
});
