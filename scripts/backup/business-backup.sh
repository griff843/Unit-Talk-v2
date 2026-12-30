#!/usr/bin/env bash
# Usage: BACKUP_SOURCE_URL=... business-backup.sh <new-output-directory>
#
# Writes business.sql.gz: every business record and the whole schema, without price history.
# Then restores that file into a throwaway PostgreSQL and compares it with production as it was in the
# same snapshot. The file is only named business.sql.gz once that comparison has passed.
#
# Reads production only. Needs PostgreSQL 17 programs on PATH and must not run as root (initdb refuses).
# Its output is safe for a public log: object names and counts of differences, never a row or a connection string.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/business-scope.sh"

[ $# -eq 1 ] || [ "${2:-}" = --attempt ] || die "usage: BACKUP_SOURCE_URL=... $0 <new-output-directory>"
[ -n "${BACKUP_SOURCE_URL:-}" ] || die "BACKUP_SOURCE_URL is not set"
OUT=$1
# The snapshot takes no locks, because a lock held this long would hold up saving prices. So the daily removal
# of old prices can drop a table while the backup runs. The backup then starts again with a new snapshot.
RESTART=75
if [ $# -eq 1 ]; then
  mkdir "$OUT" || die "$OUT already exists"
  for attempt in 1 2 3; do
    status=0; bash "$0" "$OUT" --attempt || status=$?
    [ "$status" = "$RESTART" ] || exit "$status"
    echo "Attempt $attempt of 3 stopped: a table was removed while the backup ran."
  done
  die "tables were removed during every attempt; no backup was written"
fi
OUT=$(cd "$OUT" && pwd); W=$(mktemp -d)
SCHEMAS=$(IFS=,; echo "${BUSINESS_SCHEMAS[*]}")

HOLDER=
TABLE_IDS_SQL="select c.oid || ' ' || n.nspname || '.' || c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p') and n.nspname = any(string_to_array(:'schemas', ','));"
table_removed() { # Is a table from the snapshot gone, or in another schema, by now?
  [ -s "$W/tables" ] && "${SRC[@]}" <<<"$TABLE_IDS_SQL" 2>/dev/null | LC_ALL=C sort > "$W/tables-now" || return 1
  [ -n "$(LC_ALL=C comm -23 "$W/tables" "$W/tables-now")" ]
}
cleanup() {
  local status=$?
  [ -z "$HOLDER" ] || kill "$HOLDER" 2>/dev/null || true
  if [ "$status" != 0 ] && table_removed; then status=$RESTART; fi
  rm -rf "$W"; exit "$status"
}
trap cleanup EXIT
quiet() { local what=$1; shift; "$@" 2>>"$W/errors" || die "$what failed"; }

# --- One snapshot for everything ---------------------------------------------------------------
SRC=(psql -X -q -At -v ON_ERROR_STOP=1 -v "schemas=$SCHEMAS" -v "platform_roles=$PLATFORM_ROLES" -d "$BACKUP_SOURCE_URL")
coproc HOLD { "${SRC[@]}" 2>>"$W/errors"; }
HOLDER=$HOLD_PID
echo "begin isolation level repeatable read read only; set local statement_timeout = 0; set local idle_in_transaction_session_timeout = 0; select pg_export_snapshot();" >&"${HOLD[1]}"
read -r -t 60 SNAPSHOT <&"${HOLD[0]}" || die "could not open a read-only snapshot on the source"

source_sql() { # SQL on stdin, inside the snapshot
  { echo "begin isolation level repeatable read read only; set transaction snapshot '$SNAPSHOT'; set local statement_timeout = 0; $SAME_OUTPUT"; cat; echo "commit;"; } | "${SRC[@]}"
}
ask() { source_sql <<<"$1" 2>>"$W/errors" || die "a check on the source failed"; }

ask "$TABLE_IDS_SQL" | LC_ALL=C sort > "$W/tables"

# --- Refuse a login that can do more than read, or that would silently miss rows ---------------
[ "$(ask "select rolbypassrls from pg_roles where rolname = current_user;")" = t ] || die "this login is subject to row security and would miss rows"
[ "$(ask "select rolsuper or rolcreaterole or rolcreatedb or rolreplication from pg_roles where rolname = current_user;")" = f ] || die "this login has administrative rights; use the read-only backup login"
[ "$(ask "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = any(string_to_array(:'schemas', ',')) and c.relkind in ('r', 'p') and has_table_privilege(c.oid, 'insert, update, delete, truncate');")" = 0 ] || die "this login can change tables; use the read-only backup login"

UNKNOWN=$(ask "select string_agg(nspname, ', ') from pg_namespace where nspname !~ '$PLATFORM_SCHEMAS' and nspname <> all(string_to_array(:'schemas', ',')) and nspname <> '$SCRATCH_SCHEMA';")
[ -z "$UNKNOWN" ] || die "schemas this backup does not know about: $UNKNOWN. Add them to business-scope.sh"
STRAY=$(ask "select string_agg(relname, ', ') from pg_class where relnamespace = to_regnamespace('$SCRATCH_SCHEMA') and relkind not in ('i', 'I', 't') and not (relkind = 'r' and relname ~ '$SCRATCH_TABLES');")
[ -z "$STRAY" ] || die "$SCRATCH_SCHEMA holds something other than copies of old prices, which would not be saved: $STRAY"
DEFAULTS=$(ask "select count(*) from pg_default_acl where (defaclnamespace = 0 or defaclnamespace::regnamespace::text = any(string_to_array(:'schemas', ','))) and defaclrole::regrole::text not in ('postgres', 'supabase_admin') or (defaclnamespace = 0 and defaclrole = 'postgres'::regrole);")
[ "$DEFAULTS" = 0 ] || die "production has default grants this backup can't restore: database-wide, or set by another role"
for t in auth.users storage.objects vault.secrets; do
  present=$(ask "select to_regclass('$t') is not null;")
  [ "$present" = t ] || continue
  [ "$(ask "select exists (select 1 from $t);")" = f ] || die "$t now holds data, which this backup does not cover"
done

# --- Dump --------------------------------------------------------------------------------------
DUMP=(pg_dump --dbname "$BACKUP_SOURCE_URL" --snapshot "$SNAPSHOT" --no-owner)
for s in "${BUSINESS_SCHEMAS[@]}" "$SCRATCH_SCHEMA"; do DUMP+=(--schema "$s"); done
DUMP+=(--exclude-table "$SCRATCH_SCHEMA.*")
# Every skipped table is named exactly, so a pattern can never catch a business table.
SKIP=()
PUBLIC_TABLES=$(ask "select relname from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p');")
while IFS= read -r t; do
  [[ $t =~ $SKIPPED_ROWS ]] && SKIP+=(--exclude-table-data "public.$t")
done <<<"$PUBLIC_TABLES"

quiet "the structure dump" "${DUMP[@]}" --section pre-data > "$W/pre.sql"
quiet "the data dump" "${DUMP[@]}" --section data "${SKIP[@]}" > "$W/data.sql"
quiet "the index and constraint dump" "${DUMP[@]}" --section post-data > "$W/post.sql"
# A new Supabase project already has these schemas, and its own defaults for supabase_admin.
sed -i -E 's/^CREATE SCHEMA ([a-z_]+);$/CREATE SCHEMA IF NOT EXISTS \1;/; /^ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin /d' "$W/pre.sql" "$W/post.sql"

copy_block() { # <target with columns> <query>
  echo "COPY $1 FROM stdin;"
  source_sql <<<"copy ($2) to stdout;" 2>>"$W/errors" || die "copying rows for ${1%% *} failed"
  echo '\.'; echo
}
{
  for t in "${!REFERENCED[@]}"; do
    cols=$(ask "select string_agg(quote_ident(attname), ', ' order by attnum) from pg_attribute where attrelid = 'public.$t'::regclass and attnum > 0 and not attisdropped and attgenerated = '';")
    copy_block "public.$t ($cols)" "select $cols from public.$t where ${REFERENCED[$t]}"
  done
} > "$W/referenced.sql"

# Application roles, without passwords and unable to log in until someone sets one.
ask "select format('do \$r\$ begin if not exists (select 1 from pg_roles where rolname = %L) then create role %I nologin%s%s; %s end if; end \$r\$;', rolname, rolname,
       case when rolbypassrls then ' bypassrls' else '' end, case when rolinherit then '' else ' noinherit' end,
       coalesce((select string_agg(format('alter role %I set %I = %L;', rolname, split_part(c, '=', 1), substr(c, strpos(c, '=') + 1)), ' ') from unnest(rolconfig) c), ''))
     from pg_roles where rolname !~ '$PLATFORM_ROLES' order by rolname;" > "$W/roles.sql"
ask "select format('grant %I to %I with admin %s, inherit %s, set %s;', g.rolname, m.rolname, a.admin_option::text, a.inherit_option::text, a.set_option::text)
     from pg_auth_members a join pg_roles g on g.oid = a.roleid join pg_roles m on m.oid = a.member
     where (g.rolname !~ '$PLATFORM_ROLES' and m.rolname <> 'postgres') or (m.rolname !~ '$PLATFORM_ROLES') order by 1;" >> "$W/roles.sql"

# --- What production held in this snapshot -----------------------------------------------------
TABLES=$(ask "$TABLES_SQL")
{
  source_sql < "$HERE/business-facts.sql" 2>>"$W/errors" || die "reading the source's structure failed"
  row_facts_sql source <<<"$TABLES" | source_sql 2>>"$W/errors" || die "fingerprinting the source's rows failed"
  ask "$SEQUENCES_SQL"
} > "$W/facts.tsv"
[ "$(grep -c '^rows' "$W/facts.tsv")" = "$(wc -l <<<"$TABLES")" ] || die "not every table was fingerprinted"

{
  cat "$W/roles.sql" "$W/pre.sql" "$W/data.sql" "$W/referenced.sql" "$W/post.sql"
  ask "select format('create event trigger %I on %s%s execute function %s;', evtname, evtevent, case when evttags is null then '' else ' when tag in (' || (select string_agg(quote_literal(x), ', ') from unnest(evttags) x) || ')' end, evtfoid::regprocedure)
       from pg_event_trigger e join pg_proc f on f.oid = e.evtfoid where f.pronamespace::regnamespace::text = any(string_to_array(:'schemas', ',')) and evtenabled = 'O';"
  # What the restore checks itself against, and what is recorded but not switched back on:
  # scheduled jobs and live-update subscriptions.
  echo "create schema backup_info; revoke all on schema backup_info from public;"
  echo "create table backup_info.facts (line text);"
  echo "create table backup_info.cron_jobs (jobname text, schedule text, command text, active boolean);"
  echo "create table backup_info.publication_tables (pubname text, schemaname text, tablename text);"
  echo "create table backup_info.taken (at timestamptz, server text);"
  echo "COPY backup_info.facts FROM stdin;"; sed 's/\\/\\\\/g; s/\t/\\t/g' "$W/facts.tsv"; echo '\.'
  copy_block "backup_info.cron_jobs" "select jobname, schedule, command, active from cron.job"
  copy_block "backup_info.publication_tables" "select pubname, schemaname, tablename from pg_publication_tables where schemaname <> 'realtime'"
  copy_block "backup_info.taken" "select now(), current_setting('server_version')"
} | gzip -6 > "$W/unproven.sql.gz"
echo "commit;" >&"${HOLD[1]}"; kill "$HOLDER" 2>/dev/null || true; HOLDER=

# A table removed while the structure was being read can leave a wrong line in it, which the restore check finds.
# Only then is a mismatch a reason to start again. A removal from here on is not.
REMOVED=; if table_removed; then REMOVED=yes; fi
rm -f "$W/tables"

# --- Prove it restores -------------------------------------------------------------------------
status=0; "$HERE/business-restore.sh" "$W/unproven.sql.gz" --throwaway || status=$?
[ "$status" = 0 ] || [ -z "$REMOVED" ] || exit "$RESTART"
[ "$status" = 0 ] || exit "$status"
mv "$W/unproven.sql.gz" "$OUT/business.sql.gz"
echo "Backup written and proved: $(wc -c < "$OUT/business.sql.gz") bytes, $(wc -l <<<"$TABLES") tables."
