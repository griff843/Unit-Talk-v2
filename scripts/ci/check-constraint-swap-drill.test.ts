import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CHECK_SWAP_MIGRATIONS,
  assertDisposableDsn,
  recognizeCheckSwap,
  runCheckSwapDrill,
} from './check-constraint-swap-drill.js';

const [GOVERNED] = Object.keys(CHECK_SWAP_MIGRATIONS);

test('recognition permits only the exact governed path, never a marker or lookalike', () => {
  assert.ok(GOVERNED);
  assert.equal(recognizeCheckSwap(GOVERNED)?.added, 'suppress');
  for (const file of [
    `/${GOVERNED}`,
    `../${GOVERNED}`,
    GOVERNED.replace('20261222090000', '20261222090001'),
    '-- NO-PRECONDITION-REQUIRED: check swap',
    '',
  ])
    assert.equal(recognizeCheckSwap(file), null);
});

test('only a disposable loopback database is accepted', () => {
  assertDisposableDsn(
    'postgresql://postgres@localhost:5432/check_swap_drill_a',
  );
  for (const dsn of [
    'postgresql://localhost/postgres',
    'postgresql://db.example/check_swap_drill_a',
    'postgresql://localhost/check_swap_drill_a?host=db.example',
  ])
    assert.throws(() => assertDisposableDsn(dsn));
});

const NAME = 'pick_promotion_history_override_action_check';
const OLD = `'force_promote'::text, 'suppress_from_best_bets'::text, 'suppress_from_trader_insights'::text`;
const swap = (values: string) => `
  ALTER TABLE public.pick_promotion_history DROP CONSTRAINT ${NAME};
  ALTER TABLE public.pick_promotion_history ADD CONSTRAINT ${NAME}
    CHECK (override_action IS NULL OR override_action = ANY (ARRAY[${values}]));`;
const UP = `BEGIN;
DO $guard$
DECLARE live text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO live FROM pg_constraint WHERE conname = '${NAME}';
  IF live IS DISTINCT FROM $def$CHECK (((override_action IS NULL) OR (override_action = ANY (ARRAY[${OLD}]))))$def$ THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'not the baseline';
  END IF;
END
$guard$;
${swap(`${OLD}, 'suppress'::text`)}
COMMIT;`;
const DOWN = `BEGIN;
DO $history$
BEGIN
  IF EXISTS (SELECT 1 FROM public.pick_promotion_history WHERE override_action = 'suppress') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'suppress history exists';
  END IF;
END
$history$;
${swap(OLD)}
COMMIT;`;
const FIXTURE = `
CREATE TABLE public.unrelated (id int PRIMARY KEY);
CREATE TABLE public.pick_promotion_history (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY, pick_id uuid NOT NULL,
  target text NOT NULL, status text NOT NULL, version text NOT NULL,
  decided_at timestamptz NOT NULL, decided_by text NOT NULL, override_action text,
  CONSTRAINT ${NAME} CHECK (override_action IS NULL OR override_action = ANY (ARRAY[${OLD}])));`;

/** Roles belong to the whole server, so dropping the test database leaves them. */
const EXTRA_ROLE = `check_swap_drill_role_${randomUUID().replaceAll('-', '')}`;

const adminDsn = process.env['CHECK_SWAP_TEST_ADMIN_URL'];

function drill(up: string, down: string): string[] {
  assert.ok(adminDsn);
  const dsn = new URL(adminDsn);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(dsn.hostname));
  assert.equal(dsn.search, '');
  const db = `check_swap_drill_${randomUUID().replaceAll('-', '')}`;
  const sql = (url: string, input: string) =>
    execFileSync('psql', [url, '-X', '-q', '-v', 'ON_ERROR_STOP=1'], { input });
  dsn.pathname = `/${db}`;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'check-swap-drill-'));
  sql(adminDsn, `CREATE DATABASE ${db} TEMPLATE template0;`);
  try {
    sql(dsn.href, FIXTURE);
    writeFileSync(path.join(dir, 'up.sql'), up);
    writeFileSync(path.join(dir, 'down.sql'), down);
    return runCheckSwapDrill(
      dsn.href,
      path.join(dir, 'up.sql'),
      path.join(dir, 'down.sql'),
      'suppress',
    );
  } finally {
    sql(adminDsn, `DROP DATABASE ${db}; DROP ROLE IF EXISTS ${EXTRA_ROLE};`);
    rmSync(dir, { recursive: true, force: true });
  }
}

const options = {
  skip: adminDsn ? false : 'CHECK_SWAP_TEST_ADMIN_URL is not set',
};

test('a guarded swap with a safe rollback passes every case', options, () => {
  assert.equal(drill(UP, DOWN).length, 10);
});

const withoutGuard = (sql: string) =>
  sql.replace(/DO \$(\w+)\$[\s\S]*?\$\1\$;/, '');
const before = (sql: string, extra: string) =>
  sql.replace('COMMIT;', `${extra}\nCOMMIT;`);
const mutations: ReadonlyArray<readonly [string, string, string, RegExp]> = [
  [
    'no guard',
    withoutGuard(UP),
    DOWN,
    /applied instead of refusing|expected SQLSTATE 55000/,
  ],
  [
    'a guard that only checks the constraint exists',
    UP.replace(/IS DISTINCT FROM \$def\$[\s\S]*?\$def\$/, 'IS NULL'),
    DOWN,
    /an extra action was allowed: applied instead of refusing/,
  ],
  [
    'a guard that runs after a committed change',
    UP.replace(
      'BEGIN;',
      'INSERT INTO public.unrelated VALUES (1) ON CONFLICT DO NOTHING; BEGIN;',
    ),
    DOWN,
    /changed the database/,
  ],
  [
    'a second action slipped into the list',
    UP.replace("'suppress'::text", "'suppress'::text, 'other'::text"),
    DOWN,
    /Expected values to be strictly equal/,
  ],
  [
    'an unrelated grant',
    before(UP, 'GRANT SELECT ON public.unrelated TO PUBLIC;'),
    DOWN,
    /besides the one constraint/,
  ],
  [
    'a new login role',
    before(UP, `CREATE ROLE ${EXTRA_ROLE} LOGIN;`),
    DOWN,
    /besides the one constraint/,
  ],
  [
    'a changed database setting',
    before(
      UP,
      "DO $setting$ BEGIN EXECUTE format('ALTER DATABASE %I SET statement_timeout = 0', current_database()); END $setting$;",
    ),
    DOWN,
    /besides the one constraint/,
  ],
  [
    'an unrelated row',
    before(UP, 'INSERT INTO public.unrelated VALUES (1);'),
    DOWN,
    /besides the one constraint/,
  ],
  [
    'existing history deleted',
    before(UP, 'DELETE FROM public.pick_promotion_history;'),
    DOWN,
    /besides the one constraint/,
  ],
  [
    'a rollback that deletes suppress history',
    UP,
    withoutGuard(DOWN).replace(
      'BEGIN;',
      "BEGIN; DELETE FROM public.pick_promotion_history WHERE override_action = 'suppress';",
    ),
    /rollback refuses while .* applied instead of refusing/,
  ],
  [
    'a rollback that leaves the wider list',
    UP,
    DOWN.replace(swap(OLD), swap(`${OLD}, 'suppress'::text`)),
    /rollback did not restore the baseline/,
  ],
];
for (const [name, up, down, reason] of mutations)
  test(`the drill fails on ${name}`, options, () => {
    assert.ok(
      up !== UP || down !== DOWN,
      'the mutation did not change anything',
    );
    assert.throws(() => drill(up, down), reason);
  });
