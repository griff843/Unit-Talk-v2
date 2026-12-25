/**
 * Proves a migration that only replaces one CHECK constraint refuses unless the
 * live constraint is exactly the expected one.
 *
 * migration-precondition-drill.ts seeds an object that must not exist yet, so it
 * cannot exercise a migration that creates no table or function. Here the
 * precondition is the opposite: the constraint must exist, in exactly one form.
 *
 * Like the participant seed drill, a migration is recognised by its exact
 * repository path. No SQL marker can opt a migration in, and a recognised
 * migration counts as drilled only if every assertion below passes.
 *
 * It needs a disposable loopback database: it alters the constraint, forces
 * failures and inserts synthetic rows.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizePgDumpSchemaDump } from './schema-roundtrip-hash.js';

const TABLE = 'public.pick_promotion_history';
const CONSTRAINT = 'pick_promotion_history_override_action_check';
const COLUMN = 'override_action';
const BEFORE = [
  'force_promote',
  'suppress_from_best_bets',
  'suppress_from_trader_insights',
] as const;

/** Exact repository paths only. Each entry states the one change it may make. */
export const CHECK_SWAP_MIGRATIONS = {
  'supabase/migrations/20261222090000_work_2026122292_allow_suppress_override.sql':
    {
      down: 'db/migrations-rollback/20261222090000_work_2026122292_allow_suppress_override.down.sql',
      added: 'suppress',
    },
} as const;

/** SQLSTATE the guard must raise: object_not_in_prerequisite_state. */
const REFUSED = '55000';
const CHECK_VIOLATION = '23514';

export interface SwapSpec {
  readonly down: string;
  readonly added: string;
}

export function recognizeCheckSwap(file: string): SwapSpec | null {
  return (
    Object.entries(CHECK_SWAP_MIGRATIONS).find(
      ([candidate]) => candidate === file,
    )?.[1] ?? null
  );
}

export function assertDisposableDsn(dsn: string): void {
  const url = new URL(dsn);
  assert.ok(
    ['postgres:', 'postgresql:'].includes(url.protocol),
    'Postgres DSN required',
  );
  assert.ok(
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname),
    'only loopback scratch Postgres is permitted',
  );
  assert.match(
    url.pathname,
    /^\/check_swap_drill_[a-z0-9_]+$/,
    'disposable database name required',
  );
  assert.equal(url.search, '', 'DSN query overrides are prohibited');
}

interface Result {
  readonly ok: boolean;
  readonly stdout: string;
  readonly sqlstate: string | null;
  readonly stderr: string;
}

function run(dsn: string, args: string[]): Result {
  try {
    const stdout = execFileSync(
      'psql',
      [
        dsn,
        '-X',
        '-qAt',
        '-v',
        'ON_ERROR_STOP=1',
        '-v',
        'VERBOSITY=verbose',
        ...args,
      ],
      { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { ok: true, stdout: stdout.trim(), sqlstate: null, stderr: '' };
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? String(error);
    return {
      ok: false,
      stdout: '',
      sqlstate: /ERROR:\s+([0-9A-Z]{5}):/.exec(stderr)?.[1] ?? null,
      stderr,
    };
  }
}

function must(dsn: string, sql: string): string {
  const result = run(dsn, ['-c', sql]);
  if (!result.ok) throw new Error(`drill setup failed: ${result.stderr}`);
  return result.stdout;
}

/**
 * Whole database (settings, schema, grants and every row) plus what the server
 * shares between databases, such as roles, so nothing can change unseen.
 */
function snapshot(dsn: string): string {
  const dump = (command: string, args: string[]) =>
    normalizePgDumpSchemaDump(
      execFileSync(command, args, {
        encoding: 'utf8',
        timeout: 60_000,
        maxBuffer: 256 * 1024 * 1024,
      }),
    );
  return [
    dump('pg_dumpall', ['--globals-only', '-d', dsn]),
    dump('pg_dump', [dsn, '--create', '--inserts']),
  ].join('\n');
}

function definition(dsn: string): string {
  return must(
    dsn,
    `SELECT pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = '${TABLE}'::regclass AND conname = '${CONSTRAINT}'`,
  );
}

function expression(values: readonly string[]): string {
  return `CHECK (${COLUMN} IS NULL OR ${COLUMN} = ANY (ARRAY[${values
    .map((value) => `'${value}'::text`)
    .join(', ')}]))`;
}

function expectedDefinition(values: readonly string[]): string {
  return `CHECK (((${COLUMN} IS NULL) OR (${COLUMN} = ANY (ARRAY[${values
    .map((value) => `'${value}'::text`)
    .join(', ')}]))))`;
}

const DROP = `ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CONSTRAINT};`;
const add = (values: readonly string[], suffix = '') =>
  `ALTER TABLE ${TABLE} ADD CONSTRAINT ${CONSTRAINT} ${expression(values)} ${suffix};`;

/** Foreign keys are skipped for the synthetic row; CHECK constraints are not. */
function insertSql(action: string | null): string {
  return `SET session_replication_role = replica;
    INSERT INTO ${TABLE} (pick_id, target, status, version, decided_at, decided_by, ${COLUMN})
    VALUES (gen_random_uuid(), 'best-bets', 'eligible', 'check-swap-drill', now(), 'check-swap-drill',
            ${action === null ? 'NULL' : `'${action}'`});`;
}

export function runCheckSwapDrill(
  dsn: string,
  up: string,
  down: string,
  added: string,
): string[] {
  assertDisposableDsn(dsn);
  const cases: string[] = [];
  const after = [...BEFORE, added];
  const pass = (name: string) => cases.push(name);

  const refuses = (name: string, file: string) => {
    const seeded = snapshot(dsn);
    const attempt = run(dsn, ['-f', file]);
    assert.equal(attempt.ok, false, `${name}: applied instead of refusing`);
    assert.equal(
      attempt.sqlstate,
      REFUSED,
      `${name}: expected SQLSTATE ${REFUSED}, got ${attempt.stderr}`,
    );
    assert.ok(snapshot(dsn) === seeded, `${name}: changed the database`);
    pass(name);
  };
  const applies = (name: string, file: string) => {
    const attempt = run(dsn, ['-f', file]);
    assert.ok(attempt.ok, `${name}: ${attempt.stderr}`);
  };
  const rejects = (value: string) =>
    assert.equal(
      run(dsn, ['-c', insertSql(value)]).sqlstate,
      CHECK_VIOLATION,
      `'${value}' was not rejected by the check constraint`,
    );

  assert.equal(
    definition(dsn),
    expectedDefinition(BEFORE),
    'the scratch baseline does not hold the expected constraint',
  );
  for (const value of [null, ...BEFORE]) must(dsn, insertSql(value));
  rejects(added);
  const baseline = snapshot(dsn);
  pass(`baseline rejects '${added}'`);

  const drifts: ReadonlyArray<readonly [string, string]> = [
    ['constraint is missing', ''],
    ['an extra action was allowed', add([...BEFORE, 'out_of_band_action'])],
    [`'${added}' is already allowed`, add(after)],
    ['the constraint is not validated', add(BEFORE, 'NOT VALID')],
  ];
  for (const [name, sql] of drifts) {
    must(dsn, `${DROP} ${sql}`);
    refuses(`refuses when ${name}`, up);
    must(dsn, `${DROP} ${add(BEFORE)}`);
    assert.ok(snapshot(dsn) === baseline, `scratch not restored: ${name}`);
  }

  applies('applies on the expected constraint', up);
  assert.equal(definition(dsn), expectedDefinition(after));
  const migrated = snapshot(dsn);
  assert.equal(
    migrated.replace(expectedDefinition(after), expectedDefinition(BEFORE)),
    baseline,
    'the migration changed something besides the one constraint',
  );
  pass('changes only the one constraint, with every existing row kept');
  refuses('refuses a second run', up);

  must(dsn, insertSql(added));
  rejects('not_an_action');
  pass(`allows '${added}' and still rejects unknown actions`);
  refuses(`rollback refuses while '${added}' rows exist`, down);

  must(dsn, `DELETE FROM ${TABLE} WHERE ${COLUMN} = '${added}'`);
  applies('rollback', down);
  assert.ok(
    snapshot(dsn) === baseline,
    'rollback did not restore the baseline',
  );
  applies('reapply', up);
  assert.ok(snapshot(dsn) === migrated, 'reapply differs from the first apply');
  pass('rollback restores the baseline and reapply matches');
  return cases;
}

function main(): void {
  const migration = process.argv[2] ?? '';
  const spec = recognizeCheckSwap(migration);
  assert.ok(spec, 'migration is not an exact governed check-constraint swap');
  const dsn = process.env['POSTGRES_URL'];
  assert.ok(dsn, 'POSTGRES_URL must name a disposable scratch database');
  for (const name of runCheckSwapDrill(dsn, migration, spec.down, spec.added))
    console.log(`  [PASS] ${name}`);
  console.log(`check-constraint-swap-drill: PASS ${migration}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    main();
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
