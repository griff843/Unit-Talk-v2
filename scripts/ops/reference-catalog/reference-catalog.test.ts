import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SGO_TEAM_IDS } from '../../../apps/ingestor/src/sgo-team-ids.js';
import { createTempWorkspace } from '../temp-workspace.js';
import { estimateLeague, estimatePull } from './estimate.js';
import { ANY_ROSTER, baselineOf, player, startFakeSgo, team, type FakeSgoData } from './fixtures.js';
import { BULK_TRANSFER_LIMIT, planReferenceCatalog as planCatalog, projectPlan, type CatalogPlan, type PlanOptions } from './planner.js';
import { checkProductionPlan as checkPlan } from './production.js';
import { renderReport } from './report.js';
import { checkIsolatedEnvironment, loadSnapshot } from './sgo-reference-source.js';
import { ROSTER_RULES, type CatalogBaseline, type ProviderPlayer, type ProviderSnapshot, type ProviderTeam } from './types.js';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const LIMITS = {
  UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '1000',
  UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: '50000',
  UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY: '500000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '250000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY: '3000000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH: '100000',
};
const KEY = 'fake-trial-key-value';
const FOUR = 'NBA,NFL,NHL,MLB';
const APPROVED_SPORTS = FOUR.split(',');
const checkProductionPlan = (plan: CatalogPlan) => checkPlan(plan, FOUR);

const tempDir = () => createTempWorkspace('reference-catalog-');

/** Runs the real command with only the variables given, as a person would. */
function cli(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number; output: string }>((done) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      { cwd: REPO, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } },
      (error, stdout, stderr) =>
        done({ code: error ? Number(error.code ?? 1) : 0, output: `${stdout}${stderr}` }),
    );
  });
}

// ── Planner ──────────────────────────────────────────────────────────────────

const HAWKS = 'ATLANTA_HAWKS_NBA';
const CELTICS = 'BOSTON_CELTICS_NBA';
/** The rules below are about people, so these leagues are a few players big. */
const planReferenceCatalog = (baseline: CatalogBaseline, snapshot: ProviderSnapshot, options: PlanOptions = {}) =>
  planCatalog(baseline, snapshot, { rosterRules: ANY_ROSTER, ...options });
const nbaTeams = () => [team('NBA', HAWKS, 'Hawks'), team('NBA', CELTICS, 'Celtics')];

function sgoTeam(teamID: string, long: string, extra: Partial<ProviderTeam> = {}): ProviderTeam {
  return { teamID, leagueID: teamID.split('_').at(-1) as string, names: { long }, aliases: [], ...extra };
}

function sgoPlayer(playerID: string, displayName: string, teamID: string | null, aliases: string[] = []): ProviderPlayer {
  return { playerID, leagueID: playerID.split('_').at(-1) as string, teamID, displayName, position: 'G', jerseyNumber: '1', aliases };
}

function snapshotOf(teams: ProviderTeam[], players: ProviderPlayer[], unread: string[] = []): ProviderSnapshot {
  const keys = [
    ...new Set(teams.map((entry) => `teams:${entry.leagueID}` as const)),
    ...teams.map((entry) => `players:${entry.teamID}` as const),
  ];
  return {
    provider: 'sgo',
    observedAt: '2026-12-24T12:00:00.000Z',
    scopes: keys.map((key) => ({ key, complete: !unread.includes(key), pages: 1, objects: 1, problem: unread.includes(key) ? 'test' : null })),
    sports: [],
    leagues: [],
    teams,
    players,
    unreadableRows: 0,
  };
}
const NBA = [sgoTeam(HAWKS, 'Atlanta Hawks'), sgoTeam(CELTICS, 'Boston Celtics')];

test('confirmed, transferred, stale and new players are told apart, and ids never change', () => {
  const stays = player('NBA', 'STAYS_PUT_1_NBA', 'Stays Put', HAWKS);
  const moves = player('NBA', 'MOVES_AWAY_1_NBA', 'Moves Away', HAWKS, {
    availability: { status: 'out' },
    headshot_url: 'https://example.test/a.png',
  });
  const gone = player('NBA', 'LEFT_LEAGUE_1_NBA', 'Left League', CELTICS);
  const baseline = baselineOf([...nbaTeams(), stays, moves, gone]);
  const before = structuredClone(baseline);
  const plan = planReferenceCatalog(
    baseline,
    snapshotOf(NBA, [
      sgoPlayer('STAYS_PUT_1_NBA', 'Stays Put', HAWKS),
      sgoPlayer('MOVES_AWAY_1_NBA', 'Moves Away', CELTICS),
      sgoPlayer('BRAND_NEW_1_NBA', 'Brand New', CELTICS),
    ]),
  );
  const nba = plan.coverage.find((row) => row.sport === 'NBA');
  assert.deepEqual(
    [nba?.read, nba?.linksConfirmed, nba?.transfers, nba?.staleLinks, nba?.linksUnverified, nba?.newPlayers],
    ['complete', 1, 1, 1, 0, 1],
  );
  assert.deepEqual(plan.changes.map((change) => change.kind), ['new-player', 'transfer']);
  const transfer = plan.changes[1];
  assert.equal(transfer?.participantId, moves.id);
  assert.deepEqual(transfer?.before, { teamExternalId: HAWKS });
  assert.equal(transfer?.input.metadata.team_external_id, CELTICS);
  // The upsert keeps what it is not sent. Sending an old copy could undo a newer injury report.
  assert.deepEqual(Object.keys(transfer?.input.metadata ?? {}).sort(), ['jersey_number', 'position', 'reference_catalog', 'team_external_id']);
  assert.deepEqual((transfer?.input.metadata.reference_catalog as { previous_teams: unknown }).previous_teams, [
    { team_external_id: HAWKS, replaced_at: '2026-12-24T12:00:00.000Z' },
  ]);
  assert.match(plan.findings.staleLinks[0]?.detail ?? '', /Kept, not changed/);
  assert.deepEqual(baseline, before, 'planning must not alter its input');
});

test('an identical second run changes nothing, and moving back keeps both earlier teams', () => {
  const baseline = baselineOf([...nbaTeams(), player('NBA', 'A_B_1_NBA', 'A B', HAWKS)]);
  const first = snapshotOf(NBA, [sgoPlayer('A_B_1_NBA', 'A B', CELTICS), sgoPlayer('C_D_1_NBA', 'C D', HAWKS)]);
  const after = projectPlan(baseline, planReferenceCatalog(baseline, first));
  assert.equal(planReferenceCatalog(after, first).changes.length, 0);
  assert.equal(planReferenceCatalog(baseline, first).snapshotHash, planReferenceCatalog(after, first).snapshotHash);

  const back = { ...snapshotOf(NBA, [sgoPlayer('A_B_1_NBA', 'A B', HAWKS)]), observedAt: '2026-12-31T00:00:00.000Z' };
  const metadata = planReferenceCatalog(after, back).changes[0]?.input.metadata.reference_catalog as {
    previous_teams: Array<{ team_external_id: string }>;
  };
  assert.deepEqual(metadata.previous_teams.map((entry) => entry.team_external_id), [HAWKS, CELTICS]);
});

test('proof fixtures are left out of every count and never matched or changed', () => {
  const fixture = player('NBA', 'proof-1', 'Fixture Person', null, { proofIssue: 'UTV2-614' });
  const nullMarker = player('NBA', 'REAL_ONE_1_NBA', 'Real One', HAWKS, { proofIssue: null });
  const plan = planReferenceCatalog(
    baselineOf([...nbaTeams(), fixture, nullMarker]),
    snapshotOf(NBA, [
      sgoPlayer('REAL_ONE_1_NBA', 'Real One', HAWKS),
      sgoPlayer('FIXTURE_PERSON_1_NBA', 'Fixture Person', HAWKS),
      sgoPlayer('proof-1', 'Fixture Person', HAWKS),
    ]),
  );
  const nba = plan.coverage.find((row) => row.sport === 'NBA');
  assert.equal(plan.proofFixturesExcluded, 1);
  assert.equal(nba?.catalogPlayers, 1);
  assert.equal(nba?.staleLinks, 0);
  assert.deepEqual(plan.changes.map((change) => change.input.externalId), ['FIXTURE_PERSON_1_NBA']);
  assert.match(plan.findings.conflicts[0]?.detail ?? '', /proof fixture/);
});

test('a roster that was not read makes links unverified, never stale', () => {
  const baseline = baselineOf([...nbaTeams(), player('NBA', 'X_Y_1_NBA', 'X Y', HAWKS)]);
  const plan = planReferenceCatalog(baseline, snapshotOf(NBA, [], [`players:${CELTICS}`]));
  const nba = plan.coverage.find((row) => row.sport === 'NBA');
  assert.deepEqual([nba?.read, nba?.staleLinks, nba?.linksUnverified], ['partial', 0, 1]);
  assert.equal(plan.findings.incompleteScopes.length, 1);
});

test('replaced provider ids keep the stored participant, team id and links', () => {
  const utah = team('NHL', 'UTAH_HOCKEY_CLUB_NHL', 'Utah Hockey Club');
  const skater = player('NHL', 'OLD_ID_1_NHL', 'Some Skater', 'UTAH_HOCKEY_CLUB_NHL');
  const plan = planReferenceCatalog(
    baselineOf([utah, skater]),
    snapshotOf(
      [sgoTeam('UTAH_MAMMOTH_NHL', 'Utah Mammoth', { aliases: ['UTAH_HOCKEY_CLUB_NHL'] })],
      [sgoPlayer('NEW_ID_1_NHL', 'Some Skater', 'UTAH_MAMMOTH_NHL', ['OLD_ID_1_NHL'])],
    ),
  );
  assert.equal(plan.changes.length, 0);
  assert.equal(plan.coverage.find((row) => row.sport === 'NHL')?.linksConfirmed, 1);
  assert.equal(plan.findings.teamIdChanged.length, 1);
  assert.equal(plan.findings.playerIdChanged.length, 1);
});

test('same names are never merged by name alone', () => {
  const known = player('NBA', 'JOHN_DOE_1_NBA', 'John Doe', HAWKS);
  const baseline = baselineOf([...nbaTeams(), known]);
  // Both returned: two different people, so the second is new.
  const both = planReferenceCatalog(
    baseline,
    snapshotOf(NBA, [sgoPlayer('JOHN_DOE_1_NBA', 'John Doe', HAWKS), sgoPlayer('JOHN_DOE_2_NBA', 'John Doe', CELTICS)]),
  );
  assert.deepEqual(both.changes.map((change) => change.input.externalId), ['JOHN_DOE_2_NBA']);
  // Only the unknown id returned: could be either, so a person decides.
  const one = planReferenceCatalog(baseline, snapshotOf(NBA, [sgoPlayer('JOHN_DOE_2_NBA', 'John Doe', CELTICS)]));
  assert.equal(one.changes.length, 0);
  assert.equal(one.findings.possibleDuplicates.length, 1);
  const nba = one.coverage.find((row) => row.sport === 'NBA');
  assert.deepEqual([nba?.staleLinks, nba?.linksUnverified], [0, 1]);
});

test('conflicting provider answers change nothing', () => {
  const a = player('NBA', 'ONE_1_NBA', 'One', HAWKS);
  const plan = planReferenceCatalog(
    baselineOf([...nbaTeams(), a, player('NBA', 'TWO_1_NBA', 'Two', HAWKS)]),
    snapshotOf(NBA, [
      sgoPlayer('ONE_1_NBA', 'One', HAWKS),
      sgoPlayer('ONE_1_NBA', 'One', CELTICS),
      sgoPlayer('MERGED_1_NBA', 'Merged', HAWKS, ['ONE_1_NBA', 'TWO_1_NBA']),
    ]),
  );
  assert.equal(plan.changes.length, 0);
  assert.equal(plan.findings.conflicts.length, 2);
});

test('provider teams never create a catalog team, and an approved map links them', () => {
  const akron = team('NCAAF', 'unit-talk:ncaaf:ncaa:5', 'University of Akron', { abbreviation: 'Akron' });
  const snapshot = snapshotOf(
    [
      sgoTeam('AKRON_OLD_NCAAF', 'Akron Zips', { names: { long: 'Akron Zips', medium: 'Zips' } }),
      sgoTeam('NOWHERE_NCAAF', 'Nowhere State'),
    ],
    [sgoPlayer('Q_B_1_NCAAF', 'Q B', 'AKRON_OLD_NCAAF')],
  );
  const baseline = baselineOf([akron]);
  const unapproved = planReferenceCatalog(baseline, snapshot);
  assert.equal(unapproved.changes.length, 0);
  assert.match(unapproved.findings.providerTeamsNotInCatalog[0]?.detail ?? '', /unit-talk:ncaaf:ncaa:5; needs approval/);
  assert.equal(unapproved.findings.noProviderTeam.length, 1);

  // A league with the collector's reviewed list takes its matches from there alone.
  const mapped = planReferenceCatalog(baseline, snapshot, { approvedTeamMap: { AKRON_OLD_NCAAF: 'unit-talk:ncaaf:ncaa:5' } });
  assert.equal(mapped.changes.length, 0);

  const hawks = planReferenceCatalog(baselineOf([team('NBA', 'our-hawks', 'Hawks')]), snapshotOf([sgoTeam(HAWKS, 'Atlanta Hawks')], [sgoPlayer('A_B_1_NBA', 'A B', HAWKS)]), {
    approvedTeamMap: { [HAWKS]: 'our-hawks' },
  });
  assert.equal(hawks.changes[0]?.input.metadata.team_external_id, 'our-hawks');
  assert.ok(hawks.changes.every((change) => change.input.participantType === 'player'));
});

test("SGO's Clippers id links players to our Clippers, and a similar unknown id links to nothing", () => {
  const ours = 'LOS_ANGELES_CLIPPERS_NBA';
  const plan = planReferenceCatalog(
    baselineOf([...nbaTeams(), team('NBA', ours, 'Clippers')]),
    snapshotOf(
      [...NBA, sgoTeam('LA_CLIPPERS_NBA', 'LA Clippers'), sgoTeam('L_A_CLIPPERS_NBA', 'LA Clippers')],
      [sgoPlayer('NEW_CLIPPER_1_NBA', 'New Clipper', 'LA_CLIPPERS_NBA'), sgoPlayer('NO_TEAM_1_NBA', 'No Team', 'L_A_CLIPPERS_NBA')],
    ),
  );
  assert.deepEqual(plan.changes.map((change) => [change.input.externalId, change.input.metadata.team_external_id]), [['NEW_CLIPPER_1_NBA', ours]]);
  assert.equal(plan.findings.catalogTeamsNotReturned.length, 0);
  assert.deepEqual(plan.findings.noProviderTeam.map((entry) => entry.key), ['NO_TEAM_1_NBA']);
});

test("a player saved under SGO's Clippers id is relinked, not counted as a transfer", () => {
  const ours = 'LOS_ANGELES_CLIPPERS_NBA';
  const baseline = baselineOf([
    ...nbaTeams(), team('NBA', ours, 'Clippers'),
    player('NBA', 'STAYED_1_NBA', 'Stayed', 'LA_CLIPPERS_NBA'), player('NBA', 'LEFT_1_NBA', 'Left', 'LA_CLIPPERS_NBA'),
  ]);
  const snapshot = snapshotOf(
    [...NBA, sgoTeam('LA_CLIPPERS_NBA', 'LA Clippers')],
    [sgoPlayer('STAYED_1_NBA', 'Stayed', 'LA_CLIPPERS_NBA'), sgoPlayer('LEFT_1_NBA', 'Left', HAWKS)],
  );
  const plan = planReferenceCatalog(baseline, snapshot);
  const by = new Map(plan.changes.map((change) => [change.input.externalId, change]));
  assert.equal(by.get('STAYED_1_NBA')?.kind, 'link-fix');
  assert.equal(by.get('STAYED_1_NBA')?.input.metadata.team_external_id, ours);
  assert.equal('reference_catalog' in (by.get('STAYED_1_NBA')?.input.metadata ?? {}), false, 'no earlier team is invented');
  assert.equal(by.get('LEFT_1_NBA')?.kind, 'transfer');
  const block = by.get('LEFT_1_NBA')?.input.metadata.reference_catalog as { previous_teams: Array<{ team_external_id: string }> };
  assert.deepEqual(block.previous_teams.map((entry) => entry.team_external_id), [ours]);
  assert.equal(planReferenceCatalog(projectPlan(baseline, plan), snapshot).changes.length, 0);
});

test('more than ten transfers in a league are held until approved', () => {
  const movers = Array.from({ length: BULK_TRANSFER_LIMIT + 1 }, (_, i) =>
    player('NBA', `P_${i}_1_NBA`, `P ${i}`, HAWKS),
  );
  const baseline = baselineOf([...nbaTeams(), ...movers]);
  const snapshot = snapshotOf(NBA, movers.map((row) => sgoPlayer(row.external_id as string, row.display_name, CELTICS)));
  const held = planReferenceCatalog(baseline, snapshot);
  assert.equal(held.changes.length, 0);
  assert.equal(held.held.length, 1);
  assert.equal(held.findings.transfers.length, 11);
  assert.equal(planReferenceCatalog(baseline, snapshot, { approvedTransferSports: ['NBA'] }).changes.length, 11);
  const ten = planReferenceCatalog(baselineOf([...nbaTeams(), ...movers.slice(1)]), snapshotOf(NBA, snapshot.players.slice(1)));
  assert.equal(ten.changes.length, 10);
});

test('missing leagues and broken links are listed on their own', () => {
  const plan = planReferenceCatalog(
    baselineOf([...nbaTeams(), player('NBA', 'LOST_1_NBA', 'Lost', 'NOT_A_TEAM_NBA'), team('NFL', 'CHICAGO_BEARS_NFL', 'Bears')]),
    snapshotOf(NBA, []),
  );
  assert.equal(plan.findings.brokenLinks.length, 1);
  const missing = Object.fromEntries(plan.findings.missingLeagues.map((entry) => [entry.sport, entry.detail]));
  assert.match(missing.NFL ?? '', /^no players; SGO league NFL/);
  assert.match(missing.Soccer ?? '', /^no teams or players; no agreed SGO league/);
  assert.equal(plan.coverage.find((row) => row.sport === 'Tennis')?.read, 'not-mapped');
});

/** All four leagues at full size, with the smallest roster each rule accepts. Every player is new except one per league. */
function fourLeagues() {
  const teams = APPROVED_SPORTS.flatMap((sport) =>
    Array.from({ length: ROSTER_RULES[sport]?.teams ?? 0 }, (_, i) => sgoTeam(`T${i}_${sport}`, `Team ${i}`)));
  const players = teams.flatMap((entry) =>
    Array.from({ length: ROSTER_RULES[entry.leagueID]?.minPlayers ?? 0 }, (_, i) => sgoPlayer(`P${i}_${entry.teamID}`, `Player ${i} ${entry.teamID}`, entry.teamID)));
  const baseline = baselineOf([
    ...teams.map((entry) => team(entry.leagueID, entry.teamID, entry.teamID)),
    ...APPROVED_SPORTS.map((sport) => player(sport, `P0_T0_${sport}`, `Player 0 T0_${sport}`, `T0_${sport}`)),
  ]);
  return { baseline, teams, players };
}

test('full rosters in all four leagues may be loaded, and the report shows every team', () => {
  const { baseline, teams, players } = fourLeagues();
  const plan = planCatalog(baseline, snapshotOf(teams, players));
  checkProductionPlan(plan);
  assert.equal(plan.held.length, 0);
  assert.equal(plan.changes.length, players.length - 4);
  assert.equal(renderReport(plan, 0).match(/^\| \w+ \| T\d+_\w+ \| yes \| \d+ \| 0 \|$/gm)?.length, 124);
});

test('the largest rosters SGO listed on 2026-12-30 are believed', () => {
  const { baseline, teams, players } = fourLeagues();
  const largest = Object.entries({ NBA: 29, NFL: 118, NHL: 36, MLB: 85 }).flatMap(([sport, count]) =>
    Array.from({ length: count - (ROSTER_RULES[sport]?.minPlayers ?? 0) }, (_, i) => sgoPlayer(`X${i}_T0_${sport}`, `Extra ${i} ${sport}`, `T0_${sport}`)));
  const plan = planCatalog(baseline, snapshotOf(teams, [...players, ...largest]));
  checkProductionPlan(plan);
  assert.equal(plan.held.length, 0);
});

/** One college league with every team SGO lists, each at the smallest size its rule accepts. */
function collegeLeague(sport: 'NCAAF' | 'NCAAB') {
  const ids = Object.entries(SGO_TEAM_IDS[sport] ?? {});
  const rule = ROSTER_RULES[sport];
  const ours = [...ids.map(([, externalId]) => externalId), ...(rule?.notListed ?? [])];
  return {
    ids,
    catalog: ours.map((externalId) => team(sport, externalId, externalId)),
    teams: ids.map(([sgoId]) => sgoTeam(sgoId, sgoId)),
    players: ids.flatMap(([sgoId]) => Array.from({ length: rule?.minPlayers ?? 0 }, (_, i) => sgoPlayer(`P${i}_${sgoId}`, `Player ${i} ${sgoId}`, sgoId))),
  };
}

test('college players link to our schools through the reviewed SGO ids, never through a name', () => {
  for (const sport of ['NCAAF', 'NCAAB'] as const) {
    const { ids, catalog, teams, players } = collegeLeague(sport);
    const baseline = baselineOf(catalog);
    // SGO also lists a team we left out on purpose. Its roster is not read and holds nothing up.
    const extra = sgoTeam(`LEFT_OUT_${sport}`, catalog[0]?.display_name ?? '');
    const snapshot = snapshotOf([...teams, extra], players, [`players:LEFT_OUT_${sport}`]);
    const plan = planCatalog(baseline, snapshot);
    const row = plan.coverage.find((entry) => entry.sport === sport);
    assert.deepEqual([row?.read, row?.teams.length, row?.newPlayers], ['complete', ROSTER_RULES[sport]?.teams, players.length], plan.held[0]?.reason);
    const byId = new Map(ids);
    for (const change of plan.changes) {
      assert.equal(change.input.metadata.team_external_id, byId.get(change.input.externalId.replace(/^P\d+_/, '')));
      assert.deepEqual([change.input.sport, change.input.league], [sport, sport]);
    }
    assert.deepEqual(plan.findings.providerTeamsNotInCatalog.map((entry) => entry.key), [`LEFT_OUT_${sport}`]);
    assert.equal(planCatalog(projectPlan(baseline, plan), snapshot).changes.length, 0);
    const [one, two] = ids as [[string, string], [string, string]];
    const swapped = planCatalog(baseline, snapshot, { approvedTeamMap: { [one[0]]: two[1], [two[0]]: one[1] } });
    assert.equal(swapped.planId, plan.planId, 'an operator map cannot override the reviewed list');
    checkPlan(plan, sport);
    assert.throws(() => checkProductionPlan(plan), new RegExp(`${sport} is not in this load`));
  }
});

test('a college league waits while its teams are not in our catalog, or one listed school was not read', () => {
  const basketball = collegeLeague('NCAAB');
  const none = planCatalog(baselineOf([]), snapshotOf(basketball.teams, basketball.players));
  assert.equal(none.changes.length, 0);
  assert.match(none.held[0]?.reason ?? '', /^NCAAB: .*\(0 teams, expected 365\)/);
  assert.throws(() => checkPlan(none, 'NCAAB'), /NCAAB: 0 teams, expected 365/);
  const most = planCatalog(baselineOf(basketball.catalog.slice(1)), snapshotOf(basketball.teams, basketball.players));
  assert.equal(most.changes.length, 0);
  assert.match(most.held[0]?.reason ?? '', /364 teams, expected 365/);

  const football = collegeLeague('NCAAF');
  const unread = planCatalog(baselineOf(football.catalog), snapshotOf(football.teams, football.players, ['players:AKRON_NCAAF']));
  assert.equal(unread.changes.length, 0);
  assert.match(unread.held[0]?.reason ?? '', /261 of 262 rosters.*unit-talk:ncaaf:ncaa:5 was not read/);
});

test('only the football schools SGO is known not to list may go unmatched, and their players are not called gone', () => {
  const { catalog, teams, players } = collegeLeague('NCAAF');
  const chicagoState = 'unit-talk:ncaaf:ncaa:136';
  const stored = [player('NCAAF', 'KEPT_1_NCAAF', 'Kept', chicagoState), player('NCAAF', 'LEFT_1_NCAAF', 'Left', 'unit-talk:ncaaf:ncaa:5'), player('NCAAF', 'P0_AKRON_NCAAF', 'Player 0 AKRON_NCAAF', 'AKRON_NCAAF')];
  const plan = planCatalog(baselineOf([...catalog, ...stored]), snapshotOf(teams, players));
  assert.equal(plan.held.length, 0);
  assert.deepEqual(plan.findings.staleLinks.map((entry) => entry.key), ['LEFT_1_NCAAF']);
  assert.equal(plan.changes.find((change) => change.input.externalId === 'P0_AKRON_NCAAF')?.kind, 'link-fix', "SGO's own id is the same school");
  const gone = planCatalog(baselineOf(catalog), snapshotOf(teams.filter((entry) => entry.teamID !== 'AKRON_NCAAF'), players));
  assert.match(gone.held[0]?.reason ?? '', /no SGO team matched unit-talk:ncaaf:ncaa:5/);
});

test('an empty, missing, thin, swollen or unread team stops its league, and nobody in it is called gone', () => {
  const { baseline, teams, players } = fourLeagues();
  const not = (...ids: string[]) => players.filter((entry) => !ids.includes(entry.teamID as string));
  const inNfl = (entry: { leagueID: string | null }) => entry.leagueID === 'NFL';
  const swollen = Array.from({ length: 120 }, (_, i) => sgoPlayer(`X${i}_T0_NFL`, `Extra ${i}`, 'T0_NFL'));
  const cases: Array<[string, ProviderSnapshot, RegExp]> = [
    ['every NFL team empty', snapshotOf(teams, players.filter((entry) => !inNfl(entry))), /T0_NFL lists 0 players, fewer than 40.*and 27 more/],
    ['one NFL team empty', snapshotOf(teams, not('T0_NFL')), /T0_NFL lists 0 players/],
    ['one player a team', snapshotOf(teams, players.filter((entry) => !inNfl(entry) || entry.playerID.startsWith('P0_'))), /T0_NFL lists 1 players/],
    ['a team not returned', snapshotOf(teams.filter((entry) => entry.teamID !== 'T0_NFL'), not('T0_NFL')), /no SGO team matched T0_NFL/],
    ['no team returned', { ...snapshotOf(teams.filter((entry) => !inNfl(entry)), not()), scopes: snapshotOf(teams, []).scopes }, /no SGO team matched T0_NFL/],
    ['a team not read', snapshotOf(teams, players, ['players:T0_NFL']), /T0_NFL was not read/],
    ['far too many players', snapshotOf(teams, [...players, ...swollen]), /T0_NFL lists 160 players, more than 150/],
    ["another team's players", snapshotOf(teams, players.map((entry) => (entry.teamID === 'T0_NFL' ? { ...entry, teamID: 'T1_NFL' } : entry))), /T0_NFL lists 0 players/],
  ];
  for (const [name, snapshot, reason] of cases) {
    const plan = planCatalog(baseline, snapshot);
    const nfl = plan.coverage.find((row) => row.sport === 'NFL');
    assert.deepEqual([nfl?.read, nfl?.staleLinks, nfl?.teams.length], ['partial', 0, 32], name);
    assert.equal(plan.changes.some((change) => change.sport === 'NFL'), false, name);
    assert.ok(plan.changes.some((change) => change.sport === 'NBA'), `${name}: other leagues still plan`);
    assert.match(plan.held.map((entry) => entry.reason).join(), reason, name);
    assert.throws(() => checkProductionPlan(plan), reason, name);
    // The import looks at the teams itself, so the word "complete" and an empty held list are not enough.
    const claimed = { ...plan, held: [], coverage: plan.coverage.map((row) => ({ ...row, read: 'complete' as const })) };
    assert.throws(() => checkProductionPlan(claimed), /T0_NFL/, name);
  }
  const short = baselineOf(baseline.participants.filter((row) => row.external_id !== 'T0_NFL'));
  assert.throws(() => checkProductionPlan(planCatalog(short, snapshotOf(teams, players))), /NFL: 31 teams, expected 32/);
});

// ── Pull, through the real command and a loopback SGO ────────────────────────

test('a pull refuses fallback keys, databases, other hosts and unapproved live use', async () => {
  assert.deepEqual(checkIsolatedEnvironment({ SGO_API_KEY: 'x' }), []);
  const out = path.join(tempDir(), 'pull');
  const args = ['pull', '--leagues', 'NBA', '--out', out, '--max-objects', '1000'];
  const cases: Array<[string[], Record<string, string>, RegExp]> = [
    [args, { ...LIMITS, SGO_API_KEY: KEY }, /add --live/],
    [[...args, '--origin', 'https://example.test'], { ...LIMITS, SGO_API_KEY: KEY }, /loopback address only/],
    [[...args, '--origin', 'http://127.0.0.1:9'], LIMITS, /SGO_API_KEY is not set/],
    [[...args, '--origin', 'http://127.0.0.1:9'], { ...LIMITS, SGO_API_KEY: KEY, SGO_API_KEY_FALLBACK: 'other-key' }, /SGO_API_KEY_FALLBACK must not be set/],
    [[...args, '--origin', 'http://127.0.0.1:9'], { ...LIMITS, SGO_API_KEY: KEY, SUPABASE_URL: 'http://db.test' }, /SUPABASE_URL must not be set/],
    [[...args, '--origin', 'http://127.0.0.1:9'], { SGO_API_KEY: KEY }, /MAX_OBJECTS_PER_MONTH must be/],
  ];
  for (const [argv, env, expected] of cases) {
    const result = await cli(argv, env);
    assert.equal(result.code, 1);
    assert.match(result.output, expected);
    assert.doesNotMatch(result.output, /fake-trial-key-value|other-key/);
  }
  assert.equal(fs.existsSync(out), false, 'a refused pull leaves nothing behind');
});

function leagueData(playersPerTeam: number, teamIds = [HAWKS, CELTICS]): FakeSgoData {
  return {
    teams: teamIds.map((teamID) => ({ teamID, leagueID: 'NBA', names: { long: teamID } })),
    players: teamIds.flatMap((teamID) =>
      Array.from({ length: playersPerTeam }, (_, i) => ({
        playerID: `${teamID}_P${i}`,
        teamID,
        leagueID: 'NBA',
        names: { display: `${teamID} ${i}` },
        jerseyNumber: i,
      })),
    ),
  };
}

test('a pull pages to the end, keeps the key out of URLs, and resumes without paying twice', async () => {
  const sgo = await startFakeSgo(leagueData(10), { pageSize: 5 });
  try {
    const dir = tempDir();
    const out = path.join(dir, 'pull');
    const args = ['pull', '--leagues', 'NBA', '--out', out, '--max-objects', '1000', '--origin', sgo.origin];
    const env = { ...LIMITS, SGO_API_KEY: KEY };
    sgo.fail(`teamID=${CELTICS}`, 500);

    const first = await cli(args, env);
    assert.equal(first.code, 2, first.output);
    assert.match(first.output, /1 unfinished reads/);
    assert.ok(sgo.requests.every((request) => !request.hadKeyInUrl && request.keyHeader === KEY));

    const sent = sgo.requests.length;
    const second = await cli(args, env);
    assert.equal(second.code, 0, second.output);
    const resumed = sgo.requests.slice(sent).map((request) => request.path);
    assert.ok(resumed.every((entry) => entry.includes('account/usage') || entry.includes(CELTICS)), resumed.join('\n'));

    const snapshot = loadSnapshot(out);
    assert.equal(snapshot.players.length, 20);
    assert.equal(new Set(snapshot.players.map((entry) => entry.playerID)).size, 20);
    assert.equal(snapshot.players[0]?.jerseyNumber, '0');
    const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    for (const entry of files) {
      assert.doesNotMatch(fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'), /fake-trial-key-value/);
    }
  } finally {
    await sgo.close();
  }
});

test('a college pull reads only the schools on the reviewed list', async () => {
  const names = ['AKRON_NCAAF', 'LEFT_OUT_NCAAF'];
  const sgo = await startFakeSgo({
    teams: names.map((teamID) => ({ teamID, leagueID: 'NCAAF', names: { long: teamID } })),
    players: names.map((teamID) => ({ playerID: `ONE_${teamID}`, teamID, leagueID: 'NCAAF', names: { display: teamID } })),
  });
  try {
    const out = path.join(tempDir(), 'pull');
    const result = await cli(['pull', '--leagues', 'NCAAF', '--out', out, '--max-objects', '1000', '--origin', sgo.origin], { ...LIMITS, SGO_API_KEY: KEY });
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /NCAAF: 1 of 2 teams read/);
    assert.deepEqual(sgo.requests.filter((request) => request.path.includes('/players')).map((request) => new URL(request.path, 'http://x').searchParams.get('teamID')), ['AKRON_NCAAF']);
    assert.equal(loadSnapshot(out).teams.length, 2, 'the team left out is still reported');
  } finally {
    await sgo.close();
  }
});

test('a 404, a refusal or an ignored filter is a failed read, and a successful empty page is a normal end', async () => {
  const pull = async (prepare: (sgo: Awaited<ReturnType<typeof startFakeSgo>>) => void) => {
    const sgo = await startFakeSgo(leagueData(5), { pageSize: 5 });
    try {
      prepare(sgo);
      const out = path.join(tempDir(), 'pull');
      const result = await cli(['pull', '--leagues', 'NBA', '--out', out, '--max-objects', '1000', '--origin', sgo.origin], { ...LIMITS, SGO_API_KEY: KEY });
      const snapshot = loadSnapshot(out);
      return { ...result, snapshot, scope: snapshot.scopes.find((entry) => entry.key === `players:${HAWKS}`), requests: sgo.requests };
    } finally {
      await sgo.close();
    }
  };
  const normal = await pull(() => undefined);
  assert.equal(normal.code, 0, normal.output);
  assert.ok(normal.requests.some((entry) => entry.path.includes('cursor=5')), 'the empty last page was asked for');
  assert.equal(normal.scope?.complete, true);

  const page = `teamID=${HAWKS}&limit=100`;
  const answer = (theirs: number, ours: number) => ({
    success: true,
    data: Array.from({ length: theirs + ours }, (_, i) => ({ playerID: `X_${i}_NBA`, teamID: i < theirs ? CELTICS : HAWKS, leagueID: 'NBA', names: { display: `X ${i}` } })),
  });
  const former = await pull((sgo) => sgo.fail(page, 200, 1, answer(1, 4)));
  assert.equal(former.code, 0, former.output);
  assert.deepEqual([former.scope?.complete, former.scope?.others], [true, 1]);
  const nba = planReferenceCatalog(baselineOf(nbaTeams()), former.snapshot).coverage.find((row) => row.sport === 'NBA');
  assert.deepEqual(nba?.teams.map((entry) => [entry.team, entry.players, entry.others]), [[HAWKS, 4, 1], [CELTICS, 6, 0]], 'a former player counts for the team they name');

  const cases: Array<[string, number, unknown, RegExp]> = [
    [`${page}&cursor=5`, 404, undefined, /players answered 404/],
    [page, 404, undefined, /players answered 404/],
    [page, 200, { success: false, data: [] }, /did not report success/],
    [page, 200, { data: [] }, /did not report success/],
    [page, 200, answer(3, 2), /ignored the filter: 3 of 5 rows are not teamID/],
  ];
  const teams = { success: true, data: [HAWKS, CELTICS, 'X_NFL'].map((teamID) => ({ teamID, leagueID: teamID.split('_').at(-1), names: {} })) };
  const mixed = await pull((sgo) => sgo.fail('/v2/teams', 200, 1, teams));
  assert.match(mixed.snapshot.scopes.find((entry) => entry.key === 'teams:NBA')?.problem ?? '', /ignored the filter: 1 of 3 rows are not leagueID/);

  for (const [match, status, body, problem] of cases) {
    const result = await pull((sgo) => sgo.fail(match, status, 1, body));
    assert.equal(result.code, 2, result.output);
    assert.equal(result.scope?.complete, false);
    assert.match(result.scope?.problem ?? '', problem);
  }
});

test('the run ceiling and the account budget both stop a pull', async () => {
  const sgo = await startFakeSgo(leagueData(120));
  try {
    const env = { ...LIMITS, SGO_API_KEY: KEY };
    const dir = tempDir();
    const pull = (name: string, max: string, extra = {}) =>
      cli(['pull', '--leagues', 'NBA', '--out', path.join(dir, name), '--max-objects', max, '--origin', sgo.origin], { ...env, ...extra });
    // The first full page leaves 105 used, so a second 100-object page cannot fit in 204.
    const ceiling = await pull('ceiling', '204');
    assert.equal(ceiling.code, 2, ceiling.output);
    assert.match(ceiling.output, /run ceiling/);
    assert.ok(loadSnapshot(path.join(dir, 'ceiling')).scopes.reduce((n, scope) => n + scope.objects, 0) <= 204);

    // 400 a month at the default 0.7 allows 280, and the count is shared between folders.
    const small = { UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH: '400' };
    await pull('one', '5000', small);
    const sent = sgo.requests.filter((request) => request.path.includes('/players')).length;
    const again = await pull('two', '5000', small);
    assert.notEqual(again.code, 0);
    assert.equal(sgo.requests.filter((request) => request.path.includes('/players')).length, sent, again.output);
  } finally {
    await sgo.close();
  }
});

test('refused access stops at once', async () => {
  const sgo = await startFakeSgo(leagueData(3));
  try {
    sgo.fail('/v2/teams', 403, 99);
    const out = path.join(tempDir(), 'pull');
    const result = await cli(
      ['pull', '--leagues', 'NBA', '--out', out, '--max-objects', '5000', '--origin', sgo.origin],
      { ...LIMITS, SGO_API_KEY: KEY },
    );
    assert.equal(result.code, 2, result.output);
    assert.equal(sgo.requests.filter((request) => request.path.includes('/teams')).length, 1);
    assert.equal(sgo.requests.filter((request) => request.path.includes('/players')).length, 0);
  } finally {
    await sgo.close();
  }
});

test('the plan command writes a report and proves its own repeat run', async () => {
  const teams = Array.from({ length: 30 }, (_, i) => `T${i}_NBA`);
  const sgo = await startFakeSgo(leagueData(15, teams));
  try {
    const dir = tempDir();
    const out = path.join(dir, 'pull');
    await cli(['pull', '--leagues', 'NBA', '--out', out, '--max-objects', '5000', '--origin', sgo.origin], { ...LIMITS, SGO_API_KEY: KEY });
    const baseline = path.join(dir, 'baseline.json');
    fs.writeFileSync(baseline, JSON.stringify(baselineOf(teams.map((id) => team('NBA', id, id)))));
    const result = await cli(['plan', '--baseline', baseline, '--snapshot', out, '--out', path.join(dir, 'plan')]);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /New players: 450\n[\s\S]*identical second run: 0/);
    assert.match(fs.readFileSync(path.join(dir, 'plan', 'report.md'), 'utf8'), /Premier League \(EPL\)/);
  } finally {
    await sgo.close();
  }
});

test('the estimate adds teams, rosters and one read per team', () => {
  assert.deepEqual(estimateLeague('NBA'), { league: 'NBA', requests: [31, 31], objects: [480, 780] });
  assert.equal(estimatePull(['NBA']).requests[0], 34);
});
