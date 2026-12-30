# Shared by business-backup.sh and business-restore.sh. Sourced, never run.
# What the business backup covers (WORK-2026122991).

# Every application schema. business-backup.sh stops if production grows another one.
BUSINESS_SCHEMAS=(public reporting supabase_migrations)
# Holds copies of old prices while they are checked against the archive or put back. The schema and its
# permissions are saved and compared. Those copies are not: they come and go, and their rows are in the archive.
# They are known by the names the price removal gives them. Anything else in there stops the backup.
SCRATCH_SCHEMA=warehouse_load
SCRATCH_TABLES='^(proof|restore)_[0-9a-f]{32}_[0-9a-f]{16}$'
PLATFORM_SCHEMAS='^(pg_.*|information_schema|auth|cron|extensions|graphql|graphql_public|net|pgbouncer|realtime|storage|supabase_functions|vault)$'

# Tables whose structure is saved but whose rows are not: provider prices, raw provider replies and
# run history. Everything else is saved, so a new table is covered without a change here.
# Rows in these tables that a business row points to ARE saved (REFERENCED).
SKIPPED_ROWS='^(provider_offer_history(_p[0-9]+)?|provider_offer_current|provider_offer_staging|provider_offers_legacy_quarantine|raw_payloads|odds_snapshots|system_runs)$'

# Skipped-table rows that saved rows point to. Without them a restore fails on foreign keys.
_CORRECTED='with recursive r(id) as (select snapshot_id from public.odds_snapshot_corrections union select new_snapshot_id from public.odds_snapshot_corrections union select o.prior_snapshot_id from public.odds_snapshots o join r on o.id = r.id)'
declare -A REFERENCED=(
  [system_runs]='id in (select run_id from public.provider_cycle_status union select scoring_run_id from public.pick_candidates union select source_run_id from public.pick_offer_snapshots union select source_run_id from public.provider_offer_history_compact)'
  [odds_snapshots]="id in ($_CORRECTED select id from r)"
  [raw_payloads]="id in ($_CORRECTED select o.raw_payload_id from public.odds_snapshots o join r on o.id = r.id)"
)

# Pinned for the backup and for every restore. Its version must be at least production's.
POSTGRES_IMAGE='postgres:17@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57'

# Supabase's own roles. They exist in every project, so they are neither saved nor compared.
PLATFORM_ROLES='^(pg_.*|supabase_.*|cli_login_.*|postgres|anon|authenticated|authenticator|service_role|dashboard_user|pgbouncer)$'

PRODUCTION_REF='zfzdnfwdarxucxtaojxm'

# Session settings that make values print the same way on every server.
SAME_OUTPUT="set local timezone='UTC'; set local datestyle='ISO, YMD'; set local intervalstyle='postgres'; set local extra_float_digits=1; set local bytea_output='hex'; set local search_path=pg_catalog;"

# row_facts_sql source|copy: reads table names, prints SQL giving one row fingerprint per table. $1=source limits skipped tables to referenced rows.
row_facts_sql() {
  local side=$1 table cond
  while IFS= read -r table; do
    cond=true
    if [[ $table =~ ^public\.(.*)$ && ${BASH_REMATCH[1]} =~ $SKIPPED_ROWS ]]; then
      cond=${REFERENCED[${BASH_REMATCH[1]}]:-false}
      [ "$side" = source ] || cond=true
    fi
    printf "select 'rows' || chr(9) || '%s' || chr(9) || count(*) || ':' || coalesce(sum(hashtextextended(t::text, 0)::numeric), 0) from only %s t where %s;\n" "$table" "$table" "$cond"
  done
}
TABLES_SQL="select format('%I.%I', n.nspname, c.relname) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname = any(string_to_array(:'schemas', ',')) order by 1;"
SEQUENCES_SQL="select 'sequence' || chr(9) || schemaname || '.' || sequencename || chr(9) || coalesce(last_value::text, 'unused') from pg_sequences where schemaname = any(string_to_array(:'schemas', ',')) order by 1;"

# PostgreSQL's own error text can quote row values, so it is shown only when SHOW_ERRORS=1, on a private machine.
die() {
  echo "ERROR: $*" >&2
  if [ -n "${SHOW_ERRORS:-}" ] && [ -s "${W:-}/errors" ]; then tail -5 "$W/errors" >&2; fi
  exit 1
}
