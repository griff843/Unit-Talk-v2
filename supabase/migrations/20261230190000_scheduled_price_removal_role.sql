-- A login for the daily price removal that can do only that.
--
-- The daily job runs without anyone approving each run, so what it may remove is limited here, by the
-- database, and not only in the workflow. Its removal login gets a role of its own. That role can call
-- one function, which removes a whole archived and proved day of prices, and only
--
--   * a day planned by the same run, and proved in the last two hours,
--   * from 2026-08-01 on, so never the older prices,
--   * at most two days in one UTC day.
--
-- Everything warehouse_retention_execute_day checks still applies: past hot retention, closing prices
-- finished, no unsettled pick that needs the day, and the same content as its archived copy.
--
-- The role that owner-approved runs use (warehouse_retention_executor) can also remove small windows of
-- raw_payloads, odds_snapshots and system_runs. The new role can't.
--
-- Nothing is removed, scheduled or enabled here, and no login gets the role.
--
-- FAIL-CLOSED-PRECONDITION: public.warehouse_retention_execute_scheduled_day(uuid, text, timestamp with time zone, text, text)

begin;

do $guard$
begin
  if to_regprocedure('public.warehouse_retention_execute_scheduled_day(uuid,text,timestamp with time zone,text,text)') is not null then
    raise duplicate_function using message = 'warehouse_retention_execute_scheduled_day already exists; refusing before DDL';
  end if;
  -- Roles belong to the whole cluster, so an unused one from another database is taken over. One that owns or
  -- may use anything here, or that somebody already has, is not.
  if exists (
    select 1 from pg_catalog.pg_roles r
     where r.rolname = 'warehouse_retention_scheduled_executor'
       and (r.rolcanlogin or r.rolinherit or r.rolsuper or r.rolcreatedb or r.rolcreaterole or r.rolreplication or r.rolbypassrls
            or exists (select 1 from pg_catalog.pg_auth_members m
                        where m.member = r.oid or (m.roleid = r.oid and m.member <> current_user::regrole))
            or exists (select 1 from pg_catalog.pg_shdepend d
                        where d.refclassid = 'pg_catalog.pg_authid'::regclass and d.refobjid = r.oid
                          and d.dbid in (0, (select b.oid from pg_catalog.pg_database b where b.datname = current_database()))))
  ) then
    raise invalid_authorization_specification using message = 'role warehouse_retention_scheduled_executor exists and is not an empty role';
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'warehouse_retention_scheduled_executor') then
    create role warehouse_retention_scheduled_executor nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
end
$guard$;

create function public.warehouse_retention_execute_scheduled_day(
  p_plan_id uuid,
  p_manifest_sha256 text,
  p_evidence_checked_at timestamptz,
  p_requested_by text,
  p_run_key text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_plan public.warehouse_retention_plans%rowtype;
  v_day date;
  v_removed bigint;
begin
  -- One at a time, so two runs can't both see room for the last day.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('warehouse_retention_execute_scheduled_day', 1370));
  select p.* into v_plan from public.warehouse_retention_plans p where p.id = p_plan_id;
  if not found then
    raise no_data_found using message = 'whole-day retention plan does not exist';
  end if;
  v_day := (v_plan.window_start at time zone 'UTC')::date;
  if v_plan.source_name <> 'provider_offer_history' or v_day < date '2026-08-01' then
    raise check_violation using message = 'the scheduled job removes only daily prices from 2026-08-01 on';
  end if;
  if p_run_key is null or p_run_key !~ '^[0-9]+-[0-9]+$'
     or v_plan.idempotency_key is distinct from format('%s:%s:%s', p_run_key, v_plan.source_name, v_day) then
    raise check_violation using message = 'this day was planned by another run';
  end if;
  if not exists (
    select 1 from public.warehouse_retention_restore_proofs r
     where r.plan_id = p_plan_id and r.proved_at > clock_timestamp() - interval '2 hours'
  ) then
    raise check_violation using message = 'the archived copy of this day has not been restored and compared in the last two hours';
  end if;
  -- Whoever removed them: a day with a removal by hand has had its share of work on the disk.
  select count(*) into v_removed
    from public.warehouse_retention_executions e
   where e.plan_id <> p_plan_id
     and e.source_name = 'provider_offer_history'
     and e.executed_at >= date_trunc('day', clock_timestamp() at time zone 'UTC') at time zone 'UTC';
  if v_removed >= 2 then
    raise program_limit_exceeded using message = 'two days of prices were already removed today; the rest waits until tomorrow';
  end if;
  return public.warehouse_retention_execute_day(p_plan_id, p_manifest_sha256, p_evidence_checked_at, p_requested_by);
end
$function$;

do $privileges$
declare
  v_role text;
begin
  foreach v_role in array array['public', 'anon', 'authenticated', 'service_role'] loop
    continue when v_role <> 'public' and not exists (select 1 from pg_catalog.pg_roles where rolname = v_role);
    execute format('revoke all on function public.warehouse_retention_execute_scheduled_day(uuid,text,timestamptz,text,text) from %s', v_role);
  end loop;
end
$privileges$;
grant usage on schema public to warehouse_retention_scheduled_executor;
grant execute on function public.warehouse_retention_execute_scheduled_day(uuid, text, timestamptz, text, text)
  to warehouse_retention_scheduled_executor;

do $assert$
declare
  v_other text;
begin
  -- By name: what PUBLIC may call is every role's, and is not what this migration decides.
  select string_agg(p.oid::regprocedure::text, ', ') into v_other
    from pg_catalog.pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.proname like 'warehouse\_retention\_%'
     and has_function_privilege('warehouse_retention_scheduled_executor', p.oid, 'execute')
     and p.proname <> 'warehouse_retention_execute_scheduled_day';
  if v_other is not null then
    raise insufficient_privilege using message = format('the scheduled role can also call %s', v_other);
  end if;
  if exists (
    select 1 from pg_catalog.pg_proc p
      cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
     where p.oid = 'public.warehouse_retention_execute_scheduled_day(uuid,text,timestamptz,text,text)'::regprocedure
       and a.grantee not in (p.proowner, to_regrole('warehouse_retention_scheduled_executor'))
  ) then
    raise insufficient_privilege using message = 'unexpected EXECUTE on warehouse_retention_execute_scheduled_day';
  end if;
end
$assert$;

commit;
