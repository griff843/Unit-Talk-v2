import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import YAML from 'yaml';
import type { UnitTalkSupabaseClient } from '../../../packages/db/src/client.js';
import { hashOf, type CatalogPlan } from './planner.js';
import { checkProductionPlan as checkPlan, checkUndoLeagues, exportProductionBaseline, journalFromPlan, PRODUCTION_LOADS, PRODUCTION_URL, productionConnection, rollbackProduction, summarizeUndo } from './production.js';
import { ROSTER_RULES, type CatalogBaseline } from './types.js';

const HOSTED = {
  GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
  SUPABASE_URL: PRODUCTION_URL, SUPABASE_SERVICE_ROLE_KEY: 'k',
};

const FOUR = 'NBA,NFL,NHL,MLB';
const APPROVED_SPORTS = FOUR.split(',');
const checkProductionPlan = (plan: CatalogPlan) => checkPlan(plan, FOUR);

type Row = Record<string, unknown>;

/** The few client calls production.ts makes, over plain rows. `delete` does not exist, so using it fails. */
function fakeClient(tables: Record<string, Row[]>, beforeUpdate: () => void = () => {}, afterRead: (table: string) => void = () => {}) {
  const from = (table: string) => {
    let most = Infinity;
    let rows = () => tables[table] ?? [];
    let change: Row | null = null;
    const narrow = (keep: (row: Row) => boolean) => {
      const previous = rows;
      rows = () => previous().filter(keep);
      return query;
    };
    const query = {
      select: () => {
        if (!change) return query;
        beforeUpdate();
        const hit = rows();
        for (const row of hit) Object.assign(row, change);
        return Promise.resolve({ data: hit, error: null });
      },
      update: (values: Row) => { change = values; return query; },
      order: () => query,
      limit: (count: number) => { most = count; return query; },
      gt: (key: string, value: string) => narrow((row) => String(row[key]) > value),
      in: (key: string, values: unknown[]) => narrow((row) => values.includes(row[key])),
      eq: (key: string, value: unknown) => narrow((row) => row[key] === value),
      then: (done: (reply: unknown) => unknown) => {
        const data = structuredClone(rows().slice(0, most));
        afterRead(table);
        return Promise.resolve({ data, error: null }).then(done);
      },
    };
    return query;
  };
  return { from } as unknown as UnitTalkSupabaseClient;
}

test('production opens only from the hand-started workflow on main, for the one project', () => {
  assert.equal(productionConnection(HOSTED).url, PRODUCTION_URL);
  for (const [name, value] of [
    ['GITHUB_ACTIONS', undefined], ['GITHUB_EVENT_NAME', 'schedule'], ['GITHUB_EVENT_NAME', 'pull_request'],
    ['GITHUB_REF', 'refs/heads/other'], ['SUPABASE_URL', 'https://other.supabase.co'], ['SUPABASE_SERVICE_ROLE_KEY', ''],
  ] as const) {
    assert.throws(() => productionConnection({ ...HOSTED, [name]: value }), /refused/, `${name}=${value}`);
  }
});

test('the catalog is read past one page, teams and players only', async () => {
  const participants = Array.from({ length: 2300 }, (_, i) => ({ id: String(i).padStart(5, '0'), participant_type: i % 10 === 0 ? 'league' : 'player' }));
  const baseline = await exportProductionBaseline(fakeClient({ participants, sports: [{ id: 'NBA' }], leagues: [] }));
  assert.equal(baseline.participants.length, 2070);
  assert.equal(baseline.sports.length, 1);
});

test('a player added while the catalog is being read hides no other player', async () => {
  const participants = Array.from({ length: 1500 }, (_, i) => ({ id: String(i + 10).padStart(5, '0'), participant_type: 'player' }));
  const known = participants.map((row) => row.id);
  let added = false;
  const client = fakeClient({ participants }, undefined, (table) => {
    if (table !== 'participants' || added) return;
    added = true;
    participants.unshift({ id: '00001', participant_type: 'player' });
    participants.splice(500, 1);
  });
  const read = (await exportProductionBaseline(client)).participants.map((row) => row.id);
  assert.deepEqual(read, known);
});

test('only a full read of the four approved leagues, with nothing held, may be imported', () => {
  const teams = (sport: string) =>
    Array.from({ length: ROSTER_RULES[sport]?.teams ?? 0 }, (_, i) => ({ team: `T${i}_${sport}`, providerTeam: `T${i}_${sport}`, read: true, players: ROSTER_RULES[sport]?.minPlayers, others: 0 }));
  const plan = (extra: Partial<CatalogPlan> = {}, read = 'complete') =>
    ({ changes: [], held: [], coverage: APPROVED_SPORTS.map((sport) => ({ sport, teams: teams(sport), read: sport === 'NFL' ? read : 'complete' })), ...extra }) as unknown as CatalogPlan;
  checkProductionPlan(plan());
  assert.throws(() => checkProductionPlan(plan({}, 'partial')), /NFL rosters were not all read \(partial\)/);
  assert.throws(() => checkProductionPlan(plan({ coverage: [] })), /NBA rosters were not all read \(missing\)/);
  assert.throws(() => checkProductionPlan(plan({ held: [{ transfers: [], reason: 'NBA: waits' }] })), /held: NBA: waits/);
  const older = APPROVED_SPORTS.map((sport) => ({ sport, read: 'complete' })) as unknown as CatalogPlan['coverage'];
  assert.throws(() => checkProductionPlan(plan({ coverage: older })), /NHL: 0 teams, expected 32/, 'a plan without team counts proves nothing');
  assert.throws(() => checkProductionPlan(plan({ changes: [{ sport: 'WNBA' }] as unknown as CatalogPlan['changes'] })), /WNBA is not in this load/);
});

test('a college league loads on its own, only under its own name, and an undo keeps to the named leagues', () => {
  const plan = (sport: 'NCAAF' | 'NCAAB', count = 1, players = ROSTER_RULES[sport]?.minPlayers) => ({
    held: [], changes: Array.from({ length: count }, () => ({ sport })),
    coverage: [{ sport, read: 'complete', teams: Array.from({ length: ROSTER_RULES[sport]?.teams ?? 0 }, (_, i) => ({ team: `T${i}`, providerTeam: `T${i}`, read: true, players, others: 0 })) }],
  }) as unknown as CatalogPlan;
  checkPlan(plan('NCAAF', 33_000), 'NCAAF');
  checkPlan(plan('NCAAB'), 'NCAAB');
  assert.throws(() => checkPlan(plan('NCAAF'), FOUR), /NCAAF is not in this load[\s\S]*NBA rosters were not all read \(missing\)/);
  assert.throws(() => checkPlan(plan('NCAAF'), 'NCAAB'), /NCAAF is not in this load/);
  assert.throws(() => checkPlan(plan('NCAAF', 45_001), 'NCAAF'), /45001 changes is more/);
  assert.throws(() => checkPlan(plan('NCAAB', 1, 0), 'NCAAB'), /NCAAB: T0 lists 0 players/);
  for (const other of ['NCAAF,NCAAB', 'WNBA', 'constructor', '']) assert.throws(() => checkPlan(plan('NCAAF'), other), /is not one of/);
  checkUndoLeagues(plan('NCAAF'), 'NCAAF');
  assert.throws(() => checkUndoLeagues(plan('NCAAF'), FOUR), /NCAAF is not in this load/);
});

test('an undo is rebuilt from the plan run, and only for the plan that was named', () => {
  const change = (externalId: string, participantId: string | null) => ({
    kind: 'transfer', sport: 'NBA', participantId, before: null,
    input: { externalId, metadata: { team_external_id: 'NEW', position: 'G' } },
  });
  const changes = [change('MOVED', '1'), change('CREATED', null)] as unknown as CatalogPlan['changes'];
  const plan = { planId: hashOf(changes), observedAt: 'then', changes } as unknown as CatalogPlan;
  const baseline = { participants: [{ id: '1', metadata: { team_external_id: 'OLD', availability: 'out' } }] } as unknown as CatalogBaseline;
  assert.deepEqual(journalFromPlan(baseline, plan, plan.planId).rows, [
    { externalId: 'MOVED', id: '1', before: { team_external_id: 'OLD' }, after: { team_external_id: 'NEW', position: 'G' } },
    { externalId: 'CREATED', id: null, before: null, after: { team_external_id: 'NEW', position: 'G' } },
  ]);
  assert.throws(() => journalFromPlan(baseline, plan, 'other'), /refused: this plan is/);
  assert.throws(() => journalFromPlan(baseline, { ...plan, changes: changes.slice(1) }, plan.planId), /refused: this plan is/);
  assert.throws(() => journalFromPlan({ participants: [] } as unknown as CatalogBaseline, plan, plan.planId), /MOVED is not in the baseline/);
});

const journal = {
  planId: 'p', startedAt: 'now',
  rows: [
    { externalId: 'MOVED', id: '1', before: { team_external_id: 'OLD' }, after: { team_external_id: 'NEW', position: 'G' } },
    { externalId: 'EDITED', id: '2', before: { team_external_id: 'OLD' }, after: { team_external_id: 'NEW' } },
    { externalId: 'UNREACHED', id: '3', before: { team_external_id: 'OLD' }, after: { team_external_id: 'NEW' } },
    { externalId: 'CREATED', id: null, before: null, after: { team_external_id: 'NEW' } },
  ],
};
const stored = () => [
  { id: '1', external_id: 'MOVED', updated_at: 'v1', metadata: { team_external_id: 'NEW', position: 'G', availability: { status: 'out' } } },
  { id: '2', external_id: 'EDITED', updated_at: 'v1', metadata: { team_external_id: 'THIRD' } },
  { id: '3', external_id: 'UNREACHED', updated_at: 'v1', metadata: { team_external_id: 'OLD' } },
  { id: '4', external_id: 'CREATED', updated_at: 'v1', metadata: { team_external_id: 'NEW' } },
];

test('an undo restores imported details, keeps newer ones, and never deletes a player', async () => {
  const participants = stored();
  const result = await rollbackProduction(fakeClient({ participants }), journal);
  assert.deepEqual(result, { restored: 1, removed: 0, kept: ['EDITED'], createdLeft: 1 });
  assert.deepEqual(participants[0]?.metadata, { team_external_id: 'OLD', availability: { status: 'out' } });
  assert.equal(participants.length, 4);
  const again = await rollbackProduction(fakeClient({ participants }), journal);
  assert.deepEqual({ restored: again.restored, kept: again.kept }, { restored: 0, kept: ['EDITED'] }, 'repeating an undo changes nothing');
});

test('an undo leaves a player the import skipped with the team the collector stored', async () => {
  // The collector made the planned move first, so the import never stamped this row.
  const skipped = { team_external_id: 'NEW', availability: { status: 'out' } };
  const participants = [{ id: '1', external_id: 'MOVED', updated_at: 'v1', metadata: { ...skipped } }];
  const after = { team_external_id: 'NEW', reference_catalog: { observed_at: 'then' } };
  const result = await rollbackProduction(fakeClient({ participants }), { planId: 'p', startedAt: 'then', rows: [{ externalId: 'MOVED', id: '1', before: { team_external_id: 'OLD' }, after }] });
  assert.deepEqual([result.restored, result.kept], [0, ['MOVED']]);
  assert.deepEqual(participants[0]?.metadata, skipped);
});

test('details filled later for a skipped player who changed teams are not undone', async () => {
  const input = { externalId: 'FILLED', metadata: { jersey_number: '1' } };
  const changes = [{ kind: 'detail-fill', sport: 'NBA', participantId: '1', before: null, input }] as unknown as CatalogPlan['changes'];
  const plan = { planId: hashOf(changes), observedAt: 'then', changes } as unknown as CatalogPlan;
  const baseline = { participants: [{ id: '1', metadata: { team_external_id: 'OLD', jersey_number: null } }] } as unknown as CatalogBaseline;
  const undo = async (team: string) => {
    const participants = [{ id: '1', external_id: 'FILLED', updated_at: 'v1', metadata: { team_external_id: team, jersey_number: '1' } }];
    const result = await rollbackProduction(fakeClient({ participants }), journalFromPlan(baseline, plan, plan.planId));
    return [result.restored, result.kept.length, participants[0]?.metadata.jersey_number];
  };
  assert.deepEqual(await undo('NEW'), [0, 1, '1']);
  assert.deepEqual(await undo('OLD'), [1, 0, null]);
});

test('the public log names only a few of the players an undo kept', () => {
  const kept = Array.from({ length: 50 }, (_, i) => `P${i}`);
  const summary = summarizeUndo({ restored: 0, removed: 0, kept });
  assert.equal(summary.kept, 50);
  assert.equal(summary.keptExamples.length, 10);
});

test('an undo does not overwrite a row that changes while it is being restored', async () => {
  const participants = stored();
  const result = await rollbackProduction(fakeClient({ participants }, () => { (participants[0] as Row).updated_at = 'v2'; }), journal);
  assert.equal(result.restored, 0);
  assert.deepEqual(result.kept, ['MOVED', 'EDITED']);
});

test('the workflow starts only by hand, seals what it keeps, and never shares the SGO key with the database', () => {
  const text = fs.readFileSync(new URL('../../../.github/workflows/roster-load.yml', import.meta.url), 'utf8');
  const workflow = YAML.parse(text) as {
    on: { workflow_dispatch: { inputs: { leagues: { options: string[]; default: string } } } };
    concurrency: { group: string };
    jobs: { roster: { name: string; environment: string; steps: Array<{ name?: string; if?: string; run?: string; uses?: string; env?: Record<string, string>; with?: Record<string, string> }> } };
  };
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.jobs.roster.environment, 'production');
  assert.notEqual(workflow.concurrency.group, 'production-deploy');
  const { leagues } = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(leagues.options, Object.keys(PRODUCTION_LOADS));
  assert.equal(leagues.default, FOUR);
  assert.match(workflow.jobs.roster.name, /inputs\.leagues/, 'whoever approves a run sees its leagues');
  const { steps } = workflow.jobs.roster;
  const pull = steps.find((step) => step.run?.includes(' pull '))?.run ?? '';
  for (const load of leagues.options) assert.match(pull, new RegExp(`^ *${load}\\) MAX_OBJECTS=\\d+ ;;$`, 'm'));
  for (const step of steps) {
    const names = Object.keys(step.env ?? {});
    assert.ok(!(names.includes('SGO_API_KEY') && names.includes('SUPABASE_SERVICE_ROLE_KEY')), step.name);
    if (step.run?.includes('production-import')) assert.equal(step.if, "inputs.action == 'import'");
    if (step.run?.includes('production-rollback')) assert.equal(step.if, "inputs.action == 'undo'");
    if (step.uses?.startsWith('actions/download-artifact')) assert.equal(step.with?.name, 'roster-plan', 'an undo never depends on the import run');
    if (step.uses?.startsWith('actions/upload-artifact')) assert.match(step.with?.path ?? '', /\/sealed\.bin$/);
    assert.doesNotMatch(step.run ?? '', /\$\{\{/, 'inputs reach a script only as environment values');
  }
});
