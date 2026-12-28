-- WORK-2026122521 — remove and restore one whole day of prices, safely.
--
-- UTV2-1370's path stops at 10,000 rows a window and moves restored rows as one JSON argument.
-- A busy price day has up to 3 million rows, so it could never remove one. This adds a path for
-- whole daily partitions of public.provider_offer_history:
--
--   1. plan     counts the day and fingerprints its content (planner role)
--   2. prove    loads the archived copy into a scratch table and compares it with that
--               fingerprint, every row and every column (recovery role)
--   3. execute  checks the day again, then drops its partition (executor role)
--   4. restore  loads the archived copy, compares it again, and attaches it (recovery role)
--
-- Step 3 refuses without step 2, so no day is removed until its own archive has been restored
-- and compared in full. Dropping a partition returns its space at once; deleting rows does not.
--
-- A day can be removed only when it is past hot retention, is not under the research hold, and
-- closing-price recovery has recorded it as finished (WORK-2026121554).
--
-- The same proof covers the April 23-29 prices in provider_offers_legacy_quarantine. That is one
-- table, not daily partitions, so its days are planned and proved one by one and then emptied
-- together (warehouse_retention_empty_quarantine). The empty table stays, because two views and a
-- health check read it.
--
-- Research hold: raw_payloads and odds_snapshots before 2026-08-01 can't be planned for removal by
-- any path. The models thread released its hold on prices on 2026-12-27, a day at a time, once that
-- day's archived copy has been loaded back and compared in full.
--
-- Hot retention of provider_offer_history and odds_snapshots goes from 45 to 14 days, because
-- 45 days of prices do not fit under the ingestor's 45 GB stop.
--
-- Nothing is removed, scheduled or enabled here. No login gets any of the three roles.
--
-- FAIL-CLOSED-PRECONDITION: public.warehouse_retention_day_plans, public.warehouse_retention_restore_proofs, public.warehouse_retention_day_digest(regclass, regclass, timestamp with time zone, timestamp with time zone), public.warehouse_retention_next_days(date, date, integer), public.warehouse_retention_empty_quarantine(jsonb, timestamp with time zone, text), public.warehouse_retention_assert_day_removable(date), public.warehouse_retention_plan_day(date, text, text, text, bigint, timestamp with time zone, timestamp with time zone, text, text, text, text), public.warehouse_retention_open_load(uuid, text, text), public.warehouse_retention_close_load(uuid, timestamp with time zone, text), public.warehouse_retention_execute_day(uuid, text, timestamp with time zone, text), public.warehouse_retention_research_hold(), public.warehouse_retention_require_restore_proof()

begin;

do $guard$
declare
  v_name text;
begin
  foreach v_name in array array['warehouse_retention_day_plans', 'warehouse_retention_restore_proofs'] loop
    if to_regclass('public.' || v_name) is not null then
      raise duplicate_table using message = format('public.%s already exists; refusing before DDL', v_name);
    end if;
  end loop;
  foreach v_name in array array[
    'warehouse_retention_day_digest(regclass,regclass,timestamptz,timestamptz)',
    'warehouse_retention_next_days(date,date,integer)',
    'warehouse_retention_empty_quarantine(jsonb,timestamptz,text)',
    'warehouse_retention_assert_day_removable(date)',
    'warehouse_retention_plan_day(date,text,text,text,bigint,timestamptz,timestamptz,text,text,text,text)',
    'warehouse_retention_open_load(uuid,text,text)',
    'warehouse_retention_close_load(uuid,timestamptz,text)',
    'warehouse_retention_execute_day(uuid,text,timestamptz,text)',
    'warehouse_retention_research_hold()',
    'warehouse_retention_require_restore_proof()'
  ] loop
    if to_regprocedure('public.' || v_name) is not null then
      raise duplicate_function using message = format('public.%s already exists; refusing before DDL', v_name);
    end if;
  end loop;
  if to_regnamespace('warehouse_load') is not null then
    raise duplicate_schema using message = 'schema warehouse_load already exists; refusing before DDL';
  end if;
end
$guard$;

create table public.warehouse_retention_day_plans (
  plan_id uuid primary key references public.warehouse_retention_plans(id),
  content_digest text not null
);

create table public.warehouse_retention_restore_proofs (
  plan_id uuid primary key references public.warehouse_retention_day_plans(plan_id),
  rows_compared bigint not null check (rows_compared > 0),
  content_digest text not null,
  proved_at timestamptz not null default clock_timestamp(),
  requested_by text not null,
  db_session_user text not null
);

alter table public.warehouse_retention_day_plans enable row level security;
alter table public.warehouse_retention_restore_proofs enable row level security;

create trigger warehouse_retention_day_plans_immutable
before update or delete on public.warehouse_retention_day_plans
for each row execute function public.warehouse_retention_control_immutable();
create trigger warehouse_retention_restore_proofs_immutable
before update or delete on public.warehouse_retention_restore_proofs
for each row execute function public.warehouse_retention_control_immutable();

alter table public.warehouse_retention_plans drop constraint warehouse_retention_plans_source_name_check;
alter table public.warehouse_retention_plans add constraint warehouse_retention_plans_source_name_check
  check (source_name in ('provider_offer_history', 'raw_payloads', 'odds_snapshots', 'system_runs', 'provider_offers_legacy_quarantine'));

-- Scratch tables for loading an archived day. Not exposed by the API.
create schema warehouse_load;
revoke all on schema warehouse_load from public;

create or replace function public.warehouse_retention_source_config(p_source text)
returns jsonb
language sql
immutable
strict
set search_path = ''
as $function$
  select case p_source
    when 'provider_offer_history' then jsonb_build_object('relation', 'public.provider_offer_history', 'time_column', 'snapshot_at', 'hot_days', 14)
    when 'raw_payloads' then jsonb_build_object('relation', 'public.raw_payloads', 'time_column', 'snapshot_at', 'hot_days', 21)
    when 'odds_snapshots' then jsonb_build_object('relation', 'public.odds_snapshots', 'time_column', 'snapshot_at', 'hot_days', 14)
    when 'system_runs' then jsonb_build_object('relation', 'public.system_runs', 'time_column', 'started_at', 'hot_days', 90)
    else null
  end
$function$;

-- A row count and an order-independent fingerprint of every column of every row.
-- Columns are read by name in the parent's order, so a partition and a loaded copy compare
-- equal whatever their physical order. trim_scale() makes 5.50 and 5.5 the same number.
-- p_shape is the table whose columns count. The window is for the quarantine, which is not partitioned.
create function public.warehouse_retention_day_digest(
  p_relation regclass,
  p_shape regclass default 'public.provider_offer_history',
  p_from timestamptz default null,
  p_to timestamptz default null
)
returns table(row_count bigint, content_digest text)
language plpgsql
stable
security definer
set search_path = ''
set timezone = 'UTC'
set datestyle = 'ISO, YMD'
as $function$
declare
  v_columns text;
begin
  select string_agg(
           case when a.atttypid = 'numeric'::regtype then format('trim_scale(r.%I)', a.attname)
                else format('r.%I', a.attname) end,
           ', ' order by a.attnum)
    into v_columns
    from pg_catalog.pg_attribute a
   where a.attrelid = p_shape
     and a.attnum > 0
     and not a.attisdropped;
  return query execute format(
    $q$select count(*),
              coalesce(sum(hashtextextended(t.v, 0)::numeric), 0)::text || ':' ||
              coalesce(sum(hashtextextended(t.v, 1370)::numeric), 0)::text
         from (select row(%s)::text as v from %s r%s) t$q$,
    v_columns, p_relation,
    case when p_from is null then '' else format(' where r.snapshot_at >= %L and r.snapshot_at < %L', p_from, p_to) end);
end
$function$;

create function public.warehouse_retention_assert_day_removable(p_day date)
returns regclass
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_hot_days integer := (public.warehouse_retention_source_config('provider_offer_history')->>'hot_days')::integer;
  v_partition regclass := to_regclass('public.provider_offer_history_p' || to_char(p_day, 'YYYYMMDD'));
  v_pick uuid;
begin
  if p_day is null or p_day >= (clock_timestamp() at time zone 'UTC')::date - v_hot_days then
    raise check_violation using message = 'day is still inside hot retention';
  end if;
  if v_partition is null or not exists (
    select 1 from pg_catalog.pg_inherits i
     where i.inhrelid = v_partition and i.inhparent = 'public.provider_offer_history'::regclass
  ) then
    raise undefined_table using message = format('%s has no attached daily partition', p_day);
  end if;
  -- Closing-price recovery began in December 2026, so earlier days have no such record.
  if p_day >= date '2026-08-01' and not exists (
    select 1 from public.system_runs s
     where s.run_type = 'closing_price.day'
       and s.details->>'day' = p_day::text
       and s.details->'finished' = 'true'::jsonb
  ) then
    raise check_violation using message = format('closing prices for %s are not recorded as finished', p_day);
  end if;
  -- Grading looks up a pick's closing price here, so an unsettled pick keeps its game's day and the
  -- day either side. Every date the pick or its game carries counts: a game can move, and the date
  -- typed on a pick is a local one. A pick with no date at all keeps the days after it was saved.
  select p.id into v_pick
    from public.picks p
    left join public.events e
      on e.id::text = p.metadata->>'eventId' or e.external_id = p.metadata->>'eventId'
   cross join lateral (
      select array_agg(to_date(left(d, 7) || '-01', 'YYYY-MM-DD') + substr(d, 9, 2)::integer - 1) as days
        from unnest(array[e.metadata->>'starts_at', e.event_date::text, p.metadata->>'eventStartTime',
                          p.metadata->>'eventTime', p.metadata->>'date']) d
       where d ~ '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])'
   ) game
   where p.status not in ('draft', 'voided')
     and p.approval_status not in ('rejected', 'voided', 'expired')
     -- The newest record decides, so a grade sent back for review needs its prices again.
     and coalesce((select r.status from public.settlement_records r where r.pick_id = p.id
                    order by r.created_at desc limit 1), p.status) <> 'settled'
     and case when game.days is null
              then p_day between (p.created_at at time zone 'UTC')::date - 1 and (p.created_at at time zone 'UTC')::date + 2
              else exists (select 1 from unnest(game.days) g where p_day between g - 1 and g + 1) end
   limit 1;
  if v_pick is not null then
    raise check_violation using message = format('pick %s is not settled and may need prices from %s', v_pick, p_day);
  end if;
  return v_partition;
end
$function$;

-- The oldest days that still hold prices and can be removed, for the scheduled job. Days before
-- p_from are never offered, so clearing the old backlog stays a separate, deliberate run.
create function public.warehouse_retention_next_days(p_from date, p_to date, p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_days jsonb := '[]'::jsonb;
  v_day date;
  v_has_rows boolean;
begin
  if p_from is null or p_to is null or p_limit is null or p_limit < 1 or p_limit > 62 then
    raise check_violation using message = 'a first day, a last day and a limit from 1 to 62 are required';
  end if;
  for v_day in
    select to_date(right(c.relname, 8), 'YYYYMMDD')
      from pg_catalog.pg_inherits i
      join pg_catalog.pg_class c on c.oid = i.inhrelid
     where i.inhparent = 'public.provider_offer_history'::regclass
       and c.relname ~ '^provider_offer_history_p[0-9]{8}$'
       and to_date(right(c.relname, 8), 'YYYYMMDD') between p_from and p_to
     order by 1
  loop
    exit when jsonb_array_length(v_days) >= p_limit;
    -- The planner's own check, so a day that can't be planned yet is left for the next run.
    begin
      execute format('select exists (select 1 from %s)', public.warehouse_retention_assert_day_removable(v_day))
        into v_has_rows;
    exception when check_violation then
      continue;
    end;
    if v_has_rows then
      v_days := v_days || to_jsonb(v_day::text);
    end if;
  end loop;
  return v_days;
end
$function$;

create function public.warehouse_retention_research_hold()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if new.source_name in ('raw_payloads', 'odds_snapshots')
     and new.window_start < timestamptz '2026-08-01 00:00:00+00' then
    raise check_violation using message = format('%s before 2026-08-01 is under the research hold', new.source_name);
  end if;
  return new;
end
$function$;

create trigger warehouse_retention_plans_research_hold
before insert on public.warehouse_retention_plans
for each row execute function public.warehouse_retention_research_hold();

-- Covers both executors: the 10,000-row one can't be used to skip a whole-day plan's proof.
create function public.warehouse_retention_require_restore_proof()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if (exists (select 1 from public.warehouse_retention_day_plans d where d.plan_id = new.plan_id)
      -- Lifting the hold on these prices must not open the older path, which has no such proof.
      or (new.source_name = 'provider_offer_history' and new.window_start < timestamptz '2026-08-01 00:00:00+00'))
     and not exists (select 1 from public.warehouse_retention_restore_proofs p where p.plan_id = new.plan_id) then
    raise check_violation using message = 'the archived copy of this day has not been restored and compared';
  end if;
  return new;
end
$function$;

create trigger warehouse_retention_executions_require_proof
before insert on public.warehouse_retention_executions
for each row execute function public.warehouse_retention_require_restore_proof();

create function public.warehouse_retention_plan_day(
  p_day date,
  p_manifest_id text,
  p_manifest_key text,
  p_manifest_sha256 text,
  p_archive_row_count bigint,
  p_manifest_verified_at timestamptz,
  p_evidence_checked_at timestamptz,
  p_object_sha256 text,
  p_idempotency_key text,
  p_requested_by text,
  p_source text default 'provider_offer_history'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_now timestamptz := clock_timestamp();
  v_from timestamptz := p_day::timestamp at time zone 'UTC';
  v_to timestamptz := (p_day + 1)::timestamp at time zone 'UTC';
  v_relation regclass;
  v_rows bigint;
  v_digest text;
  v_plan_id uuid;
begin
  if p_source = 'provider_offer_history' then
    v_relation := public.warehouse_retention_assert_day_removable(p_day);
  elsif p_source = 'provider_offers_legacy_quarantine' and p_day < date '2026-08-01' then
    v_relation := 'public.provider_offers_legacy_quarantine';
  else
    raise check_violation using message = 'this source has no whole-day removal';
  end if;
  if coalesce(p_manifest_id, '') = ''
     or coalesce(p_manifest_key, '') !~ '^manifests/'
     or coalesce(p_manifest_sha256, '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_object_sha256, '') !~ '^[0-9a-f]{64}$'
     or p_archive_row_count is null
     or p_manifest_verified_at is null
     or coalesce(p_idempotency_key, '') = ''
     or coalesce(p_requested_by, '') = '' then
    raise check_violation using message = 'archive evidence fields are incomplete or invalid';
  end if;
  if p_evidence_checked_at is null
     or p_evidence_checked_at < v_now - interval '5 minutes'
     or p_evidence_checked_at > v_now + interval '30 seconds' then
    raise check_violation using message = 'archive evidence is stale or future-dated';
  end if;
  if p_manifest_verified_at > p_evidence_checked_at then
    raise check_violation using message = 'manifest verification timestamp is later than the evidence check';
  end if;

  select d.row_count, d.content_digest into v_rows, v_digest
    from public.warehouse_retention_day_digest(v_relation, format('public.%I', p_source)::regclass,
           case when p_source = 'provider_offers_legacy_quarantine' then v_from end, v_to) d;
  if v_rows <> p_archive_row_count then
    raise check_violation using message = format('hot/archive row count mismatch: hot=%s archive=%s', v_rows, p_archive_row_count);
  end if;
  if v_rows = 0 then
    raise check_violation using message = 'the day holds no rows';
  end if;

  insert into public.warehouse_retention_plans (
    idempotency_key, source_name, window_start, window_end,
    manifest_id, manifest_key, manifest_sha256, object_sha256,
    archive_row_count, hot_row_count, protected_row_count,
    manifest_verified_at, evidence_checked_at, expires_at, requested_by, db_session_user
  ) values (
    p_idempotency_key, p_source, v_from, v_to,
    p_manifest_id, p_manifest_key, p_manifest_sha256, p_object_sha256,
    p_archive_row_count, v_rows, 0,
    p_manifest_verified_at, p_evidence_checked_at, clock_timestamp() + interval '24 hours',
    p_requested_by, session_user
  ) returning id into v_plan_id;
  insert into public.warehouse_retention_day_plans values (v_plan_id, v_digest);

  return jsonb_build_object(
    'plan_id', v_plan_id, 'day', p_day, 'rows', v_rows,
    'bytes', pg_catalog.pg_total_relation_size(v_relation),
    -- What a second copy of the day needs: the scratch table has no indexes.
    'copy_bytes', pg_catalog.pg_table_size(v_relation),
    'database_bytes', pg_catalog.pg_database_size(pg_catalog.current_database()), 'status', 'planned'
  );
end
$function$;

-- Creates the empty scratch table for a plan's day and lets the recovery role fill it.
create function public.warehouse_retention_open_load(
  p_plan_id uuid,
  p_manifest_sha256 text,
  p_object_sha256 text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
-- Waits no longer than this for a copy another session is still loading.
set lock_timeout = '5s'
as $function$
declare
  v_plan public.warehouse_retention_plans%rowtype;
  v_restoring boolean;
  v_table text;
  v_left text;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_plan_id::text, 1370));
  select p.* into v_plan
    from public.warehouse_retention_plans p
    join public.warehouse_retention_day_plans d on d.plan_id = p.id
   where p.id = p_plan_id;
  if not found then
    raise no_data_found using message = 'whole-day retention plan does not exist';
  end if;
  if p_manifest_sha256 is distinct from v_plan.manifest_sha256
     or p_object_sha256 is distinct from v_plan.object_sha256 then
    raise check_violation using message = 'archive fingerprint does not match the plan';
  end if;
  v_restoring := exists (select 1 from public.warehouse_retention_executions e where e.plan_id = p_plan_id);
  if v_restoring and exists (
    select 1 from public.warehouse_retention_recoveries r
      join public.warehouse_retention_executions e on e.id = r.execution_id
     where e.plan_id = p_plan_id
  ) then
    raise unique_violation using message = 'retention execution was already recovered';
  end if;
  if not v_restoring and clock_timestamp() > v_plan.expires_at then
    raise check_violation using message = 'retention plan expired';
  end if;

  -- A check that was cut off, or did not match, leaves its copy behind. Clear those first. The copy
  -- of a removed day that is being put back stays.
  for v_left in
    select c.relname from pg_catalog.pg_class c
     where c.relnamespace = 'warehouse_load'::regnamespace and c.relkind = 'r'
       and not exists (
         select 1 from public.warehouse_retention_executions e
          where 'plan_' || replace(e.plan_id::text, '-', '') = c.relname
            and not exists (select 1 from public.warehouse_retention_recoveries r where r.execution_id = e.id))
  loop
    -- lint-override: drop-table
    execute format('drop table warehouse_load.%I', v_left);
  end loop;

  v_table := 'plan_' || replace(p_plan_id::text, '-', '');
  -- lint-override: drop-table
  execute format('drop table if exists warehouse_load.%I', v_table);
  -- A proof table is thrown away, so it skips the write-ahead log. A restored day must not.
  execute format(
    'create %s table warehouse_load.%I (like public.%I including defaults including constraints,
       constraint day_bounds check (snapshot_at >= %L and snapshot_at < %L))',
    case when v_restoring then '' else 'unlogged' end, v_table, v_plan.source_name, v_plan.window_start, v_plan.window_end);
  execute format('grant insert on warehouse_load.%I to warehouse_retention_recovery', v_table);

  return jsonb_build_object(
    'table', 'warehouse_load.' || v_table,
    'purpose', case when v_restoring then 'restore' else 'proof' end,
    'rows_expected', v_plan.archive_row_count
  );
end
$function$;

-- Compares the loaded copy with the plan's fingerprint. Before removal that records the proof.
-- After removal it puts the day back.
create function public.warehouse_retention_close_load(
  p_plan_id uuid,
  p_evidence_checked_at timestamptz,
  p_requested_by text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '5s'
as $function$
declare
  v_plan public.warehouse_retention_plans%rowtype;
  v_expected text;
  v_execution_id uuid;
  v_load regclass := to_regclass('warehouse_load.plan_' || replace(p_plan_id::text, '-', ''));
  v_partition text;
  v_rows bigint;
  v_digest text;
  v_now timestamptz := clock_timestamp();
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_plan_id::text, 1370));
  select p.* into v_plan from public.warehouse_retention_plans p where p.id = p_plan_id;
  select d.content_digest into v_expected from public.warehouse_retention_day_plans d where d.plan_id = p_plan_id;
  if v_expected is null or v_load is null then
    raise no_data_found using message = 'no archived day is loaded for this plan';
  end if;
  if coalesce(p_requested_by, '') = '' then
    raise check_violation using message = 'requested_by is required';
  end if;
  -- An hour, not 5 minutes: the evidence is checked before a load of millions of rows.
  if p_evidence_checked_at is null
     or p_evidence_checked_at < v_now - interval '1 hour'
     or p_evidence_checked_at > v_now + interval '30 seconds' then
    raise check_violation using message = 'archive evidence is stale or future-dated';
  end if;

  execute format('lock table %s in access exclusive mode', v_load);
  select d.row_count, d.content_digest into v_rows, v_digest
    from public.warehouse_retention_day_digest(v_load, format('public.%I', v_plan.source_name)::regclass) d;
  if v_rows <> v_plan.hot_row_count or v_digest <> v_expected then
    raise check_violation using message = format(
      'the archived copy does not match the day: expected %s rows, loaded %s, content %s',
      v_plan.hot_row_count, v_rows, case when v_digest = v_expected then 'equal' else 'different' end);
  end if;

  select e.id into v_execution_id from public.warehouse_retention_executions e where e.plan_id = p_plan_id;
  if v_execution_id is null then
    if v_now > v_plan.expires_at then
      raise check_violation using message = 'retention plan expired';
    end if;
    -- lint-override: drop-table
    execute format('drop table %s', v_load);
    insert into public.warehouse_retention_restore_proofs (plan_id, rows_compared, content_digest, requested_by, db_session_user)
    values (p_plan_id, v_rows, v_digest, p_requested_by, session_user)
    on conflict (plan_id) do nothing;
    return jsonb_build_object('plan_id', p_plan_id, 'rows_compared', v_rows, 'status', 'proved');
  end if;

  if v_plan.source_name = 'provider_offers_legacy_quarantine' then
    if exists (select 1 from public.provider_offers_legacy_quarantine q
                where q.snapshot_at >= v_plan.window_start and q.snapshot_at < v_plan.window_end) then
      raise unique_violation using message = 'the quarantine already holds prices for this day; refusing to restore over them';
    end if;
    execute format('insert into public.provider_offers_legacy_quarantine (%1$s) select %1$s from %2$s',
      (select string_agg(quote_ident(a.attname), ', ' order by a.attnum) from pg_catalog.pg_attribute a
        where a.attrelid = 'public.provider_offers_legacy_quarantine'::regclass and a.attnum > 0 and not a.attisdropped),
      v_load);
    -- lint-override: drop-table
    execute format('drop table %s', v_load);
    insert into public.warehouse_retention_recoveries (execution_id, rows_restored, rows_after, requested_by, db_session_user)
    values (v_execution_id, v_rows, v_rows, p_requested_by, session_user);
    return jsonb_build_object('plan_id', p_plan_id, 'execution_id', v_execution_id, 'rows_restored', v_rows, 'status', 'recovered');
  end if;

  v_partition := 'provider_offer_history_p' || to_char(v_plan.window_start at time zone 'UTC', 'YYYYMMDD');
  if to_regclass('public.' || v_partition) is not null then
    raise duplicate_table using message = format('public.%s exists; refusing to restore over it', v_partition);
  end if;
  -- What the foreign key's ON DELETE SET NULL would have done to these rows had they stayed.
  execute format('update %s l set source_run_id = null
                   where l.source_run_id is not null
                     and not exists (select 1 from public.system_runs s where s.id = l.source_run_id)', v_load);
  execute format('revoke all on %s from warehouse_retention_recovery', v_load);
  execute format('alter table %s rename to %I', v_load, v_partition);
  execute format('alter table warehouse_load.%I set schema public', v_partition);
  execute format('alter table public.%I enable row level security', v_partition);
  execute format('alter table public.provider_offer_history attach partition public.%I for values from (%L) to (%L)',
    v_partition, v_plan.window_start, v_plan.window_end);
  execute format('alter table public.%I drop constraint day_bounds', v_partition);
  insert into public.warehouse_retention_recoveries (execution_id, rows_restored, rows_after, requested_by, db_session_user)
  values (v_execution_id, v_rows, v_rows, p_requested_by, session_user);
  return jsonb_build_object('plan_id', p_plan_id, 'execution_id', v_execution_id, 'rows_restored', v_rows, 'status', 'recovered');
end
$function$;

create function public.warehouse_retention_execute_day(
  p_plan_id uuid,
  p_manifest_sha256 text,
  p_evidence_checked_at timestamptz,
  p_requested_by text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
-- Dropping a partition briefly locks the parent. Give up rather than queue in front of ingestion.
set lock_timeout = '5s'
as $function$
declare
  v_plan public.warehouse_retention_plans%rowtype;
  v_expected text;
  v_existing public.warehouse_retention_executions%rowtype;
  v_partition regclass;
  v_now timestamptz := clock_timestamp();
  v_rows bigint;
  v_digest text;
  v_bytes bigint;
  v_execution_id uuid;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_plan_id::text, 1370));
  select p.* into v_plan from public.warehouse_retention_plans p where p.id = p_plan_id;
  select d.content_digest into v_expected from public.warehouse_retention_day_plans d where d.plan_id = p_plan_id;
  if v_expected is null then
    raise no_data_found using message = 'whole-day retention plan does not exist';
  end if;
  if v_plan.source_name <> 'provider_offer_history' then
    raise check_violation using message = 'only a daily price partition can be removed one day at a time';
  end if;
  select e.* into v_existing from public.warehouse_retention_executions e where e.plan_id = p_plan_id;
  if found then
    return jsonb_build_object('execution_id', v_existing.id, 'plan_id', p_plan_id,
      'rows_removed', v_existing.rows_deleted, 'status', 'skipped_already_executed');
  end if;
  if not exists (select 1 from public.warehouse_retention_restore_proofs p where p.plan_id = p_plan_id) then
    raise check_violation using message = 'the archived copy of this day has not been restored and compared';
  end if;
  if v_now > v_plan.expires_at then
    raise check_violation using message = 'retention plan expired';
  end if;
  if p_manifest_sha256 is distinct from v_plan.manifest_sha256 then
    raise check_violation using message = 'manifest fingerprint changed since the plan';
  end if;
  if p_evidence_checked_at is null
     or p_evidence_checked_at < v_now - interval '5 minutes'
     or p_evidence_checked_at > v_now + interval '30 seconds' then
    raise check_violation using message = 'execution archive evidence is stale or future-dated';
  end if;
  if coalesce(p_requested_by, '') = '' then
    raise check_violation using message = 'requested_by is required';
  end if;
  v_partition := public.warehouse_retention_assert_day_removable((v_plan.window_start at time zone 'UTC')::date);

  -- Blocks writes, not reads, while the day is compared one last time.
  execute format('lock table %s in share row exclusive mode', v_partition);
  select d.row_count, d.content_digest into v_rows, v_digest
    from public.warehouse_retention_day_digest(v_partition) d;
  if v_rows <> v_plan.hot_row_count or v_digest <> v_expected then
    raise check_violation using message = 'the day changed after it was planned';
  end if;
  -- Again, because a pick can be saved, opened or approved while the day was being compared.
  perform public.warehouse_retention_assert_day_removable((v_plan.window_start at time zone 'UTC')::date);
  v_bytes := pg_catalog.pg_total_relation_size(v_partition);
  -- lint-override: drop-table
  execute format('drop table %s', v_partition);

  insert into public.warehouse_retention_executions (
    plan_id, source_name, window_start, window_end, manifest_id, manifest_sha256, object_sha256,
    rows_before, rows_deleted, rows_after, requested_by, db_session_user
  ) values (
    v_plan.id, v_plan.source_name, v_plan.window_start, v_plan.window_end,
    v_plan.manifest_id, v_plan.manifest_sha256, v_plan.object_sha256,
    v_rows, v_rows, 0, p_requested_by, session_user
  ) returning id into v_execution_id;
  return jsonb_build_object('execution_id', v_execution_id, 'plan_id', p_plan_id,
    'rows_removed', v_rows, 'bytes_freed', v_bytes, 'status', 'removed');
end
$function$;

-- Empties the quarantine, all days in one transaction. Every row has to belong to a day whose
-- archived copy was loaded back and matched, and every day is fingerprinted once more here.
create function public.warehouse_retention_empty_quarantine(
  p_plans jsonb,
  p_evidence_checked_at timestamptz,
  p_requested_by text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '5s'
as $function$
declare
  c_table constant regclass := 'public.provider_offers_legacy_quarantine';
  r record;
  v_now timestamptz := clock_timestamp();
  v_rows bigint;
  v_digest text;
  v_covered bigint := 0;
  v_total bigint;
  v_bytes bigint;
  v_days integer := 0;
begin
  if coalesce(p_requested_by, '') = '' then
    raise check_violation using message = 'requested_by is required';
  end if;
  if p_evidence_checked_at is null
     or p_evidence_checked_at < v_now - interval '1 hour'
     or p_evidence_checked_at > v_now + interval '30 seconds' then
    raise check_violation using message = 'execution archive evidence is stale or future-dated';
  end if;
  -- Blocks writes, not reads, while the days are compared one last time.
  lock table public.provider_offers_legacy_quarantine in share row exclusive mode;

  for r in
    select g.plan_id, g.manifest_sha256 as given_sha256, p.*, d.content_digest
      from jsonb_to_recordset(p_plans) as g(plan_id uuid, manifest_sha256 text)
      left join public.warehouse_retention_plans p on p.id = g.plan_id
      left join public.warehouse_retention_day_plans d on d.plan_id = p.id
     order by p.window_start
  loop
    if r.content_digest is null or r.source_name <> 'provider_offers_legacy_quarantine' then
      raise no_data_found using message = format('%s is not a plan for the quarantine', r.plan_id);
    end if;
    if v_now > r.expires_at then
      raise check_violation using message = 'retention plan expired';
    end if;
    if r.given_sha256 is distinct from r.manifest_sha256 then
      raise check_violation using message = 'manifest fingerprint changed since the plan';
    end if;
    select d.row_count, d.content_digest into v_rows, v_digest
      from public.warehouse_retention_day_digest(c_table, c_table, r.window_start, r.window_end) d;
    if v_rows <> r.hot_row_count or v_digest <> r.content_digest then
      raise check_violation using message = format('%s changed after it was planned', (r.window_start at time zone 'UTC')::date);
    end if;
    -- A trigger refuses this row for a day without its restore proof, and one plan runs only once.
    insert into public.warehouse_retention_executions (
      plan_id, source_name, window_start, window_end, manifest_id, manifest_sha256, object_sha256,
      rows_before, rows_deleted, rows_after, requested_by, db_session_user
    ) values (
      r.id, r.source_name, r.window_start, r.window_end, r.manifest_id, r.manifest_sha256, r.object_sha256,
      v_rows, v_rows, 0, p_requested_by, session_user
    );
    v_covered := v_covered + v_rows;
    v_days := v_days + 1;
  end loop;

  if (select count(distinct p.window_start) from jsonb_to_recordset(p_plans) as g(plan_id uuid)
        join public.warehouse_retention_plans p on p.id = g.plan_id) <> v_days then
    raise check_violation using message = 'two plans name the same day';
  end if;
  select count(*) into v_total from public.provider_offers_legacy_quarantine;
  if v_total = 0 or v_total <> v_covered then
    raise check_violation using message = format('the plans cover %s of %s rows; every day has to be proved first', v_covered, v_total);
  end if;
  v_bytes := pg_catalog.pg_total_relation_size(c_table);
  -- lint-override: truncate
  truncate table public.provider_offers_legacy_quarantine; -- lint-override: truncate
  return jsonb_build_object('days', v_days, 'rows_removed', v_total,
    'bytes_freed', v_bytes - pg_catalog.pg_total_relation_size(c_table), 'status', 'removed');
end
$function$;

do $privileges$
declare
  v_role text;
  v_name text;
begin
  foreach v_role in array array['public', 'anon', 'authenticated', 'service_role'] loop
    continue when v_role <> 'public' and not exists (select 1 from pg_catalog.pg_roles where rolname = v_role);
    foreach v_name in array array['warehouse_retention_day_plans', 'warehouse_retention_restore_proofs'] loop
      execute format('revoke all on table public.%I from %s', v_name, v_role);
    end loop;
    foreach v_name in array array[
      'warehouse_retention_day_digest(regclass,regclass,timestamptz,timestamptz)',
    'warehouse_retention_next_days(date,date,integer)',
    'warehouse_retention_empty_quarantine(jsonb,timestamptz,text)',
      'warehouse_retention_assert_day_removable(date)',
      'warehouse_retention_plan_day(date,text,text,text,bigint,timestamptz,timestamptz,text,text,text,text)',
      'warehouse_retention_open_load(uuid,text,text)',
      'warehouse_retention_close_load(uuid,timestamptz,text)',
      'warehouse_retention_execute_day(uuid,text,timestamptz,text)',
      'warehouse_retention_research_hold()',
      'warehouse_retention_require_restore_proof()'
    ] loop
      execute format('revoke all on function public.%s from %s', v_name, v_role);
    end loop;
  end loop;
end
$privileges$;

grant execute on function public.warehouse_retention_plan_day(date, text, text, text, bigint, timestamptz, timestamptz, text, text, text, text)
  to warehouse_retention_planner;
grant execute on function public.warehouse_retention_next_days(date, date, integer) to warehouse_retention_planner;
grant execute on function public.warehouse_retention_empty_quarantine(jsonb, timestamptz, text)
  to warehouse_retention_executor;
grant execute on function public.warehouse_retention_execute_day(uuid, text, timestamptz, text)
  to warehouse_retention_executor;
grant usage on schema warehouse_load to warehouse_retention_recovery;
grant execute on function public.warehouse_retention_open_load(uuid, text, text) to warehouse_retention_recovery;
grant execute on function public.warehouse_retention_close_load(uuid, timestamptz, text) to warehouse_retention_recovery;

do $assert$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as fn, a.grantee
      from pg_catalog.pg_proc p
      cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
     where p.pronamespace = 'public'::regnamespace
       and p.proname in ('warehouse_retention_day_digest', 'warehouse_retention_assert_day_removable',
                         'warehouse_retention_plan_day', 'warehouse_retention_open_load',
                         'warehouse_retention_close_load', 'warehouse_retention_execute_day',
                         'warehouse_retention_next_days', 'warehouse_retention_empty_quarantine',
                         'warehouse_retention_research_hold', 'warehouse_retention_require_restore_proof')
       and a.grantee <> p.proowner
  loop
    if (r.grantee, r.fn::text) not in (
      (to_regrole('warehouse_retention_planner')::oid, 'warehouse_retention_plan_day(date,text,text,text,bigint,timestamp with time zone,timestamp with time zone,text,text,text,text)'),
      (to_regrole('warehouse_retention_planner')::oid, 'warehouse_retention_next_days(date,date,integer)'),
      (to_regrole('warehouse_retention_executor')::oid, 'warehouse_retention_empty_quarantine(jsonb,timestamp with time zone,text)'),
      (to_regrole('warehouse_retention_executor')::oid, 'warehouse_retention_execute_day(uuid,text,timestamp with time zone,text)'),
      (to_regrole('warehouse_retention_recovery')::oid, 'warehouse_retention_open_load(uuid,text,text)'),
      (to_regrole('warehouse_retention_recovery')::oid, 'warehouse_retention_close_load(uuid,timestamp with time zone,text)')
    ) then
      raise insufficient_privilege using message = format('unexpected EXECUTE on %s', r.fn);
    end if;
  end loop;
end
$assert$;

commit;
