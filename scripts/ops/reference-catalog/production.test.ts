import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import YAML from 'yaml';
import type { UnitTalkSupabaseClient } from '../../../packages/db/src/client.js';
import type { CatalogPlan } from './planner.js';
import { APPROVED_SPORTS, checkProductionPlan, exportProductionBaseline, PRODUCTION_URL, productionConnection, rollbackProduction } from './production.js';

const HOSTED = {
  GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
  SUPABASE_URL: PRODUCTION_URL, SUPABASE_SERVICE_ROLE_KEY: 'k',
};

type Row = Record<string, unknown>;

/** The few client calls production.ts makes, over plain rows. `delete` does not exist, so using it fails. */
function fakeClient(tables: Record<string, Row[]>, beforeUpdate: () => void = () => {}) {
  const from = (table: string) => {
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
      in: (key: string, values: unknown[]) => narrow((row) => values.includes(row[key])),
      eq: (key: string, value: unknown) => narrow((row) => row[key] === value),
      range: async (start: number, end: number) => ({ data: rows().slice(start, end + 1), error: null }),
      maybeSingle: async () => ({ data: structuredClone(rows()[0] ?? null), error: null }),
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
  const participants = Array.from({ length: 2300 }, (_, i) => ({ id: String(i), participant_type: i % 10 === 0 ? 'league' : 'player' }));
  const baseline = await exportProductionBaseline(fakeClient({ participants, sports: [{ id: 'NBA' }], leagues: [] }));
  assert.equal(baseline.participants.length, 2070);
  assert.equal(baseline.sports.length, 1);
});

test('only a full read of the four approved leagues, with nothing held, may be imported', () => {
  const plan = (extra: Partial<CatalogPlan> = {}, read = 'complete') =>
    ({ changes: [], held: [], coverage: APPROVED_SPORTS.map((sport) => ({ sport, read: sport === 'NFL' ? read : 'complete' })), ...extra }) as unknown as CatalogPlan;
  checkProductionPlan(plan());
  assert.throws(() => checkProductionPlan(plan({}, 'partial')), /NFL rosters were not all read \(partial\)/);
  assert.throws(() => checkProductionPlan(plan({ coverage: [] })), /NBA rosters were not all read \(missing\)/);
  assert.throws(() => checkProductionPlan(plan({ held: [{ transfers: [], reason: 'NBA: waits' }] })), /held: NBA: waits/);
  assert.throws(() => checkProductionPlan(plan({ changes: [{ sport: 'WNBA' }] as unknown as CatalogPlan['changes'] })), /WNBA is not approved/);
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
    on: Record<string, unknown>;
    concurrency: { group: string };
    jobs: { roster: { environment: string; steps: Array<{ name?: string; if?: string; run?: string; uses?: string; env?: Record<string, string>; with?: Record<string, string> }> } };
  };
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.jobs.roster.environment, 'production');
  assert.notEqual(workflow.concurrency.group, 'production-deploy');
  const { steps } = workflow.jobs.roster;
  for (const step of steps) {
    const names = Object.keys(step.env ?? {});
    assert.ok(!(names.includes('SGO_API_KEY') && names.includes('SUPABASE_SERVICE_ROLE_KEY')), step.name);
    if (step.run?.includes('production-import')) assert.equal(step.if, "inputs.action == 'import'");
    if (step.run?.includes('production-rollback')) assert.equal(step.if, "inputs.action == 'undo'");
    if (step.uses?.startsWith('actions/upload-artifact')) assert.match(step.with?.path ?? '', /\/sealed\.bin$/);
    assert.doesNotMatch(step.run ?? '', /\$\{\{/, 'inputs reach a script only as environment values');
  }
});
