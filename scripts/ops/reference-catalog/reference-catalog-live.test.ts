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
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DatabaseParticipantRepository,
  DatabaseReferenceDataRepository,
} from '../../../packages/db/src/runtime-repositories.js';
import { resolveSgoEntities } from '../../../apps/ingestor/src/entity-resolver.js';
import { planReferenceCatalog } from './planner.js';
import type { CatalogBaseline, ProviderPlayer, ProviderSnapshot } from './types.js';

const PG = process.env.REFERENCE_CATALOG_TEST_PG ?? '';
const URL_ = process.env.SUPABASE_URL ?? '';
const loopback = (value: string) => /^(https?|postgres(ql)?):\/\/([^@/]*@)?127\.0\.0\.1[:/]/.test(value);
const skip = loopback(PG) && loopback(URL_) ? false : 'needs a disposable loopback database';
const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const psql = (...args: string[]) =>
  execFileSync('psql', [PG, '-XAtq', '-v', 'ON_ERROR_STOP=1', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
const readBaseline = () =>
  JSON.parse(psql('-f', path.join(REPO, 'scripts/ops/reference-catalog/export-baseline.sql'))) as CatalogBaseline;

/** The governed team seed and its re-key to SGO ids, taken from the archived migrations. */
function seedGovernedTeams() {
  const archive = path.join(REPO, 'supabase/migrations_archive');
  const read = (name: string) => fs.readFileSync(path.join(archive, name), 'utf8');
  const inserts = (sql: string, table: string) =>
    (sql.match(new RegExp(`INSERT INTO public\\.${table} [\\s\\S]*?;`, 'g')) ?? []).join('\n');
  const foundation = read('202603200008_reference_data_foundation.sql');
  const rekey = fs.readdirSync(archive).find((name) => name.startsWith('202604230001_utv2_719')) as string;
  const sports = inserts(foundation, 'sports').replace(/;$/, ' ON CONFLICT DO NOTHING;');
  const file = path.join(fs.mkdtempSync('/tmp/reference-catalog-seed-'), 'seed.sql');
  fs.writeFileSync(
    file,
    [
      sports,
      inserts(read('202604020001_canonical_reference_backbone.sql'), 'leagues'),
      inserts(foundation, 'participants'),
      read(rekey),
    ].join('\n'),
  );
  psql('-f', file);
}

test('the plan reaches the Smart Form read path, keeps ids and metadata, and repeats cleanly', { skip }, async () => {
  // Shaped like production's aggregate: 1,497 linked players and 26 proof fixtures.
  const counts = { MLB: 951, NBA: 228, NHL: 318 } as const;
  psql('-c', "DELETE FROM public.participants WHERE external_id LIKE 'T\\_%' OR metadata ? 'proofIssue' OR metadata ? 'reference_catalog'");
  if (psql('-c', "SELECT count(*) FROM public.participants WHERE sport = 'NBA'").trim() === '0') seedGovernedTeams();
  const connection = {
    url: URL_,
    key: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
    role: 'service_role' as const,
  };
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
  const start = planReferenceCatalog(baseline, emptySnapshot());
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

  const plan = planReferenceCatalog(baseline, snapshot);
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
  assert.equal(planReferenceCatalog(after, snapshot).changes.length, 0, 'an identical second run changes nothing');
  assert.equal(psql('-c', 'SELECT (SELECT count(*) FROM public.teams) + (SELECT count(*) FROM public.players) + (SELECT count(*) FROM public.player_team_assignments)').trim(), '0');
});

/**
 * What an ordinary game ingest may do to a stored player, field by field, through the real
 * resolver. A null from the resolver means the game feed did not say, not that the value is gone.
 * Expected to fail until the ingest repair lands; remove each `todo` then.
 */
const stored = {
  headshot_url: 'https://example.test/p.png', position: 'G', jersey_number: '7',
  team_external_id: 'BOSTON_CELTICS_NBA', availability: { status: 'out' },
};
const REPAIR = 'needs the ingest repair (WORK-2026122402)';

async function ingestStoredPlayer(id: string, game: { teamId: string | null } | 'odds-only') {
  const connection = { url: URL_, key: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', role: 'service_role' as const };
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

test('REGRESSION: a game that names no team for a player keeps every stored detail and the team link', { skip, todo: REPAIR }, async () => {
  for (const [id, game] of [['T_noteam_1_NBA', { teamId: null }], ['T_oddsonly_1_NBA', 'odds-only']] as const) {
    const result = await ingestStoredPlayer(id, game);
    assert.equal(result.team, 'BOSTON_CELTICS_NBA', `${id}: Smart Form still finds the team`);
    for (const [field, value] of Object.entries(stored)) assert.deepEqual(result.metadata[field], value, `${id} ${field}`);
  }
});

test('REGRESSION: a player known only from odds keeps the stored name', { skip, todo: 'not covered by WORK-2026122402' }, async () => {
  const result = await ingestStoredPlayer('T_name_1_NBA', 'odds-only');
  assert.equal(result.displayName, result.before);
});

test('REGRESSION: a transfer seen in a game moves the team and keeps headshot, position and injury status', { skip, todo: REPAIR }, async () => {
  const result = await ingestStoredPlayer('T_moved_1_NBA', { teamId: 'MIAMI_HEAT_NBA' });
  assert.equal(result.metadata.team_external_id, 'MIAMI_HEAT_NBA');
  assert.equal(result.team, 'MIAMI_HEAT_NBA');
  for (const field of ['headshot_url', 'position', 'availability'] as const) assert.deepEqual(result.metadata[field], stored[field], field);
  // jersey_number is left open: the old number belongs to the old team.
});

test('an explicit change to any field is saved, including clearing a jersey number', { skip }, async () => {
  const participants = new DatabaseParticipantRepository({
    url: URL_, key: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', role: 'service_role' as const,
  });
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
