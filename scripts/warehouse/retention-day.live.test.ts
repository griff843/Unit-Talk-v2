import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_RETENTION_POLICY, PRICE_HOT_DAYS, planConveyorRun, runConveyor } from './conveyor.js';
import { openDuckDb, quote } from './duckdb.js';
import { attachPostgres, qualifyAttached } from './export-partition.js';
import { LocalObjectStore } from './object-store.js';
import { DAY_MODES, runDayStep, runPsqlScript, type DayMode } from './retention.js';

/**
 * Archive, prove, remove and restore one whole day of prices, on a disposable database that has
 * every migration applied (WORK-2026122521).
 *
 *   WAREHOUSE_DAY_TEST_DSN     superuser DSN of the disposable database. Skipped when unset.
 *   WAREHOUSE_DAY_TEST_ROWS    rows in the day. Default 12,000, above UTV2-1370's 10,000 limit.
 *   WAREHOUSE_DAY_TEST_SOURCE  `attach` (default) reads Postgres the way the scheduled conveyor
 *                              does. `csv` is for a machine that can't download DuckDB's postgres
 *                              extension: the rows reach DuckDB through psql instead.
 */
const DSN = process.env.WAREHOUSE_DAY_TEST_DSN;
const ROWS = Number(process.env.WAREHOUSE_DAY_TEST_ROWS ?? 12_000);
const SOURCE = process.env.WAREHOUSE_DAY_TEST_SOURCE ?? 'attach';

const isoDay = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const DAY = isoDay(-(PRICE_HOT_DAYS + 3));
const NEIGHBOUR = isoDay(-(PRICE_HOT_DAYS + 2));
const HOT_DAY = isoDay(-PRICE_HOT_DAYS);
const HELD_DAY = '2026-06-28';
const partitionOf = (day: string) => `provider_offer_history_p${day.replaceAll('-', '')}`;

const LOGINS = {
  plan: 'day_test_planner',
  execute: 'day_test_executor',
  recover: 'day_test_recovery',
} as const;

test('one whole day of prices: archive, prove, remove, restore', { skip: !DSN }, async (t) => {
  const admin = (sql: string) => runPsqlScript(DSN!, sql, {}, 'warehouse retention phase');
  const phaseDsn = (phase: keyof typeof LOGINS) => {
    const url = new URL(DSN!);
    url.username = LOGINS[phase];
    url.password = 'disposable';
    return url.toString();
  };
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-day-test-'));
  const store = new LocalObjectStore(path.join(workDir, 'bucket'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const timings: Record<string, number> = {};
  const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    try {
      return await run();
    } finally {
      timings[name] = Math.round(performance.now() - start);
    }
  };
  const step = (mode: DayMode, date: string, extra: { planId?: string; idempotencyKey?: string } = {}) =>
    runDayStep({ mode, store, dsn: phaseDsn(DAY_MODES[mode]), date, requestedBy: 'day-test', ...extra });
  const digest = (day: string) => admin(`select * from public.warehouse_retention_day_digest('public.${partitionOf(day)}')`);
  /** Everything about a partition that a restore has to bring back besides its rows. */
  const shape = (day: string) =>
    admin(`
      with p as (select 'public.${partitionOf(day)}'::regclass as oid)
      select jsonb_pretty(jsonb_build_object(
        'bound', (select pg_get_expr(c.relpartbound, c.oid) from pg_class c, p where c.oid = p.oid),
        'owner', (select c.relowner::regrole::text from pg_class c, p where c.oid = p.oid),
        'privileges', (select coalesce(c.relacl, acldefault('r', c.relowner))::text from pg_class c, p where c.oid = p.oid),
        'row_security', (select c.relrowsecurity from pg_class c, p where c.oid = p.oid),
        'logged', (select c.relpersistence from pg_class c, p where c.oid = p.oid),
        'columns', (select jsonb_agg(jsonb_build_array(a.attname, a.atttypid::regtype::text, a.attnotnull) order by a.attnum)
                      from pg_attribute a, p where a.attrelid = p.oid and a.attnum > 0 and not a.attisdropped),
        'constraints', (select jsonb_agg(pg_get_constraintdef(k.oid) order by pg_get_constraintdef(k.oid))
                          from pg_constraint k, p where k.conrelid = p.oid),
        'parent_indexes', (select jsonb_agg(h.inhparent::regclass::text order by h.inhparent::regclass::text)
                             from pg_index i, p, pg_inherits h where i.indrelid = p.oid and h.inhrelid = i.indexrelid)))`);
  const refuses = (run: Promise<unknown>, pattern: RegExp) => assert.rejects(run, pattern);

  // A value over Linux's 128 KB argument limit still reaches the database, quoting intact.
  const large = `it's a \\ "value" :'x' $& `.repeat(12_000);
  assert.equal(
    await runPsqlScript(DSN!, `select md5(:'large')`, { large }, 'warehouse retention phase'),
    createHash('md5').update(large).digest('hex'),
  );

  // --- a disposable database holding four days of prices ---------------------
  for (const [phase, role] of [['plan', 'planner'], ['execute', 'executor'], ['recover', 'recovery']] as const) {
    await admin(`create role ${LOGINS[phase]} login password 'disposable' in role warehouse_retention_${role}`);
  }
  await admin(`insert into public.sportsbooks (id, display_name) values ('sgo', 'SGO') on conflict (id) do nothing`);
  await admin(`insert into public.system_runs (id, run_type, status)
    values ('00000000-0000-4000-8000-000000002521', 'ingestor.cycle', 'succeeded')`);
  const seed = async (day: string, rows: number) => {
    await admin(`create table if not exists public.${partitionOf(day)} partition of public.provider_offer_history
      for values from ('${day} 00:00:00+00') to (timestamptz '${day} 00:00:00+00' + interval '1 day');
      alter table public.${partitionOf(day)} enable row level security;
      insert into public.provider_offer_history (provider_key, provider_event_id, provider_market_key,
        provider_participant_id, sport_key, line, over_odds, under_odds, devig_mode, is_opening, is_closing,
        snapshot_at, idempotency_key, bookmaker_key, source_run_id)
      select 'sgo', 'event-' || i % 12, 'points-player-ou-' || i % 60,
        -- Values that a careless text round trip would lose or merge.
        case i % 6 when 0 then null when 1 then '' when 2 then 'O''Neal, "Shaq"' when 3 then E'line\\nbreak'
                   when 4 then '\\N' else 'Dončić' end,
        'NBA', case when i % 7 = 0 then null else (i % 80) + 0.5 end,
        case when i % 5 = 0 then null else -110 - i % 40 end, 100 + i % 40,
        case when i % 5 = 0 then 'FALLBACK_SINGLE_SIDED' else 'PAIRED' end, i % 100 = 0, false,
        timestamptz '${day} 00:00:00+00' + (i * (86399.0 / ${rows})) * interval '1 second' + interval '1 microsecond',
        '${day}-' || i, case when i % 9 = 0 then null else 'draftkings' end,
        case when i % 2 = 0 then '00000000-0000-4000-8000-000000002521'::uuid end
      from generate_series(1, ${rows}) i`);
  };
  await timed('seed', () => seed(DAY, ROWS));
  for (const day of [NEIGHBOUR, HOT_DAY, HELD_DAY]) await seed(day, 500);
  await admin('analyze public.provider_offer_history');

  // --- archive with the real conveyor -----------------------------------------
  const archive = async (day: string) => {
    const duck = await openDuckDb();
    try {
      let relationExpr: string;
      if (SOURCE === 'csv') {
        const file = path.join(workDir, `${day}.csv`);
        await admin(`set timezone = 'UTC'; \\copy (select * from public.${partitionOf(day)}) to ${quote(file)} with (format csv, null '~null~')\n`);
        // The types DuckDB's postgres extension gives these columns.
        await duck.run(`create table prices (id uuid, provider_key varchar, provider_event_id varchar,
          provider_market_key varchar, provider_participant_id varchar, sport_key varchar, line double,
          over_odds integer, under_odds integer, devig_mode varchar, is_opening boolean, is_closing boolean,
          snapshot_at timestamptz, idempotency_key varchar, bookmaker_key varchar, source_run_id uuid, created_at timestamptz)`);
        await duck.run(`copy prices from ${quote(file)} (format csv, header false, nullstr '~null~', delimiter ',', quote '"', escape '"')`);
        relationExpr = 'prices';
      } else {
        assert.equal(SOURCE, 'attach');
        await attachPostgres(duck, DSN!, 'src');
        relationExpr = qualifyAttached('src', 'public.provider_offer_history');
      }
      const result = await runConveyor({
        plan: planConveyorRun({
          policy: DEFAULT_RETENTION_POLICY.filter((entry) => entry.relation === 'public.provider_offer_history'),
          today: isoDay(0),
          windowDate: day,
        }),
        connection: duck,
        store,
        relationExpr: () => relationExpr,
        exporterRepoSha: 'a'.repeat(40),
        log: () => {},
      });
      assert.equal(result.ok, true, JSON.stringify(result.items));
      return result.items[0]!;
    } finally {
      await duck.close();
    }
  };
  const archived = await timed('archive', () => archive(DAY));
  assert.equal(archived.source_row_count, ROWS);
  await archive(HOT_DAY);
  await archive(HELD_DAY);

  // --- days that can't be planned ----------------------------------------------
  await refuses(step('plan-day', DAY, { idempotencyKey: 'unfinished' }), /closing prices for .* are not recorded as finished/);
  await admin(`insert into public.system_runs (run_type, status, details)
    select 'closing_price.day', 'succeeded', jsonb_build_object('day', d, 'finished', true)
      from unnest(array['${DAY}', '${NEIGHBOUR}', '${HOT_DAY}', '${HELD_DAY}']) d`);
  await refuses(step('plan-day', HOT_DAY, { idempotencyKey: 'hot' }), /within_hot_retention/);
  await refuses(admin(`select public.warehouse_retention_assert_day_removable('${HOT_DAY}')`), /still inside hot retention/);
  await refuses(step('plan-day', HELD_DAY, { idempotencyKey: 'held' }), /under the research hold/);
  await refuses(step('plan-day', NEIGHBOUR, { idempotencyKey: 'unarchived' }), /manifest/i);

  // --- a day that changed after it was archived is never removed --------------
  const before = await digest(DAY);
  const shapeBefore = await shape(DAY);
  const neighbourBefore = await digest(NEIGHBOUR);
  const stale = await step('plan-day', DAY, { idempotencyKey: 'stale' });
  await admin(`update public.${partitionOf(DAY)} set over_odds = -999 where idempotency_key = '${DAY}-1'`);
  await step('prove-day', DAY, { planId: String(stale.plan_id) });
  await refuses(step('execute-day', DAY, { planId: String(stale.plan_id) }), /the day changed after it was planned/);
  // Planned after the change, its row count still matches, but the archived copy no longer does.
  const wrong = await step('plan-day', DAY, { idempotencyKey: 'wrong' });
  await refuses(step('prove-day', DAY, { planId: String(wrong.plan_id) }), /archived copy does not match the day.*content different/);
  await admin(`update public.${partitionOf(DAY)} set over_odds = -111 where idempotency_key = '${DAY}-1'`);
  assert.equal(await digest(DAY), before);

  // --- plan, prove, remove -------------------------------------------------------
  const plan = await timed('plan', () => step('plan-day', DAY, { idempotencyKey: 'day' }));
  const planId = String(plan.plan_id);
  assert.equal(plan.rows, ROWS);
  await refuses(step('execute-day', DAY, { planId }), /has not been restored and compared/);
  await refuses(
    runPsqlScript(phaseDsn('execute'), `drop table public.${partitionOf(DAY)}`, {}, 'warehouse retention phase'),
    /must be owner|permission denied/,
  );
  const proof = await timed('prove', () => step('prove-day', DAY, { planId }));
  assert.deepEqual([proof.status, proof.rows_compared], ['proved', ROWS]);
  assert.equal(await digest(DAY), before, 'proving must not touch the day');
  await refuses(step('restore-day', DAY, { planId }), /has not been removed/);

  const removed = await timed('remove', () => step('execute-day', DAY, { planId }));
  assert.deepEqual([removed.status, removed.rows_removed], ['removed', ROWS]);
  assert.equal(await admin(`select to_regclass('public.${partitionOf(DAY)}') is null`), 't');
  assert.equal(await digest(NEIGHBOUR), neighbourBefore, 'no other day may change');
  assert.equal((await step('execute-day', DAY, { planId })).status, 'skipped_already_executed');

  // --- a damaged archive is refused, the good one restores the day exactly -----
  const objectPath = path.join(workDir, 'bucket', archived.data_key!);
  const good = fs.readFileSync(objectPath);
  const damaged = Buffer.from(good);
  damaged[Math.floor(damaged.length / 2)]! ^= 0xff;
  fs.writeFileSync(objectPath, damaged);
  await refuses(step('restore-day', DAY, { planId }), /checksum|sha256|digest/i);
  fs.writeFileSync(objectPath, good);

  const restored = await timed('restore', () => step('restore-day', DAY, { planId }));
  assert.deepEqual([restored.status, restored.rows_restored], ['recovered', ROWS]);
  assert.equal(await digest(DAY), before, 'every column of every row must come back');
  assert.equal(await shape(DAY), shapeBefore, 'indexes, keys, bounds and permissions must come back');
  assert.equal(await digest(NEIGHBOUR), neighbourBefore);
  assert.equal(await admin(`select count(*) from pg_class where relnamespace = 'warehouse_load'::regnamespace and relkind = 'r'`), '1',
    'only the refused copy is left in the scratch schema');
  await refuses(step('restore-day', DAY, { planId }), /already recovered/);

  t.diagnostic(JSON.stringify({ source: SOURCE, rows: ROWS, archive_bytes: archived.byte_size, bytes_freed: removed.bytes_freed, ms: timings }));
});
