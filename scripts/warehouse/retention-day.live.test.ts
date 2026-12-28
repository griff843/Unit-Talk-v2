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
  const rejected = await savePick(game);
  await admin(`update public.picks set approval_status = 'rejected' where id = '${rejected}'`);
  const graded = await savePick(game);
  const first = await settle(graded, 'settled');
  const posted = await savePick(game, 'settled');
  const postedFirst = await settle(posted, 'settled');
  const changes: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
    [draft, () => admin(`update public.picks set status = 'validated' where id = '${draft}'`),
      () => admin(`update public.picks set status = 'voided' where id = '${draft}'`)],
    [rejected, () => admin(`update public.picks set approval_status = 'approved' where id = '${rejected}'`),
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
    ['no date at all', { date: 'tomorrow' }, `${dayAfter(DAY, -2)}T12:00:00Z`, [NEIGHBOUR]],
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

  // A removed day that is being put back keeps its copy while other days are checked.
  const reopened = JSON.parse(
    await admin(`select public.warehouse_retention_open_load(id, manifest_sha256, object_sha256)::text
      from public.warehouse_retention_plans where id = '${oldRun.plans[0]!.plan_id}'`),
  ) as { table: string };

  // Leaving a day out, or skipping its proof, removes nothing.
  const partial = await plan2(quarantine, QUARANTINE_DAYS.slice(1), 'partial');
  await prove(partial);
  await refuses(execute(partial), /cover 1400 of 2100 rows/);
  assert.equal(await admin(`select to_regclass('${reopened.table}') is not null`), 't');
  const whole = await plan2(quarantine, QUARANTINE_DAYS, 'whole');
  await refuses(execute(whole), /has not been restored and compared/);
  await prove(whole);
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
    await runDayStep({ ...common, mode: 'restore-day', source: quarantine, dsn: phaseDsn('recover'), date, planId: whole.plans[i]!.plan_id });
  }
  assert.equal(await quarantineDigest(), quarantineBefore, 'every column of every quarantine row must come back');
  await assert.rejects(
    admin(`insert into public.${quarantine} select (jsonb_populate_record(q, jsonb_build_object('id', gen_random_uuid()))).*
             from public.${quarantine} q limit 1`),
    /provider_offers_idempotency_key_idx/,
    'the rule against duplicate prices must outlive the cleanup',
  );

  t.diagnostic(JSON.stringify({ source: SOURCE, rows: ROWS, archive_bytes: archived.byte_size, bytes_freed: removed.bytes_freed, ms: timings }));
});
