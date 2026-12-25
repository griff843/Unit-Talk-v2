import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createInMemoryIngestorRepositoryBundle } from '@unit-talk/db';
import { ingestLeague, type IngestLeagueOptions } from './ingest-league.js';
import { parseConfiguredLeagues, runIngestorCycles } from './ingestor-runner.js';
import { isMissingTeamIds } from './sgo-leagues.js';
import { SGO_TEAM_IDS, type SgoTeamIds } from './sgo-team-ids.js';

// WORK-2026122592. The team ids are SGO's own, read from `/teams` on 2026-12-25. The players and
// game payloads are made up in the documented shape.
const GAMES = [
  {
    league: 'WNBA',
    home: ['LAS_VEGAS_ACES_WNBA', 'unit-talk:wnba:las-vegas-aces', 'Las Vegas Aces'],
    away: ['NEW_YORK_LIBERTY_WNBA', 'unit-talk:wnba:new-york-liberty', 'New York Liberty'],
    prop: ['points', 'player_points_ou'],
  },
  {
    league: 'NCAAF',
    home: ['ALABAMA_NCAAF', 'unit-talk:ncaaf:ncaa:8', 'University of Alabama'],
    away: ['AUBURN_NCAAF', 'unit-talk:ncaaf:ncaa:37', 'Auburn University'],
    prop: ['passing_yards', 'player_passing_yards_ou'],
  },
  {
    league: 'NCAAB',
    home: ['ALABAMA_NCAAB', 'unit-talk:ncaab:ncaa:8', 'University of Alabama'],
    away: ['AUBURN_NCAAB', 'unit-talk:ncaab:ncaa:37', 'Auburn University'],
    prop: ['rebounds', 'player_rebounds_ou'],
  },
] as const;
type Game = (typeof GAMES)[number];

const PLAYER = 'SAMPLE_PLAYER_1';
const teamIdsFor = ({ league, home, away }: Game) => ({ [league]: { [home[0]]: home[1], [away[0]]: away[1] } });

function feedEvent({ league, home, away, prop }: Game, finished: boolean) {
  const [stat] = prop;
  const odd = (oddID: string, statEntityID: string, fields: Record<string, unknown>) => ({ [oddID]: { oddID, statEntityID, ...fields } });
  const book = (fields: Record<string, string>) => ({ byBookmaker: { draftkings: fields } });
  const over = `${stat}-${PLAYER}-game-ou-over`;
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
      startsAt: '2026-12-26T00:00:00.000Z', started: finished, completed: finished, cancelled: false,
      ended: finished, live: false, delayed: false, finalized: finished, oddsAvailable: !finished,
    },
    odds: finished
      ? {
          ...odd('points-home-game-ml-home', 'home', { scoringSupported: true, score: 81 }),
          ...odd('points-away-game-ml-away', 'away', { scoringSupported: true, score: 77 }),
          ...odd(over, PLAYER, { playerID: PLAYER, scoringSupported: true, score: 12 }),
        }
      : {
          ...odd('points-home-game-ml-home', 'home', book({ odds: '-140' })),
          ...odd('points-away-game-ml-away', 'away', book({ odds: '+120' })),
          ...odd(over, PLAYER, { playerID: PLAYER, ...book({ odds: '-110', overUnder: '10.5' }) }),
          ...odd(`${stat}-${PLAYER}-game-ou-under`, PLAYER, { playerID: PLAYER, ...book({ odds: '-110', overUnder: '10.5' }) }),
        },
  };
}

async function cycle(game: Game, teamIds?: IngestLeagueOptions['teamIds']) {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const catalog = new Map<string, string>();
  for (const [, externalId, displayName] of [game.home, game.away]) {
    const row = await repositories.participants.upsertByExternalId({
      externalId, displayName, participantType: 'team', sport: game.league, league: game.league.toLowerCase(), metadata: {},
    });
    catalog.set(row.id, externalId);
  }
  const summary = await ingestLeague(game.league, 'test-key', repositories, {
    snapshotAt: '2026-12-25T20:00:00.000Z',
    sleep: async () => undefined,
    logger: { warn() {}, info() {} },
    ...(teamIds ? { teamIds } : {}),
    fetchImpl: (async (url: string | URL | Request) =>
      new Response(JSON.stringify({ data: [feedEvent(game, String(url).includes('finalized=true'))] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch,
  });
  const event = await repositories.events.findByExternalId(`${game.league}-game`);
  assert.ok(event);
  const links = (await repositories.eventParticipants.listByEvent(event.id)).flatMap((link) =>
    catalog.has(link.participant_id) ? [[link.role, catalog.get(link.participant_id)]] : []);
  const results = await repositories.gradeResults.listByEvent(event.id);
  const player = (await repositories.participants.listByExternalIds([PLAYER]))[0];
  return { repositories, summary, event, catalog, links, results, player };
}

for (const game of GAMES) {
  test(`WORK-2026122592: a ${game.league} game is saved with our teams, its prices and its results`, async () => {
    const { repositories, event, catalog, links, results, player } = await cycle(game);
    assert.equal(event.sport_id, game.league);
    assert.deepEqual(links.sort(), [['away', game.away[1]], ['home', game.home[1]]]);
    // Smart Form finds a player's team by this exact value.
    assert.equal((player?.metadata as Record<string, unknown>)['team_external_id'], game.home[1]);
    assert.equal(player?.sport, game.league);

    const offers = await repositories.providerOffers.listAll();
    const markets = new Set(offers.map((offer) => `${offer.sport_key} ${offer.provider_market_key}`));
    assert.deepEqual([...markets].sort(), [`${game.league} ${game.prop[0]}-all-game-ou`, `${game.league} points-all-game-ml`].sort());

    const saved = (marketKey: string) =>
      results.filter((row) => row.market_key === marketKey)
        .map((row) => [catalog.get(row.participant_id ?? '') ?? (row.participant_id === player?.id ? 'player' : null), Number(row.actual_value)])
        .sort();
    assert.deepEqual(saved('game_moneyline_win'), [[game.away[1], 0], [game.home[1], 1]].sort());
    assert.deepEqual(saved(game.prop[1]), [['player', 12]]);
  });
}

test('WORK-2026122592: a team missing from the list is never linked by name, and gets no team result', async () => {
  const [game] = GAMES;
  const { links, results } = await cycle(game, { WNBA: { [game.home[0]]: game.home[1] } });
  assert.deepEqual(links, [['home', game.home[1]]]);
  assert.deepEqual(results.map((row) => row.market_key), ['player_points_ou']);
});

test('WORK-2026122592: the list for one league never touches another', async () => {
  const [wnba, ncaaf] = GAMES;
  const { links } = await cycle(ncaaf, { ...teamIdsFor(wnba), WNBA: { ...teamIdsFor(wnba)['WNBA'], [ncaaf.home[0]]: ncaaf.home[1] } });
  assert.deepEqual(links, []);
});

test('WORK-2026122592: a league without team ids is refused, and the default leagues are unchanged', async () => {
  assert.deepEqual(parseConfiguredLeagues(undefined), ['NBA', 'NFL', 'MLB', 'NHL']);
  const run = (league: string) =>
    runIngestorCycles({ repositories: createInMemoryIngestorRepositoryBundle(), leagues: [league], maxCycles: 1, logger: { warn() {}, info() {} } });
  for (const { league } of GAMES) {
    assert.equal(isMissingTeamIds(league, {}), true);
    assert.equal(isMissingTeamIds(league, { [league]: { SOME_TEAM: 'unit-talk:some-team' } }), false);
    assert.equal(isMissingTeamIds(league), false);
    // Empty the shipped list for one run, to prove the collector itself stops.
    const shipped = SGO_TEAM_IDS as Record<string, SgoTeamIds[string]>;
    const ids = shipped[league]!;
    shipped[league] = {};
    try {
      await assert.rejects(run(league), new RegExp(`${league} has no team ids yet`));
    } finally {
      shipped[league] = ids;
    }
  }
  assert.equal(isMissingTeamIds('NBA', {}), false);
  assert.equal(isMissingTeamIds('UFC', {}), false);
});

test('WORK-2026122592: every listed team id points at one seeded team of its own league', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const roster = (league: string) =>
    read(`../../../packages/db/src/${league}-participant-roster.json`).replaceAll('": "', '":"');
  const seeded: Record<string, string> = {
    WNBA: read('../../../supabase/migrations/20261010170100_wnba_participant_catalog.sql'),
    NCAAF: roster('ncaaf'),
    NCAAB: roster('ncaab'),
  };
  assert.deepEqual(Object.values(SGO_TEAM_IDS).map((ids) => Object.keys(ids).length), [15, 262, 365]);
  for (const [league, byFeedId] of Object.entries(SGO_TEAM_IDS)) {
    assert.ok(Object.keys(byFeedId).every((id) => id.endsWith(`_${league}`)));
    const catalogIds = Object.values(byFeedId);
    assert.equal(new Set(catalogIds).size, catalogIds.length, `${league} uses one of our teams twice`);
    for (const id of catalogIds) {
      assert.ok(seeded[league]?.includes(`"externalId":"${id}"`), `${league}: ${id} is not a seeded team`);
    }
  }
});
