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
-- Research hold: provider_offer_history, raw_payloads and odds_snapshots before 2026-08-01
-- can't be planned for removal by any path. They are the only copy the models can read today.
--
-- Hot retention of provider_offer_history and odds_snapshots goes from 45 to 14 days, because
-- 45 days of prices do not fit under the ingestor's 45 GB stop.
--
-- Nothing is removed, scheduled or enabled here. No login gets any of the three roles.
--
-- FAIL-CLOSED-PRECONDITION: public.warehouse_retention_day_plans, public.warehouse_retention_restore_proofs, public.warehouse_retention_day_digest(regclass), public.warehouse_retention_assert_day_removable(date), public.warehouse_retention_plan_day(date, text, text, text, bigint, timestamp with time zone, timestamp with time zone, text, text, text), public.warehouse_retention_open_load(uuid, text, text), public.warehouse_retention_close_load(uuid, timestamp with time zone, text), public.warehouse_retention_execute_day(uuid, text, timestamp with time zone, text), public.warehouse_retention_research_hold(), public.warehouse_retention_require_restore_proof()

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
    'warehouse_retention_day_digest(regclass)',
    'warehouse_retention_assert_day_removable(date)',
    'warehouse_retention_plan_day(date,text,text,text,bigint,timestamptz,timestamptz,text,text,text)',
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
create function public.warehouse_retention_day_digest(p_relation regclass)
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
   where a.attrelid = 'public.provider_offer_history'::regclass
     and a.attnum > 0
     and not a.attisdropped;
  return query execute format(
    $q$select count(*),
              coalesce(sum(hashtextextended(t.v, 0)::numeric), 0)::text || ':' ||
              coalesce(sum(hashtextextended(t.v, 1370)::numeric), 0)::text
         from (select row(%s)::text as v from %s r) t$q$,
    v_columns, p_relation);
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
  if not exists (
    select 1 from public.system_runs s
     where s.run_type = 'closing_price.day'
       and s.details->>'day' = p_day::text
       and s.details->'finished' = 'true'::jsonb
  ) then
    raise check_violation using message = format('closing prices for %s are not recorded as finished', p_day);
  end if;
  return v_partition;
end
$function$;

create function public.warehouse_retention_research_hold()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if new.source_name in ('provider_offer_history', 'raw_payloads', 'odds_snapshots')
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
  if exists (select 1 from public.warehouse_retention_day_plans d where d.plan_id = new.plan_id)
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
  p_requested_by text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_now timestamptz := clock_timestamp();
  v_partition regclass := public.warehouse_retention_assert_day_removable(p_day);
  v_rows bigint;
  v_digest text;
  v_plan_id uuid;
begin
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
    from public.warehouse_retention_day_digest(v_partition) d;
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
    p_idempotency_key, 'provider_offer_history',
    p_day::timestamp at time zone 'UTC', (p_day + 1)::timestamp at time zone 'UTC',
    p_manifest_id, p_manifest_key, p_manifest_sha256, p_object_sha256,
    p_archive_row_count, v_rows, 0,
    p_manifest_verified_at, p_evidence_checked_at, clock_timestamp() + interval '24 hours',
    p_requested_by, session_user
  ) returning id into v_plan_id;
  insert into public.warehouse_retention_day_plans values (v_plan_id, v_digest);

  return jsonb_build_object(
    'plan_id', v_plan_id, 'day', p_day, 'rows', v_rows,
    'bytes', pg_catalog.pg_total_relation_size(v_partition), 'status', 'planned'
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
as $function$
declare
  v_plan public.warehouse_retention_plans%rowtype;
  v_restoring boolean;
  v_table text;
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

  v_table := 'plan_' || replace(p_plan_id::text, '-', '');
  -- lint-override: drop-table
  execute format('drop table if exists warehouse_load.%I', v_table);
  -- A proof table is thrown away, so it skips the write-ahead log. A restored day must not.
  execute format(
    'create %s table warehouse_load.%I (like public.provider_offer_history including defaults including constraints,
       constraint day_bounds check (snapshot_at >= %L and snapshot_at < %L))',
    case when v_restoring then '' else 'unlogged' end, v_table, v_plan.window_start, v_plan.window_end);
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
    from public.warehouse_retention_day_digest(v_load) d;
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
      'warehouse_retention_day_digest(regclass)',
      'warehouse_retention_assert_day_removable(date)',
      'warehouse_retention_plan_day(date,text,text,text,bigint,timestamptz,timestamptz,text,text,text)',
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

grant execute on function public.warehouse_retention_plan_day(date, text, text, text, bigint, timestamptz, timestamptz, text, text, text)
  to warehouse_retention_planner;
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
                         'warehouse_retention_research_hold', 'warehouse_retention_require_restore_proof')
       and a.grantee <> p.proowner
  loop
    if (r.grantee, r.fn::text) not in (
      (to_regrole('warehouse_retention_planner')::oid, 'warehouse_retention_plan_day(date,text,text,text,bigint,timestamp with time zone,timestamp with time zone,text,text,text)'),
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
