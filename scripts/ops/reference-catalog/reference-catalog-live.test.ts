/**
 * The dry run against a real, disposable database, through the code the Smart Form uses.
 * Skipped unless REFERENCE_CATALOG_TEST_PG and SUPABASE_URL both point at loopback.
 *
 * READ PATH UNDER TEST
 *   Smart Form player search -> ReferenceDataRepository.searchPlayers
 *     -> participants(player).metadata->>'team_external_id'
 *     -> participants(team).external_id, same sport -> team participants.id
 *   player_team_assignments, teams and players are not read here, and stay empty.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DatabaseParticipantRepository,
  DatabaseReferenceDataRepository,
} from '../../../packages/db/src/runtime-repositories.js';
import { resolveSgoEntities } from '../../../apps/ingestor/src/entity-resolver.js';
import { openDisposableDatabase, seedGovernedTeams } from './disposable-db.js';
import { ANY_ROSTER } from './fixtures.js';
import { planReferenceCatalog } from './planner.js';
import type { ProviderPlayer, ProviderSnapshot } from './types.js';

const skip = process.env.REFERENCE_CATALOG_TEST_PG && process.env.SUPABASE_URL ? false : 'needs a disposable loopback database';

test('the plan reaches the Smart Form read path, keeps ids and metadata, and repeats cleanly', { skip }, async () => {
  // Shaped like production's aggregate: 1,497 linked players and 26 proof fixtures.
  const counts = { MLB: 951, NBA: 228, NHL: 318 } as const;
  const db = await openDisposableDatabase(process.env);
  seedGovernedTeams(db);
  const { connection, exportBaseline: readBaseline } = db;
  const participants = new DatabaseParticipantRepository(connection);
  const search = new DatabaseReferenceDataRepository(connection);

  const teams = Object.fromEntries(
    await Promise.all(
      [...Object.keys(counts), 'NFL'].map(async (sport) => [
        sport,
        (await participants.listByType('team', sport)).map((row) => row.external_id as string).sort(),
      ]),
    ),
  ) as Record<string, string[]>;
  assert.deepEqual([teams.MLB?.length, teams.NBA?.length, teams.NHL?.length, teams.NFL?.length], [30, 30, 32, 32]);

  const teamOf = (sport: string, index: number) => (teams[sport] as string[])[index % (teams[sport] as string[]).length] as string;
  for (const [sport, count] of Object.entries(counts)) {
    await participants.upsertManyByExternalId(
      Array.from({ length: count }, (_, i) => ({
        externalId: `T_${i}_1_${sport}`,
        displayName: `Test ${sport} Player ${i}`,
        participantType: 'player' as const,
        sport,
        league: sport,
        metadata: { headshot_url: null, position: null, jersey_number: null, team_external_id: teamOf(sport, i) },
      })),
    );
  }
  await participants.upsertManyByExternalId(
    Array.from({ length: 26 }, (_, i) => ({
      externalId: `proof-fixture-${i}`,
      displayName: `Test NBA Player ${i}`,
      participantType: 'player' as const,
      sport: 'NBA',
      league: 'NBA',
      metadata: { proofIssue: i % 2 ? 'UTV2-614' : 'UTV2-618' },
    })),
  );
  const mover = await participants.findByExternalId('T_7_1_NBA');
  assert.ok(mover);
  await participants.updateMetadata(mover.id, { availability: { status: 'questionable' } });

  const baseline = readBaseline();
  const start = planReferenceCatalog(baseline, emptySnapshot(), { rosterRules: ANY_ROSTER });
  assert.equal(start.proofFixturesExcluded, 26);
  const covered = Object.fromEntries(start.coverage.map((row) => [row.sport, [row.catalogTeams, row.catalogPlayers]]));
  assert.deepEqual(
    [covered.MLB, covered.NBA, covered.NHL, covered.NFL, covered.NCAAF, covered.WNBA],
    [[30, 951], [30, 228], [32, 318], [32, 0], [266, 0], [15, 0]],
  );
  assert.equal(start.findings.brokenLinks.length, 0, 'every stored link matches one team');
  assert.equal(start.findings.missingLeagues.length, 7);

  // The provider agrees on everyone except one NBA transfer and one departed player, and
  // brings a first NFL roster.
  const provider: ProviderPlayer[] = [];
  const add = (sport: string, i: number, teamID: string) =>
    provider.push({
      playerID: `T_${i}_1_${sport}`, leagueID: sport, teamID, displayName: `Test ${sport} Player ${i}`,
      position: 'P', jerseyNumber: String(i % 99), aliases: [],
    });
  for (const [sport, count] of Object.entries(counts)) {
    for (let i = 0; i < count; i += 1) {
      if (sport === 'NBA' && i === 9) continue;
      add(sport, i, teamOf(sport, sport === 'NBA' && i === 7 ? 8 : i));
    }
  }
  for (let i = 0; i < 1_760; i += 1) add('NFL', i, teamOf('NFL', i));
  const snapshot: ProviderSnapshot = {
    ...emptySnapshot(),
    scopes: Object.entries(teams).flatMap(([sport, ids]) => [
      { key: `teams:${sport}` as const, complete: true, pages: 1, objects: ids.length, problem: null },
      ...ids.map((id) => ({ key: `players:${id}` as const, complete: true, pages: 1, objects: 1, problem: null })),
    ]),
    teams: Object.entries(teams).flatMap(([sport, ids]) => ids.map((teamID) => ({ teamID, leagueID: sport, names: { long: teamID }, aliases: [] }))),
    players: provider,
  };

  const plan = planReferenceCatalog(baseline, snapshot, { rosterRules: ANY_ROSTER });
  const kinds = (kind: string) => plan.changes.filter((change) => change.kind === kind).length;
  assert.deepEqual([kinds('new-player'), kinds('transfer'), kinds('detail-fill')], [1_760, 1, 1_495]);
  assert.deepEqual(plan.findings.staleLinks.map((entry) => entry.key), ['T_9_1_NBA']);

  const teamIdOf = async (query: string, sport: string) => {
    const rows = await search.searchPlayers(sport, query, 100);
    return rows.filter((row) => row.displayName === query);
  };
  const oldTeam = await participants.findByExternalId(teamOf('NBA', 7));
  const newTeam = await participants.findByExternalId(teamOf('NBA', 8));
  assert.deepEqual((await teamIdOf('Test NBA Player 7', 'NBA')).map((row) => [row.participantId, row.teamId]), [[mover.id, oldTeam?.id]]);
  assert.equal((await search.searchPlayers('NFL', '', 5)).length, 0);

  // Written only to this disposable database, with the upsert the ingestor already uses.
  for (let i = 0; i < plan.changes.length; i += 200) {
    await participants.upsertManyByExternalId(plan.changes.slice(i, i + 200).map((change) => change.input));
  }

  assert.deepEqual(
    (await teamIdOf('Test NBA Player 7', 'NBA')).map((row) => [row.participantId, row.teamId]),
    [[mover.id, newTeam?.id]],
    'the same participant now shows its new team, and the fixture of that name stays hidden',
  );
  assert.equal((await search.searchPlayers('NFL', '', 5)).every((row) => row.teamId), true);
  const stored = (await participants.findById(mover.id))?.metadata as Record<string, unknown>;
  assert.deepEqual(stored.availability, { status: 'questionable' });

  const after = readBaseline();
  const idOf = new Map(after.participants.map((row) => [row.external_id, row.id]));
  assert.ok(baseline.participants.every((row) => idOf.get(row.external_id) === row.id), 'no id changed or vanished');
  assert.equal(after.participants.length, baseline.participants.length + 1_760);
  assert.equal(planReferenceCatalog(after, snapshot, { rosterRules: ANY_ROSTER }).changes.length, 0, 'an identical second run changes nothing');
  assert.equal(db.psql('SELECT (SELECT count(*) FROM public.teams) + (SELECT count(*) FROM public.players) + (SELECT count(*) FROM public.player_team_assignments)'), '0');
});

/**
 * What an ordinary game ingest may do to a stored player, field by field, through the real
 * resolver. A null from the resolver means the game feed did not say, not that the value is gone.
 * Needs WORK-2026122402, which is applied on this branch.
 */
const stored = {
  headshot_url: 'https://example.test/p.png', position: 'G', jersey_number: '7',
  team_external_id: 'BOSTON_CELTICS_NBA', availability: { status: 'out' },
};

async function ingestStoredPlayer(id: string, game: { teamId: string | null } | 'odds-only') {
  const { connection } = await openDisposableDatabase(process.env);
  const participants = new DatabaseParticipantRepository(connection);
  const displayName = `Test Refresh ${id}`;
  const before = await participants.upsertByExternalId({
    externalId: id, displayName, participantType: 'player', sport: 'NBA', league: 'NBA', metadata: stored,
  });
  await resolveSgoEntities(
    [{
      providerEventId: `event-${id}`, leagueKey: 'NBA', sportKey: 'BASKETBALL', eventName: 'A vs B',
      startsAt: '2026-12-24T23:00:00.000Z', status: null, venue: null, broadcast: null,
      teams: { home: null, away: null },
      players: game === 'odds-only' ? [] : [{ playerId: id, teamId: game.teamId, displayName, firstName: null, lastName: null }],
      providerParticipantIds: [id],
    }],
    {
      participants,
      events: { upsertByExternalId: async () => ({ id: 'event' }) },
      eventParticipants: { upsertMany: async () => [] },
    } as unknown as Parameters<typeof resolveSgoEntities>[1],
  );
  const after = await participants.findByExternalId(id);
  assert.ok(after);
  assert.equal(after.id, before.id);
  const found = await new DatabaseReferenceDataRepository(connection).searchPlayers('NBA', after.display_name, 50);
  const teamId = found.find((row) => row.participantId === before.id)?.teamId ?? null;
  const team = teamId ? (await participants.findById(teamId))?.external_id : null;
  return { metadata: after.metadata as Record<string, unknown>, displayName: after.display_name, before: displayName, team };
}

test('REGRESSION: a game that names no team for a player keeps every stored detail and the team link', { skip }, async () => {
  for (const [id, game] of [['T_noteam_1_NBA', { teamId: null }], ['T_oddsonly_1_NBA', 'odds-only']] as const) {
    const result = await ingestStoredPlayer(id, game);
    assert.equal(result.team, 'BOSTON_CELTICS_NBA', `${id}: Smart Form still finds the team`);
    for (const [field, value] of Object.entries(stored)) assert.deepEqual(result.metadata[field], value, `${id} ${field}`);
  }
});

test('REGRESSION: a player known only from odds keeps the stored name', { skip }, async () => {
  const result = await ingestStoredPlayer('T_name_1_NBA', 'odds-only');
  assert.equal(result.displayName, result.before);
});

test('REGRESSION: a transfer seen in a game moves the team and keeps headshot, position and injury status, but not the old number', { skip }, async () => {
  const result = await ingestStoredPlayer('T_moved_1_NBA', { teamId: 'MIAMI_HEAT_NBA' });
  assert.equal(result.metadata.team_external_id, 'MIAMI_HEAT_NBA');
  assert.equal(result.team, 'MIAMI_HEAT_NBA');
  for (const field of ['headshot_url', 'position', 'availability'] as const) assert.deepEqual(result.metadata[field], stored[field], field);
  assert.equal(result.metadata.jersey_number, null);
});

test('an explicit change to any field is saved, including clearing a jersey number', { skip }, async () => {
  const participants = new DatabaseParticipantRepository((await openDisposableDatabase(process.env)).connection);
  const base = { externalId: 'T_explicit_1_NBA', displayName: 'Test Explicit', participantType: 'player' as const, sport: 'NBA', league: 'NBA' };
  await participants.upsertByExternalId({ ...base, metadata: stored });
  const changed = {
    headshot_url: 'https://example.test/new.png', position: 'F', jersey_number: null,
    team_external_id: 'MIAMI_HEAT_NBA', availability: { status: 'active' },
  };
  const after = await participants.upsertByExternalId({ ...base, metadata: changed });
  assert.deepEqual(after.metadata, changed);
});

function emptySnapshot(): ProviderSnapshot {
  return {
    provider: 'sgo', observedAt: '2026-12-24T12:00:00.000Z', scopes: [], sports: [], leagues: [],
    teams: [], players: [], unreadableRows: 0,
  };
}
