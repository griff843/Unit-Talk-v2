import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { resolveSgoUsagePolicy } from '../../../apps/ingestor/src/provider-ingestion-policy.js';
import { SgoUsageBudget } from '../../../apps/ingestor/src/sgo-usage-budget.js';
import { createDatabaseClientFromConnection } from '../../../packages/db/src/client.js';
import { DatabaseParticipantRepository } from '../../../packages/db/src/runtime-repositories.js';
import { markDisposableDatabase, openDisposableDatabase } from './disposable-db.js';
import { estimatePull } from './estimate.js';
import { createFileBudgetStore } from './file-budget-store.js';
import { importPlan, rollbackImport, type Journal } from './importer.js';
import { planReferenceCatalog, projectPlan, type CatalogPlan } from './planner.js';
import { renderReport } from './report.js';
import { checkProductionPlan, checkUndoLeagues, exportProductionBaseline, journalFromPlan, playedSince, productionClient, productionConnection, rollbackProduction, summarizeUndo } from './production.js';
import { checkIsolatedEnvironment, loadSnapshot, pullReferenceSnapshot } from './sgo-reference-source.js';
import { SGO_LEAGUE_BY_SPORT, type CatalogBaseline } from './types.js';

const USAGE = `Reference catalog refresh. estimate, pull and plan never write to a database.
import and rollback write only to a loopback database marked disposable.
The production- commands run only in the roster-load workflow, started by hand from main.
Only mark-disposable adds that mark, once, to a new database with no players or picks.

  estimate --leagues NBA,NHL
  pull     --leagues NBA,NHL --out <dir> --max-objects <n> --live
  plan     --baseline <file> --snapshot <dir> --out <dir> [--team-map <file>] [--approve-transfers NBA]
  mark-disposable
  export   --out <file>
  import   --baseline <file> --plan <plan.json> --expect <plan id> --journal <dir>
  rollback --undo <journal file>
  production-export   --out <file>
  production-import   --leagues <load> --baseline <file> --plan <plan.json> --expect <plan id> --journal <dir>
  production-rollback --leagues <load> --baseline <file> --plan <plan.json> --expect <plan id>
`;

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      leagues: { type: 'string' },
      out: { type: 'string' },
      'max-objects': { type: 'string' },
      live: { type: 'boolean', default: false },
      origin: { type: 'string' },
      budget: { type: 'string' },
      baseline: { type: 'string' },
      snapshot: { type: 'string' },
      'team-map': { type: 'string' },
      'approve-transfers': { type: 'string' },
      plan: { type: 'string' },
      expect: { type: 'string' },
      journal: { type: 'string' },
      undo: { type: 'string' },
    },
  });
  const need = (name: 'out' | 'baseline' | 'snapshot' | 'leagues' | 'max-objects' | 'plan' | 'expect' | 'journal' | 'undo') => {
    const value = values[name];
    if (!value) throw new Error(`--${name} is required`);
    return value;
  };
  const leagues = () => {
    const list = need('leagues').split(',').map((league) => league.trim());
    const known = Object.values(SGO_LEAGUE_BY_SPORT);
    const unknown = list.filter((league) => !known.includes(league));
    if (unknown.length > 0) throw new Error(`unknown league ${unknown.join(', ')}; use ${known.join(', ')}`);
    return [...new Set(list)];
  };

  const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;

  if (positionals[0] === 'estimate') {
    const estimate = estimatePull(leagues());
    for (const row of estimate.rows) {
      console.log(`${row.league}: ${row.requests.join('-')} requests, ${row.objects.join('-')} objects`);
    }
    console.log(`total: ${estimate.requests.join('-')} requests, ${estimate.objects.join('-')} objects (assumed roster sizes)`);
    return;
  }

  if (positionals[0] === 'pull') {
    // Only a loopback origin may replace SGO, so the key can go nowhere else.
    const fake = values.origin !== undefined;
    if (fake && !['127.0.0.1', '[::1]'].includes(new URL(values.origin as string).hostname)) {
      throw new Error('--origin accepts a loopback address only');
    }
    if (!fake && !values.live) throw new Error('this would call SGO and use quota; add --live once it is approved');
    const problems = checkIsolatedEnvironment(process.env);
    const { policy, errors } = resolveSgoUsagePolicy(process.env);
    if (problems.length + errors.length > 0 || !policy) {
      throw new Error(`pull refused:\n- ${[...problems, ...errors].join('\n- ')}`);
    }
    const maxObjects = Number(need('max-objects'));
    if (!Number.isSafeInteger(maxObjects) || maxObjects <= 0) throw new Error('--max-objects must be a positive whole number');
    const outDir = path.resolve(need('out'));
    // Shared by every pull with this key: a new output folder must not reset the count.
    const budgetFile = values.budget ?? path.join(path.dirname(outDir), 'sgo-trial-budget.json');
    const store = createFileBudgetStore(budgetFile);
    const owner = randomUUID();
    const budget = new SgoUsageBudget({ policy, store, owner, logger: console });
    try {
      const snapshot = await pullReferenceSnapshot({
        apiKey: (process.env.SGO_API_KEY as string).trim(),
        budget,
        sgoLeagues: leagues(),
        maxObjects,
        outDir,
        ...(values.origin ? { origin: values.origin } : {}),
        log: (line) => console.log(line),
      });
      const unfinished = snapshot.scopes.filter((scope) => !scope.complete);
      console.log(
        `${snapshot.teams.length} teams, ${snapshot.players.length} player rows, ${snapshot.scopes.reduce((n, s) => n + s.objects, 0)} objects, ${unfinished.length} unfinished reads`,
      );
      if (unfinished.length > 0) process.exitCode = 2;
    } finally {
      if ((await store.load())?.owner === owner) store.release();
    }
    return;
  }

  if (positionals[0] === 'plan') {
    const baseline = read(need('baseline')) as CatalogBaseline;
    const snapshot = loadSnapshot(need('snapshot'));
    const options = {
      ...(values['team-map'] ? { approvedTeamMap: read(values['team-map']) as Record<string, string> } : {}),
      approvedTransferSports: values['approve-transfers']?.split(',') ?? [],
    };
    const plan = planReferenceCatalog(baseline, snapshot, options);
    const second = planReferenceCatalog(projectPlan(baseline, plan), snapshot, options);
    const outDir = need('out');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
    const report = renderReport(plan, second.changes.length);
    fs.writeFileSync(path.join(outDir, 'report.md'), report);
    console.log(report.split('\n').slice(0, 28).join('\n'));
    if (second.changes.length > 0) throw new Error('the plan is not repeatable: a second run would change rows again');
    return;
  }

  if (positionals[0] === 'mark-disposable') {
    markDisposableDatabase(process.env);
    console.log('marked disposable');
    return;
  }

  if (positionals[0] === 'export') {
    const file = need('out');
    fs.writeFileSync(file, JSON.stringify((await openDisposableDatabase(process.env)).exportBaseline()));
    return;
  }

  if (positionals[0] === 'import') {
    const db = await openDisposableDatabase(process.env);
    const result = await importPlan({
      baseline: read(need('baseline')) as CatalogBaseline,
      plan: read(need('plan')) as CatalogPlan,
      expectedPlanId: need('expect'),
      participants: new DatabaseParticipantRepository(db.connection),
      rollback: (journal) => rollbackImport(db, journal),
      playedSince: (ids, since) => playedSince(createDatabaseClientFromConnection(db.connection), ids, since),
      journalDir: need('journal'),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (positionals[0] === 'rollback') {
    const result = rollbackImport(await openDisposableDatabase(process.env), read(need('undo')) as Journal);
    console.log(JSON.stringify(result, null, 2));
    if (result.kept.length > 0) process.exitCode = 2;
    return;
  }

  if (positionals[0] === 'production-export') {
    const file = need('out');
    const baseline = await exportProductionBaseline(productionClient(process.env));
    fs.writeFileSync(file, JSON.stringify(baseline));
    console.log(`${baseline.participants.length} teams and players read`);
    return;
  }

  if (positionals[0] === 'production-import') {
    const connection = productionConnection(process.env);
    const client = productionClient(process.env);
    const plan = read(need('plan')) as CatalogPlan;
    checkProductionPlan(plan, need('leagues'));
    const result = await importPlan({
      baseline: read(need('baseline')) as CatalogBaseline,
      plan,
      expectedPlanId: need('expect'),
      participants: new DatabaseParticipantRepository(connection),
      rollback: (journal) => rollbackProduction(client, journal),
      playedSince: (ids, since) => playedSince(client, ids, since),
      journalDir: need('journal'),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (positionals[0] === 'production-rollback') {
    const client = productionClient(process.env);
    const plan = read(need('plan')) as CatalogPlan;
    checkUndoLeagues(plan, need('leagues'));
    const journal = journalFromPlan(read(need('baseline')) as CatalogBaseline, plan, need('expect'));
    const result = await rollbackProduction(client, journal);
    console.log(JSON.stringify(summarizeUndo(result), null, 2));
    if (result.kept.length > 0) process.exitCode = 2;
    return;
  }

  console.log(USAGE);
  process.exitCode = positionals.length > 0 ? 1 : 0;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
