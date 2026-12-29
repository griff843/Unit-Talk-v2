-- Rollback for WORK-2026122521. Refuses once a whole day has been planned, because the receipts
-- and the only restore path for a removed day would go with it.

begin;

-- Waits for a plan being made right now, and keeps new ones out, before looking for plans. Both planners
-- hold a lock on the plans, or need a table dropped here, so neither can add a plan made under 14 days.
lock table public.warehouse_retention_plans, public.warehouse_retention_executions,
  public.warehouse_retention_recoveries, public.warehouse_retention_day_plans in access exclusive mode;

do $refuse_after_use$
begin
  if to_regclass('public.warehouse_retention_day_plans') is not null
     and exists (select 1 from public.warehouse_retention_day_plans) then
    raise check_violation using message = 'whole-day retention plans exist; rollback would remove their receipts and restore path';
  end if;
  -- Prices and odds go back to 45 days, but the older executor doesn't look at a plan's age. A plan made
  -- here for a younger day would let it remove that day.
  if exists (
    select 1 from public.warehouse_retention_plans p
     where p.source_name in ('provider_offer_history', 'odds_snapshots')
       and p.expires_at > clock_timestamp()
       and not exists (select 1 from public.warehouse_retention_executions e where e.plan_id = p.id)
  ) then
    raise check_violation using message = 'a plan to remove prices or odds is still open; roll back once it has expired, at most 24 hours after it was made';
  end if;
end
$refuse_after_use$;

-- Takes about 1.2 GB on the April table, and as much again while it sorts.
create index if not exists provider_offers_current_identity_snapshot_idx on public.provider_offers_legacy_quarantine
  using btree (provider_key, provider_event_id, provider_market_key, coalesce(provider_participant_id, ''::text),
    coalesce(bookmaker_key, ''::text), snapshot_at desc, created_at desc, id desc);

drop trigger warehouse_retention_executions_require_proof on public.warehouse_retention_executions;
drop trigger warehouse_retention_plans_research_hold on public.warehouse_retention_plans;
drop function public.warehouse_retention_execute_day(uuid, text, timestamptz, text);
drop function public.warehouse_retention_close_load(uuid, text, timestamptz, text, bigint);
drop function public.warehouse_retention_drop_load(uuid, text);
drop function public.warehouse_retention_open_load(uuid, text, text, text, bigint, bigint);
drop function public.warehouse_retention_plan_day(date, text, text, text, bigint, timestamptz, timestamptz, text, text, text, text);
drop function public.warehouse_retention_index_bytes(regclass, regclass, uuid[]);
drop function public.warehouse_retention_watch_load();
drop function public.warehouse_retention_check_size(bigint, numeric);
drop function public.warehouse_retention_restore_bytes(uuid);
drop function public.warehouse_retention_leftover_loads(uuid);
drop function public.warehouse_retention_next_days(date, date, integer);
drop function public.warehouse_retention_empty_quarantine(jsonb, timestamptz, text);
drop function public.warehouse_retention_require_restore_proof();
drop function public.warehouse_retention_research_hold();
drop function public.warehouse_retention_assert_day_removable(date, timestamptz);
drop function public.warehouse_retention_in_time(timestamptz, uuid);
drop function public.warehouse_retention_day_digest(regclass, regclass, timestamptz, timestamptz);
drop table public.warehouse_retention_restore_proofs;
drop table public.warehouse_retention_day_plans;
drop schema warehouse_load;
alter table public.warehouse_retention_recoveries drop column source_runs_cleared;
alter table public.warehouse_retention_plans drop constraint warehouse_retention_plans_source_name_check;
alter table public.warehouse_retention_plans add constraint warehouse_retention_plans_source_name_check
  check (source_name in ('provider_offer_history', 'raw_payloads', 'odds_snapshots', 'system_runs'));

do $planner_lock$
begin
  execute replace(
    pg_catalog.pg_get_functiondef('public.warehouse_retention_plan_window(text,date,text,text,text,bigint,timestamptz,timestamptz,text,text,text)'::regprocedure),
    E'\n  lock table public.warehouse_retention_plans in row exclusive mode;', '');
end
$planner_lock$;

create or replace function public.warehouse_retention_source_config(p_source text)
returns jsonb
language sql
immutable
strict
set search_path = ''
as $function$
  select case p_source
    when 'provider_offer_history' then jsonb_build_object('relation', 'public.provider_offer_history', 'time_column', 'snapshot_at', 'hot_days', 45)
    when 'raw_payloads' then jsonb_build_object('relation', 'public.raw_payloads', 'time_column', 'snapshot_at', 'hot_days', 21)
    when 'odds_snapshots' then jsonb_build_object('relation', 'public.odds_snapshots', 'time_column', 'snapshot_at', 'hot_days', 45)
    when 'system_runs' then jsonb_build_object('relation', 'public.system_runs', 'time_column', 'started_at', 'hot_days', 90)
    else null
  end
$function$;

create or replace function public.warehouse_retention_execute_window(
  p_plan_id uuid,
  p_manifest_sha256 text,
  p_evidence_checked_at timestamptz,
  p_requested_by text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_plan public.warehouse_retention_plans%rowtype;
  v_existing public.warehouse_retention_executions%rowtype;
  v_now timestamptz := clock_timestamp();
  v_hot bigint;
  v_protected bigint;
  v_deleted bigint;
  v_after bigint;
  v_execution_id uuid;
  v_partition regclass;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_plan_id::text, 1370));

  select * into v_plan
    from public.warehouse_retention_plans
   where id = p_plan_id;
  if not found then
    raise no_data_found using message = 'retention plan does not exist';
  end if;

  select * into v_existing
    from public.warehouse_retention_executions
   where plan_id = p_plan_id;
  if found then
    return jsonb_build_object(
      'execution_id', v_existing.id,
      'plan_id', v_existing.plan_id,
      'rows_deleted', v_existing.rows_deleted,
      'rows_after', v_existing.rows_after,
      'status', 'skipped_already_executed'
    );
  end if;

  if v_now > v_plan.expires_at then
    raise check_violation using message = 'retention plan expired';
  end if;
  if p_manifest_sha256 <> v_plan.manifest_sha256 then
    raise check_violation using message = 'manifest fingerprint changed since dry run';
  end if;
  if p_evidence_checked_at < v_now - interval '5 minutes'
     or p_evidence_checked_at > v_now + interval '30 seconds' then
    raise check_violation using message = 'execution archive evidence is stale or future-dated';
  end if;
  if p_requested_by is null or p_requested_by = '' then
    raise check_violation using message = 'requested_by is required';
  end if;

  if v_plan.source_name = 'provider_offer_history' then
    v_partition := to_regclass('public.provider_offer_history_p' || to_char(v_plan.window_start at time zone 'UTC', 'YYYYMMDD'));
    if v_partition is null then
      lock table public.provider_offer_history in share row exclusive mode;
    else
      execute format('lock table %s in share row exclusive mode', v_partition);
    end if;
  elsif v_plan.source_name = 'raw_payloads' then
    lock table public.raw_payloads in share row exclusive mode;
  elsif v_plan.source_name = 'odds_snapshots' then
    lock table public.odds_snapshots in share row exclusive mode;
  elsif v_plan.source_name = 'system_runs' then
    lock table public.system_runs in share row exclusive mode;
  else
    raise check_violation using message = 'source is not in the warehouse retention allowlist';
  end if;

  select c.hot_row_count, c.protected_row_count
    into v_hot, v_protected
    from public.warehouse_retention_window_counts(v_plan.source_name, v_plan.window_start, v_plan.window_end) c;
  if v_hot <> v_plan.hot_row_count or v_hot <> v_plan.archive_row_count then
    raise check_violation using message = format('hot count changed after dry run: planned=%s current=%s archive=%s', v_plan.hot_row_count, v_hot, v_plan.archive_row_count);
  end if;
  if v_protected <> 0 then
    raise foreign_key_violation using message = format('%s row(s) became reference-protected; prune refused', v_protected);
  end if;
  if v_hot = 0 or v_hot > 10000 then
    raise program_limit_exceeded using message = format('execution count %s is outside bounded canary range 1..10000', v_hot);
  end if;

  perform pg_catalog.set_config('unit_talk.warehouse_retention_plan_id', p_plan_id::text, true);

  if v_plan.source_name = 'provider_offer_history' then
    delete from public.provider_offer_history
     where snapshot_at >= v_plan.window_start and snapshot_at < v_plan.window_end;
  elsif v_plan.source_name = 'raw_payloads' then
    delete from public.raw_payloads
     where snapshot_at >= v_plan.window_start and snapshot_at < v_plan.window_end;
  elsif v_plan.source_name = 'odds_snapshots' then
    delete from public.odds_snapshots
     where snapshot_at >= v_plan.window_start and snapshot_at < v_plan.window_end;
  elsif v_plan.source_name = 'system_runs' then
    delete from public.system_runs
     where started_at >= v_plan.window_start and started_at < v_plan.window_end;
  end if;
  get diagnostics v_deleted = row_count;

  if v_deleted <> v_hot then
    raise check_violation using message = format('delete count mismatch: expected=%s deleted=%s', v_hot, v_deleted);
  end if;

  select c.hot_row_count into v_after
    from public.warehouse_retention_window_counts(v_plan.source_name, v_plan.window_start, v_plan.window_end) c;
  if v_after <> 0 then
    raise check_violation using message = format('post-delete window is not empty: %s row(s) remain', v_after);
  end if;

  insert into public.warehouse_retention_executions (
    plan_id, source_name, window_start, window_end,
    manifest_id, manifest_sha256, object_sha256,
    rows_before, rows_deleted, rows_after,
    requested_by, db_session_user
  ) values (
    v_plan.id, v_plan.source_name, v_plan.window_start, v_plan.window_end,
    v_plan.manifest_id, v_plan.manifest_sha256, v_plan.object_sha256,
    v_hot, v_deleted, v_after,
    p_requested_by, session_user
  ) returning id into v_execution_id;

  return jsonb_build_object(
    'execution_id', v_execution_id,
    'plan_id', v_plan.id,
    'source', v_plan.source_name,
    'window_start', v_plan.window_start,
    'window_end', v_plan.window_end,
    'rows_before', v_hot,
    'rows_deleted', v_deleted,
    'rows_after', v_after,
    'status', 'pruned'
  );
end
$function$;

commit;
