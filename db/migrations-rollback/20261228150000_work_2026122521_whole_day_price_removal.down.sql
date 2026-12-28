-- Rollback for WORK-2026122521. Refuses once a whole day has been planned, because the receipts
-- and the only restore path for a removed day would go with it.

begin;

do $refuse_after_use$
begin
  if to_regclass('public.warehouse_retention_day_plans') is not null
     and exists (select 1 from public.warehouse_retention_day_plans) then
    raise check_violation using message = 'whole-day retention plans exist; rollback would remove their receipts and restore path';
  end if;
end
$refuse_after_use$;

drop trigger warehouse_retention_executions_require_proof on public.warehouse_retention_executions;
drop trigger warehouse_retention_plans_research_hold on public.warehouse_retention_plans;
drop function public.warehouse_retention_execute_day(uuid, text, timestamptz, text);
drop function public.warehouse_retention_close_load(uuid, timestamptz, text);
drop function public.warehouse_retention_open_load(uuid, text, text);
drop function public.warehouse_retention_plan_day(date, text, text, text, bigint, timestamptz, timestamptz, text, text, text, text);
drop function public.warehouse_retention_next_days(date, date, integer);
drop function public.warehouse_retention_empty_quarantine(jsonb, timestamptz, text);
drop function public.warehouse_retention_require_restore_proof();
drop function public.warehouse_retention_research_hold();
drop function public.warehouse_retention_assert_day_removable(date);
drop function public.warehouse_retention_day_digest(regclass, regclass, timestamptz, timestamptz);
drop table public.warehouse_retention_restore_proofs;
drop table public.warehouse_retention_day_plans;
drop schema warehouse_load;
alter table public.warehouse_retention_plans drop constraint warehouse_retention_plans_source_name_check;
alter table public.warehouse_retention_plans add constraint warehouse_retention_plans_source_name_check
  check (source_name in ('provider_offer_history', 'raw_payloads', 'odds_snapshots', 'system_runs'));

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

commit;
