import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseParticipantRepository } from '../../../packages/db/src/runtime-repositories.js';
import { disposableCatalog } from './disposable-dataset.js';
import { seedGovernedTeams, type DisposableDatabase } from './disposable-db.js';
import { startFakeSgo } from './fixtures.js';

const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const FAKE_ACCOUNT = {
  SGO_API_KEY: 'fake-trial-key-value',
  UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '1000',
  UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: '50000',
  UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY: '500000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '250000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY: '3000000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH: '100000',
};
export const LEAGUES = ['NBA', 'NFL', 'MLB', 'NHL'] as const;

export interface CommandResult {
  code: number;
  output: string;
}

/** The real commands against a loopback SGO and a disposable database, step by step. */
export async function startRefresh(db: DisposableDatabase, dir: string, options: { pageSize?: number } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  seedGovernedTeams(db);
  const participants = new DatabaseParticipantRepository(db.connection);
  const teams = Object.fromEntries(
    await Promise.all(LEAGUES.map(async (sport) => [sport, (await participants.listByType('team', sport)).map((row) => row.external_id as string).sort()])),
  ) as Record<string, string[]>;
  const { stored, provider } = disposableCatalog(teams);
  for (let i = 0; i < stored.length; i += 200) await participants.upsertManyByExternalId(stored.slice(i, i + 200));
  const sgo = await startFakeSgo(provider, options);

  const run = (args: string[], env: Record<string, string>) =>
    new Promise<CommandResult>((done) => {
      execFile(
        process.execPath,
        ['--import', 'tsx', CLI, ...args],
        { cwd: REPO, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } },
        (error, stdout, stderr) => done({ code: error ? Number(error.code ?? 1) : 0, output: `${stdout}${stderr}` }),
      );
    });
  const database = {
    REFERENCE_CATALOG_TEST_PG: process.env.REFERENCE_CATALOG_TEST_PG ?? '',
    SUPABASE_URL: db.connection.url,
    SUPABASE_SERVICE_ROLE_KEY: db.connection.key,
  };
  const at = (name: string) => path.join(dir, name);
  const planFile = (name: string) => path.join(at(name), 'plan.json');
  const readPlan = (name: string) => JSON.parse(fs.readFileSync(planFile(name), 'utf8')) as import('./planner.js').CatalogPlan;
  return {
    participants,
    sgo,
    close: () => sgo.close(),
    pull: (maxObjects = 20_000) =>
      run(['pull', '--leagues', LEAGUES.join(','), '--out', at('pull'), '--max-objects', String(maxObjects), '--origin', sgo.origin], FAKE_ACCOUNT),
    /** Exports what is stored now and plans against it. Neither step writes to the database. */
    plan: async (name: string, extra: string[] = []) => {
      const exported = await run(['export', '--out', at(`${name}.baseline.json`)], database);
      if (exported.code !== 0) throw new Error(exported.output);
      const planned = await run(['plan', '--baseline', at(`${name}.baseline.json`), '--snapshot', at('pull'), '--out', at(name), ...extra], {});
      if (planned.code !== 0) throw new Error(planned.output);
      return readPlan(name);
    },
    readPlan,
    import: (name: string, expect = readPlan(name).planId) =>
      run(['import', '--baseline', at(`${name}.baseline.json`), '--plan', planFile(name), '--expect', expect, '--journal', at('journal')], database),
    rollback: (file: string) => run(['rollback', '--undo', file], database),
  };
}
