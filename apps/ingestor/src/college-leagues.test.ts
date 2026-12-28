import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createInMemoryIngestorRepositoryBundle } from '@unit-talk/db';
import { ingestLeague, type IngestLeagueOptions } from './ingest-league.js';
import { parseConfiguredLeagues, runIngestorCycles } from './ingestor-runner.js';
import { SGO_TEAM_IDS } from './sgo-team-ids.js';

// WORK-2026122802. Team ids are SGO's own (see sgo-team-ids.ts). The payloads are made up in the
// documented shape: no live college game has been read yet.
const GAMES = [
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
type Game = (typeof GAMES)[number];

const PLAYER = 'SAMPLE_PLAYER_1';

function feedEvent({ league, home, away }: Game, finished: boolean) {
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
    players: { [PLAYER]: { playerID: PLAYER, teamID: home[0], firstName: 'Sample', lastName: 'Player', name: 'Sample Player' } },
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

async function cycle(game: Game, options: Pick<IngestLeagueOptions, 'teamIds' | 'skipResults'> = {}) {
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
      return new Response(JSON.stringify({ data: [feedEvent(game, url.searchParams.get('finalized') === 'true')] }), {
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
    player: (await repositories.participants.listByExternalIds([PLAYER]))[0],
    teams: await repositories.participants.listByType('team', game.league),
  };
}

for (const game of GAMES) {
  test(`a ${game.league} game is saved with our teams, its three game lines and its results`, async () => {
    const { event, catalog, leagueIds, links, offers, results, player, teams } = await cycle(game);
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
  for (const game of GAMES) {
    const { links, results } = await cycle(game, { skipResults: true });
    assert.deepEqual(links, [['away', game.away[1]], ['home', game.home[1]]]);
    assert.deepEqual(results, []);
  }
});

test('a college team missing from the id list is never linked by name', async () => {
  const [game] = GAMES;
  const { links } = await cycle(game, { teamIds: { NCAAF: { [game.home[0]]: game.home[1] } } });
  assert.deepEqual(links, [['home', game.home[1]]]);
});

test('one college league never uses the other one\'s ids', async () => {
  const [ncaaf, ncaab] = GAMES;
  const teamIds = { NCAAB: { [ncaaf.home[0]]: ncaaf.home[1], [ncaab.home[0]]: ncaab.home[1] } };
  const { links } = await cycle(ncaaf, { teamIds });
  assert.deepEqual(links, []);
});

test('college leagues run only when named, by SGO\'s exact code', async () => {
  assert.deepEqual(parseConfiguredLeagues(undefined), ['NBA', 'NFL', 'MLB', 'NHL']);
  assert.deepEqual(parseConfiguredLeagues('nba, ncaaf,NCAAB'), ['NBA', 'NCAAF', 'NCAAB']);
  const run = (league: string) => runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(), leagues: [league], maxCycles: 1,
    sleep: async () => undefined, logger: { warn() {}, info() {} },
  });
  for (const { league } of GAMES) await run(league);
  for (const league of ['WNBA', 'NCAA', 'ncaaf']) await assert.rejects(run(league), /Unsupported SGO league/u);
});

test('each college team id belongs to its own league and names one of our teams once', () => {
  const roster = readFileSync(new URL('../../../packages/db/src/ncaaf-participant-roster.json', import.meta.url), 'utf8');
  const seededFootball = new Set(roster.match(/unit-talk:ncaaf:ncaa:\d+/gu));
  // NCAAB's catalog is WORK-2026122594, which checks its own ids against its roster.
  for (const [league, count] of [['NCAAF', 262], ['NCAAB', 365]] as const) {
    const ids = Object.entries(SGO_TEAM_IDS[league] ?? {});
    assert.equal(ids.length, count);
    assert.equal(new Set(ids.map(([, ours]) => ours)).size, count, `${league} uses one of our teams twice`);
    for (const [feedId, ours] of ids) {
      assert.ok(feedId.endsWith(`_${league}`), feedId);
      assert.match(ours, new RegExp(`^unit-talk:${league.toLowerCase()}:ncaa:\\d+$`, 'u'));
      if (league === 'NCAAF') assert.ok(seededFootball.has(ours), `${ours} is not a seeded team`);
    }
  }
});
