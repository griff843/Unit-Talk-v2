import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test, { after } from 'node:test';
import { createInMemoryIngestorRepositoryBundle } from '@unit-talk/db';
// Runs the college tests with this suite, which `pnpm test` already names. (WORK-2026122802)
import './college-leagues.test.js';
import { ingestLeague } from './ingest-league.js';
import {
  buildSgoOddsRequestUrl,
  inferSgoParticipantId,
  normalizeSgoProviderMarketKey,
  parseSgoOddId,
  stripSgoSideSuffix,
} from './sgo-request-contract.js';

/*
 * SGO contract regression suite.
 *
 * Before a new SGO market family is treated as supported, add one fixture here
 * that proves the provider oddID shape, normalized market key, participant
 * expectation, and supported/deferred decision. Then add the downstream
 * materializer/grading fixture that consumes that normalized family.
 */

test('SGO oddID contract normalizes representative supported market families', () => {
  const cases = [
    {
      name: 'game total',
      oddId: 'points-all-game-ou-over',
      normalizedMarketKey: 'points-all-game-ou',
      statEntityKind: 'all',
      participantId: null,
      sideId: 'over',
    },
    {
      name: 'moneyline',
      oddId: 'moneyline-home-game-ml-home',
      normalizedMarketKey: 'moneyline-all-game-ml',
      statEntityKind: 'team',
      participantId: null,
      sideId: 'home',
    },
    {
      name: 'spread',
      oddId: 'points-away-game-spread-away',
      normalizedMarketKey: 'points-all-game-spread',
      statEntityKind: 'team',
      participantId: null,
      sideId: 'away',
    },
    {
      name: 'player prop',
      oddId: 'points-player-LEBRON_JAMES_2544_NBA-game-ou-over',
      normalizedMarketKey: 'points-all-game-ou',
      statEntityKind: 'player',
      participantId: 'LEBRON_JAMES_2544_NBA',
      sideId: 'over',
    },
  ] as const;

  for (const scenario of cases) {
    const parsed = parseSgoOddId(scenario.oddId);

    assert.ok(parsed, scenario.name);
    assert.equal(parsed.supported, true, scenario.name);
    assert.equal(parsed.normalizedMarketKey, scenario.normalizedMarketKey, scenario.name);
    assert.equal(parsed.statEntityKind, scenario.statEntityKind, scenario.name);
    assert.equal(parsed.sideId, scenario.sideId, scenario.name);
    assert.equal(normalizeSgoProviderMarketKey(scenario.oddId), scenario.normalizedMarketKey, scenario.name);
    assert.equal(inferSgoParticipantId(scenario.oddId), scenario.participantId, scenario.name);
  }
});

test('SGO oddID contract keeps unsupported player sub-period props deferred', () => {
  const oddId = 'steals-player-LEBRON_JAMES_2544_NBA-1h-ou-over';
  const parsed = parseSgoOddId(oddId);

  assert.ok(parsed);
  assert.equal(parsed.supported, false);
  assert.equal(parsed.normalizedMarketKey, 'steals-all-1h-ou');
  assert.equal(parsed.statEntityKind, 'player');
  assert.equal(parsed.sideId, 'over');
  assert.equal(normalizeSgoProviderMarketKey(oddId), null);
  assert.equal(inferSgoParticipantId(oddId), 'LEBRON_JAMES_2544_NBA');
});

test('SGO oddID contract strips side suffixes without changing base keys', () => {
  assert.equal(stripSgoSideSuffix('points-all-game-ou-under'), 'points-all-game-ou');
  assert.equal(stripSgoSideSuffix('moneyline-home-game-ml-home'), 'moneyline-home-game-ml');
  assert.equal(stripSgoSideSuffix('points-all-game-ou'), 'points-all-game-ou');
});

// ── WORK-2026122709: NFL collects only the full-game moneyline, spread and total ──

// Saved replies go under the working folder.
const ownFolder = mkdtempSync(`${tmpdir()}/ingestor-test-`);
process.chdir(ownFolder);
after(() => {
  process.chdir(tmpdir());
  rmSync(ownFolder, { recursive: true, force: true });
});

const NFL_POLL_AT = '2026-12-27T16:00:00.000Z';

const GAME_LINE_ODD_IDS = [
  'points-home-game-ml-home',
  'points-away-game-ml-away',
  'points-home-game-sp-home',
  'points-away-game-sp-away',
  'points-all-game-ou-over',
  'points-all-game-ou-under',
];

function odd(oddID: string, line: Record<string, string>, playerID?: string) {
  return {
    [oddID]: {
      oddID,
      ...(playerID ? { playerID } : {}),
      bookOdds: '-110',
      ...(line.spread ? { bookSpread: line.spread } : {}),
      ...(line.overUnder ? { bookOverUnder: line.overUnder } : {}),
      byBookmaker: { fanduel: { odds: '-110', available: true, ...line } },
    },
  };
}

/** A reply that ignores the filter: the three game lines plus a prop, team totals and a half. */
function everyMarketReply(league: string) {
  const player = `SOME_PLAYER_1_${league}`;
  return {
    data: [
      {
        eventID: `evt-${league}`,
        leagueID: league,
        status: { oddsAvailable: true, startsAt: '2026-12-27T18:00:00.000Z' },
        odds: {
          ...odd('points-home-game-ml-home', {}),
          ...odd('points-away-game-ml-away', {}),
          ...odd('points-home-game-sp-home', { spread: '-3.5' }),
          ...odd('points-away-game-sp-away', { spread: '3.5' }),
          ...odd('points-all-game-ou-over', { overUnder: '44.5' }),
          ...odd('points-all-game-ou-under', { overUnder: '44.5' }),
          ...odd('points-home-game-ou-over', { overUnder: '23.5' }),
          ...odd('points-home-game-ou-under', { overUnder: '23.5' }),
          ...odd('points-all-1h-ou-over', { overUnder: '21.5' }),
          ...odd('points-all-1h-ou-under', { overUnder: '21.5' }),
          ...odd(`points-${player}-game-ou-over`, { overUnder: '6.5' }, player),
          ...odd(`points-${player}-game-ou-under`, { overUnder: '6.5' }, player),
        },
      },
    ],
  };
}

async function collect(league: string) {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const urls: URL[] = [];
  const raw: unknown[] = [];
  const insertRaw = repositories.rawPayloads.insert.bind(repositories.rawPayloads);
  repositories.rawPayloads.insert = async (input) => {
    raw.push(input.payload);
    return insertRaw(input);
  };
  await ingestLeague(league, 'test-key', repositories, {
    snapshotAt: NFL_POLL_AT,
    skipResults: true,
    fetchImpl: async (input) => {
      urls.push(new URL(String(input)));
      return new Response(JSON.stringify(everyMarketReply(league)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const rows = await repositories.providerOffers.listByProvider('sgo');
  const snapshot = await repositories.oddsSnapshots.findLatestByProviderLeague('sgo', league);
  const saved = [raw[0], snapshot?.price_blob];
  return { rows, saved, odds: urls.filter((url) => url.searchParams.has('oddsAvailable')) };
}

test('a live NFL request asks for both sides of the three game lines and nothing else', () => {
  const base = { apiKey: 'k', league: 'NFL', snapshotAt: NFL_POLL_AT };
  const url = buildSgoOddsRequestUrl(base);
  assert.deepEqual(url.searchParams.get('oddID')?.split(','), GAME_LINE_ODD_IDS);
  assert.equal(url.searchParams.get('bookmakerID'), null);

  const pinnacle = buildSgoOddsRequestUrl({ ...base, pinnacleOnly: true });
  assert.deepEqual(pinnacle.searchParams.get('oddID')?.split(','), GAME_LINE_ODD_IDS);
  assert.equal(pinnacle.searchParams.get('bookmakerID'), 'pinnacle');
});

test('historical NFL and every other league keep the full request', () => {
  const historical = buildSgoOddsRequestUrl({ apiKey: 'k', league: 'NFL', snapshotAt: NFL_POLL_AT, historical: true });
  assert.equal(historical.searchParams.get('oddID'), null);
  for (const league of ['NBA', 'MLB', 'NHL']) {
    const url = buildSgoOddsRequestUrl({ apiKey: 'k', league, snapshotAt: NFL_POLL_AT });
    assert.equal(url.searchParams.get('oddID'), null, league);
  }
});

test('NFL stores only the three game lines even if the reply carries more', async () => {
  const { rows, saved, odds } = await collect('NFL');
  assert.equal(odds.length, 1);
  assert.deepEqual([...new Set(rows.map((row) => row.provider_market_key))].sort(), [
    'points-all-game-ml',
    'points-all-game-ou',
    'points-all-game-sp',
  ]);
  assert.ok(rows.every((row) => row.provider_participant_id === null));
  const totals = rows.filter((row) => row.provider_market_key === 'points-all-game-ou');
  assert.ok(totals.every((row) => row.line === 44.5), 'a team total must not pass as the game total');
  // Both database copies of the raw reply are the summary, however small the reply is.
  assert.deepEqual(saved.map((copy) => (copy as { reason?: string }).reason), [
    'payload_too_large',
    'payload_too_large',
  ]);
});

for (const league of ['NCAAF', 'NCAAB']) {
  test(`WORK-2026122802: ${league} asks for and stores only the three game lines`, async () => {
    const { rows, saved, odds } = await collect(league);
    assert.equal(odds.length, 1);
    assert.deepEqual(odds[0]?.searchParams.get('oddID')?.split(','), GAME_LINE_ODD_IDS);
    assert.deepEqual([...new Set(rows.map((row) => row.provider_market_key))].sort(), [
      'points-all-game-ml',
      'points-all-game-ou',
      'points-all-game-sp',
    ]);
    assert.ok(rows.every((row) => row.provider_participant_id === null && row.sport_key === league));
    assert.deepEqual(saved.map((copy) => (copy as { reason?: string }).reason), ['payload_too_large', 'payload_too_large']);
  });
}

test('NBA still stores the player prop, the half and a small reply whole', async () => {
  const { rows, saved } = await collect('NBA');
  assert.ok(rows.some((row) => row.provider_participant_id === 'SOME_PLAYER_1_NBA'));
  assert.ok(rows.some((row) => row.provider_market_key === 'points-all-1h-ou'));
  assert.deepEqual(saved, [[everyMarketReply('NBA')], [everyMarketReply('NBA')]]);
});
