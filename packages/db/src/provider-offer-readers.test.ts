/**
 * WORK-2026110705 — provider-offer reader correction.
 *
 * Fixtures are RECORDED provider data, read-only SELECTs against production
 * Supabase on 2026-11-08 (ref zfzdnfwdarxucxtaojxm), no secrets, no inference:
 *   - CURRENT_ROWS: 6 rows of provider_offer_current for SGO event
 *     peWDBWtFGYDbolu9pa4a (MLB, batting_basesOnBalls-all-game-ou), observed
 *     2026-06-30 12:25-12:41Z. The projection has not been written since
 *     2026-06-30 (SGO parked), which is itself the real stale-data case.
 *   - HISTORY_ROWS: 4 rows of provider_offer_history_compact for SGO event
 *     4Cl9fxEv9OrurKFGv3Wz (NBA), observed 2026-04-26 18:56:42Z.
 *
 * QUARANTINE_MARKER is NOT provider evidence. It is a clearly-marked negative
 * control standing in for a frozen row in the legacy quarantine view for the
 * same event; the tests prove it can never be returned.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { urlListBytes } from './closing-price.js';
import {
  DatabaseExecutionQualityRepository,
  DatabaseProviderOfferRepository,
  DatabaseReferenceDataRepository,
  expandTeamSideOffers,
  fetchCurrentEventOffers,
} from './runtime-repositories.js';
import type { UnitTalkSupabaseClient } from './client.js';

const EVENT = 'peWDBWtFGYDbolu9pa4a';

const CURRENT_ROWS = [
  row('sgo:peWDBWtFGYDbolu9pa4a:batting_basesOnBalls-all-game-ou:COLE_YOUNG_1_MLB:', null, 'COLE_YOUNG_1_MLB', 158, -245, '2026-06-30T12:41:02.424Z'),
  row('sgo:peWDBWtFGYDbolu9pa4a:batting_basesOnBalls-all-game-ou:COLE_YOUNG_1_MLB:bet365', 'bet365', 'COLE_YOUNG_1_MLB', 185, -250, '2026-06-30T12:25:12.551Z'),
  row('sgo:peWDBWtFGYDbolu9pa4a:batting_basesOnBalls-all-game-ou:COLE_YOUNG_1_MLB:draftkings', 'draftkings', 'COLE_YOUNG_1_MLB', 160, null, '2026-06-30T12:25:12.551Z'),
  row('sgo:peWDBWtFGYDbolu9pa4a:batting_basesOnBalls-all-game-ou:COLE_YOUNG_1_MLB:fanatics', 'fanatics', 'COLE_YOUNG_1_MLB', 175, -255, '2026-06-30T12:25:12.551Z'),
  row('sgo:peWDBWtFGYDbolu9pa4a:batting_basesOnBalls-all-game-ou:COLT_EMERSON_1_MLB:', null, 'COLT_EMERSON_1_MLB', 163, -240, '2026-06-30T12:41:02.424Z'),
  row('sgo:peWDBWtFGYDbolu9pa4a:batting_basesOnBalls-all-game-ou:COLT_EMERSON_1_MLB:bet365', 'bet365', 'COLT_EMERSON_1_MLB', 180, -244, '2026-06-30T12:25:12.551Z'),
];

function row(
  identity: string,
  bookmaker: string | null,
  participant: string,
  over: number,
  under: number | null,
  snapshotAt: string,
) {
  return {
    identity_key: identity,
    provider_event_id: EVENT,
    provider_key: 'sgo',
    sport_key: 'MLB',
    bookmaker_key: bookmaker,
    provider_market_key: 'batting_basesOnBalls-all-game-ou',
    provider_participant_id: participant,
    line: 0.5,
    over_odds: over,
    under_odds: under,
    is_opening: true,
    is_closing: false,
    snapshot_at: snapshotAt,
  };
}

/** NEGATIVE CONTROL (not provider evidence): a frozen quarantine-era row. */
const QUARANTINE_MARKER = {
  ...row('QUARANTINE-NEGATIVE-CONTROL', 'quarantine-book', 'QUARANTINE_PLAYER', 999, -999, '2026-04-29T13:04:29.674Z'),
  line: 99.5,
};

const HISTORY_ROWS = [
  { provider_key: 'sgo', sport_key: 'NBA', provider_market_key: 'points-all-2h-ou', line: 103.5, is_opening: true, is_closing: false },
  { provider_key: 'sgo', sport_key: 'NBA', provider_market_key: 'points-all-2h-sp', line: null, is_opening: true, is_closing: true },
  { provider_key: 'sgo', sport_key: 'NBA', provider_market_key: 'points-all-3q-sp', line: null, is_opening: true, is_closing: true },
];

type Filter = { op: string; column: string; value?: unknown };

/** Records every table touched and serves table-specific data; awaitable like PostgREST. */
function fakeClient(tables: Record<string, unknown[]>, errorTable?: string, maxRows = 1000) {
  const touched: string[] = [];
  const requests: Filter[][] = [];
  const client = {
    from(table: string) {
      touched.push(table);
      const filters: Filter[] = [];
      requests.push(filters);
      let orderColumn: string | null = null;
      let limit = maxRows;
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (column: string, value: unknown) => (filters.push({ op: 'eq', column, value }), builder),
        is: (column: string, value: unknown) => (filters.push({ op: 'is', column, value }), builder),
        not: (column: string, op: string, value: unknown) => (filters.push({ op: `not.${op}`, column, value }), builder),
        gte: (column: string, value: unknown) => (filters.push({ op: 'gte', column, value }), builder),
        in: (column: string, value: unknown) => (filters.push({ op: 'in', column, value }), builder),
        gt: (column: string, value: unknown) => (filters.push({ op: 'gt', column, value }), builder),
        lt: (column: string, value: unknown) => (filters.push({ op: 'lt', column, value }), builder),
        order: (column: string) => ((orderColumn = column), builder),
        limit: (n: number) => ((limit = Math.min(n, maxRows)), builder),
        then: (resolve: (value: unknown) => unknown) => {
          if (table === errorTable) {
            return resolve({ data: null, error: { message: `boom reading ${table}` } });
          }
          const data = (tables[table] ?? []).filter((candidate) =>
            filters.every((filter) => {
              const record = candidate as Record<string, unknown>;
              if (filter.op === 'eq') return record[filter.column] === filter.value;
              if (filter.op === 'is') return record[filter.column] === filter.value;
              if (filter.op === 'in') return (filter.value as unknown[]).includes(record[filter.column]);
              if (filter.op === 'not.is') return record[filter.column] !== filter.value;
              if (filter.op === 'gt') return String(record[filter.column]) > String(filter.value);
              if (filter.op === 'gte') return String(record[filter.column]) >= String(filter.value);
              if (filter.op === 'lt') return String(record[filter.column]) < String(filter.value);
              return true;
            }),
          );
          if (orderColumn === 'identity_key') {
            const key = (candidate: unknown) => String((candidate as Record<string, unknown>).identity_key);
            data.sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0));
          }
          return resolve({ data: data.slice(0, limit), error: null });
        },
      };
      return builder;
    },
  };
  return { client: client as unknown as UnitTalkSupabaseClient, touched, requests };
}

const FRESH_SINCE = '2026-06-30T00:00:00.000Z';

test('WORK-2026110705 proof 1: current-offer read returns the canonical current projection and never a quarantine row', async () => {
  const { client, touched } = fakeClient({
    provider_offer_current: CURRENT_ROWS,
    provider_offers: [QUARANTINE_MARKER],
    provider_offers_legacy_quarantine: [QUARANTINE_MARKER],
  });

  const result = await fetchCurrentEventOffers(client, EVENT, FRESH_SINCE);

  assert.equal(result.state.status, 'fresh');
  assert.equal(result.rows.length, CURRENT_ROWS.length);
  assert.equal(result.state.newestObservedAt, '2026-06-30T12:41:02.424Z');
  assert.ok(result.rows.every((r) => r.identity_key !== 'QUARANTINE-NEGATIVE-CONTROL'));
  assert.ok(touched.length > 0 && touched.every((t) => t === 'provider_offer_current'), `touched: ${touched.join(',')}`);
});

test('WORK-2026110705 proof 2: historical opening/closing reads keep history semantics (provider_offer_history_compact), not the quarantine view', async () => {
  const { client, touched } = fakeClient({
    provider_offer_history_compact: HISTORY_ROWS,
    provider_offers: [QUARANTINE_MARKER],
  });

  const reports = await new DatabaseExecutionQualityRepository(client).summarizeByProvider('NBA');

  assert.deepEqual(touched, ['provider_offer_history_compact']);
  const twoHalfSpread = reports.find((r) => r.marketFamily === 'points-all-2h-sp');
  assert.ok(twoHalfSpread, 'closing/opening history row is reported');
  assert.equal(twoHalfSpread.sampleSize, 1);
  assert.equal(reports.reduce((sum, r) => sum + r.sampleSize, 0), HISTORY_ROWS.length);

  const byFamily = await new DatabaseExecutionQualityRepository(client).summarizeByMarketFamily('sgo');
  assert.equal(byFamily.reduce((sum, r) => sum + r.sampleSize, 0), HISTORY_ROWS.length);
  assert.ok(!touched.includes('provider_offers'));
});

/**
 * PostgREST fake that, like the real server, silently clamps every response to
 * `maxRows` (supabase/config.toml max_rows = 1000) whatever the caller asked for.
 */
/** The repository constructor opens a privileged connection; inject the fake client instead. */
function offerRepoOver(client: UnitTalkSupabaseClient) {
  const repo = Object.create(DatabaseProviderOfferRepository.prototype) as DatabaseProviderOfferRepository;
  (repo as unknown as { client: UnitTalkSupabaseClient }).client = client;
  return repo;
}

function clampingHistoryClient(total: number, maxRows = 1000) {
  const touched: string[] = [];
  const rows = Array.from({ length: total }, (_, i) => ({
    id: `row-${String(i).padStart(6, '0')}`,
    snapshot_at: new Date(Date.UTC(2026, 10, 8) - i * 1000).toISOString(),
  }));
  const client = {
    from(table: string) {
      touched.push(table);
      let from = 0;
      let to = Number.MAX_SAFE_INTEGER;
      const builder: Record<string, unknown> = {
        select: () => builder,
        gte: () => builder,
        order: () => builder,
        limit: (n: number) => ((to = n - 1), builder),
        range: (f: number, t: number) => ((from = f), (to = t), builder),
        then: (resolve: (value: unknown) => unknown) =>
          resolve({
            data: rows.slice(from, Math.min(to + 1, from + maxRows)),
            error: null,
          }),
      };
      return builder;
    },
  };
  return { client: client as unknown as UnitTalkSupabaseClient, touched };
}

test('WORK-2026110705 proof 2b: listRecentOffers reads provider_offer_history and returns up to the caller cap despite the 1000-row server clamp', async () => {
  const { client, touched } = clampingHistoryClient(2600);
  const repo = offerRepoOver(client);

  // A single clamped request would silently return 1000 rows for a 2500 ask.
  const rows = await repo.listRecentOffers('2026-11-01T00:00:00.000Z', 2500);
  assert.equal(rows.length, 2500);
  assert.equal(new Set(rows.map((r) => (r as { id: string }).id)).size, 2500, 'no repeated rows across pages');
  assert.ok(touched.length > 1 && touched.every((t) => t === 'provider_offer_history'), `touched: ${touched.join(',')}`);

  // Fewer rows than the cap: returned in full, not reported as capped.
  const small = await offerRepoOver(clampingHistoryClient(1200).client).listRecentOffers(
    '2026-11-01T00:00:00.000Z',
    10_000,
  );
  assert.equal(small.length, 1200);
});

/** `count` prices of one kind for one event, a tenth of a second apart, as one collection, stored in scrambled key order. */
function bulkRows(count: number, kind: 'player-prop' | 'game-level' = 'player-prop') {
  return Array.from({ length: count }, (_, i) => ({
    ...CURRENT_ROWS[0]!,
    identity_key: `sgo:${EVENT}:bulk-${String((i * 7919) % count).padStart(6, '0')}`,
    provider_participant_id: kind === 'player-prop' ? `P_${i}` : null,
    snapshot_at: new Date(Date.parse('2026-06-30T12:25:00.000Z') + i * 100).toISOString(),
  }));
}

test('WORK-2026122507: an event with more than one page of either kind is returned whole, newest first', async () => {
  // The last case is a server that returns fewer rows at a time than we ask for.
  for (const kind of ['player-prop', 'game-level'] as const) {
    for (const [count, maxRows] of [[1000, 1000], [1042, 1000], [2500, 1000], [1042, 250]] as const) {
      const read = await fetchCurrentEventOffers(
        fakeClient({ provider_offer_current: bulkRows(count, kind) }, undefined, maxRows).client,
        EVENT,
        FRESH_SINCE,
      );
      assert.equal(read.rows.length, count);
      assert.equal(new Set(read.rows.map((r) => r.identity_key)).size, count, 'no repeated rows across pages');
      assert.equal(read.state.truncated, false);
      const times = read.rows.map((r) => Date.parse(r.snapshot_at));
      assert.deepEqual(times, [...times].sort((left, right) => right - left), `${kind}: newest first`);
      assert.equal(read.rows[0]!.snapshot_at, read.state.newestObservedAt);
    }
  }
});

test('WORK-2026122851: every page of an event is read through a range of the primary key', async () => {
  // Without both ends of the range the database reads the whole price table for each page.
  const { client, requests } = fakeClient({ provider_offer_current: [...CURRENT_ROWS, ...bulkRows(1042)] });
  const read = await fetchCurrentEventOffers(client, EVENT, FRESH_SINCE);

  assert.equal(read.rows.length, CURRENT_ROWS.length + 1042);
  assert.ok(requests.length > 3);
  for (const filters of requests) {
    const onKey = filters.filter((filter) => filter.column === 'identity_key');
    assert.deepEqual(onKey.map((filter) => filter.op).sort(), [onKey.some((f) => f.op === 'gt') ? 'gt' : 'gte', 'lt']);
    assert.ok(onKey.every((filter) => String(filter.value).startsWith(`sgo:${EVENT}:`)));
  }
});

test('WORK-2026110705 proof 5: a current-offer read that passes its page ceiling is flagged truncated, not presented as complete', async () => {
  for (const kind of ['player-prop', 'game-level'] as const) {
    // Exactly ten full pages, or a part-filled tenth page, is still the whole event.
    for (const [count, truncated] of [[9_001, false], [10_000, false], [10_001, true]] as const) {
      const read = await fetchCurrentEventOffers(
        fakeClient({ provider_offer_current: bulkRows(count, kind) }).client,
        EVENT,
        FRESH_SINCE,
      );
      assert.equal(read.state.truncated, truncated, `${kind}: ${count}`);
      assert.equal(read.rows.length, Math.min(count, 10_000));
    }
  }

  const whole = await fetchCurrentEventOffers(
    fakeClient({ provider_offer_current: CURRENT_ROWS }).client,
    EVENT,
    FRESH_SINCE,
  );
  assert.equal(whole.state.truncated, false);
});

test('WORK-2026110705 proof 3: stale canonical data returns an explicit stale state, no offers, and no quarantine fallback', async () => {
  const { client, touched } = fakeClient({
    provider_offer_current: CURRENT_ROWS,
    provider_offers: [QUARANTINE_MARKER],
  });

  // "Now" for the check is 2026-11-08; the newest canonical observation is 2026-06-30.
  const stale = await fetchCurrentEventOffers(client, EVENT, '2026-11-08T14:00:00.000Z');
  assert.equal(stale.state.status, 'stale');
  assert.deepEqual(stale.rows, []);
  assert.equal(stale.state.newestObservedAt, '2026-06-30T12:41:02.424Z');
  assert.equal(stale.state.freshSince, '2026-11-08T14:00:00.000Z');
  assert.ok(touched.every((t) => t === 'provider_offer_current'), 'no quarantine fallback');

  const empty = await fetchCurrentEventOffers(
    fakeClient({ provider_offer_current: [], provider_offers: [QUARANTINE_MARKER] }).client,
    EVENT,
    FRESH_SINCE,
  );
  assert.equal(empty.state.status, 'empty');
  assert.deepEqual(empty.rows, []);
});

test('a price that later collections no longer carry is not current', async () => {
  const at = (minutes: number) => new Date(Date.parse('2026-06-30T12:00:00.000Z') + minutes * 60_000).toISOString();
  const price = (name: string, minutes: number, participant: string | null = 'PLAYER') => ({
    ...row(`sgo:${EVENT}:${name}`, name, '', -110, -110, at(minutes)),
    provider_participant_id: participant,
  });
  const names = async (rows: unknown[], since = FRESH_SINCE) => {
    const read = await fetchCurrentEventOffers(fakeClient({ provider_offer_current: rows }).client, EVENT, since);
    return { shown: read.rows.map((r) => r.bookmaker_key).sort(), status: read.state.status };
  };

  // The book withdrew its price half an hour ago; the others were saved again since.
  assert.deepEqual(await names([price('kept', 60), price('also-kept', 60), price('withdrawn', 30)]), {
    shown: ['also-kept', 'kept'], status: 'fresh',
  });
  // One poll skipped it and the next is still being saved.
  assert.deepEqual((await names([price('new', 60), price('last-poll', 48), price('skipped-once', 36)])).shown,
    ['last-poll', 'new', 'skipped-once']);
  assert.deepEqual((await names([price('new', 60), price('edge', 35)])).shown, ['edge', 'new']);
  // At peak hours only Pinnacle's game lines may be collected, which says nothing about other books.
  assert.deepEqual(
    (await names([price('pinnacle', 90, null), price('fanduel', 50, null), price('betmgm', 45, null), price('withdrawn', 20, null)])).shown,
    ['betmgm', 'fanduel', 'pinnacle'],
  );
  // Those replies carry a consensus price without a book as well.
  const consensus = { ...price('consensus', 90, null), bookmaker_key: null };
  assert.deepEqual(
    (await names([price('pinnacle', 90, null), consensus, price('fanduel', 50, null), price('withdrawn', 20, null)])).shown,
    ['fanduel', null, 'pinnacle'],
  );
  // The other way round, Pinnacle was asked too, so its older price was withdrawn.
  assert.deepEqual((await names([price('fanduel', 60, null), price('pinnacle', 30, null)])).shown, ['fanduel']);
  // Player prices and game lines are judged apart, so one kind never hides the other.
  assert.deepEqual((await names([price('player', 60), price('total', 0, null), price('spread', -30, null)])).shown,
    ['player', 'total']);
  // Collection stopped: every price ages together. The age limit alone decides.
  assert.deepEqual(await names([price('a', 0), price('b', 0)]), { shown: ['a', 'b'], status: 'fresh' });
  assert.deepEqual(await names([price('a', 0), price('b', -60)], at(30)), { shown: [], status: 'stale' });
});

test('WORK-2026110705 proof 4: a repository read error is surfaced, never a silent empty list', async () => {
  const failing = fakeClient({ provider_offer_current: CURRENT_ROWS }, 'provider_offer_current');
  await assert.rejects(
    fetchCurrentEventOffers(failing.client, EVENT, FRESH_SINCE),
    /Failed to load (game-level|player-prop) offers: boom reading provider_offer_current/,
  );

  const failingHistory = fakeClient({}, 'provider_offer_history_compact');
  await assert.rejects(
    new DatabaseExecutionQualityRepository(failingHistory.client).summarizeByProvider(),
    /Failed to summarize execution quality by provider: boom reading provider_offer_history_compact/,
  );
});

// --- WORK-2026121522: one stored spread or moneyline row becomes one offer per team ---
// Invented game. Knicks at home.

const KNICKS = { participantId: 'p-knicks', canonicalId: 'team-knicks', participantType: 'team' as const, displayName: 'Knicks', role: 'home', teamId: 'team-knicks', teamName: 'Knicks' };
const SPURS = { participantId: 'p-spurs', canonicalId: 'team-spurs', participantType: 'team' as const, displayName: 'Spurs', role: 'away', teamId: 'team-spurs', teamName: 'Spurs' };

function gameRow(market: string, line: number | null, over: number | null, under: number | null, overrides: Record<string, unknown> = {}) {
  return {
    ...row(`sgo:evt:${market}::draftkings`, 'draftkings', '', over as number, under, '2026-06-30T12:41:02.424Z'),
    provider_participant_id: null,
    sport_key: 'NBA',
    provider_market_key: market,
    line,
    ...overrides,
  };
}

type Expandable = Parameters<typeof expandTeamSideOffers>[0];
const sides = (
  rows: unknown[],
  participants: Parameters<typeof expandTeamSideOffers>[1] = [KNICKS, SPURS],
) =>
  expandTeamSideOffers(rows as Expandable, participants).map((offer) => [
    offer.teamSideParticipantId ?? null,
    offer.line,
    offer.over_odds,
    offer.under_odds,
  ]);

test('WORK-2026121522 rule 6: each team gets its own line and price', () => {
  assert.deepEqual(sides([gameRow('points-all-game-sp', -2.5, -112, -108)]), [
    ['team-knicks', -2.5, -112, null],
    ['team-spurs', 2.5, -108, null],
  ]);
  assert.deepEqual(sides([gameRow('points-all-game-ml', null, -140, 120)], [SPURS, KNICKS]), [
    ['team-knicks', null, -140, null],
    ['team-spurs', null, 120, null],
  ]);
  const pickem = sides([gameRow('points-all-game-sp', 0, -110, -110)]);
  assert.ok(Object.is(pickem[1]?.[1], 0), 'a pick-em is 0, never -0');
  assert.deepEqual(sides([gameRow('points-all-game-sp', -2.5, null, -108)]), [['team-spurs', 2.5, -108, null]]);
});

test('WORK-2026121522 rule 6: no offer without a line or a known home and away team', () => {
  assert.deepEqual(sides([gameRow('points-all-game-sp', null, -112, -108)]), []);
  assert.deepEqual(sides([gameRow('points-all-game-sp', -2.5, -112, -108)], [KNICKS]), []);
  assert.deepEqual(sides([gameRow('points-all-game-ml', null, -140, 120)], [KNICKS, { ...SPURS, role: 'home' }]), []);
  // Both roles are present, but two teams claim home.
  assert.deepEqual(sides([gameRow('points-all-game-ml', null, -140, 120)], [KNICKS, { ...KNICKS, participantId: 'p-other', canonicalId: 'team-other' }, SPURS]), []);
  assert.deepEqual(sides([gameRow('points-all-game-ml', null, -140, 120)], [KNICKS, { ...SPURS, role: 'participant' }]), []);
});

test('WORK-2026122591: a fight without teams is priced by its home and away fighters', () => {
  const fighter = (id: string, role: string) => ({ ...KNICKS, participantId: id, canonicalId: id, participantType: 'player' as const, displayName: id, role, teamId: null, teamName: null });
  const [home, away] = [fighter('fighter-h', 'home'), fighter('fighter-a', 'away')];
  const moneyline = [gameRow('points-all-game-ml', null, -140, 120)];
  assert.deepEqual(sides(moneyline, [home, away]), [
    ['fighter-h', null, -140, null],
    ['fighter-a', null, 120, null],
  ]);
  // A late replacement leaves two people on one side, so the price has no clear owner.
  assert.deepEqual(sides(moneyline, [home, away, fighter('fighter-r', 'away')]), []);
  // A player with a side never stands in for a missing team.
  assert.deepEqual(sides(moneyline, [KNICKS, away]), []);
});

test('WORK-2026121522 rule 6: totals, props and other providers pass through untouched', () => {
  const untouched = [
    gameRow('points-all-game-ou', 212.5, -110, -110),
    CURRENT_ROWS[0],
    gameRow('spreads', -2.5, -112, -108, { provider_key: 'odds-api:draftkings' }),
  ];
  assert.deepEqual(expandTeamSideOffers(untouched as Expandable, []), untouched);
});

test('WORK-2026121522 rule 6: the event reader returns named team offers', async () => {
  const { client } = fakeClient({
    provider_offer_current: [
      gameRow('points-all-game-sp', -2.5, -112, -108, { provider_event_id: 'evt' }),
      gameRow('points-all-game-ml', null, -140, 120, { provider_event_id: 'evt' }),
    ],
    provider_market_aliases: [
      { provider: 'sgo', provider_market_key: 'points-all-game-sp', provider_display_name: 'Spread', market_type_id: 'spread', sport_id: null },
      { provider: 'sgo', provider_market_key: 'points-all-game-ml', provider_display_name: 'Moneyline', market_type_id: 'moneyline', sport_id: null },
    ],
    market_types: [],
    provider_entity_aliases: [],
    provider_book_aliases: [{ provider: 'sgo', provider_book_key: 'draftkings', sportsbook_id: 'draftkings' }],
    sportsbooks: [{ id: 'draftkings', display_name: 'DraftKings' }],
  });
  const reader = Object.assign(Object.create(DatabaseReferenceDataRepository.prototype), { client }) as {
    describeEventOffers(current: unknown, participants: unknown[], sport: string, players: Map<string, string>): Promise<{ offers: Array<Record<string, unknown>> }>;
  };
  const current = await fetchCurrentEventOffers(client, 'evt', FRESH_SINCE);
  const { offers } = await reader.describeEventOffers(current, [KNICKS, SPURS], 'NBA', new Map());
  const seen = offers
    .map((offer) => [offer['marketTypeId'], offer['participantId'], offer['participantName'], offer['line'], offer['overOdds'], offer['sportsbookName']])
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  assert.deepEqual(seen, [
    ['moneyline', 'team-knicks', 'Knicks', null, -140, 'DraftKings'],
    ['moneyline', 'team-spurs', 'Spurs', null, 120, 'DraftKings'],
    ['spread', 'team-knicks', 'Knicks', -2.5, -112, 'DraftKings'],
    ['spread', 'team-spurs', 'Spurs', 2.5, -108, 'DraftKings'],
  ]);
});

test('WORK-2026121522 rule 4: the database writer sends only the live price to the current table, in any order', async () => {
  const offer = (suffix: string, line: number) => ({
    providerKey: 'sgo', providerEventId: 'evt', providerMarketKey: 'points-all-game-ou', providerParticipantId: 'JALEN_BRUNSON_1_NBA',
    sportKey: 'NBA', line, overOdds: -110, underOdds: -110, devigMode: 'PAIRED' as const, isOpening: suffix !== ':close', isClosing: suffix === ':close',
    snapshotAt: '2026-06-30T12:41:02.424Z', idempotencyKey: `sgo:evt:pts:JB:${line}:t:draftkings${suffix}`, bookmakerKey: 'draftkings',
  });
  const live = offer('', 27.5);
  const open = offer(':open', 25.5);
  const close = offer(':close', 24.5);
  for (const batch of [[live, open, close], [open, close, live], [close, live, open], [open, close]]) {
    const written: Record<string, unknown[]> = {};
    const client = {
      from: (table: string) => {
        const builder = {
          select: () => builder,
          eq: () => builder,
          in: () => builder,
          gt: () => builder,
          order: () => builder,
          range: () => builder,
          upsert: async (rows: unknown[]) => {
            written[table] = [...(written[table] ?? []), ...rows];
            return { data: null, error: null };
          },
          then: (resolve: (value: unknown) => unknown) => resolve({ data: [], error: null }),
        };
        return builder;
      },
    };
    const writer = Object.assign(Object.create(DatabaseProviderOfferRepository.prototype), { client }) as DatabaseProviderOfferRepository;
    await writer.upsertBatch(batch);
    assert.equal(written['provider_offer_history']?.length, batch.length);
    assert.deepEqual(
      (written['provider_offer_current'] ?? []).map((entry) => (entry as { line: number }).line),
      batch.includes(live) ? [27.5] : [],
    );
  }
});

/** A client for one whole event read: every table answers from `tables`, filtered by eq, in and is. */
function eventBrowseClient(tables: Record<string, Array<Record<string, unknown>>>) {
  return {
    from(table: string) {
      let rows = tables[table] ?? [];
      let refused: { message: string } | null = null;
      const keep = (test: (row: Record<string, unknown>) => boolean) => ((rows = rows.filter(test)), builder);
      const builder: Record<string, unknown> = {
        select: () => builder,
        order: () => builder,
        limit: () => builder,
        eq: (column: string, value: unknown) => keep((row) => row[column] === value),
        in: (column: string, values: unknown[]) => {
          // A gateway refuses a URL past about 8 KB.
          if (values.reduce<number>((sum, value) => sum + urlListBytes(String(value)), 0) > 8000) {
            refused = { message: `${table}: request URL too long` };
          }
          return keep((row) => values.includes(row[column]));
        },
        is: (column: string, value: unknown) => keep((row) => (row[column] ?? null) === value),
        not: (column: string, _op: string, value: unknown) => keep((row) => (row[column] ?? null) !== value),
        gt: (column: string, value: unknown) => keep((row) => String(row[column]) > String(value)),
        gte: (column: string, value: unknown) => keep((row) => String(row[column]) >= String(value)),
        lt: (column: string, value: unknown) => keep((row) => String(row[column]) < String(value)),
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: (resolve: (value: unknown) => unknown) => resolve(refused ? { data: null, error: refused } : { data: rows, error: null }),
      };
      return builder;
    },
  } as unknown as UnitTalkSupabaseClient;
}

type AliasIds = { kind?: string; participant_id?: string; player_id?: string; team_id?: string };

/** Reads one event through the repository; returns `[participantId, participantName]` per price's feed id. */
async function browsedParticipants(input: {
  participants: Array<[id: string, feedId: string, name: string, type: 'team' | 'player']>;
  prices: Array<string | [feedId: string, provider: string]>;
  aliases: Array<[feedId: string, ids: AliasIds]>;
}) {
  const now = new Date().toISOString();
  const client = eventBrowseClient({
    events: [{ id: 'event-1', event_name: 'A vs. B', event_date: '2026-12-25', status: 'scheduled', sport_id: 'NBA', external_id: 'evt', metadata: {} }],
    event_participants: input.participants.map(([id]) => ({ event_id: 'event-1', participant_id: id, role: 'competitor' })),
    participants: input.participants.map(([id, feedId, name, type]) => ({
      id, external_id: feedId, display_name: name, participant_type: type, sport: 'NBA', metadata: {},
    })),
    provider_offer_current: input.prices.map((price) => {
      const [feedId, provider] = typeof price === 'string' ? [price, 'sgo'] : price;
      return { ...row(`${provider}:evt:points-all-game-ou:${feedId}:draftkings`, 'draftkings', feedId, -110, -110, now), provider_key: provider, provider_event_id: 'evt' };
    }),
    provider_entity_aliases: input.aliases.map(([feedId, { kind, ...ids }]) => ({
      provider: 'sgo', entity_kind: kind ?? 'player', provider_entity_key: feedId, participant_id: null, player_id: null, team_id: null, ...ids,
    })),
  });
  const repository = Object.assign(Object.create(DatabaseReferenceDataRepository.prototype), { client }) as DatabaseReferenceDataRepository;
  const browse = await repository.getEventBrowse('event-1');
  assert.ok(browse);
  return Object.fromEntries(
    browse.offers.map((offer) => [offer.providerParticipantId, [offer.participantId, offer.participantName]]),
  );
}

test('WORK-2026122509: a player price names the event player the form selects, whatever the alias holds', async () => {
  const seen = await browsedParticipants({
    participants: [
      ['p-none', 'NO_ALIAS', 'No Alias', 'player'],
      ['p-shape', 'PARTICIPANT_ONLY', 'Participant Only', 'player'],
      ['p-other', 'OTHER_ID', 'Other Id', 'player'],
      ['p-renamed', 'OLD_FEED_ID', 'Renamed', 'player'],
    ],
    prices: ['NO_ALIAS', 'PARTICIPANT_ONLY', 'OTHER_ID', 'NEW_FEED_ID', 'NOT_ON_EVENT', 'UNKNOWN'],
    aliases: [
      ['PARTICIPANT_ONLY', { participant_id: 'p-shape' }],
      ['OTHER_ID', { participant_id: 'p-other', player_id: 'players-table-id' }],
      ['NEW_FEED_ID', { participant_id: 'p-renamed' }],
      ['NOT_ON_EVENT', { participant_id: 'p-elsewhere' }],
    ],
  });
  assert.deepEqual(seen, {
    NO_ALIAS: ['p-none', 'No Alias'],
    PARTICIPANT_ONLY: ['p-shape', 'Participant Only'],
    OTHER_ID: ['p-other', 'Other Id'],
    NEW_FEED_ID: ['p-renamed', 'Renamed'],
    NOT_ON_EVENT: [null, null],
    UNKNOWN: [null, null],
  });
});

test('WORK-2026122509: team, other and foreign ids resolve as before, whatever player shares them', async () => {
  const both: Array<[string, AliasIds]> = [
    ['BOTH', { participant_id: 'p-both' }],
    ['BOTH', { kind: 'team', participant_id: 'team-a' }],
  ];
  // The alias query sets no row order, so one id with two aliases is checked in both.
  for (const pair of [both, [...both].reverse()]) {
    const seen = await browsedParticipants({
      participants: [
        ['team-a', 'A', 'Team A', 'team'],
        ['team-b', 'B', 'Team B', 'team'],
        ['p-shared', 'SHARED', 'Shared', 'player'],
        ['p-both', 'BOTH', 'Both', 'player'],
      ],
      prices: ['A', 'B', 'SHARED', 'BOTH', 'NO_KIND', 'PLAYER_NAMES_TEAM'],
      aliases: [
        ['A', { kind: 'team', participant_id: 'team-a' }],
        ['B', { kind: 'team', participant_id: 'team-b', team_id: 'team-b' }],
        ['SHARED', { kind: 'team', participant_id: 'team-a' }],
        ['NO_KIND', { kind: 'participant', participant_id: 'team-a' }],
        ['PLAYER_NAMES_TEAM', { participant_id: 'team-a' }],
        ...pair,
      ],
    });
    assert.deepEqual(seen, {
      A: [null, null],
      B: ['team-b', 'Team B'],
      SHARED: [null, null],
      BOTH: [null, null],
      NO_KIND: [null, null],
      PLAYER_NAMES_TEAM: [null, null],
    });
  }

  // An event belongs to one provider, so another provider's price comes from an event of its own.
  const foreign = await browsedParticipants({
    participants: [['p-foreign', 'FOREIGN', 'Foreign', 'player']],
    prices: [['FOREIGN', 'odds-api']],
    aliases: [],
  });
  assert.deepEqual(foreign, { FOREIGN: [null, null] });
});

test('WORK-2026122507: an event with more feed ids than one URL holds still names every player', async () => {
  const ids = Array.from({ length: 1052 }, (_, i) => `CROWD_PLAYER_${String(i).padStart(4, '0')}_NBA`);
  const seen = await browsedParticipants({
    participants: [
      ['p-first', 'FIRST', 'First', 'player'],
      ['p-last', 'LAST', 'Last', 'player'],
    ],
    prices: ids,
    aliases: [
      [ids[0]!, { participant_id: 'p-first' }],
      [ids.at(-1)!, { participant_id: 'p-last' }],
    ],
  });
  assert.equal(Object.keys(seen).length, ids.length);
  assert.deepEqual(seen[ids[0]!], ['p-first', 'First']);
  assert.deepEqual(seen[ids.at(-1)!], ['p-last', 'Last']);
});

test('WORK-2026122842: a finished game shows no current prices in any sport, and an unfinished one still does', async () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const browse = async (sport: string, status: string, startedMinutesAgo: number, priceAges: number[]) => {
    const prices = priceAges.map((age, index) => ({
      // One book per price: the reader keeps one price per market and book.
      ...row(`${sport}-${index}`, `book-${index}`, '', -110, -110, minutesAgo(age)),
      provider_event_id: 'evt', provider_market_key: 'points-all-game-ou', provider_participant_id: null,
    }));
    const client = eventBrowseClient({
      events: [{
        id: 'event-1', event_name: 'A vs. B', event_date: '2026-12-28', status, sport_id: sport, external_id: 'evt',
        metadata: { starts_at: minutesAgo(startedMinutesAgo) },
      }],
      provider_offer_current: prices,
    });
    const repository = Object.assign(Object.create(DatabaseReferenceDataRepository.prototype), { client }) as DatabaseReferenceDataRepository;
    const event = await repository.getEventBrowse('event-1');
    assert.ok(event);
    return { shown: event.offers.length, state: event.offersState?.status, newest: event.offersState?.newestObservedAt, prices };
  };

  for (const sport of ['NBA', 'NFL', 'MLB', 'NHL', 'NCAAF', 'NCAAB', 'WNBA', 'UFC']) {
    // The last price can be seconds old when the game is marked completed.
    const finished = await browse(sport, 'completed', 160, [0, 10, 350]);
    assert.equal(finished.shown, 0, `${sport}: a finished game must show no current price`);
    assert.equal(finished.state, 'stale', sport);
    assert.equal(finished.newest, finished.prices[0]?.snapshot_at, `${sport}: the last price time is still reported`);

    assert.equal((await browse(sport, 'completed', 160, [])).state, 'empty', sport);
    // In play, prices up to 6 hours old may show, but not one its book left behind.
    assert.equal((await browse(sport, 'in_progress', 160, [340, 350])).shown, 2, `${sport}: in play`);
    assert.equal((await browse(sport, 'in_progress', 160, [0, 10, 350])).shown, 2, `${sport}: in play, one withdrawn`);
    // The feed may not have marked a started game yet.
    assert.equal((await browse(sport, 'scheduled', 160, [340, 350])).shown, 2, `${sport}: started, not yet marked`);
    assert.equal((await browse(sport, 'scheduled', -60, [0, 10, 350])).shown, 2, `${sport}: before the start`);
  }
});

test('one market of a game is found through the primary key, and only its two-sided prices count', async () => {
  const scope = {
    sportKey: 'MLB',
    providerEventId: EVENT,
    providerMarketKey: 'batting_basesOnBalls-all-game-ou',
    providerParticipantId: 'COLE_YOUNG_1_MLB',
    line: 0.5,
  };
  const other = { ...CURRENT_ROWS[1]!, provider_key: 'pinnacle', identity_key: CURRENT_ROWS[1]!.identity_key.replace('sgo', 'pinnacle') };
  const { client, requests } = fakeClient({ provider_offer_current: [...CURRENT_ROWS, other] });
  const repository = offerRepoOver(client);

  const all = await repository.listScopedOffers(scope);
  // Cole Young only, newest first, without DraftKings, which quotes one side.
  assert.deepEqual([all[0]?.provider_key, all[0]?.bookmaker_key], ['sgo', null]);
  assert.deepEqual(
    all.map((offer) => `${offer.provider_key}:${offer.bookmaker_key}`).sort(),
    ['pinnacle:bet365', 'sgo:bet365', 'sgo:fanatics', 'sgo:null'],
  );
  // No read is left without an indexed column: the key range, or the provider.
  for (const filters of requests) {
    assert.ok(filters.some(({ op, column }) => column === 'identity_key' ? op === 'gte' : column === 'provider_key' && op !== 'eq'));
  }
  assert.equal((await repository.findLatestScopedOffer({ ...scope, providerKey: 'pinnacle' }))?.provider_key, 'pinnacle');
  assert.equal(await repository.findLatestScopedOffer({ ...scope, line: 1.5 }), null);
});
