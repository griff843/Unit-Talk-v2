import assert from 'node:assert/strict';
import test from 'node:test';
import {
  availabilityChangeText, decideAvailabilityChange, evaluateQuietPrices, type AvailabilityReport, type StoredPrice,
} from '@unit-talk/alert-runtime';
import { DatabaseStoredPriceReader, type StoredPriceQuery, type StoredPriceRow } from '@unit-talk/db';
import { runPickAvailabilityUpdates } from './pick-availability-updates.js';
import { game } from './pick-line-updates-cases.js';

const NOW = new Date('2026-12-17T23:00:00.000Z');
const POSTED = '2026-12-17T20:00:00.000Z';
const BOOKS = ['pinnacle', 'draftkings', 'fanduel', 'betmgm'];
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

/** Collected every five minutes. The price changes at each collection until `quietFor` minutes ago, then repeats. */
function prices(quietFor: number, options: { books?: string[]; market?: string; from?: number; until?: number } = {}): StoredPrice[] {
  const { books = BOOKS, market = 'points-all-game-ou', from = 300, until = 0 } = options;
  const rows: StoredPrice[] = [];
  for (let minutes = from; minutes >= until; minutes -= 5) {
    for (const bookmakerKey of books) {
      rows.push({ marketKey: market, bookmakerKey, line: 24.5, overOdds: -110 - Math.max(minutes, quietFor) / 5, underOdds: -110, observedAt: ago(minutes) });
    }
  }
  return rows;
}

test('prices are quiet only when every book stopped, long enough, while the game kept moving', () => {
  const moving = prices(0);
  assert.deepEqual(evaluateQuietPrices(prices(100), moving, ago(0), NOW), { state: 'quiet', quietMinutes: 100, books: 4 });
  const reason = (player: StoredPrice[], lines = moving) => {
    const result = evaluateQuietPrices(player, lines, ago(0), NOW);
    return result.state === 'none' ? result.reason : result.state;
  };
  assert.equal(evaluateQuietPrices(prices(90), moving, ago(0), NOW).state, 'quiet');
  assert.match(reason(prices(85)), /recently/);
  assert.match(reason([...prices(100), ...prices(10, { books: ['bovada'], market: 'assists-all-game-ou' })]), /recently/, 'one book in another market is enough');
  assert.match(reason(prices(100), prices(100)), /game's own lines/, 'a stuck feed is not news about a player');
  assert.match(reason(prices(100), []), /game's own lines/);
  assert.match(reason(prices(100, { books: BOOKS.slice(1) })), /fewer than four/);
  assert.match(reason(prices(400)), /too few books changed/, 'a price that never moved says nothing by standing still');
  // Every book withdrew the player 20 minutes ago. Other players' prices show the collection still runs.
  assert.equal(reason(prices(100, { until: 20 })), 'quiet');
  for (const collectedAt of [null, '', ago(20), ago(-5)]) {
    const result = evaluateQuietPrices(prices(100), moving, collectedAt, NOW);
    assert.match(result.state === 'none' ? result.reason : result.state, /not collected recently/, String(collectedAt));
  }
  assert.match(reason([]), /fewer than four/);
  assert.equal(evaluateQuietPrices([...prices(100)].reverse(), moving, ago(0), NOW).state, 'quiet', 'order does not matter');
});

test('an over and an under with different lines are one answer, not a change at every collection', () => {
  const split = (rows: StoredPrice[]) => rows.flatMap((row, index) => {
    const halves = [{ ...row, underOdds: null }, { ...row, line: 25.5, overOdds: null }];
    return index % 2 ? halves : halves.reverse();
  });
  const moving = prices(0);
  assert.deepEqual(evaluateQuietPrices(split(prices(100)), moving, ago(0), NOW), { state: 'quiet', quietMinutes: 100, books: 4 });
  const stuck = evaluateQuietPrices(prices(100), split(prices(100)), ago(0), NOW);
  assert.match(stuck.state === 'none' ? stuck.reason : stuck.state, /game's own lines/);
  const moved = evaluateQuietPrices(split(prices(10)), moving, ago(0), NOW);
  assert.match(moved.state === 'none' ? moved.reason : moved.state, /recently/);
});

type Injury = Extract<AvailabilityReport, { kind: 'injury' }>;
type Lineup = Extract<AvailabilityReport, { kind: 'lineup' }>;
const injury = (previousStatus: Injury['previousStatus'], currentStatus: Injury['currentStatus'], reportedAt = ago(30), participantId = 'p'): Injury =>
  ({ kind: 'injury', participantId, playerName: 'Jalen Brunson', previousStatus, currentStatus, reportedAt });
const lineup = (previousStatus: Lineup['previousStatus'], currentStatus: Lineup['currentStatus'], reportedAt = ago(30), participantId = 'p'): Lineup =>
  ({ kind: 'lineup', participantId, playerName: 'Jalen Brunson', previousStatus, currentStatus, reportedAt });
const decide = (...reports: AvailabilityReport[]) => decideAvailabilityChange(reports, POSTED, NOW);
const direction = (...reports: AvailabilityReport[]) => decide(...reports)?.direction ?? null;

test('a report is worse, eased or cleared, and unknown says nothing', () => {
  for (const [report, expected] of [
    [injury('questionable', 'doubtful'), 'risk'], [injury(null, 'questionable'), 'risk'], [injury('out', 'doubtful'), 'eased'],
    [injury('questionable', 'probable'), 'eased'], [injury('out', 'available'), 'cleared'], [injury('doubtful', 'confirmed'), 'cleared'],
    [injury(null, 'available'), null], [injury('available', 'confirmed'), null], [injury('out', 'out'), null],
    [injury('out', 'unknown'), null], [injury('unknown', 'out'), null],
    [lineup('starting', 'bench'), 'risk'], [lineup('inactive', 'bench'), 'eased'], [lineup('bench', 'starting'), 'cleared'], [lineup(null, 'starting'), null],
  ] as const) assert.equal(direction(report), expected, `${report.previousStatus} to ${report.currentStatus}`);
});

test('the newest report decides, by time and not by text or order', () => {
  const out = injury('probable', 'out', ago(60));
  assert.equal(direction(out), 'risk');
  for (const newer of [injury('out', 'available', ago(10)), injury('out', 'unknown', ago(10))]) {
    assert.notEqual(direction(out, newer), 'risk');
    assert.notEqual(direction(newer, out), 'risk');
  }
  assert.equal(direction(out, injury('out', 'out', ago(10))), 'risk', 'a newer report that agrees keeps the change');
  // 17:50 in New York is 22:50 UTC: later than 22:30Z, though its text sorts first.
  assert.equal(direction(injury('probable', 'out', '2026-12-17T22:30:00.000Z'), injury('out', 'available', '2026-12-17T17:50:00-05:00')), 'cleared');
});

test('reports at the same moment must agree, and then the worse news is told', () => {
  assert.equal(decide(injury('probable', 'out'), injury('out', 'available')), null);
  const [risk, eased] = [injury('probable', 'questionable'), injury('out', 'questionable')];
  assert.equal(direction(risk, eased), 'risk');
  assert.equal(direction(eased, risk), 'risk');
});

test('undated, unreadable, stale, future and earlier reports are never news and never the newest', () => {
  const out = injury('probable', 'out', ago(30));
  for (const at of ['', 'yesterday', '2026-12-17', '2026-12-17T22:50:00', ago(241), ago(-2)]) {
    assert.equal(decide(injury('probable', 'out', at)), null, at);
    assert.equal(direction(out, injury('out', 'available', at)), 'risk', at);
  }
  assert.equal(direction(injury('probable', 'out', new Date(NOW.getTime() + 60_000).toISOString())), 'risk', 'a minute of clock difference is allowed');
  assert.equal(decide(injury('probable', 'out', ago(181))), null, 'before the pick was posted');
  for (const posted of [null, '', 'soon']) assert.equal(decideAvailabilityChange([out], posted, NOW), null);
});

test('out, cleared and out again are three updates', () => {
  const first = injury('probable', 'out', ago(120));
  const cleared = injury('out', 'available', ago(60));
  const again = injury('available', 'out', ago(5));
  const keys = [decide(first), decide(first, cleared), decide(first, cleared, again)].map((change) => change!.key);
  assert.equal(new Set(keys).size, 3);
  assert.equal(decide(first, cleared, again)!.key, keys[2], 'and each is one update however often it is checked');
});

test('members read the status, what it was and when it was reported', () => {
  assert.deepEqual(availabilityChangeText(decide(injury('out', 'doubtful'))!), {
    title: 'Player status · Jalen Brunson',
    text: `Now doubtful. Before: out. Reported <t:${Date.parse(ago(30)) / 1000}:t>.\nBetter than before, but still not certain.`,
  });
});

async function propGame(startsAt?: string | null) {
  const g = await game(startsAt);
  const prop = { market: 'player_points_ou', selection: 'Jalen Brunson Under 28.5', line: 28.5, participant_id: g.brunson.id };
  const asked: StoredPriceQuery[] = [];
  let player = prices(100);
  let collectedAt: string | null = ago(0);
  const storedPrices = { lastPlayerCollection: async () => collectedAt, list: async (query: StoredPriceQuery): Promise<StoredPriceRow[]> => {
    asked.push(query);
    return (query.providerParticipantId === null ? prices(0) : player).map((row) => ({
      provider_market_key: row.marketKey, bookmaker_key: row.bookmakerKey, line: String(row.line),
      over_odds: row.overOdds, under_odds: row.underOdds, snapshot_at: row.observedAt }));
  } };
  return {
    ...g, prop, asked, playerPrices: (rows: StoredPrice[]) => { player = rows; }, collected: (at: string | null) => { collectedAt = at; },
    propPick: (delivered = true, metadata: object = {}) => g.pick(null, prop, delivered, { player: 'Jalen Brunson', ...metadata }),
    check: (options: Partial<Parameters<typeof runPickAvailabilityUpdates>[1]> = {}) =>
      runPickAvailabilityUpdates(g.repositories, { storedPrices, now: NOW, ...options }),
  };
}

test('a published player pick whose prices went quiet gets one update that names no cause', async () => {
  const g = await propGame();
  const id = g.propPick();
  assert.deepEqual(await g.check(), { open: 1, checked: 1, saved: 1, failed: 0 });
  const saved = g.saved.get(`${id}:availability:quiet-prices`)!;
  assert.equal(saved.title, 'Check player status · Jalen Brunson');
  assert.match(saved.text, /None of the 4 books .* in the last 100 minutes/);
  assert.match(saved.text, /not an injury report/);
  assert.equal(saved.expiresAt, '2026-12-17T23:15:00.000Z');
  assert.deepEqual(g.asked.map((query) => [query.providerEventId, query.providerParticipantId, query.from, query.to]), [
    ['nyk-was', 'JALEN BRUNSON', ago(360), NOW.toISOString()], ['nyk-was', null, ago(360), NOW.toISOString()]]);
  assert.equal((await g.check()).saved, 0, 'once for each pick');
});

test('a player every book withdrew gets an update only while player prices are still being collected', async () => {
  const g = await propGame();
  g.propPick();
  g.playerPrices(prices(100, { until: 30 }));
  for (const at of [null, ago(30)]) {
    g.collected(at);
    assert.equal((await g.check()).saved, 0);
  }
  g.collected(ago(5));
  assert.equal((await g.check()).saved, 1);
});

test('quiet for a team pick, an undelivered or Track Only pick, a started, distant or undated game', async () => {
  const g = await propGame();
  g.propPick(false);
  g.propPick(true, { distributionMode: 'track-only' });
  g.pick(g.knicks, { market: 'spread', selection: 'Knicks -7.5', line: -7.5 });
  assert.deepEqual(await g.check(), { open: 1, checked: 0, saved: 0, failed: 0 });
  for (const startsAt of [NOW.toISOString(), null]) {
    const other = await propGame(startsAt);
    other.propPick();
    assert.equal((await other.check()).checked, 0);
  }
  const distant = await propGame('2026-12-18T02:01:00.000Z');
  distant.propPick();
  assert.deepEqual(await distant.check(), { open: 1, checked: 1, saved: 0, failed: 0 });
  assert.equal(distant.asked.length, 0);
});

test('a dated report is told once per change, and prices are not used when there is one', async () => {
  const g = await propGame();
  const id = g.propPick();
  let reports: AvailabilityReport[] = [injury('probable', 'out', ago(120), g.brunson.id), injury('probable', 'out', ago(5), 'someone-else')];
  const check = () => g.check({ reports: async () => reports });
  assert.equal((await check()).saved, 1);
  assert.equal((await check()).saved, 0);
  reports = [...reports, injury('out', 'available', ago(60), g.brunson.id), lineup('starting', 'bench', ago(20), g.brunson.id)];
  assert.equal((await check()).saved, 2, 'a lineup report does not withdraw an injury change');
  reports = [...reports, injury('available', 'out', ago(1), g.brunson.id)];
  assert.equal((await check()).saved, 1);
  assert.deepEqual([...g.saved.keys()].map((key) => key.split(':').slice(1, 6).filter((part) => part !== g.brunson.id).join(' ')), [
    'availability injury risk out', 'availability injury cleared available', 'availability lineup risk bench', 'availability injury risk out']);
  assert.ok([...g.saved.keys()].every((key) => key.startsWith(`${id}:`)));
  assert.equal(g.asked.length, 0);
});

test('one pick that cannot be read does not stop the others', async () => {
  const g = await propGame();
  const bad = g.propPick();
  const good = g.propPick();
  const { listByPickId } = g.repositories.outbox;
  g.repositories.outbox.listByPickId = async (id) => { if (id === bad) throw new Error('no answer'); return listByPickId(id); };
  assert.deepEqual(await g.check(), { open: 1, checked: 1, saved: 1, failed: 1 });
  assert.deepEqual([...g.saved.keys()], [`${good}:availability:quiet-prices`]);
});

test('stored prices are read past the server\'s 1000-row limit, for one player, game and time window', async () => {
  const calls: unknown[][] = [];
  const query: Record<string, (...args: unknown[]) => unknown> = {};
  for (const name of ['select', 'eq', 'gte', 'lte', 'in', 'is', 'not', 'order']) query[name] = (...args) => { calls.push([name, ...args]); return query; };
  query['range'] = async (from, to) => { calls.push(['range', from, to]); return { data: Array.from({ length: from === 0 ? 1000 : 3 }, () => ({})), error: null }; };
  const reader = new DatabaseStoredPriceReader({ from: (table: string) => { calls.push(['from', table]); return query; } } as unknown as ConstructorParameters<typeof DatabaseStoredPriceReader>[0]);
  const scope = { providerKey: 'sgo', providerEventId: 'nyk-was', marketKeys: ['points-all-game-ou'], from: ago(360), to: ago(0) };
  assert.equal((await reader.list({ ...scope, providerParticipantId: 'P1' })).length, 1003);
  const has = (...call: unknown[]) => calls.some((entry) => JSON.stringify(entry) === JSON.stringify(call));
  for (const call of [['from', 'provider_offer_history'], ['eq', 'provider_event_id', 'nyk-was'], ['eq', 'provider_participant_id', 'P1'],
    ['gte', 'snapshot_at', ago(360)], ['lte', 'snapshot_at', ago(0)], ['not', 'idempotency_key', 'like', '%:open'], ['not', 'idempotency_key', 'like', '%:close'], ['range', 1000, 1999]]) assert.ok(has(...call), String(call));
  await reader.list({ ...scope, providerParticipantId: null });
  assert.ok(has('is', 'provider_participant_id', null));
  calls.length = 0;
  query['limit'] = async (count) => { calls.push(['limit', count]); return { data: [{ snapshot_at: ago(5) }], error: null }; };
  assert.equal(await reader.lastPlayerCollection(scope), ago(5));
  for (const call of [['eq', 'provider_event_id', 'nyk-was'], ['gte', 'snapshot_at', ago(360)], ['lte', 'snapshot_at', ago(0)],
    ['not', 'provider_participant_id', 'is', null], ['order', 'snapshot_at', { ascending: false }], ['limit', 1]]) assert.ok(has(...call), String(call));
  query['limit'] = async () => ({ data: null, error: { message: 'no answer' } });
  await assert.rejects(reader.lastPlayerCollection(scope), /no answer/);
  // Every stored live price of a game line is flagged as an opening one.
  assert.ok(!calls.some((entry) => entry.includes('is_opening')));
});
