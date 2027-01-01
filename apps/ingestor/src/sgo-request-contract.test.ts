import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test, { after } from 'node:test';
import { createInMemoryIngestorRepositoryBundle } from '@unit-talk/db';
import { ingestLeague, type IngestLeagueOptions } from './ingest-league.js';
import { parseConfiguredLeagues, runIngestorCycles } from './ingestor-runner.js';
import {
  buildSgoOddsRequestUrl,
  inferSgoParticipantId,
  normalizeSgoProviderMarketKey,
  parseSgoOddId,
  stripSgoSideSuffix,
} from './sgo-request-contract.js';
import { SGO_TEAM_IDS } from './sgo-team-ids.js';
// Runs the entity resolver's tests in CI. Move that file to `test:apps-rest` once package.json is free.
import './entity-resolver.test.js';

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

async function collect(
  league: string,
  reply: unknown = everyMarketReply(league),
  repositories = createInMemoryIngestorRepositoryBundle(),
) {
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
      return new Response(JSON.stringify(reply), {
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
  for (const league of ['NBA', 'MLB']) {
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

// WORK-2026122802, college leagues. Team ids are SGO's own (see sgo-team-ids.ts). The payloads are made up in the
// documented shape: no live college game has been read yet.
const COLLEGE_GAMES = [
  {
    league: 'NCAAF',
    home: ['ALABAMA_NCAAF', 'unit-talk:ncaaf:ncaa:8', 'University of Alabama'],
    away: ['AUBURN_NCAAF', 'unit-talk:ncaaf:ncaa:37', 'Auburn University'],
  },
  {
    league: 'NCAAB',
    home: ['ALABAMA_NCAAB', 'unit-talk:ncaab:ncaa:8', 'University of Alabama'],
    away: ['AUBURN_NCAAB', 'unit-talk:ncaab:ncaa:37', 'Auburn University'],
  },
] as const;
type CollegeGame = (typeof COLLEGE_GAMES)[number];

const COLLEGE_PLAYER = 'SAMPLE_COLLEGE_PLAYER_1';

function collegeEvent({ league, home, away }: CollegeGame, finished: boolean) {
  const odd = (oddID: string, price: Record<string, string>, score: number) => ({
    [oddID]: finished
      ? { oddID, scoringSupported: true, score }
      : { oddID, byBookmaker: { draftkings: { odds: '-110', available: true, ...price } } },
  });
  return {
    eventID: `${league}-game`,
    leagueID: league,
    sportID: league === 'NCAAF' ? 'FOOTBALL' : 'BASKETBALL',
    teams: {
      home: { teamID: home[0], names: { long: `${home[2]} (feed name)` } },
      away: { teamID: away[0], names: { long: `${away[2]} (feed name)` } },
    },
    players: { [COLLEGE_PLAYER]: { playerID: COLLEGE_PLAYER, teamID: home[0], firstName: 'Sample', lastName: 'Player', name: 'Sample Player' } },
    status: {
      startsAt: '2026-12-29T00:00:00.000Z', started: finished, completed: finished, cancelled: false,
      ended: finished, live: false, delayed: false, finalized: finished, oddsAvailable: !finished,
    },
    odds: {
      ...odd('points-home-game-ml-home', {}, 81),
      ...odd('points-away-game-ml-away', {}, 77),
      ...odd('points-home-game-sp-home', { spread: '-3.5' }, 81),
      ...odd('points-away-game-sp-away', { spread: '3.5' }, 77),
      ...odd('points-all-game-ou-over', { overUnder: '150.5' }, 158),
      ...odd('points-all-game-ou-under', { overUnder: '150.5' }, 158),
    },
  };
}

async function collegeCycle(game: CollegeGame, options: Pick<IngestLeagueOptions, 'teamIds' | 'skipResults'> = {}) {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const catalog = new Map<string, string>();
  // As the catalog migrations store them: sport in capitals, league in lower case.
  for (const [, externalId, displayName] of [game.home, game.away]) {
    const row = await repositories.participants.upsertByExternalId({
      externalId, displayName, participantType: 'team', sport: game.league, league: game.league.toLowerCase(), metadata: {},
    });
    catalog.set(row.id, externalId);
  }
  const leagueIds = new Set<string | null>();
  await ingestLeague(game.league, 'test-key', repositories, {
    snapshotAt: '2026-12-28T20:00:00.000Z',
    sleep: async () => undefined,
    logger: { warn() {}, info() {} },
    ...options,
    fetchImpl: (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      leagueIds.add(url.searchParams.get('leagueID'));
      return new Response(JSON.stringify({ data: [collegeEvent(game, url.searchParams.get('finalized') === 'true')] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
  });
  const event = await repositories.events.findByExternalId(`${game.league}-game`);
  assert.ok(event);
  const links = (await repositories.eventParticipants.listByEvent(event.id)).flatMap((link) =>
    catalog.has(link.participant_id) ? [[link.role, catalog.get(link.participant_id)]] : []);
  return {
    event, catalog, leagueIds, links: links.sort(),
    offers: await repositories.providerOffers.listAll(),
    results: await repositories.gradeResults.listByEvent(event.id),
    player: (await repositories.participants.listByExternalIds([COLLEGE_PLAYER]))[0],
    teams: await repositories.participants.listByType('team', game.league),
  };
}

for (const game of COLLEGE_GAMES) {
  test(`a ${game.league} game is saved with our teams, its three game lines and its results`, async () => {
    const { event, catalog, leagueIds, links, offers, results, player, teams } = await collegeCycle(game);
    assert.deepEqual([...leagueIds], [game.league]);
    assert.equal(event.sport_id, game.league);
    assert.deepEqual(links, [['away', game.away[1]], ['home', game.home[1]]]);
    assert.equal(teams.length, 2, 'no team is added to the catalog');
    // Smart Form finds a player's team by this exact value.
    assert.equal((player?.metadata as Record<string, unknown>)['team_external_id'], game.home[1]);

    assert.deepEqual([...new Set(offers.map((offer) => `${offer.sport_key} ${offer.provider_market_key}`))].sort(), [
      `${game.league} points-all-game-ml`, `${game.league} points-all-game-ou`, `${game.league} points-all-game-sp`,
    ]);

    const saved = (marketKey: string) => Object.fromEntries(
      results.filter((row) => row.market_key === marketKey)
        .map((row) => [catalog.get(row.participant_id ?? '') ?? 'game', Number(row.actual_value)]));
    assert.deepEqual(saved('game_moneyline_win'), { [game.home[1]]: 1, [game.away[1]]: 0 });
    assert.deepEqual(saved('game_spread_margin'), { [game.home[1]]: 4, [game.away[1]]: -4 });
    assert.deepEqual(saved('game_total_ou'), { game: 158 });
  });
}

test('an upcoming college game is linked before any result exists', async () => {
  for (const game of COLLEGE_GAMES) {
    const { links, results } = await collegeCycle(game, { skipResults: true });
    assert.deepEqual(links, [['away', game.away[1]], ['home', game.home[1]]]);
    assert.deepEqual(results, []);
  }
});

test('a college team missing from the id list is never linked by name', async () => {
  const [game] = COLLEGE_GAMES;
  const { links } = await collegeCycle(game, { teamIds: { NCAAF: { [game.home[0]]: game.home[1] } } });
  assert.deepEqual(links, [['home', game.home[1]]]);
});

test('one college league never uses the other one\'s ids', async () => {
  const [ncaaf, ncaab] = COLLEGE_GAMES;
  const teamIds = { NCAAB: { [ncaaf.home[0]]: ncaaf.home[1], [ncaab.home[0]]: ncaab.home[1] } };
  const { links } = await collegeCycle(ncaaf, { teamIds });
  assert.deepEqual(links, []);
});

test('college leagues run only when named, by SGO\'s exact code', async () => {
  assert.deepEqual(parseConfiguredLeagues(undefined), ['NBA', 'NFL', 'MLB', 'NHL']);
  assert.deepEqual(parseConfiguredLeagues('nba, ncaaf,NCAAB'), ['NBA', 'NCAAF', 'NCAAB']);
  const run = (league: string) => runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(), leagues: [league], maxCycles: 1,
    sleep: async () => undefined, logger: { warn() {}, info() {} },
  });
  for (const { league } of COLLEGE_GAMES) await run(league);
  for (const league of ['WNBA', 'NCAA', 'ncaaf']) await assert.rejects(run(league), /Unsupported SGO league/u);
});

test('each college team id belongs to its own league and names one of our teams once', () => {
  for (const [league, count] of [['NCAAF', 262], ['NCAAB', 365]] as const) {
    const ids = Object.entries(SGO_TEAM_IDS[league] ?? {});
    const roster = readFileSync(
      new URL(`../../../packages/db/src/${league.toLowerCase()}-participant-roster.json`, import.meta.url), 'utf8');
    const seeded = new Set(roster.match(/unit-talk:ncaa[fb]:ncaa:\d+/gu));
    assert.equal(ids.length, count);
    assert.equal(new Set(ids.map(([, ours]) => ours)).size, count, `${league} uses one of our teams twice`);
    for (const [feedId, ours] of ids) {
      assert.ok(feedId.endsWith(`_${league}`), feedId);
      assert.match(ours, new RegExp(`^unit-talk:${league.toLowerCase()}:ncaa:\\d+$`, 'u'));
      assert.ok(seeded.has(ours), `${ours} is not a seeded team`);
    }
  }
});

test('NBA still stores the player prop, the half and a small reply whole', async () => {
  const { rows, saved } = await collect('NBA');
  assert.ok(rows.some((row) => row.provider_participant_id === 'SOME_PLAYER_1_NBA'));
  assert.ok(rows.some((row) => row.provider_market_key === 'points-all-1h-ou'));
  assert.deepEqual(saved, [[everyMarketReply('NBA')], [everyMarketReply('NBA')]]);
});

// ── WORK-2026122841: NHL collects only the full-game moneyline, spread (puck line) and total ──

/** An NHL game as SGO sends it: a goals prop shares the game total's key, and regulation and period bets sit beside it. */
function nhlReply() {
  const scorer = 'DYLAN_GUENTHER_1_NHL';
  return {
    data: [
      {
        eventID: 'evt-nhl-utah',
        leagueID: 'NHL',
        status: { oddsAvailable: true, startsAt: '2026-12-27T18:00:00.000Z' },
        teams: {
          home: { teamID: 'UTAH_HOCKEY_CLUB_NHL', names: { long: 'Utah Mammoth' } },
          away: { teamID: 'VEGAS_GOLDEN_KNIGHTS_NHL', names: { long: 'Vegas Golden Knights' } },
        },
        players: { [scorer]: { playerID: scorer, teamID: 'UTAH_HOCKEY_CLUB_NHL', name: 'Dylan Guenther' } },
        odds: {
          ...odd('points-home-game-ml-home', {}),
          ...odd('points-away-game-ml-away', {}),
          ...odd('points-home-game-sp-home', { spread: '-1.5' }),
          ...odd('points-away-game-sp-away', { spread: '1.5' }),
          ...odd('points-all-game-ou-over', { overUnder: '6.5' }),
          ...odd('points-all-game-ou-under', { overUnder: '6.5' }),
          ...odd('points-home-reg-ml-home', {}),
          ...odd('points-away-reg-ml-away', {}),
          ...odd('points-all-1p-ou-over', { overUnder: '1.5' }),
          ...odd('points-all-1p-ou-under', { overUnder: '1.5' }),
          ...odd(`points-${scorer}-game-ou-over`, { overUnder: '0.5' }, scorer),
          ...odd(`points-${scorer}-game-ou-under`, { overUnder: '0.5' }, scorer),
          ...odd(`shots_onGoal-${scorer}-game-ou-over`, { overUnder: '2.5' }, scorer),
          ...odd(`shots_onGoal-${scorer}-game-ou-under`, { overUnder: '2.5' }, scorer),
        },
      },
    ],
  };
}

test('a live NHL request asks for both sides of the three game lines, and a historical one for every market', () => {
  const base = { apiKey: 'k', league: 'NHL', snapshotAt: NFL_POLL_AT };
  for (const pinnacleOnly of [false, true]) {
    const url = buildSgoOddsRequestUrl({ ...base, pinnacleOnly });
    assert.deepEqual(url.searchParams.get('oddID')?.split(','), GAME_LINE_ODD_IDS);
    assert.equal(url.searchParams.get('bookmakerID'), pinnacleOnly ? 'pinnacle' : null);
  }
  assert.equal(buildSgoOddsRequestUrl({ ...base, historical: true }).searchParams.get('oddID'), null);
});

test('NHL stores only the moneyline, puck line and game total even if the reply carries more', async () => {
  const { rows, saved, odds } = await collect('NHL', nhlReply());
  assert.equal(odds.length, 1);
  // Each market is stored once per book and once as SGO's own price.
  assert.deepEqual(
    [...new Set(rows.map((row) => `${row.provider_market_key} ${row.line} ${row.provider_participant_id}`))].sort(),
    ['points-all-game-ml null null', 'points-all-game-ou 6.5 null', 'points-all-game-sp -1.5 null'],
  );
  assert.deepEqual(saved.map((copy) => (copy as { reason?: string }).reason), [
    'payload_too_large',
    'payload_too_large',
  ]);
});

/** Our catalog as production has it: SGO's team ids, with older names. */
async function withNhlTeams() {
  const repositories = createInMemoryIngestorRepositoryBundle();
  for (const [externalId, displayName] of [
    ['UTAH_HOCKEY_CLUB_NHL', 'Utah Hockey Club'],
    ['VEGAS_GOLDEN_KNIGHTS_NHL', 'Golden Knights'],
  ] as const) {
    await repositories.participants.upsertByExternalId({
      externalId, displayName, participantType: 'team', sport: 'NHL', league: 'NHL', metadata: {},
    });
  }
  return repositories;
}

test('an NHL game links both teams by the feed id, though our catalog still says Utah Hockey Club', async () => {
  const repositories = await withNhlTeams();
  await collect('NHL', nhlReply(), repositories);

  const event = await repositories.events.findByExternalId('evt-nhl-utah');
  assert.ok(event);
  const linked = await repositories.eventParticipants.listByEvent(event.id);
  const teams = await repositories.participants.listByType('team', 'NHL');
  const linkedTeams = linked.flatMap((link) => {
    const team = teams.find((row) => row.id === link.participant_id);
    return team ? [`${link.role} ${team.external_id}`] : [];
  });
  assert.deepEqual(linkedTeams.sort(), ['away VEGAS_GOLDEN_KNIGHTS_NHL', 'home UTAH_HOCKEY_CLUB_NHL']);
});

/**
 * The same game on two polls. SGO's live request returns only games with open odds, so once the
 * game is final it is in the results reply alone. An NHL result needs the regulation score.
 */
const NHL_PUCK_DROP = '2026-12-29T00:30:00.000Z';

function nhlGameAt(state: 'scheduled' | 'final') {
  const [game] = nhlReply().data;
  assert.ok(game);
  const final = state === 'final';
  const scores: Record<string, number> = {
    'points-home-game-ml-home': 4, 'points-away-game-ml-away': 2,
    'points-home-game-sp-home': 4, 'points-away-game-sp-away': 2,
    'points-all-game-ou-over': 6, 'points-all-game-ou-under': 6,
  };
  return {
    ...game,
    status: {
      startsAt: NHL_PUCK_DROP, started: final, ended: final, completed: final, finalized: final,
      live: false, delayed: false, cancelled: false, oddsAvailable: !final,
    },
    ...(final
      ? {
          results: { game: { home: { points: 4 }, away: { points: 2 } }, reg: { home: { points: 4 }, away: { points: 2 } } },
          odds: Object.fromEntries(Object.entries(scores).map(([oddID, score]) => [oddID, { oddID, scoringSupported: true, score }])),
        }
      : {}),
  };
}

test('an NHL game goes from three priced markets on its Eastern date to a final that adds no prices', async () => {
  const repositories = await withNhlTeams();
  const poll = (snapshotAt: string, state: 'scheduled' | 'final') =>
    ingestLeague('NHL', 'test-key', repositories, {
      snapshotAt,
      sleep: async () => undefined,
      logger: { warn() {}, info() {} },
      fetchImpl: async (input) => {
        const wantsFinal = new URL(String(input)).searchParams.get('finalized') === 'true';
        const data = wantsFinal === (state === 'final') ? [nhlGameAt(state)] : [];
        return new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
  const offers = async () => (await repositories.providerOffers.listAll()).filter((row) => row.provider_event_id === 'evt-nhl-utah');
  const stored = async () => {
    const event = await repositories.events.findByExternalId('evt-nhl-utah');
    assert.ok(event);
    return event;
  };

  await poll('2026-12-28T20:00:00.000Z', 'scheduled');
  const before = await stored();
  assert.equal(before.status, 'scheduled');
  assert.equal((before.metadata as { starts_at?: string }).starts_at, NHL_PUCK_DROP, 'the start time stays in UTC');
  assert.equal(before.event_date, '2026-12-28', 'half past midnight UTC is still the evening before in New York');
  const priced = await offers();
  assert.deepEqual(
    [...new Set(priced.map((row) => `${row.provider_market_key} ${row.line} ${row.over_odds} ${row.under_odds}`))].sort(),
    ['points-all-game-ml null -110 -110', 'points-all-game-ou 6.5 -110 -110', 'points-all-game-sp -1.5 -110 -110'],
  );
  assert.deepEqual(await repositories.gradeResults.listByEvent(before.id), []);

  await poll('2026-12-29T04:00:00.000Z', 'final');
  const after = await stored();
  assert.equal(after.id, before.id);
  assert.equal(after.status, 'completed');
  assert.equal(after.event_date, '2026-12-28');
  assert.deepEqual(await offers(), priced, 'the final adds no price and refreshes none');
  const results = await repositories.gradeResults.listByEvent(after.id);
  assert.deepEqual(
    results.filter((row) => row.market_key.startsWith('game_')).map((row) => `${row.market_key} ${Number(row.actual_value)}`).sort(),
    ['game_moneyline_win 0', 'game_moneyline_win 1', 'game_spread_margin -2', 'game_spread_margin 2', 'game_total_ou 6'],
  );
});

test('college basketball is read one day ahead, and every other league seven', () => {
  const ends = (league: string, more: object = {}) =>
    buildSgoOddsRequestUrl({ apiKey: 'k', league, snapshotAt: '2027-01-01T14:00:00.000Z', ...more })
      .searchParams.get('startsBefore');
  assert.equal(ends('NCAAB'), '2027-01-02T14:00:00.000Z');
  for (const league of ['NBA', 'NFL', 'NHL', 'MLB', 'NCAAF', 'UFC']) assert.equal(ends(league), '2027-01-08T14:00:00.000Z', league);
  assert.equal(ends('NCAAB', { historical: true }), '2027-01-08T14:00:00.000Z');
  assert.equal(ends('NCAAB', { startsBefore: '2027-01-03T00:00:00.000Z' }), '2027-01-03T00:00:00.000Z');
});
