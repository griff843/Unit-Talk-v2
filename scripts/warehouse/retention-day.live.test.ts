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
import { planBackfill, runBackfill } from './backfill.js';
import {
  DAY_MODES,
  executeDays,
  nextDays,
  planDays,
  proveDays,
  runDayStep,
  runPsqlScript,
  type DayMode,
  type DaySource,
  type RemovalRun,
} from './retention.js';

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

const dayAfter = (day: string, days: number) => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
const isoDay = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const DAY = isoDay(-(PRICE_HOT_DAYS + 3));
const NEIGHBOUR = isoDay(-(PRICE_HOT_DAYS + 2));
const HOT_DAY = isoDay(-PRICE_HOT_DAYS);
const OLD_DAY = '2026-06-28';
/** Three days of the April 2026 table, which is not partitioned. */
const QUARANTINE_DAYS = ['2026-04-23', '2026-04-24', '2026-04-25'];
const partitionOf = (day: string) => `provider_offer_history_p${day.replaceAll('-', '')}`;

const LOGINS = {
  plan: 'day_test_planner',
  execute: 'day_test_executor',
  recover: 'day_test_recovery',
  scheduled: 'day_test_scheduled',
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
  const step = (mode: DayMode, date: string, extra: { planId?: string; idempotencyKey?: string; maxDatabaseBytes?: number } = {}) =>
    runDayStep({ mode, store, dsn: phaseDsn(DAY_MODES[mode]), date, requestedBy: 'day-test', maxDatabaseBytes: 23_000_000_000, ...extra });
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
  for (const [phase, role] of [['plan', 'planner'], ['execute', 'executor'], ['recover', 'recovery'], ['scheduled', 'scheduled_executor']] as const) {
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
  for (const day of [NEIGHBOUR, HOT_DAY, OLD_DAY]) await seed(day, 500);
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
  await archive(OLD_DAY);

  const savePick = (metadata: Record<string, unknown>, status = 'validated', createdAt = new Date().toISOString()) =>
    admin(`with p as (insert into public.picks (market, selection, source, stake_units, status, metadata, created_at)
      values ('moneyline', 'Home', 'smart-form', 1, '${status}', ${quote(JSON.stringify(metadata))}::jsonb, '${createdAt}')
      returning id) select id from p`);

  const waitFor = async (condition: string) => {
    for (let tries = 0; (await admin(condition)) !== 't'; tries++) {
      assert.ok(tries < 40, `never happened: ${condition}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  // --- days that can't be planned ----------------------------------------------
  await refuses(step('plan-day', DAY, { idempotencyKey: 'unfinished' }), /closing prices for .* are not recorded as finished/);
  await admin(`insert into public.system_runs (run_type, status, details)
    select 'closing_price.day', 'succeeded', jsonb_build_object('day', d, 'finished', true)
      from unnest(array['${DAY}', '${NEIGHBOUR}', '${HOT_DAY}']) d`);
  await refuses(step('plan-day', HOT_DAY, { idempotencyKey: 'hot' }), /within_hot_retention/);
  await refuses(admin(`select public.warehouse_retention_assert_day_removable('${HOT_DAY}')`), /still inside hot retention/);
  await refuses(
    admin(`insert into public.warehouse_retention_plans (idempotency_key, source_name, window_start, window_end, manifest_id,
        manifest_key, manifest_sha256, object_sha256, archive_row_count, hot_row_count, protected_row_count,
        manifest_verified_at, evidence_checked_at, expires_at, requested_by, db_session_user)
      values ('held', 'raw_payloads', '2026-06-28Z', '2026-06-29Z', 'm', 'manifests/m', repeat('a', 64), repeat('a', 64),
        1, 1, 0, now(), now(), now() + interval '1 hour', 'day-test', 'day-test')`),
    /under the research hold/,
  );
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

  // A pick saved after the day was planned and proved still stops the removal.
  const late = await savePick({ eventStartTime: `${DAY}T23:30:00.000Z` });
  await refuses(step('execute-day', DAY, { planId }), new RegExp(`pick ${late} is not settled`));
  assert.equal(await digest(DAY), before);
  await admin(`update public.picks set status = 'voided' where id = '${late}'`);
  // So does a pick that starts to count, or is opened again, after the plan.
  const game = { eventStartTime: `${DAY}T19:30:00.000Z` };
  const settle = (id: string, status: string, corrects = 'null') =>
    admin(`with s as (insert into public.settlement_records (pick_id, status, result, review_reason, source, corrects_id)
      values ('${id}', '${status}', ${status === 'settled' ? "'win', null" : "null, 'check'"}, 'operator', ${corrects})
      returning id) select id from s`);
  const draft = await savePick(game, 'draft');
  const rejected = await savePick(game, 'draft');
  const graded = await savePick(game);
  const first = await settle(graded, 'settled');
  const posted = await savePick(game, 'settled');
  const postedFirst = await settle(posted, 'settled');
  const changes: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
    [draft, () => admin(`update public.picks set status = 'validated' where id = '${draft}'`),
      () => admin(`update public.picks set status = 'voided' where id = '${draft}'`)],
    [rejected, () => admin(`update public.picks set status = 'validated', approval_status = 'rejected' where id = '${rejected}'`),
      () => admin(`update public.picks set status = 'voided' where id = '${rejected}'`)],
    [graded, () => settle(graded, 'manual_review', `'${first}'`), () => settle(graded, 'settled', `'${first}'`)],
    [posted, () => settle(posted, 'manual_review', `'${postedFirst}'`), () => settle(posted, 'settled', `'${postedFirst}'`)],
  ];
  for (const [id, open, close] of changes) {
    await open();
    await refuses(step('execute-day', DAY, { planId }), new RegExp(`pick ${id} is not settled`));
    await close();
  }
  // And one saved while the removal is already running: it waits here for the day's lock.
  const blocker = admin(`begin; lock table public.${partitionOf(DAY)} in row exclusive mode; select pg_sleep(3); commit`);
  await waitFor(`select exists (select 1 from pg_locks where relation = 'public.${partitionOf(DAY)}'::regclass and granted and mode = 'RowExclusiveLock')`);
  const running = refuses(step('execute-day', DAY, { planId }), /is not settled and may need prices/);
  await waitFor(`select exists (select 1 from pg_locks where relation = 'public.${partitionOf(DAY)}'::regclass and not granted)`);
  const during = await savePick(game);
  await blocker;
  await running;
  assert.equal(await digest(DAY), before, 'every refusal leaves the day as it was');
  await admin(`update public.picks set status = 'voided' where id = '${during}'`);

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
  assert.equal(await admin(`select count(*) from pg_class where relnamespace = 'warehouse_load'::regnamespace and relkind = 'r'`), '0',
    'the refused copy was cleared by the next check');
  await refuses(step('restore-day', DAY, { planId }), /already recovered/);

  // --- whole runs, the way the workflow does them --------------------------------
  const common = { store, requestedBy: 'day-test' };
  const plan2 = (source: DaySource, days: string[], runKey: string, maxDatabaseBytes = 2e10) =>
    planDays({ ...common, dsn: phaseDsn('plan'), source, days, runKey, maxDatabaseBytes });
  const prove = (run: RemovalRun) => proveDays({ ...common, dsn: phaseDsn('recover'), run });
  const execute = (run: RemovalRun) => executeDays({ ...common, dsn: phaseDsn('execute'), run });
  const upcoming = (from: string, limit = 5) => nextDays(phaseDsn('plan'), { from, to: isoDay(0), limit });

  // The schedule starts at 2026-08-01, so it is never offered the old backlog or a hot day.
  assert.deepEqual(await upcoming('2026-08-01'), [DAY, NEIGHBOUR]);
  assert.deepEqual(await upcoming('2026-08-01', 1), [DAY]);
  assert.deepEqual(await upcoming('2026-01-01'), [OLD_DAY, DAY, NEIGHBOUR]);
  // An unsettled pick keeps the day of its game and the day either side; NEIGHBOUR is the day after DAY.
  const dayAfter = (day: string, days: number) =>
    new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const gameId = await admin(`with e as (insert into public.events (sport_id, event_name, event_date, external_id, metadata)
    values ((select id from public.sports order by id limit 1), 'A vs. B', '2026-01-05', 'pick-hold-game',
      jsonb_build_object('starts_at', '${DAY}T19:30:00.000Z')) returning id) select id from e`);
  const holds: Array<[string, Record<string, unknown>, string | undefined, string[]]> = [
    ['a start just after midnight UTC needs the day before', { eventStartTime: `${NEIGHBOUR}T00:10:00.000Z` }, undefined, []],
    ['the game before', { eventTime: `${dayAfter(DAY, -1)}T19:30:00.000Z` }, undefined, [NEIGHBOUR]],
    ['the game after', { eventTime: `${dayAfter(NEIGHBOUR, 1)}T19:30:00.000Z` }, undefined, [DAY]],
    ['only a typed date', { eventId: null, date: dayAfter(DAY, -1) }, undefined, [NEIGHBOUR]],
    ['the game moved after the pick was saved', { eventId: gameId, eventStartTime: '2026-01-05T19:30:00.000Z' }, undefined, []],
    ['the feed id of the game', { eventId: 'pick-hold-game' }, undefined, []],
    ['no date at all: every day from the day before it was saved', { date: 'tomorrow' }, `${dayAfter(DAY, -2)}T12:00:00Z`, []],
    ['no date at all, saved a day after DAY', { date: 'tomorrow' }, `${dayAfter(DAY, 2)}T12:00:00Z`, [DAY]],
    ['a game on other days', { eventStartTime: `${dayAfter(DAY, -9)}T19:30:00.000Z`, date: dayAfter(DAY, -9) }, undefined, [DAY, NEIGHBOUR]],
  ];
  for (const [name, metadata, createdAt, free] of holds) {
    const id = await savePick(metadata, 'validated', createdAt);
    assert.deepEqual(await upcoming('2026-08-01'), free, name);
    await admin(`update public.picks set status = 'voided' where id = '${id}'`);
    assert.deepEqual(await upcoming('2026-08-01'), [DAY, NEIGHBOUR], `${name}, voided`);
  }
  await savePick({ eventStartTime: `${DAY}T19:30:00.000Z` }, 'draft');
  await savePick({ eventStartTime: `${DAY}T19:30:00.000Z` }, 'settled');
  assert.deepEqual(await upcoming('2026-08-01'), [DAY, NEIGHBOUR], 'drafts and settled picks need nothing');
  const open = await savePick({ eventStartTime: `${DAY}T19:30:00.000Z` });
  await refuses(step('plan-day', DAY, { idempotencyKey: 'open-pick' }), new RegExp(`pick ${open} is not settled`));
  await admin(`insert into public.settlement_records (pick_id, status, review_reason, source) values ('${open}', 'manual_review', 'check', 'operator')`);
  assert.deepEqual(await upcoming('2026-08-01'), [], 'a pick under review is not settled');
  await admin(`insert into public.settlement_records (pick_id, status, result, source) values ('${open}', 'settled', 'win', 'grading')`);
  assert.deepEqual(await upcoming('2026-08-01'), [DAY, NEIGHBOUR], 'a settled Track Only pick keeps its validated status');
  // A day whose closing prices aren't finished is left for a later run.
  await admin(`delete from public.system_runs where run_type = 'closing_price.day' and details->>'day' = '${DAY}'`);
  assert.deepEqual(await upcoming('2026-08-01'), [NEIGHBOUR]);

  await refuses(plan2('provider_offer_history', [OLD_DAY], 'no-room', 1_000_000), /past the limit/);
  // Exactly enough room for a copy without indexes is refused at the limit and allowed just above it.
  const size = await admin(`select pg_database_size(current_database()) || ' ' || pg_table_size('public.${partitionOf(OLD_DAY)}')`);
  const [databaseBytes, copyBytes] = size.split(' ').map(Number) as [number, number];
  await refuses(plan2('provider_offer_history', [OLD_DAY], 'at-limit', databaseBytes + copyBytes), /past the limit/);
  // The database already past the collector's stop: refused, then allowed with a higher limit.
  await refuses(plan2('provider_offer_history', [OLD_DAY], 'past-stop', databaseBytes - 1), /name a higher limit/);
  await plan2('provider_offer_history', [OLD_DAY], 'past-stop-allowed', databaseBytes + 10 * copyBytes + 10_000_000);
  const oldRun = await plan2('provider_offer_history', [OLD_DAY], 'old');
  await refuses(execute(oldRun), /has not been restored and compared/);
  // The older removal path makes plans without a fingerprint, so it can't take these days at all.
  await refuses(
    admin(`with p as (
        insert into public.warehouse_retention_plans (idempotency_key, source_name, window_start, window_end, manifest_id,
          manifest_key, manifest_sha256, object_sha256, archive_row_count, hot_row_count, protected_row_count,
          manifest_verified_at, evidence_checked_at, expires_at, requested_by, db_session_user)
        values ('older-path', 'provider_offer_history', '2026-06-27Z', '2026-06-28Z', 'm', 'manifests/m', repeat('a', 64),
          repeat('a', 64), 1, 1, 0, now(), now(), now() + interval '1 hour', 'day-test', 'day-test') returning *)
      insert into public.warehouse_retention_executions (plan_id, source_name, window_start, window_end, manifest_id,
        manifest_sha256, object_sha256, rows_before, rows_deleted, rows_after, requested_by, db_session_user)
      select id, source_name, window_start, window_end, manifest_id, manifest_sha256, object_sha256, 1, 1, 0, 'x', 'x' from p`),
    /has not been restored and compared/,
  );
  await prove(oldRun);
  assert.equal((await execute(oldRun))[0]!.status, 'removed');
  assert.equal(await admin(`select to_regclass('public.${partitionOf(OLD_DAY)}') is null`), 't');
  assert.deepEqual(await upcoming('2026-01-01'), [NEIGHBOUR]);

  // --- the quarantine: its days are proved one by one and emptied together -------
  const quarantine = 'provider_offers_legacy_quarantine';
  await admin(`insert into public.${quarantine} (provider_key, provider_event_id, provider_market_key,
      provider_participant_id, sport_key, line, over_odds, under_odds, devig_mode, snapshot_at, idempotency_key, bookmaker_key)
    select 'sgo', 'event-' || i % 12, 'points-player-ou-' || i % 60, case i % 3 when 0 then null when 1 then '' else 'O''Neal' end,
      'NBA', (i % 80) + 0.5, -110, 100, 'PAIRED', d::timestamptz + i * interval '10 seconds', d || '-' || i, null
    from unnest(array['${QUARANTINE_DAYS.join("','")}']) d, generate_series(1, 700) i`);
  const quarantineDigest = () =>
    admin(`select * from public.warehouse_retention_day_digest('public.${quarantine}', 'public.${quarantine}')`);
  const quarantineBefore = await quarantineDigest();
  const duck = await openDuckDb();
  try {
    let expression: string;
    if (SOURCE === 'csv') {
      const file = path.join(workDir, 'quarantine.csv');
      await admin(`set timezone = 'UTC'; \\copy (select * from public.${quarantine}) to ${quote(file)} with (format csv, null '~null~')\n`);
      const columns = await admin(`select string_agg(attname || ' ' || case atttypid::regtype::text
          when 'text' then 'varchar' when 'numeric' then 'double' when 'timestamp with time zone' then 'timestamptz'
          else atttypid::regtype::text end, ', ' order by attnum)
        from pg_attribute where attrelid = 'public.${quarantine}'::regclass and attnum > 0 and not attisdropped`);
      await duck.run(`create table quarantine (${columns})`);
      await duck.run(`copy quarantine from ${quote(file)} (format csv, header false, nullstr '~null~', delimiter ',', quote '"', escape '"')`);
      expression = 'quarantine';
    } else {
      await attachPostgres(duck, DSN!, 'src');
      expression = qualifyAttached('src', `public.${quarantine}`);
    }
    const archivedQuarantine = await runBackfill({
      plan: planBackfill({ source: quarantine, from: QUARANTINE_DAYS[0]!, to: QUARANTINE_DAYS.at(-1)!, today: isoDay(0) }),
      connection: duck,
      store,
      relationExpr: () => expression,
      exporterRepoSha: 'a'.repeat(40),
      log: () => {},
    });
    assert.equal(archivedQuarantine.ok, true, JSON.stringify(archivedQuarantine.windows));
  } finally {
    await duck.close();
  }

  // While a removed day is being put back, no other day's copy can be opened.
  const reopened = JSON.parse(
    await admin(`select public.warehouse_retention_open_load(id, manifest_sha256, object_sha256, 'restore', archive_row_count, 23000000000)::text
      from public.warehouse_retention_plans where id = '${oldRun.plans[0]!.plan_id}'`),
  ) as { table: string };

  // Leaving a day out, or skipping its proof, removes nothing.
  const partial = await plan2(quarantine, QUARANTINE_DAYS.slice(1), 'partial');
  await refuses(prove(partial), /another day is being put back/);
  assert.equal(await admin(`select to_regclass('${reopened.table}') is not null`), 't');
  await admin(`select public.warehouse_retention_drop_load('${oldRun.plans[0]!.plan_id}', '${reopened.table}')`);
  await prove(partial);
  await refuses(execute(partial), /cover 1400 of 2100 rows/);
  const whole = await plan2(quarantine, QUARANTINE_DAYS, 'whole');
  await refuses(execute(whole), /has not been restored and compared/);
  await prove(whole);
  assert.equal(
    await admin(`select bool_and(d.copy_bytes + 32768 >= r.table_bytes and d.index_bytes > 0) from public.warehouse_retention_day_plans d
      join public.warehouse_retention_restore_proofs r on r.plan_id = d.plan_id join public.warehouse_retention_plans p on p.id = d.plan_id
      where p.source_name = '${quarantine}'`),
    't',
    'a quarantine day is planned at no less than its copy takes, but for its first few pages',
  );
  await refuses(
    runDayStep({ ...common, mode: 'execute-day', source: quarantine, dsn: phaseDsn('execute'), date: QUARANTINE_DAYS[0]!, planId: whole.plans[0]!.plan_id }),
    /only a daily price partition/,
  );
  await admin(`update public.${quarantine} set over_odds = -999 where idempotency_key = '${QUARANTINE_DAYS[1]}-1'`);
  await refuses(execute(whole), /2026-04-24 changed after it was planned/);
  await admin(`update public.${quarantine} set over_odds = -110 where idempotency_key = '${QUARANTINE_DAYS[1]}-1'`);
  assert.equal(await quarantineDigest(), quarantineBefore, 'every refusal leaves all the rows');

  const emptied = (await execute(whole))[0]!;
  assert.deepEqual([emptied.status, emptied.days, emptied.rows_removed], ['removed', 3, 2100]);
  assert.equal(await admin(`select count(*) from public.provider_offers`), '0', 'the view its readers use still answers');
  for (const [i, date] of QUARANTINE_DAYS.entries()) {
    await runDayStep({ ...common, mode: 'restore-day', source: quarantine, dsn: phaseDsn('recover'), date, planId: whole.plans[i]!.plan_id, maxDatabaseBytes: 23_000_000_000 });
  }
  assert.equal(await quarantineDigest(), quarantineBefore, 'every column of every quarantine row must come back');
  await assert.rejects(
    admin(`insert into public.${quarantine} select (jsonb_populate_record(q, jsonb_build_object('id', gen_random_uuid()))).*
             from public.${quarantine} q limit 1`),
    /provider_offers_idempotency_key_idx/,
    'the rule against duplicate prices must outlive the cleanup',
  );

  // --- the scheduled run, with a removal login that can do nothing else -----------
  await archive(NEIGHBOUR);
  const scheduledRun = await plan2('provider_offer_history', [NEIGHBOUR], '900-1');
  await prove(scheduledRun);
  const executeScheduled = (scheduledRunKey?: string) =>
    executeDays({ ...common, dsn: phaseDsn('scheduled'), run: scheduledRun, scheduledRunKey });
  await refuses(executeScheduled(), /permission denied/);
  await refuses(executeScheduled('901-1'), /planned by another run/);
  await refuses(executeScheduled('900-1'), /two days of prices were already removed today/);
  await refuses(executeDays({ ...common, dsn: phaseDsn('scheduled'), run: whole, scheduledRunKey: '900-1' }), /only daily prices/);
  await admin('alter table public.warehouse_retention_executions disable trigger user');
  await admin(`update public.warehouse_retention_executions set executed_at = executed_at - interval '1 day'`);
  await admin('alter table public.warehouse_retention_executions enable trigger user');
  assert.equal((await executeScheduled('900-1'))[0]!.status, 'removed');
  assert.equal(await admin(`select to_regclass('public.${partitionOf(NEIGHBOUR)}') is null`), 't');
  await step('restore-day', NEIGHBOUR, { planId: scheduledRun.plans[0]!.plan_id });
  assert.equal(await digest(NEIGHBOUR), neighbourBefore, 'a day the schedule removed comes back in full');

  t.diagnostic(JSON.stringify({ source: SOURCE, rows: ROWS, archive_bytes: archived.byte_size, bytes_freed: removed.bytes_freed, ms: timings }));
});

/**
 * Two sessions at once, and ways around the checks. The database functions are called directly, with
 * a copy of the day standing in for its archive, which the test above covers.
 */
test('nothing unproved is removed, whatever else is happening', { skip: !DSN }, async (t) => {
  const admin = (sql: string) => runPsqlScript(DSN!, sql, {}, 'warehouse retention phase');
  // The sizes below are the whole database's. An automatic analyze in between once added 180 kB of statistics.
  await admin('alter system set autovacuum = off');
  await admin('select pg_reload_conf()');
  t.after(async () => {
    await admin('alter system reset autovacuum');
    await admin('select pg_reload_conf()');
  });
  // Left behind when a case fails, it would fail the next ones too.
  t.beforeEach(() => admin('drop table if exists public.kept_copy'));
  const refuses = (run: Promise<unknown>, pattern: RegExp) => assert.rejects(run, pattern);
  const sha = `repeat('a', 64)`;
  let next = PRICE_HOT_DAYS + 20;
  /** A day with 100 prices and its closing prices finished, well away from every other test's days. */
  const newDay = async (day = isoDay(-(next += 5))) => {
    await admin(`create table if not exists public.${partitionOf(day)} partition of public.provider_offer_history
        for values from ('${day} 00:00:00+00') to (timestamptz '${day} 00:00:00+00' + interval '1 day');
      insert into public.provider_offer_history (provider_key, provider_event_id, provider_market_key, sport_key, line,
        over_odds, under_odds, devig_mode, is_opening, is_closing, snapshot_at, idempotency_key, source_run_id)
      select 'sgo', 'event', 'market', 'NBA', 5.5, -110, -110, 'PAIRED', false, false,
        timestamptz '${day} 00:00:00+00' + i * interval '1 minute', '${day}-' || i,
        case when i <= 40 then '00000000-0000-4000-8000-000000002521'::uuid end from generate_series(1, 100) i;
      insert into public.system_runs (run_type, status, details)
        values ('closing_price.day', 'succeeded', jsonb_build_object('day', '${day}', 'finished', true))`);
    return day;
  };
  const planSql = (day: string, key: string, source = 'provider_offer_history', rows = 100) =>
    `select public.warehouse_retention_plan_day('${day}', 'm', 'manifests/m', ${sha}, ${rows}, now(), now(), ${sha}, '${key}', 'test', '${source}')->>'plan_id'`;
  const executeSql = (id: string, name = 'execute_day') =>
    `select public.warehouse_retention_${name}('${id}', ${sha}, now(), 'test')`;
  const openLoad = (id: string, purpose = 'proof', limit: number | null = 23_500_000_000, rows: number | null = 100) =>
    admin(`select public.warehouse_retention_open_load('${id}', ${sha}, ${sha}, '${purpose}', ${rows}, ${limit})->>'table'`);
  const openLoadSql = (id: string) => `select public.warehouse_retention_open_load('${id}', ${sha}, ${sha}, 'proof', 100, 23500000000)`;
  const load = async (id: string, from: string, purpose = 'proof') => {
    const table = await openLoad(id, purpose);
    await admin(`insert into ${table} select * from ${from}`);
    return table;
  };
  const close = (id: string, table: string, limit = 23_500_000_000) => admin(`select public.warehouse_retention_close_load('${id}', '${table}', now(), 'test', ${limit})`);
  const proved = async (day: string, key: string) => {
    const id = await admin(planSql(day, key));
    await close(id, await load(id, `public.${partitionOf(day)}`));
    return id;
  };
  const rowsLeft = (day: string) => admin(`select count(*) from public.provider_offer_history
    where snapshot_at >= '${day} 00:00:00+00' and snapshot_at < timestamptz '${day} 00:00:00+00' + interval '1 day'`);
  const savePick = (metadata: Record<string, unknown>, createdAt = 'now()') =>
    `insert into public.picks (market, selection, source, stake_units, status, metadata, created_at)
      values ('moneyline', 'Home', 'smart-form', 1, 'validated', ${quote(JSON.stringify(metadata))}::jsonb, ${createdAt})`;
  const voidPicks = () => admin(`update public.picks set status = 'voided' where status = 'validated'`);
  const waitFor = async (condition: string) => {
    for (let tries = 0; (await admin(condition)) !== 't'; tries++) {
      assert.ok(tries < 60, `never happened: ${condition}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  /** Runs `sql` in a second session that then stays open for a while, and returns once it has run. */
  const openSession = async (name: string, begin: string, sql: string, seconds: number, then = 'commit'): Promise<void> => {
    const done = admin(`set application_name = '${name}'; ${begin}; ${sql}; select pg_sleep(${seconds}); ${then}`);
    done.catch(() => {});
    await waitFor(`select exists (select 1 from pg_stat_activity where application_name = '${name}' and query like '%pg_sleep%' and wait_event = 'PgSleep')`);
  };
  await voidPicks();

  await t.test('the older 10,000-row path removes no prices, proved or not', async () => {
    const day = await newDay();
    const older = await admin(`select public.warehouse_retention_plan_window('provider_offer_history', '${day}', 'm', 'manifests/m',
      ${sha}, 100, now(), now(), ${sha}, 'older', 'test')->>'plan_id'`);
    await refuses(admin(executeSql(older, 'execute_window')), /only as a whole proved day/);
    const id = await proved(day, 'older-proved');
    await admin(`update public.${partitionOf(day)} set over_odds = -999 where idempotency_key = '${day}-1'`);
    await refuses(admin(executeSql(id, 'execute_window')), /only as a whole proved day/);
    assert.equal(await rowsLeft(day), '100');
    // Whatever the day's table is called.
    await admin(`alter table public.${partitionOf(day)} rename to renamed_day`);
    await refuses(admin(executeSql(older, 'execute_window')), /only as a whole proved day/);
    await refuses(admin(executeSql(id, 'execute_window')), /only as a whole proved day/);
    await admin(`alter table public.renamed_day rename to ${partitionOf(day)}`);
    assert.equal(await rowsLeft(day), '100');
  });

  await t.test('the scheduled login removes only what its own run planned and proved, two days a day', async () => {
    const url = new URL(DSN!);
    url.username = LOGINS.scheduled;
    url.password = 'disposable';
    const scheduled = (sql: string) => runPsqlScript(url.toString(), sql, {}, 'warehouse retention phase');
    const run = (id: string, key: string) =>
      scheduled(`select public.warehouse_retention_execute_scheduled_day('${id}', ${sha}, now(), 'test', ${quote(key)})->>'status'`);
    const key = (runKey: string, day: string) => `${runKey}:provider_offer_history:${day}`;
    const today = () => admin(`select count(*) from public.warehouse_retention_executions
      where source_name = 'provider_offer_history' and executed_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'`);
    // The removals of the tests before this one, so the count starts at nothing.
    await admin('truncate public.warehouse_retention_plans cascade');

    const [first, second, third] = [await newDay(), await newDay(), await newDay()];
    const id = await proved(first, key('100-1', first));
    // Nothing else is open to it, not even the function its own calls.
    for (const name of ['execute_day', 'execute_window']) await refuses(scheduled(executeSql(id, name)), /permission denied/);
    await refuses(scheduled(`drop table public.${partitionOf(first)}`), /must be owner/);
    await refuses(scheduled(`delete from public.system_runs`), /permission denied/);
    await refuses(scheduled(`select 1 from public.picks`), /permission denied/);
    // Another run's plan, another attempt's, and a key that isn't a run.
    for (const other of ['101-1', '100-2', '', '%']) await refuses(run(id, other), /planned by another run/);
    await refuses(scheduled(`select public.warehouse_retention_execute_scheduled_day('${id}', ${sha}, now(), 'test', null)`), /planned by another run/);
    // Not proved, or proved too long ago.
    const unproved = await admin(planSql(second, key('102-1', second)));
    await refuses(run(unproved, '102-1'), /not been restored and compared in the last two hours/);
    await admin(`alter table public.warehouse_retention_restore_proofs disable trigger user;
      update public.warehouse_retention_restore_proofs set proved_at = now() - interval '121 minutes' where plan_id = '${id}'`);
    await refuses(run(id, '100-1'), /not been restored and compared in the last two hours/);
    await admin(`update public.warehouse_retention_restore_proofs set proved_at = now() where plan_id = '${id}';
      alter table public.warehouse_retention_restore_proofs enable trigger user`);
    // The older checks still apply through it.
    await admin(savePick({ eventStartTime: `${first}T19:30:00.000Z` }));
    await refuses(run(id, '100-1'), /is not settled/);
    await voidPicks();
    assert.equal(await rowsLeft(first), '100');

    assert.equal(await run(id, '100-1'), 'removed');
    assert.equal(await run(id, '100-1'), 'skipped_already_executed', 'a repeat removes nothing more');
    await close(unproved, await load(unproved, `public.${partitionOf(second)}`));
    assert.equal(await run(unproved, '102-1'), 'removed');
    assert.equal(await today(), '2');
    const last = await proved(third, key('103-1', third));
    await refuses(run(last, '103-1'), /two days of prices were already removed today/);
    assert.equal(await rowsLeft(third), '100');
    assert.equal(await run(id, '100-1'), 'skipped_already_executed');
    // The next day it goes on.
    await admin(`alter table public.warehouse_retention_executions disable trigger user;
      update public.warehouse_retention_executions set executed_at = executed_at - interval '1 day';
      alter table public.warehouse_retention_executions enable trigger user`);
    assert.equal(await run(last, '103-1'), 'removed');

    // The old prices stay out of its reach, whatever run planned them.
    const before = await newDay('2026-07-31');
    await refuses(run(await proved(before, key('104-1', before)), '104-1'), /only daily prices from 2026-08-01 on/);
    await admin(`drop table public.${partitionOf(before)}`);
  });

  await t.test('a pick keeps its game’s day however it names the game', async () => {
    const day = await newDay();
    const start = `${day}T19:30:00.000Z`;
    await admin(`insert into public.events (sport_id, event_name, event_date, external_id, metadata)
      values ((select id from public.sports order by id limit 1), 'C vs. D', '2026-01-05', 'linked-game', jsonb_build_object('starts_at', '${start}')),
        ((select id from public.sports order by id limit 1), 'E vs. F', '2026-01-05', '12345', '{}'),
        -- Moved from the next evening in New York to this one.
        ((select id from public.sports order by id limit 1), 'I vs. J', date '${day}' + 1, 'moved-a-day', jsonb_build_object('starts_at', (date '${day}' + 1)::text || 'T00:30:00.000Z'))`);
    const universe = await admin(`with u as (insert into public.market_universe (provider_key, provider_event_id, provider_market_key, sport_key,
        league_key, market_type_id, canonical_market_key, last_offer_snapshot_at)
      values ('sgo', 'linked-game', 'points-home-game-ml-home', 'NBA', 'NBA', (select id from public.market_types order by id limit 1), 'k', now()) returning id)
      select id from u`);
    const free = `select public.warehouse_retention_assert_day_removable('${day}')`;
    const early = `timestamptz '${day} 00:00:00+00' - interval '20 days'`;
    const holds: Array<[string, Record<string, unknown>, string?]> = [
      ['marketUniverseId', { marketUniverseId: universe }],
      ['universeId', { universeId: universe }],
      ['providerEventId', { providerEventId: 'linked-game' }],
      ['gameDate', { gameDate: day }],
      ['eventDate', { eventDate: day }],
      ['a link that beats a wrong typed date', { marketUniverseId: universe, date: '2026-03-03' }],
      ['no game and no date, saved weeks before', { eventName: 'C vs. D' }, early],
      ['an unknown market link and no date', { marketUniverseId: '00000000-0000-4000-8000-00000000dead' }, early],
      // Saved with a wrong date, so only the link holds the day. clv-service trims every one of these.
      ['a market link with spaces', { marketUniverseId: ` \u00a0${universe}\n`, date: '2026-03-03' }],
      ['a blank market link before a good one', { marketUniverseId: ' \t', universeId: `${universe} `, date: '2026-03-03' }],
      ['a market link without hyphens', { marketUniverseId: universe.replaceAll('-', '').toUpperCase(), date: '2026-03-03' }],
      ['a game id with spaces', { eventId: '\ufefflinked-game ', date: '2026-03-03' }],
      ['a feed id with spaces', { providerEventId: ' linked-game\u2003', date: '2026-03-03' }],
      ['a start time with spaces', { eventStartTime: ` ${start}`, date: '2026-03-03' }],
      ['a game id that is a number, which grading ignores', { eventId: 12345 }, early],
      // The game's own date is January 5 and it started on this day. Grading finds it by date and name, teams or player.
      ['a moved game named with its date', { eventName: ' c vs. d ', date: '2026-01-05' }],
      ['a moved game named in the thesis', { thesis: 'C vs. D total over 220', eventDate: '2026-01-05' }],
      ['a moved game’s date and a player', { playerId: 'someone', gameDate: '2026-01-05' }],
      ['a moved game’s date and two teams', { participantResolution: { resolution: 'canonical' }, eventStartTime: '2026-01-06T00:30:00Z' }],
      ['a game moved one evening earlier, named with its old UTC start', { eventName: 'I vs. J', eventStartTime: `${dayAfter(day, 2)}T00:30:00.000Z` }],
      ['a game chosen by name only', { eventId: 'pick-hold-game', eventIdSource: 'event_name' }, early],
    ];
    const missed: string[] = [];
    for (const [name, metadata, createdAt] of holds) {
      await admin(savePick(metadata, createdAt));
      await admin(free).then(() => missed.push(name), (error: Error) => assert.match(error.message, /is not settled/));
      await voidPicks();
    }
    assert.deepEqual(missed, []);
    // A day long before the pick was saved, or away from its known game, isn't kept.
    await admin(savePick({ eventName: 'C vs. D' }));
    await admin(savePick({ marketUniverseId: universe, date: '2026-03-03' }));
    await admin(`select public.warehouse_retention_assert_day_removable('${await newDay()}')`);
    await voidPicks();
    // A date no moved game has holds nothing.
    await admin(savePick({ eventName: 'C vs. D', date: '2026-03-03' }));
    await admin(free);
    await voidPicks();
  });

  await t.test('grades saved together all have to be settled', async () => {
    const day = await newDay();
    const look = `select public.warehouse_retention_assert_day_removable('${day}')`;
    const graded = async (n: number, low: string, high: string, lowCorrectsHigh = false) => {
      const pick = await admin(`with p as (${savePick({ date: day })} returning id) select id from p`);
      const id = (last: string) => `'00000000-0000-4000-8000-0000000000${n}${last}'`;
      const row = (last: string, status: string, source: string, corrects = 'null') =>
        `(${id(last)}, '${pick}', '${status}', ${status === 'settled' ? `'win', null` : `null, 'check'`}, '${source}', ${corrects}, '2026-12-01Z')`;
      await admin(`insert into public.settlement_records (id, pick_id, status, result, review_reason, source, corrects_id, created_at)
        values ${row('b', high, 'grading')}, ${row('a', low, 'operator', lowCorrectsHigh ? id('b') : 'null')}`);
    };
    await graded(1, 'settled', 'settled');
    await admin(look);
    for (const [n, low, high, corrects] of [[2, 'settled', 'manual_review', false], [3, 'manual_review', 'settled', false], [4, 'manual_review', 'settled', true]] as const) {
      await graded(n, low, high, corrects);
      await refuses(admin(look), /is not settled/);
      await voidPicks();
    }
  });

  await t.test('a refused pick holds its day until it is voided', async () => {
    const day = await newDay();
    const look = `select public.warehouse_retention_assert_day_removable('${day}')`;
    // Grading takes a refused Track Only pick that is still `validated`.
    for (const status of ['awaiting_approval', 'posted', 'queued', 'validated']) {
      const pick = await admin(`with p as (${savePick({ date: day, distributionMode: 'track-only' }).replace("'validated'", `'${status}'`)} returning id) select id from p`);
      await admin(`update public.picks set approval_status = 'rejected' where id = '${pick}'`);
      await refuses(admin(look), /is not settled/);
      await admin(`update public.picks set status = 'voided' where id = '${pick}'`);
      await admin(look);
    }
  });

  await t.test('a removed day archived again with the same rows can still be restored', async () => {
    const day = await newDay();
    const id = await proved(day, 'archived-again');
    await admin(`create table public.kept_copy as select * from public.${partitionOf(day)}`);
    const openWith = (purpose: string) => admin(`select public.warehouse_retention_open_load('${id}', repeat('b', 64), repeat('b', 64), '${purpose}', 100, 23500000000)->>'table'`);
    await refuses(openWith('proof'), /archive fingerprint does not match/);
    await admin(executeSql(id));
    // Changed rows are still refused, whatever the file says.
    const changed = await openWith('restore');
    await admin(`insert into ${changed} select * from public.kept_copy; update ${changed} set over_odds = -999 where idempotency_key = '${day}-1'`);
    await refuses(close(id, changed), /does not match the day/);
    const table = await openWith('restore');
    await admin(`insert into ${table} select * from public.kept_copy`);
    // No collection run is gone here, so only the look before the indexes are built can stop it.
    const size = Number(await admin('select pg_database_size(current_database())'));
    await refuses(close(id, table, size + 100_000_000 + 8192), /it was stopped/);
    assert.match(await close(id, table), /recovered/);
    assert.equal(await rowsLeft(day), '100');
    await admin('drop table public.kept_copy');
  });

  await t.test('the last look gives up when it takes too long, and nothing is removed', async () => {
    const day = await newDay();
    const id = await proved(day, 'slow-look');
    // Games and no open pick at all: the time still counts.
    await refuses(admin(`begin; set local session_replication_role = replica; update public.picks set status = 'voided';
      select public.warehouse_retention_assert_day_removable('${day}', now() - interval '1 second')`), /took too long/);
    await admin(savePick({ date: '2026-03-03' }));
    await refuses(admin(`select public.warehouse_retention_assert_day_removable('${day}', now() - interval '1 second')`), /took too long/);
    // A look that is slow only while the locks are held.
    const original = await admin(`select pg_get_functiondef('public.warehouse_retention_in_time(timestamptz, uuid)'::regprocedure)`);
    await admin(original.replace(/begin/i, 'begin if p_deadline is not null then perform pg_sleep(5.1); end if;'));
    try {
      await refuses(admin(executeSql(id)), /took too long while they were locked; nothing was removed/);
    } finally {
      await admin(original);
    }
    assert.equal(await rowsLeft(day), '100');
    await voidPicks();
    await admin(executeSql(id));
    assert.equal(await rowsLeft(day), '0');
  });

  await t.test('the room is checked again when a copy is loaded', async () => {
    const day = await newDay();
    const id = await admin(planSql(day, 'room'));
    const size = Number(await admin('select pg_database_size(current_database())'));
    await refuses(openLoad(id, 'proof', size + 50_000_000), /could take the database to .* it was stopped/);
    await refuses(openLoad(id, 'proof', null), /none given/);
    assert.equal(await admin(`select count(*) from pg_class where relnamespace = 'warehouse_load'::regnamespace and relname like 'proof%'`), '0');
    await refuses(openLoad(id, 'proof', 23_500_000_001), /can't be above/);
    // A big copy that a failed load left behind doesn't block the retry that clears it.
    const left = await openLoad(id, 'proof', size + 200_000_000);
    await admin(`insert into ${left} select (jsonb_populate_record(h, jsonb_build_object('id', gen_random_uuid()))).*
      from public.${partitionOf(day)} h, generate_series(1, 200000) where h.idempotency_key = '${day}-1'`);
    const [full, leftSize] = (await admin(`select pg_database_size(current_database()), pg_total_relation_size('${left}')`)).split('|').map(Number);
    assert.ok(leftSize! > 25_000_000, String(leftSize));
    // Planning, which comes first in a run, doesn't count it either.
    const planned = Number(await admin(planSql(day, 'room-again').replace(`->>'plan_id'`, `->>'database_bytes'`)));
    assert.ok(planned <= full! - leftSize! + 1_000_000, `${planned} of ${full}`);
    await openLoad(id, 'proof', full! + 100_000_000 - 20_000_000);
  });

  await t.test('a restore has to fit the plan, and one that was given up stops counting', async () => {
    const [day, other] = [await newDay(), await newDay()];
    const [id, next] = [await proved(day, 'given-up'), await proved(other, 'after-given-up')];
    const dayBytes = Number(await admin(`select pg_total_relation_size('public.${partitionOf(day)}')`));
    await admin(executeSql(id));
    const tables = () => admin(`select string_agg('warehouse_load.' || relname, ',') from pg_class
      where relnamespace = 'warehouse_load'::regnamespace and relkind = 'r'`);
    const before = await tables();
    // An archive with another number of rows is refused before there is a table to load it into.
    for (const rows of [99, 101, null]) await refuses(openLoad(id, 'restore', 23_500_000_000, rows), /the archive holds .* rows and the plan 100; nothing was loaded/);
    assert.equal(await tables(), before);
    // It is counted at twice the day's table and indexes.
    await admin(`do $$ declare r record; begin for r in select relname from pg_class where relnamespace = 'warehouse_load'::regnamespace and relkind = 'r'
      loop execute format('drop table warehouse_load.%I', r.relname); end loop; end $$`);
    const size = Number(await admin('select pg_database_size(current_database())'));
    const needs = await openLoad(id, 'restore', 1).then(String, (error: Error) => Number(/database to (\d+) bytes/.exec(error.message)?.[1]) - size);
    assert.ok(Number(needs) >= 100_000_000 + 2 * dayBytes - 16_384, `${needs} for ${dayBytes}`);

    // A restore counts as running for an hour. Until then no other copy can be opened, and it stays.
    const restore = await openLoad(id, 'restore');
    await refuses(admin(openLoadSql(next)), /another day is being put back/);
    await refuses(admin(`begin isolation level repeatable read; ${openLoadSql(next)}`), /needs the read committed isolation level/);
    // Given up, it makes room at once.
    await admin(`begin; select public.warehouse_retention_drop_load('${id}', '${restore}'); ${openLoadSql(next)}; rollback`);
    assert.ok((await tables()).split(',').includes(restore));
    const secondsAgo = async (seconds: number) => {
      const name = restore.slice('warehouse_load.'.length, -16) + (Math.floor(Date.now() / 1000) - seconds).toString(16).padStart(8, '0') + '00000000';
      await admin(`alter table ${(await tables()).split(',').find((table) => table.includes('restore_'))} rename to ${name}`);
      return `warehouse_load.${name}`;
    };
    const recent = await secondsAgo(3500);
    await refuses(admin(openLoadSql(next)), /another day is being put back/);
    assert.ok((await tables()).split(',').includes(recent));
    const givenUp = await secondsAgo(3700);
    await admin(openLoadSql(next));
    assert.ok(!(await tables()).split(',').includes(givenUp), 'cleared by the next load');
    // The day itself can still be put back later.
    const again = await openLoad(id, 'restore');
    assert.match(again, /restore_/);
    await admin(`select public.warehouse_retention_drop_load('${id}', '${again}')`);
  });

  await t.test('a pick saved or reopened just before the drop stops it', async () => {
    const day = await newDay();
    const pick = savePick({ eventStartTime: `${day}T19:30:00.000Z` });
    const id = await proved(day, 'late-pick');
    const result = (run: Promise<unknown>) => run.then(() => 'removed', (error: Error) => error.message);
    /** The removal has compared the day and is held up by someone else's lock. */
    const heldUp = () => waitFor(`select exists (select 1 from pg_stat_activity where query like '%warehouse_retention_execute_day%'
      and pid <> pg_backend_pid() and (wait_event = 'PgSleep' or wait_event_type = 'Lock'))`);
    // A long read of the prices, then a write to a table prices refer to: picks can still be saved.
    for (const [name, sql] of [
      ['reader', `lock table public.${partitionOf(day)} in access share mode`],
      ['collector', `update public.system_runs set status = status where id = '00000000-0000-4000-8000-000000002521'`],
    ] as const) {
      await openSession(name, 'begin', sql, 2);
      const removal = result(admin(executeSql(id)));
      await heldUp();
      await admin(`set lock_timeout = '500ms'; ${pick}`);
      assert.match(await removal, /is not settled/, name);
      assert.equal(await rowsLeft(day), '100');
      await voidPicks();
    }
    // A pick being saved in a session that hasn't finished yet.
    await openSession('saving', 'begin', pick, 2);
    assert.match(await result(admin(executeSql(id))), /is not settled/);
    await voidPicks();
    await openSession('saving-slowly', 'begin', pick, 18, 'rollback');
    assert.match(await result(admin(executeSql(id))), /in use right now; nothing was removed/);
    await waitFor(`select not exists (select 1 from pg_stat_activity where application_name = 'saving-slowly')`);

    // The pick's market moves to a game on this day while the removal is running.
    const elsewhere = await admin(`with u as (insert into public.market_universe (provider_key, provider_event_id, provider_market_key,
        sport_key, league_key, market_type_id, canonical_market_key, last_offer_snapshot_at)
      values ('sgo', 'nowhere', 'moved', 'NBA', 'NBA', (select id from public.market_types order by id limit 1), 'k', now()) returning id)
      select id from u`);
    await admin(`insert into public.events (sport_id, event_name, event_date, external_id, metadata)
      values ((select id from public.sports order by id limit 1), 'G vs. H', '${day}', 'moved-game', '{}')`);
    await admin(savePick({ marketUniverseId: elsewhere, date: '2026-01-05' }));
    await openSession('moving', 'begin', `update public.market_universe set provider_event_id = 'moved-game' where id = '${elsewhere}'`, 2);
    assert.match(await result(admin(executeSql(id))), /is not settled/, 'the market moved');
    await voidPicks();
    // Someone holds the receipts. The removal waits for them before it locks prices or picks, not after.
    await openSession('receipts', 'begin', 'lock table public.warehouse_retention_executions in share mode', 2);
    const waiting = result(admin(executeSql(id)));
    await heldUp();
    await admin(`set lock_timeout = '500ms'; ${pick}`);
    assert.match(await waiting, /is not settled/, 'receipts');
    await voidPicks();
    assert.equal(await rowsLeft(day), '100');

    // The collector holds a table the drop needs and then writes prices. Neither may be cancelled.
    const saving = `begin; update public.system_runs set status = status where id = '00000000-0000-4000-8000-000000002521';
      select pg_sleep(2); insert into public.provider_offer_history select (jsonb_populate_record(h, jsonb_build_object('id',
        gen_random_uuid(), 'idempotency_key', 'collector-' || gen_random_uuid()))).* from public.${partitionOf(NEIGHBOUR)} h limit 1; commit`;
    const collector = result(admin(`set application_name = 'saving-prices'; ${saving}`));
    await waitFor(`select exists (select 1 from pg_stat_activity where application_name = 'saving-prices' and wait_event = 'PgSleep')`);
    assert.equal(await result(admin(executeSql(id))), 'removed');
    assert.equal(await collector, 'removed', 'the collector finished its own work');
    assert.equal(await rowsLeft(day), '0');
  });

  await t.test('the last look at the picks is quick, because everyone else waits for it', async () => {
    const day = await newDay();
    await admin(`insert into public.events (sport_id, event_name, event_date, external_id, metadata)
        select (select id from public.sports order by id limit 1), 'Game ' || i, '2026-01-05', 'many-' || i, '{}' from generate_series(1, 1000) i;
      insert into public.market_universe (provider_key, provider_event_id, provider_participant_id, provider_market_key, sport_key,
          league_key, market_type_id, canonical_market_key, last_offer_snapshot_at)
        select 'sgo', 'many-' || (i % 1000 + 1), 'player-' || i, 'many', 'NBA', 'NBA', (select id from public.market_types order by id limit 1), 'k', now()
          from generate_series(1, 110000) i;
      insert into public.picks (market, selection, source, stake_units, status, metadata)
        select 'moneyline', 'Home', 'smart-form', 1, 'validated', case i % 3
            when 0 then jsonb_build_object('marketUniverseId', u.id)
            when 1 then jsonb_build_object('eventId', 'many-' || i, 'date', '2026-01-05')
            else jsonb_build_object('eventId', gen_random_uuid(), 'providerEventId', 'many-' || i) end
          from (select id, row_number() over () as i from (select id from public.market_universe where provider_market_key = 'many' limit 60) m) u`);
    await admin('analyze public.events, public.market_universe, public.picks');
    const times = JSON.parse(
      await admin(`do $$ begin perform public.warehouse_retention_assert_day_removable('${day}'); end $$;
        select extract(epoch from clock_timestamp())::text as started \\gset
        select public.warehouse_retention_assert_day_removable('${day}') \\g /dev/null
        select jsonb_build_array(round((extract(epoch from clock_timestamp()) - :started) * 1000))`),
    ) as number[];
    t.diagnostic(`one look at 60 open picks: ${times[0]} ms`);
    assert.ok(times[0]! < 250, `took ${times[0]} ms`);
    await voidPicks();
  });

  await t.test('an older snapshot can’t hide rows from the last comparison', async () => {
    const day = await newDay();
    const id = await proved(day, 'snapshot');
    await openSession('old-snapshot', 'begin isolation level repeatable read', 'select count(*) from public.sports', 2, `${executeSql(id)}; commit`);
    await admin(`insert into public.provider_offer_history select (jsonb_populate_record(h, jsonb_build_object('id', gen_random_uuid(),
      'idempotency_key', '${day}-late'))).* from public.${partitionOf(day)} h limit 1`);
    await waitFor(`select not exists (select 1 from pg_stat_activity where application_name = 'old-snapshot')`);
    assert.equal(await rowsLeft(day), '101');
  });

  await t.test('a check that finishes after the removal doesn’t become a restore', async () => {
    const day = await newDay();
    const id = await proved(day, 'second-check');
    await admin(`create table public.kept_copy as select * from public.${partitionOf(day)}`);
    await refuses(openLoad(id, 'restore'), /has not been removed/);
    const check = await load(id, 'public.kept_copy');
    await admin(executeSql(id));
    await refuses(close(id, check), /loaded for a check/);
    assert.equal(await admin(`select to_regclass('public.${partitionOf(day)}') is null`), 't');
    // Asking for a check now is refused before it touches anything.
    await refuses(openLoad(id), /already removed/);
    assert.equal(await admin(`select to_regclass('${check}') is not null`), 't');
    // A restore has a table of its own. The slow check can neither fill it nor finish it.
    const restore = await openLoad(id, 'restore');
    assert.notEqual(restore, check);
    await refuses(admin(`insert into ${check} select * from public.kept_copy`), /does not exist/);
    await refuses(close(id, check), /does not exist/);
    await refuses(close(id, restore.replace('restore_', 'proof_')), /does not exist/);
    await refuses(close(id, `${restore}; drop table public.picks`), /under that name/);
    // Nor can one restore finish another's copy.
    const second = await load(id, 'public.kept_copy', 'restore');
    await refuses(close(id, restore), /does not exist/);
    const receipt = JSON.parse(await close(id, second)) as Record<string, unknown>;
    assert.deepEqual([receipt.status, receipt.source_runs_cleared], ['recovered', 0]);
    await admin('drop table public.kept_copy');
  });

  await t.test('two checks opened at once leave one copy, not two', async () => {
    const [one, two] = [await admin(planSql(await newDay(), 'copy-one')), await admin(planSql(await newDay(), 'copy-two'))];
    await openSession('opening', 'begin', openLoadSql(one), 1);
    await admin(openLoadSql(two));
    await waitFor(`select not exists (select 1 from pg_stat_activity where application_name = 'opening')`);
    assert.equal(await admin(`select string_agg(relname, ',') from pg_class where relnamespace = 'warehouse_load'::regnamespace
      and relkind = 'r' and relname like 'proof%' and relname not like 'proof\\_${two.replaceAll('-', '')}\\_%'`), '');
  });

  await t.test('a big restore keeps to its room, and one that finishes late is not taken for a leftover', async () => {
    const [day, other] = [await newDay(), await newDay()];
    const run = '00000000-0000-4000-8000-000000002523';
    // Rows of about 1,200 bytes that all lose their collection run.
    await admin(`insert into public.system_runs (id, run_type, status) values ('${run}', 'ingestor.cycle', 'succeeded');
      insert into public.${partitionOf(day)} select (jsonb_populate_record(h, jsonb_build_object('id', gen_random_uuid(), 'source_run_id', '${run}',
          'idempotency_key', 'wide-${day}-' || i, 'provider_market_key',
          (select string_agg(md5(i || '-' || k), '') from generate_series(1, 28) k)))).*
        from public.${partitionOf(day)} h, generate_series(1, 20000) i where h.idempotency_key = '${day}-1'`);
    const id = await admin(planSql(day, 'big', 'provider_offer_history', 20100));
    const copy = async (purpose: string) => {
      const table = await openLoad(id, purpose, 23_500_000_000, 20100);
      await admin(`insert into ${table} select * from public.kept_copy`);
      return table;
    };
    await admin(`create table public.kept_copy as select * from public.${partitionOf(day)}`);
    await close(id, await copy('proof'));
    await admin(executeSql(id));
    await admin(`delete from public.system_runs where id = '${run}'`);
    const next = await admin(planSql(other, 'after-big'));
    const size = () => admin('select pg_database_size(current_database())').then(Number);
    const before = await size();
    const reserved = Number(await admin(`select public.warehouse_retention_restore_bytes('${id}')`));
    const table = await copy('restore');
    // Opened over an hour ago, and it finishes while another load waits to clear it.
    const late = `${table.slice(0, -16)}${(Math.floor(Date.now() / 1000) - 3700).toString(16).padStart(8, '0')}00000000`;
    await admin(`alter table ${table} rename to ${late.slice('warehouse_load.'.length)}`);
    // Its indexes are measured before they are built. Without that, the rows written twice are still watched.
    const room = (await size()) + 100_000_000;
    await refuses(close(id, late, room + 5_000_000), /could take the database to .* it was stopped/);
    const measure = await admin(`select pg_get_functiondef('public.warehouse_retention_index_bytes(regclass, regclass, uuid[])'::regprocedure)`);
    await admin(`create or replace function public.warehouse_retention_index_bytes(p_load regclass, p_target regclass, p_twice uuid[])
      returns numeric language sql as 'select 0'`);
    await refuses(close(id, late, room + 5_000_000), /could take the database to .* it was stopped/);
    const over = (await size()) - room + 100_000_000 - 5_000_000;
    assert.ok(over < 6_000_000, `went ${over} bytes past the stop`);
    await admin(`${measure}; vacuum full ${late}`);
    await openSession('late-restore', 'begin', `select public.warehouse_retention_close_load('${id}', '${late}', now(), 'test', 23500000000)`, 2);
    const full = await size();
    t.diagnostic(`a restore took ${full - before} of the ${reserved} bytes kept for it`);
    assert.ok(full - before <= reserved, `took ${full - before} of ${reserved}`);
    assert.ok(full - before > 20_000 * 1800, 'more than a fixed size for each row would have given it');
    await refuses(openLoad(next, 'proof', full + 100_000_000 - 10_000_000), /could take the database to/);
    assert.equal(await rowsLeft(day), '20100');
    await admin('drop table public.kept_copy');
  });

  await t.test('a load is stopped by the real size, whatever the archive holds', async () => {
    const day = await newDay();
    const rows = 40_000;
    const narrow = `select (jsonb_populate_record(h, jsonb_build_object('id', gen_random_uuid(), 'idempotency_key', 'n-${day}-' || i))).*
      from public.${partitionOf(day)} h, generate_series(1, ${rows}) i where h.idempotency_key = '${day}-1'`;
    await admin(`insert into public.${partitionOf(day)} ${narrow}`);
    const id = await admin(planSql(day, 'longer-values', 'provider_offer_history', rows + 100));
    // The archive has as many rows, but each is about 1,600 bytes: 64 MB instead of 12.
    await admin(`create table public.kept_copy as select * from public.${partitionOf(day)};
      update public.kept_copy h set idempotency_key = (select string_agg(md5(h.idempotency_key || k), '') from generate_series(1, 44) k)`);
    const size = () => admin('select pg_database_size(current_database())').then(Number);
    const stop = (await size()) + 25_000_000;
    const table = await openLoad(id, 'proof', stop + 100_000_000, rows + 100);
    await refuses(admin(`insert into ${table} select * from public.kept_copy`), /could take the database to .* it was stopped/);
    const over = (await size()) - stop;
    t.diagnostic(`a load went ${over} bytes past the stop`);
    assert.ok(over > -5_000_000 && over < 6_000_000, `went ${over} bytes past the stop`);
    // One row at a time counts too, and the copy can be given back at once.
    await refuses(admin(`insert into ${table} select * from public.kept_copy limit 1`), /it was stopped/);
    await admin(`truncate ${table}`);
    // A row is counted before it is written, however long it is.
    const empty = await size();
    await refuses(admin(`insert into ${table} select (jsonb_populate_record(h, jsonb_build_object('sport_key',
      (select string_agg(md5(i::text), '') from generate_series(1, 1250000) i)))).* from public.${partitionOf(day)} h limit 1`), /it was stopped/);
    assert.ok((await size()) - empty < 100_000, 'nothing of the row was written');
    // The session can set what it likes: the room for this copy is fixed.
    await refuses(admin(`select set_config('warehouse_load.unchecked_bytes', '-1000000000000', false); insert into ${table} select * from public.kept_copy`), /it was stopped/);
    assert.ok((await size()) - stop < 1_000_000);
    // A copy dropped by the opening keeps its room until that transaction is done, so no row goes in before.
    await admin(`truncate ${table}`);
    await refuses(
      admin(`begin; select public.warehouse_retention_open_load('${id}', ${sha}, ${sha}, 'proof', ${rows + 100}, ${stop + 100_000_000});
        savepoint inside;
        do $$ begin execute format('insert into warehouse_load.%I select * from public.kept_copy limit 1', (select relname from pg_class
          where relnamespace = 'warehouse_load'::regnamespace and relkind = 'r' and relname like 'proof%' order by oid desc limit 1)); end $$; commit`),
      /after the transaction that opened it/,
    );
    await admin(`insert into ${table} select * from public.kept_copy limit 1`);
    const drop = (plan: string, name: string) => admin(`select public.warehouse_retention_drop_load('${plan}', '${name}')`);
    await refuses(drop(id, `public.${partitionOf(day)}`), /no archived day is loaded/);
    await refuses(drop('00000000-0000-4000-8000-000000000001', table), /no archived day is loaded/);
    await drop(id, table);
    assert.ok((await size()) < stop - 20_000_000);
    await admin('drop table public.kept_copy');
  });

  await t.test('a quarantine day with long keys is refused before it is written back, and stopped if that was wrong', async () => {
    const quarantine = 'public.provider_offers_legacy_quarantine';
    const [narrow, wide] = ['2026-04-25', '2026-04-26'];
    const seed = (day: string, rows: number, key: string) => `insert into ${quarantine} (provider_key, provider_event_id, provider_market_key,
        sport_key, line, over_odds, under_odds, devig_mode, snapshot_at, idempotency_key)
      select 'sgo', 'event', 'market', 'NBA', 5.5, -110, -110, 'PAIRED', timestamptz '${day} 00:00:00+00' + i * interval '1 second', ${key} from generate_series(1, ${rows}) i`;
    await admin(`truncate ${quarantine}; ${seed(narrow, 60_000, `'narrow-' || i`)};
      ${seed(wide, 10_000, `(select string_agg(md5(i || '-' || k), '') from generate_series(1, 50) k)`)};
      create table public.kept_copy as select * from ${quarantine}`);
    const plans: Record<string, string> = {};
    for (const [day, rows] of [[narrow, 60_000], [wide, 10_000]] as const) {
      const id = (plans[day] = await admin(planSql(day, `long-keys-${day}`, 'provider_offers_legacy_quarantine', rows)));
      const table = await openLoad(id, 'proof', undefined, rows);
      await admin(`insert into ${table} select * from public.kept_copy where snapshot_at::date = '${day}'`);
      await close(id, table);
    }
    await admin(`set timezone = 'UTC'; select public.warehouse_retention_empty_quarantine(
      jsonb_build_array(${Object.values(plans).map((id) => `jsonb_build_object('plan_id', '${id}', 'manifest_sha256', ${sha})`).join(', ')}), now(), 'test')`);
    const id = plans[wide]!;
    const size = () => admin('select pg_database_size(current_database())').then(Number);
    const start = await size();
    // The keys sit in one unique index, so the day's share by rows is far too small. It still gets in.
    const kept = Number(await admin(`select public.warehouse_retention_restore_bytes('${id}')`));
    const limit = start + kept + 100_500_000;
    const table = await openLoad(id, 'restore', limit, 10_000);
    await admin(`insert into ${table} select * from public.kept_copy where snapshot_at >= '${wide} 00:00:00+00'`);
    const loaded = await size();
    await refuses(close(id, table, limit), /could take the database to .* it was stopped/);
    assert.ok((await size()) - loaded < 100_000, 'nothing was written');
    // With that measurement gone, the check after each batch stops it.
    const measure = await admin(`select pg_get_functiondef('public.warehouse_retention_index_bytes(regclass, regclass, uuid[])'::regprocedure)`);
    await admin(`create or replace function public.warehouse_retention_index_bytes(p_load regclass, p_target regclass, p_twice uuid[])
      returns numeric language sql as 'select -1e9'`);
    await refuses(close(id, table, limit), /could take the database to .* it was stopped/);
    const over = (await size()) - (limit - 100_000_000);
    t.diagnostic(`putting a day back went ${over} bytes past the stop`);
    assert.ok(over > 0 && over < 20_000_000, `went ${over} bytes past the stop`);
    assert.equal(await admin(`select count(*) from ${quarantine}`), '0');
    await admin(`${measure}; truncate ${quarantine}`);
    const before = await size();
    const bound = Number(await admin(`select pg_table_size('${table}') + public.warehouse_retention_index_bytes('${table}', '${quarantine}', null)`));
    assert.match(await close(id, table), /recovered/);
    const took = (await size()) - before;
    t.diagnostic(`putting it back took ${took} of the ${bound} bytes measured before`);
    assert.ok(took <= bound, `${took} of ${bound}`);
    assert.equal(await admin(`select count(*), max(length(idempotency_key)) from ${quarantine}`), '10000|1600');
    await admin(`drop table public.kept_copy; truncate ${quarantine}`);
  });

  await t.test('a restore reports the rows whose collection run is gone', async () => {
    const day = await newDay();
    const run = '00000000-0000-4000-8000-000000002522';
    await admin(`insert into public.system_runs (id, run_type, status) values ('${run}', 'ingestor.cycle', 'succeeded');
      update public.${partitionOf(day)} set source_run_id = '${run}' where source_run_id is not null`);
    const id = await proved(day, 'cleared-runs');
    await admin(`create table public.kept_copy as select * from public.${partitionOf(day)}`);
    await admin(executeSql(id));
    await admin(`delete from public.system_runs where id = '${run}'`);
    const receipt = JSON.parse(await close(id, await load(id, 'public.kept_copy', 'restore'))) as Record<string, unknown>;
    assert.deepEqual([receipt.rows_restored, receipt.source_runs_cleared], [100, 40]);
    assert.equal(await admin(`select r.source_runs_cleared from public.warehouse_retention_recoveries r
      join public.warehouse_retention_executions e on e.id = r.execution_id where e.plan_id = '${id}'`), '40');
    await admin('drop table public.kept_copy');
  });

  // Last, because a rollback that went ahead would take the functions with it.
  await t.test('a rollback waits for a plan being made, then refuses', async () => {
    const day = await newDay();
    await admin('truncate public.warehouse_retention_plans cascade');
    const rollback = fs.readFileSync('db/migrations-rollback/20261228150000_work_2026122521_whole_day_price_removal.down.sql', 'utf8');
    // The older planner's plan for a day younger than the 45 days the rollback brings back.
    const young = isoDay(-(PRICE_HOT_DAYS + 6));
    await admin(`create table if not exists public.${partitionOf(young)} partition of public.provider_offer_history
        for values from ('${young} 00:00:00+00') to (timestamptz '${young} 00:00:00+00' + interval '1 day');
      insert into public.provider_offer_history select (jsonb_populate_record(h, jsonb_build_object('id', gen_random_uuid(),
        'idempotency_key', 'young-' || h.idempotency_key, 'snapshot_at', timestamptz '${young} 12:00:00+00'))).* from public.${partitionOf(day)} h`);
    const older = `select public.warehouse_retention_plan_window('provider_offer_history', '${young}', 'm', 'manifests/m', ${sha}, 100, now(), now(), ${sha}, 'young', 'test')`;
    // Held up before it has written its plan. The rollback waits for it, and then sees the plan.
    await openSession('holding', 'begin', `lock table public.${partitionOf(young)} in access exclusive mode`, 3);
    const planned = admin(`set application_name = 'planning-older'; ${older}`);
    planned.catch(() => {});
    await waitFor(`select exists (select 1 from pg_stat_activity where application_name = 'planning-older' and wait_event_type = 'Lock')`);
    await refuses(admin(rollback), /a plan to remove prices or odds is still open/);
    await planned;
    await admin('truncate public.warehouse_retention_plans cascade');
    // And already written, but not committed.
    await openSession('planning-older', 'begin', older, 2);
    await refuses(admin(rollback), /a plan to remove prices or odds is still open/);
    await admin('truncate public.warehouse_retention_plans cascade');
    await openSession('planning', 'begin', planSql(day, 'during-rollback'), 2);
    await refuses(admin(rollback), /whole-day retention plans exist/);
    assert.equal(await admin('select count(*) from public.warehouse_retention_day_plans'), '1');
  });
});
