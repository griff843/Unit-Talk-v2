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
-- FAIL-CLOSED-PRECONDITION: public.warehouse_retention_day_plans, public.warehouse_retention_restore_proofs, public.warehouse_retention_day_digest(regclass, regclass, timestamp with time zone, timestamp with time zone), public.warehouse_retention_next_days(date, date, integer), public.warehouse_retention_empty_quarantine(jsonb, timestamp with time zone, text), public.warehouse_retention_in_time(timestamp with time zone, uuid), public.warehouse_retention_assert_day_removable(date, timestamp with time zone), public.warehouse_retention_plan_day(date, text, text, text, bigint, timestamp with time zone, timestamp with time zone, text, text, text, text), public.warehouse_retention_leftover_loads(uuid), public.warehouse_retention_restore_bytes(uuid), public.warehouse_retention_open_load(uuid, text, text, text, bigint, bigint), public.warehouse_retention_close_load(uuid, text, timestamp with time zone, text, bigint), public.warehouse_retention_check_size(bigint, numeric), public.warehouse_retention_watch_load(), public.warehouse_retention_index_bytes(regclass, regclass, uuid[]), public.warehouse_retention_drop_load(uuid, text), public.warehouse_retention_execute_day(uuid, text, timestamp with time zone, text), public.warehouse_retention_research_hold(), public.warehouse_retention_require_restore_proof()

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
    'warehouse_retention_in_time(timestamptz,uuid)',
    'warehouse_retention_assert_day_removable(date,timestamptz)',
    'warehouse_retention_plan_day(date,text,text,text,bigint,timestamptz,timestamptz,text,text,text,text)',
    'warehouse_retention_leftover_loads(uuid)',
    'warehouse_retention_restore_bytes(uuid)',
    'warehouse_retention_check_size(bigint,numeric)',
    'warehouse_retention_watch_load()',
    'warehouse_retention_index_bytes(regclass,regclass,uuid[])',
    'warehouse_retention_drop_load(uuid,text)',
    'warehouse_retention_open_load(uuid,text,text,text,bigint,bigint)',
    'warehouse_retention_close_load(uuid,text,timestamptz,text,bigint)',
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
  content_digest text not null,
  -- What a copy of the day takes, and what its indexes take, measured while the day is still there.
  copy_bytes bigint not null,
  index_bytes bigint not null
);

create table public.warehouse_retention_restore_proofs (
  plan_id uuid primary key references public.warehouse_retention_day_plans(plan_id),
  rows_compared bigint not null check (rows_compared > 0),
  content_digest text not null,
  -- The size of the copy that was compared, without indexes.
  table_bytes bigint not null,
  proved_at timestamptz not null default clock_timestamp(),
  requested_by text not null,
  db_session_user text not null
);

-- A restored row whose collection run is gone loses its link to it. The receipt says how many did.
alter table public.warehouse_retention_recoveries add column source_runs_cleared bigint not null default 0;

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

-- The largest index of the April table, 1.16 GB. Used once since December 7, and nothing writes there
-- now. It may already have been dropped by hand. No rows are touched. sgo_replay_coverage, which only two
-- hand-run scripts read, gets the same rows through provider_offers_clv_lookup_idx.
-- lint-override: drop-index
drop index if exists public.provider_offers_current_identity_snapshot_idx;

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

-- Stops a look at the games and picks that has gone on too long. It takes the row so that it runs for each one.
create function public.warehouse_retention_in_time(p_deadline timestamptz, p_row uuid)
returns boolean
language plpgsql
volatile
set search_path = ''
as $function$
begin
  if clock_timestamp() > p_deadline then
    raise query_canceled using message = 'looking at the games and open picks took too long while they were locked; nothing was removed';
  end if;
  return true;
end
$function$;

-- p_deadline is for a caller that holds locks. Without one the look takes as long as it takes.
create function public.warehouse_retention_assert_day_removable(p_day date, p_deadline timestamptz default null)
returns regclass
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_hot_days integer := (public.warehouse_retention_source_config('provider_offer_history')->>'hot_days')::integer;
  v_partition regclass := to_regclass('public.provider_offer_history_p' || to_char(p_day, 'YYYYMMDD'));
  v_pick uuid;
  v_game_dates date[];
  -- Every spelling of an id that the database itself accepts.
  c_uuid constant text := '^([0-9a-f]{4}(-?[0-9a-f]{4}){7}|\{[0-9a-f]{4}(-?[0-9a-f]{4}){7}\})$';
  -- What JavaScript's trim() removes.
  c_space constant text := E' \t\n\x0B\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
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
  -- day either side. A pick can name its game by id, by the feed's id or through its market. Every
  -- date the pick or its game carries counts: a game can move, and a typed date is a local one.
  -- A pick whose game can't be placed on a day keeps every day from the day before it was saved.
  -- Grading can also find a game by its name, its teams or a player, and then goes by the game's
  -- event_date. So a pick with the date of any game that started around p_day keeps p_day, even when
  -- the start has moved away from that date. A start time in UTC can be a day later than event_date.
  select array_agg(distinct e.event_date) into v_game_dates
    from public.events e
   cross join lateral (select btrim(e.metadata->>'starts_at', c_space) as starts_at) h
   where case when public.warehouse_retention_in_time(p_deadline, e.id) and h.starts_at ~ '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])'
              then p_day - (to_date(left(h.starts_at, 7) || '-01', 'YYYY-MM-DD') + substr(h.starts_at, 9, 2)::integer - 1) between -1 and 1 end;
  perform public.warehouse_retention_in_time(p_deadline, null);
  select p.id into v_pick
    from public.picks p
   cross join lateral (
      -- Read the way grading and clv-service read them: only text counts, trimmed, and blank is absent.
      select coalesce(jsonb_object_agg(k, btrim(p.metadata->>k, c_space)), '{}') as m
        from unnest(array['eventStartTime', 'eventTime', 'date', 'gameDate', 'eventDate',
                          'eventId', 'providerEventId', 'marketUniverseId', 'universeId']) k
       where jsonb_typeof(p.metadata->k) = 'string' and btrim(p.metadata->>k, c_space) <> ''
   ) said
   cross join lateral (
      select array_agg(d) filter (where d ~ '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])') as dates
        from unnest(array[said.m->>'eventStartTime', said.m->>'eventTime', said.m->>'date',
                          said.m->>'gameDate', said.m->>'eventDate']) d
   ) stated
   cross join lateral (
      -- Through the primary keys: this runs while the removal holds its locks.
      select case when x ~* c_uuid then x::uuid end as market,
             case when said.m->>'eventId' ~* c_uuid then (said.m->>'eventId')::uuid end as event_id
        from (select coalesce(said.m->>'marketUniverseId', said.m->>'universeId') as x) o
   ) named
   cross join lateral (
      select array_agg(d) filter (where d is not null) as dates
        from (
          select e.event_date, e.metadata from public.events e where e.id = named.event_id
          union all
          select e.event_date, e.metadata from public.events e
           where e.external_id = any (array[said.m->>'eventId', said.m->>'providerEventId'])
          union all
          select e.event_date, e.metadata
            from public.market_universe u
            join public.events e on e.external_id = u.provider_event_id
           where u.id = named.market
          union all
          select e.event_date, e.metadata
            from public.market_universe u
            join public.events e on e.id = u.event_id
           where u.id = named.market
        ) g
       cross join lateral (select btrim(g.metadata->>'starts_at', c_space) as starts_at) h
       cross join lateral unnest(array[
          case when h.starts_at ~ '^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])' then h.starts_at end,
          g.event_date::text]) d
   ) linked
   where p.status not in ('draft', 'voided')
     -- Whatever its approval says: grading takes some refused picks too, so one counts until it is voided.
     and public.warehouse_retention_in_time(p_deadline, p.id)
     -- The newest record decides, so a grade sent back for review needs its prices again. Of records saved
     -- at one moment readers don't agree which is newest, so all of them have to be settled.
     and not coalesce((select bool_and(r.status = 'settled') from public.settlement_records r
                        where r.pick_id = p.id
                          and r.created_at = (select max(n.created_at) from public.settlement_records n where n.pick_id = p.id)),
                      p.status = 'settled')
     and (exists (select 1 from unnest(stated.dates || linked.dates) d
                   where p_day - (to_date(left(d, 7) || '-01', 'YYYY-MM-DD') + substr(d, 9, 2)::integer - 1) between -1 and 1)
          or exists (select 1 from unnest(stated.dates) d
                       join unnest(v_game_dates) g on g - (to_date(left(d, 7) || '-01', 'YYYY-MM-DD') + substr(d, 9, 2)::integer - 1) between -1 and 1)
          or (stated.dates is null
              -- An id that submission took from the game's name is matched again when it is graded.
              and (linked.dates is null or p.metadata->>'eventIdSource' = 'event_name')
              and p_day >= (p.created_at at time zone 'UTC')::date - 1))
   limit 1;
  perform public.warehouse_retention_in_time(p_deadline, null);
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

-- Every removal of prices writes one of these receipts, so none can finish without its proof.
create function public.warehouse_retention_require_restore_proof()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  -- An older snapshot would compare the rows it can see and still remove the ones it can't.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise invalid_transaction_state using message = 'removal needs the read committed isolation level';
  end if;
  if (new.source_name = 'provider_offer_history'
      or exists (select 1 from public.warehouse_retention_day_plans d where d.plan_id = new.plan_id))
     and not exists (select 1 from public.warehouse_retention_restore_proofs p where p.plan_id = new.plan_id) then
    raise check_violation using message = 'the archived copy of this day has not been restored and compared';
  end if;
  return new;
end
$function$;

create trigger warehouse_retention_executions_require_proof
before insert on public.warehouse_retention_executions
for each row execute function public.warehouse_retention_require_restore_proof();

-- UTV2-1370's planner takes its lock on the plans before it looks at how many days are kept. So a rollback
-- either waits for it and then sees its plan, or makes it wait and then use the 45 days that are back.
do $planner_lock$
declare
  v_old text := pg_catalog.pg_get_functiondef('public.warehouse_retention_plan_window(text,date,text,text,text,bigint,timestamptz,timestamptz,text,text,text)'::regprocedure);
  c_first constant text := E'\nbegin\n  if p_source = ';
  v_new text := replace(v_old, c_first, E'\nbegin\n  lock table public.warehouse_retention_plans in row exclusive mode;\n  if p_source = ');
begin
  if v_new = v_old then
    raise object_not_in_prerequisite_state using message = 'warehouse_retention_plan_window is not the function UTV2-1370 made';
  end if;
  execute v_new;
end
$planner_lock$;

-- UTV2-1370's executor, which removes up to 10,000 rows, compares only counts and ignores unsettled picks.
-- The one change is that it refuses prices, by their source and so whatever their table is called.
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
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_plan_id::text, 1370));

  select * into v_plan
    from public.warehouse_retention_plans
   where id = p_plan_id;
  if not found then
    raise no_data_found using message = 'retention plan does not exist';
  end if;
  if v_plan.source_name = 'provider_offer_history' then
    raise check_violation using message = 'prices are removed only as a whole proved day; use execute-day';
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

  if v_plan.source_name = 'raw_payloads' then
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

  if v_plan.source_name = 'raw_payloads' then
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

-- Copies nobody will finish: of a load that was cut off or didn't match. Only a restore of another removed
-- day that was opened within the hour is still in use. close_load takes no older evidence, so a restore that
-- was given up lapses too. A copy's name ends in the second it was opened and a random part, both in hex.
create function public.warehouse_retention_leftover_loads(p_plan_id uuid)
returns setof text
language sql
stable
set search_path = ''
as $function$
  select format('warehouse_load.%I', c.relname)
    from pg_catalog.pg_class c
   where c.relnamespace = 'warehouse_load'::regnamespace and c.relkind = 'r'
     and not (
       coalesce(to_timestamp(('x' || substring(c.relname from '^restore_[0-9a-f]{32}_([0-9a-f]{8})[0-9a-f]{8}$'))::bit(32)::bigint)
                > clock_timestamp() - interval '1 hour', false)
       and exists (
         select 1 from public.warehouse_retention_executions e
          where e.plan_id is distinct from p_plan_id
            and replace(e.plan_id::text, '-', '') = substr(c.relname, 9, 32)
            and not exists (select 1 from public.warehouse_retention_recoveries r where r.execution_id = e.id)))
$function$;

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
  v_copy bigint;
  v_indexes bigint;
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
  if p_source = 'provider_offer_history' then
    v_copy := pg_catalog.pg_table_size(v_relation);
    v_indexes := pg_catalog.pg_indexes_size(v_relation);
  else
    -- The table holds other days too. A row takes its own size, a pointer and padding, and a quarter more
    -- covers what stays empty at the end of a page. The indexes are shared out by rows.
    select ceil(sum(pg_catalog.pg_column_size(q) + 12) filter (where q.snapshot_at >= v_from and q.snapshot_at < v_to) * 1.25),
           ceil(pg_catalog.pg_indexes_size(v_relation) * (v_rows::numeric / count(*)))
      into v_copy, v_indexes
      from public.provider_offers_legacy_quarantine q;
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
  insert into public.warehouse_retention_day_plans values (v_plan_id, v_digest, v_copy, v_indexes);

  return jsonb_build_object(
    'plan_id', v_plan_id, 'day', p_day, 'rows', v_rows,
    'bytes', pg_catalog.pg_total_relation_size(v_relation),
    -- What a second copy of the day needs: the scratch table has no indexes.
    'copy_bytes', v_copy,
    -- Loading the copy clears what earlier loads left behind.
    'database_bytes', pg_catalog.pg_database_size(pg_catalog.current_database())
      - coalesce((select sum(pg_catalog.pg_total_relation_size(to_regclass(l))) from public.warehouse_retention_leftover_loads(null) l), 0),
    'status', 'planned'
  );
end
$function$;

-- The most a removed day can take while it is put back. Its table's size comes from the copy that was proved.
create function public.warehouse_retention_restore_bytes(p_plan_id uuid)
returns bigint
language sql
stable
set search_path = ''
as $function$
  select 2 * (r.table_bytes + d.index_bytes)
    from public.warehouse_retention_day_plans d
    join public.warehouse_retention_restore_proofs r on r.plan_id = d.plan_id
   where d.plan_id = p_plan_id
$function$;

-- The hard stop: every load and every step that puts a day back asks this, with the database's real size.
-- p_more is what the next step will add. 100 MB below the limit stays free, so that a load that goes one
-- batch too far still doesn't reach the limit, where the collector stops.
create function public.warehouse_retention_check_size(p_max_database_bytes bigint, p_more numeric default 0)
returns void
language plpgsql
volatile
set search_path = ''
as $function$
declare
  -- The 24 GB disk also holds the write-ahead log and system files. Raise this only with the disk.
  c_highest constant bigint := 23500000000;
  v_after numeric := pg_catalog.pg_database_size(pg_catalog.current_database()) + p_more + 100000000;
begin
  if p_max_database_bytes > c_highest then
    raise check_violation using message = format('the limit can''t be above %s bytes', c_highest);
  end if;
  if (v_after < p_max_database_bytes) is not true then
    raise disk_full using message = format('loading this day could take the database to %s bytes, past the limit of %s; it was stopped',
      coalesce(v_after::text, 'an unknown number of'), coalesce(p_max_database_bytes::text, 'none given'));
  end if;
end
$function$;

-- Stops a load while it runs. The rows come from the archive, so what the plan measured in the database says
-- nothing certain about them. Before each row, the copy with that row in it is compared with the room there was
-- when it was opened. Nothing that the loading session can set has a say in that. No row goes in before the
-- transaction that opened the copy is done, because the room of a copy dropped there is only free then. What
-- others write meanwhile is seen by the look at the whole database, after every 4 MB of rows and at the end of
-- each statement. A session that changes its own count of those bytes gives up only that look.
create function public.warehouse_retention_watch_load()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_row bigint := 0;
  v_unchecked bigint;
  v_over numeric;
begin
  if tg_level = 'ROW' then
    if pg_catalog.pg_current_xact_id()::text = tg_argv[2] then
      raise object_not_in_prerequisite_state using message = 'a copy is filled after the transaction that opened it, not in it';
    end if;
    v_row := pg_catalog.pg_column_size(new);
    v_over := pg_catalog.pg_total_relation_size(tg_relid) + v_row - tg_argv[1]::numeric;
    if v_over >= 0 then
      raise disk_full using message = format('loading this day could take the database to %s bytes, past the limit of %s; it was stopped',
        tg_argv[0]::numeric + v_over, tg_argv[0]);
    end if;
    v_unchecked := greatest(coalesce(nullif(current_setting('warehouse_load.unchecked_bytes', true), ''), '0')::bigint, 0) + v_row;
    if v_unchecked < 4194304 then
      perform set_config('warehouse_load.unchecked_bytes', v_unchecked::text, false);
      return new;
    end if;
  end if;
  perform public.warehouse_retention_check_size(tg_argv[0]::bigint, v_row);
  perform set_config('warehouse_load.unchecked_bytes', '0', false);
  return new;
end
$function$;

-- The most that the rows of p_load can add to the indexes of p_target, measured from the rows themselves.
-- An index entry takes no more than its columns as a row, and pages can stay half empty. The rows whose
-- collection run is in p_twice will be written twice. BRIN indexes are left out: they take a few pages.
create function public.warehouse_retention_index_bytes(p_load regclass, p_target regclass, p_twice uuid[])
returns numeric
language plpgsql
stable
set search_path = ''
as $function$
declare
  v_entries text;
  v_bytes numeric;
begin
  select string_agg(format('pg_catalog.pg_column_size(row(%s)) + 4', (
           select string_agg(pg_catalog.pg_get_indexdef(i.indexrelid, k, true), ', ' order by k) from generate_series(1, i.indnatts) k)), ' + ')
    into v_entries
    from pg_catalog.pg_index i
    join pg_catalog.pg_class c on c.oid = i.indexrelid
    join pg_catalog.pg_am a on a.oid = c.relam
   where i.indrelid = p_target and a.amname <> 'brin';
  -- The quarantine has no such column, and nothing there is written twice.
  execute format('select 2 * sum((%s)::numeric%s) from %s', v_entries,
    case when p_twice is not null then ' * case when source_run_id = any ($1) then 2 else 1 end' end, p_load)
    into v_bytes using p_twice;
  return v_bytes;
end
$function$;

-- Creates an empty scratch table for a plan's day and lets the recovery role fill it. Each call makes its
-- own, named <purpose>_<plan>_<random>, so a slower session can't fill or finish another one's copy.
create function public.warehouse_retention_open_load(
  p_plan_id uuid,
  p_manifest_sha256 text,
  p_object_sha256 text,
  p_purpose text,
  p_archive_row_count bigint,
  p_max_database_bytes bigint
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
  v_plan_name text := replace(p_plan_id::text, '-', '');
  v_table text;
  v_left text;
  v_left_bytes bigint;
  v_copy bigint;
  v_needed bigint;
  v_dropped bigint := 0;
  v_room numeric;
begin
  -- An older snapshot could hide a copy that another session just opened.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise invalid_transaction_state using message = 'a proof or restore needs the read committed isolation level';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_plan_id::text, 1370));
  select p.* into v_plan from public.warehouse_retention_plans p where p.id = p_plan_id;
  select d.copy_bytes into v_copy from public.warehouse_retention_day_plans d where d.plan_id = p_plan_id;
  if v_copy is null then
    raise no_data_found using message = 'whole-day retention plan does not exist';
  end if;
  v_restoring := exists (select 1 from public.warehouse_retention_executions e where e.plan_id = p_plan_id);
  -- A day that was removed may have been archived again since, as a new file with the same rows. What a
  -- restore has to match is the day itself: close_load compares every column of every row with the plan.
  if not v_restoring and (p_manifest_sha256 is distinct from v_plan.manifest_sha256
     or p_object_sha256 is distinct from v_plan.object_sha256) then
    raise check_violation using message = 'archive fingerprint does not match the plan';
  end if;
  -- Before anything is loaded: the room below is worked out from the plan's rows.
  if p_archive_row_count is distinct from v_plan.archive_row_count then
    raise check_violation using message = format('the archive holds %s rows and the plan %s; nothing was loaded',
      coalesce(p_archive_row_count::text, 'an unknown number of'), v_plan.archive_row_count);
  end if;
  if p_purpose is distinct from 'proof' and p_purpose is distinct from 'restore' then
    raise check_violation using message = 'a load is opened as a proof or a restore';
  end if;
  if v_restoring and p_purpose = 'proof' then
    raise check_violation using message = 'this day was already removed; use restore-day to put it back';
  end if;
  if not v_restoring and p_purpose = 'restore' then
    raise check_violation using message = 'this day has not been removed, so there is nothing to restore';
  end if;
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

  -- Clear what earlier loads left behind first, so that they take no room.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('warehouse_load', 1370));
  for v_left in select l from public.warehouse_retention_leftover_loads(p_plan_id) l
  loop
    -- Locked before it is measured. A restore that finishes meanwhile makes its copy the day itself, and
    -- then there is nothing here to drop or to take off.
    begin
      execute format('lock table %s in access exclusive mode', v_left);
      v_left_bytes := pg_catalog.pg_total_relation_size(v_left::regclass);
      -- lint-override: drop-table
      execute format('drop table %s', v_left);
      v_dropped := v_dropped + v_left_bytes;
    exception when undefined_table then
      null;
    end;
  end loop;
  -- One copy at a time, so that no room is ever promised twice.
  select format('%I.%I', c.relnamespace::regnamespace, c.relname) into v_left
    from pg_catalog.pg_class c where c.relnamespace = 'warehouse_load'::regnamespace and c.relkind = 'r' limit 1;
  if v_left is not null then
    raise object_in_use using message = format('another day is being put back in %s; finish it, drop it or wait until an hour after it was opened', v_left);
  end if;

  -- The room, again, because planning may have been hours ago. This is an early look, so that a day that
  -- won't fit isn't loaded for nothing. What makes it safe is the check while the rows go in. A copy takes what the plan measured, plus a
  -- tenth to be safe. A day put back takes at most twice its table and indexes: clearing collection runs that
  -- are gone can write every row and index entry once more, and a quarantine day is there as copy and as rows.
  -- The copies dropped above still count in the database's size until this commits, so they are taken off.
  v_needed := case when v_restoring then public.warehouse_retention_restore_bytes(p_plan_id) else v_copy * 11 / 10 end;
  perform public.warehouse_retention_check_size(p_max_database_bytes, v_needed - v_dropped);

  v_table := p_purpose || '_' || v_plan_name || '_' || lpad(to_hex(extract(epoch from clock_timestamp())::bigint), 8, '0') || left(gen_random_uuid()::text, 8);
  -- A proof table is thrown away, so it skips the write-ahead log. A restored day must not.
  execute format(
    'create %s table warehouse_load.%I (like public.%I including defaults including constraints,
       constraint day_bounds check (snapshot_at >= %L and snapshot_at < %L))',
    case when v_restoring then '' else 'unlogged' end, v_table, v_plan.source_name, v_plan.window_start, v_plan.window_end);
  -- What this copy can take before the database comes within 100 MB of the limit.
  v_room := p_max_database_bytes - 100000000 - pg_catalog.pg_database_size(pg_catalog.current_database()) + v_dropped;
  execute format('create trigger watch_rows before insert on warehouse_load.%I
    for each row execute function public.warehouse_retention_watch_load(%L, %L, %L)', v_table, p_max_database_bytes, v_room, pg_catalog.pg_current_xact_id());
  execute format('create trigger watch_end after insert on warehouse_load.%I
    for each statement execute function public.warehouse_retention_watch_load(%L)', v_table, p_max_database_bytes);
  execute format('grant insert on warehouse_load.%I to warehouse_retention_recovery', v_table);

  return jsonb_build_object(
    'table', 'warehouse_load.' || v_table,
    'purpose', p_purpose,
    'rows_expected', v_plan.archive_row_count
  );
end
$function$;

-- Compares the copy in p_table, as open_load named it, with the plan's fingerprint. A copy opened as a proof
-- then records the proof, and one opened as a restore puts the day back. Neither can become the other.
create function public.warehouse_retention_close_load(
  p_plan_id uuid,
  p_table text,
  p_evidence_checked_at timestamptz,
  p_requested_by text,
  p_max_database_bytes bigint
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
  v_purpose text := substring(p_table from '^warehouse_load\.(proof|restore)_' || replace(p_plan_id::text, '-', '') || '_[0-9a-f]{16}$');
  v_load regclass;
  v_partition text;
  v_rows bigint;
  v_digest text;
  v_bytes bigint;
  v_pages bigint;
  v_missing uuid[];
  v_changed bigint;
  v_now timestamptz := clock_timestamp();
  v_cleared bigint := 0;
  -- 4 MB. The size is checked after as much.
  c_batch constant bigint := 512;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise invalid_transaction_state using message = 'a proof or restore needs the read committed isolation level';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_plan_id::text, 1370));
  select p.* into v_plan from public.warehouse_retention_plans p where p.id = p_plan_id;
  select d.content_digest into v_expected from public.warehouse_retention_day_plans d where d.plan_id = p_plan_id;
  if v_expected is null or v_purpose is null then
    raise no_data_found using message = 'no archived day is loaded for this plan under that name';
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

  -- By name, so a copy that was cleared in the meantime is an error. The name's shape was checked above.
  execute format('lock table %s in access exclusive mode', p_table);
  v_load := p_table::regclass;
  select d.row_count, d.content_digest into v_rows, v_digest
    from public.warehouse_retention_day_digest(v_load, format('public.%I', v_plan.source_name)::regclass) d;
  if v_rows <> v_plan.hot_row_count or v_digest <> v_expected then
    raise check_violation using message = format(
      'the archived copy does not match the day: expected %s rows, loaded %s, content %s',
      v_plan.hot_row_count, v_rows, case when v_digest = v_expected then 'equal' else 'different' end);
  end if;

  select e.id into v_execution_id from public.warehouse_retention_executions e where e.plan_id = p_plan_id;
  if v_purpose = 'proof' then
    if v_execution_id is not null then
      raise check_violation using message = 'this copy was loaded for a check and the day has since been removed; use restore-day';
    end if;
    if v_now > v_plan.expires_at then
      raise check_violation using message = 'retention plan expired';
    end if;
    v_bytes := pg_catalog.pg_table_size(v_load);
    -- lint-override: drop-table
    execute format('drop table %s', v_load);
    insert into public.warehouse_retention_restore_proofs (plan_id, rows_compared, content_digest, table_bytes, requested_by, db_session_user)
    values (p_plan_id, v_rows, v_digest, v_bytes, p_requested_by, session_user)
    on conflict (plan_id) do nothing;
    return jsonb_build_object('plan_id', p_plan_id, 'rows_compared', v_rows, 'status', 'proved');
  end if;
  if v_execution_id is null then
    raise check_violation using message = 'this day has not been removed, so there is nothing to restore';
  end if;

  if v_plan.source_name = 'provider_offers_legacy_quarantine' then
    if exists (select 1 from public.provider_offers_legacy_quarantine q
                where q.snapshot_at >= v_plan.window_start and q.snapshot_at < v_plan.window_end) then
      raise unique_violation using message = 'the quarantine already holds prices for this day; refusing to restore over them';
    end if;
    -- Before anything is written: what is undone in this table stays on disk until a vacuum.
    v_pages := pg_catalog.pg_relation_size(v_load) / 8192;
    perform public.warehouse_retention_check_size(p_max_database_bytes,
      pg_catalog.pg_table_size(v_load) + public.warehouse_retention_index_bytes(v_load, 'public.provider_offers_legacy_quarantine', null));
    for v_page in 0..v_pages - 1 by c_batch loop
      execute format('insert into public.provider_offers_legacy_quarantine (%1$s) select %1$s from %2$s where ctid >= %3$L and ctid < %4$L',
      (select string_agg(quote_ident(a.attname), ', ' order by a.attnum) from pg_catalog.pg_attribute a
        where a.attrelid = 'public.provider_offers_legacy_quarantine'::regclass and a.attnum > 0 and not a.attisdropped),
        v_load, format('(%s,0)', v_page), format('(%s,0)', v_page + c_batch));
      perform public.warehouse_retention_check_size(p_max_database_bytes);
    end loop;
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
  -- What the foreign key's ON DELETE SET NULL would have done to these rows had they stayed. Not while
  -- loading, because the copy is compared with the day as it was planned first.
  execute format('select array_agg(distinct l.source_run_id) from %s l
                   where l.source_run_id is not null
                     and not exists (select 1 from public.system_runs s where s.id = l.source_run_id)', v_load) into v_missing;
  -- Attaching builds each index in one go, so what they can take is measured before that, from these rows.
  v_bytes := public.warehouse_retention_index_bytes(v_load, 'public.provider_offer_history', v_missing);
  perform public.warehouse_retention_check_size(p_max_database_bytes, v_bytes);
  if v_missing is not null then
    v_pages := pg_catalog.pg_relation_size(v_load) / 8192;
    for v_page in 0..v_pages - 1 by c_batch loop
      execute format('update %s set source_run_id = null where ctid >= %L and ctid < %L and source_run_id = any ($1)',
        v_load, format('(%s,0)', v_page), format('(%s,0)', v_page + c_batch)) using v_missing;
      get diagnostics v_changed = row_count;
      v_cleared := v_cleared + v_changed;
      perform public.warehouse_retention_check_size(p_max_database_bytes, v_bytes);
    end loop;
  end if;
  execute format('drop trigger watch_rows on %s', v_load);
  execute format('drop trigger watch_end on %s', v_load);
  execute format('revoke all on %s from warehouse_retention_recovery', v_load);
  execute format('alter table %s rename to %I', v_load, v_partition);
  execute format('alter table warehouse_load.%I set schema public', v_partition);
  execute format('alter table public.%I enable row level security', v_partition);
  execute format('alter table public.provider_offer_history attach partition public.%I for values from (%L) to (%L)',
    v_partition, v_plan.window_start, v_plan.window_end);
  execute format('alter table public.%I drop constraint day_bounds', v_partition);
  insert into public.warehouse_retention_recoveries (execution_id, rows_restored, rows_after, requested_by, db_session_user, source_runs_cleared)
  values (v_execution_id, v_rows, v_rows, p_requested_by, session_user, v_cleared);
  return jsonb_build_object('plan_id', p_plan_id, 'execution_id', v_execution_id, 'rows_restored', v_rows,
    'source_runs_cleared', v_cleared, 'status', 'recovered');
end
$function$;

-- Gives back the room of a load that was stopped or didn't match. Only the plan's own copy can be named.
create function public.warehouse_retention_drop_load(p_plan_id uuid, p_table text)
returns void
language plpgsql
security definer
set search_path = ''
set lock_timeout = '5s'
as $function$
begin
  if (p_table ~ ('^warehouse_load\.(proof|restore)_' || replace(p_plan_id::text, '-', '') || '_[0-9a-f]{16}$')) is not true then
    raise no_data_found using message = 'no archived day is loaded for this plan under that name';
  end if;
  -- lint-override: drop-table
  execute format('drop table if exists %s', p_table);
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
-- For the lock on the old day and for the receipt. The drop's locks are only ever tried, never waited for.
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
  v_referenced regclass;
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
  -- The receipt first: writing it can wait, and nothing may wait once prices and picks are locked. It
  -- goes with everything else if the removal stops below.
  insert into public.warehouse_retention_executions (
    plan_id, source_name, window_start, window_end, manifest_id, manifest_sha256, object_sha256,
    rows_before, rows_deleted, rows_after, requested_by, db_session_user
  ) values (
    v_plan.id, v_plan.source_name, v_plan.window_start, v_plan.window_end,
    v_plan.manifest_id, v_plan.manifest_sha256, v_plan.object_sha256,
    v_rows, v_rows, 0, p_requested_by, session_user
  ) returning id into v_execution_id;

  -- Every lock the drop needs, before the last look at the picks, so nothing waits after it. That
  -- includes the tables prices refer to, because their foreign keys go with the partition. And nothing
  -- that look reads may change between it and the drop.
  -- All or none: a failed try gives back what it took before it sleeps. What stays locked meanwhile is
  -- the day itself, against writes, and the receipt. A deadlock could cancel the collector's work or a pick.
  for v_try in 1..150 loop
    begin
      lock table only public.provider_offer_history in access exclusive mode nowait;
      execute format('lock table %s in access exclusive mode nowait', v_partition);
      for v_referenced in
        select distinct c.confrelid::regclass from pg_catalog.pg_constraint c
         where c.conrelid = v_partition and c.contype = 'f' order by 1
      loop
        execute format('lock table only %s in access exclusive mode nowait', v_referenced);
      end loop;
      lock table public.picks, public.settlement_records, public.events, public.market_universe in share mode nowait;
      exit;
    exception when lock_not_available then
      if v_try = 150 then
        raise lock_not_available using message = 'prices or picks are in use right now; nothing was removed, try again';
      end if;
    end;
    perform pg_catalog.pg_sleep(0.1);
  end loop;
  -- Again, because a pick can be saved, opened or approved while the day was being compared. Everyone
  -- else waits for this, so it gets 5 seconds and then gives up.
  if public.warehouse_retention_assert_day_removable((v_plan.window_start at time zone 'UTC')::date,
       clock_timestamp() + interval '5 seconds') <> v_partition then
    raise check_violation using message = 'another table took the place of this day; nothing was removed';
  end if;
  v_bytes := pg_catalog.pg_total_relation_size(v_partition);
  -- lint-override: drop-table
  execute format('drop table %s', v_partition);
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
      'warehouse_retention_in_time(timestamptz,uuid)',
    'warehouse_retention_assert_day_removable(date,timestamptz)',
      'warehouse_retention_plan_day(date,text,text,text,bigint,timestamptz,timestamptz,text,text,text,text)',
      'warehouse_retention_leftover_loads(uuid)',
      'warehouse_retention_restore_bytes(uuid)',
      'warehouse_retention_check_size(bigint,numeric)',
      'warehouse_retention_watch_load()',
      'warehouse_retention_index_bytes(regclass,regclass,uuid[])',
      'warehouse_retention_drop_load(uuid,text)',
      'warehouse_retention_open_load(uuid,text,text,text,bigint,bigint)',
      'warehouse_retention_close_load(uuid,text,timestamptz,text,bigint)',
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
grant execute on function public.warehouse_retention_open_load(uuid, text, text, text, bigint, bigint) to warehouse_retention_recovery;
grant execute on function public.warehouse_retention_drop_load(uuid, text) to warehouse_retention_recovery;
grant execute on function public.warehouse_retention_close_load(uuid, text, timestamptz, text, bigint) to warehouse_retention_recovery;

do $assert$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as fn, a.grantee
      from pg_catalog.pg_proc p
      cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
     where p.pronamespace = 'public'::regnamespace
       and p.proname in ('warehouse_retention_day_digest', 'warehouse_retention_in_time', 'warehouse_retention_assert_day_removable',
                         'warehouse_retention_plan_day', 'warehouse_retention_leftover_loads', 'warehouse_retention_restore_bytes', 'warehouse_retention_open_load',
                         'warehouse_retention_check_size', 'warehouse_retention_watch_load', 'warehouse_retention_index_bytes', 'warehouse_retention_drop_load',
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
      (to_regrole('warehouse_retention_recovery')::oid, 'warehouse_retention_open_load(uuid,text,text,text,bigint,bigint)'),
      (to_regrole('warehouse_retention_recovery')::oid, 'warehouse_retention_drop_load(uuid,text)'),
      (to_regrole('warehouse_retention_recovery')::oid, 'warehouse_retention_close_load(uuid,text,timestamp with time zone,text,bigint)')
    ) then
      raise insufficient_privilege using message = format('unexpected EXECUTE on %s', r.fn);
    end if;
  end loop;
end
$assert$;

commit;
