#!/usr/bin/env bash
# Usage: business-restore.sh <business.sql.gz> --throwaway      restore into a temporary PostgreSQL, check, delete it
#        RESTORE_TARGET_URL=... business-restore.sh <business.sql.gz>   restore into an empty database and check
#
# The check compares structure, grants, row counts and row contents with what production held when the
# backup was taken. Those fingerprints travel inside the file, so no production access is needed.
# Refuses the production project and any database that already has business tables.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/business-scope.sh"

[ $# -ge 1 ] && [ -f "$1" ] || die "usage: $0 <business.sql.gz> [--throwaway]"
FILE=$1; W=$(mktemp -d); SCHEMAS=$(IFS=,; echo "${BUSINESS_SCHEMAS[*]}"); STARTED=$SECONDS
cleanup() { [ ! -d "$W/data" ] || pg_ctl -D "$W/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$W"; }
trap cleanup EXIT

if [ "${2:-}" = --throwaway ]; then
  # Reachable only through a private socket directory. Durability is off because the server is deleted.
  initdb -D "$W/data" -A trust -U postgres -E UTF8 --locale=C.UTF-8 >/dev/null
  pg_ctl -D "$W/data" -w -l "$W/log" -o "-k $W -c listen_addresses='' -c fsync=off -c full_page_writes=off -c max_wal_size=4GB" start >/dev/null
  TARGET="host=$W user=postgres dbname=postgres"
  psql -X -q -v ON_ERROR_STOP=1 -d "$TARGET" -f "$HERE/business-platform-stub.sql" >/dev/null 2>&1 || die "preparing the throwaway server failed"
else
  [ $# -eq 1 ] || die "unknown option: $2"
  TARGET=${RESTORE_TARGET_URL:-}; [ -n "$TARGET" ] || die "RESTORE_TARGET_URL is not set"
  [[ ${TARGET,,} != *"$PRODUCTION_REF"* ]] || die "refusing to restore into production"
fi
DST=(psql -X -q -At -v ON_ERROR_STOP=1 -v "schemas=$SCHEMAS" -v "platform_roles=$PLATFORM_ROLES" -d "$TARGET")
[ "$("${DST[@]}" -c "select count(*) from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')" 2>/dev/null)" = 0 ] || die "the target can't be reached or already has tables"

gzip -t "$FILE" || die "the file is damaged"
# One transaction: a failed restore leaves nothing behind.
# A Supabase project grants its public roles access to every new table. A dump assumes no such defaults, so
# without this line tables that are closed in production would restore open. The file sets its own afterwards.
CLOSED="alter default privileges in schema public revoke all on tables from postgres, anon, authenticated, service_role; alter default privileges in schema public revoke all on sequences from postgres, anon, authenticated, service_role; alter default privileges in schema public revoke all on functions from postgres, anon, authenticated, service_role;"
{ echo "set statement_timeout = 0; $CLOSED"; gzip -dc "$FILE"; } | "${DST[@]}" --single-transaction >/dev/null 2>"$W/errors" \
  || die "the restore failed. Set SHOW_ERRORS=1 on a private machine to see why"

target_sql() { { echo "begin; set local statement_timeout = 0; $SAME_OUTPUT"; cat; echo "commit;"; } | "${DST[@]}"; }
{
  target_sql < "$HERE/business-facts.sql"
  target_sql <<<"$TABLES_SQL" | row_facts_sql copy | target_sql
  target_sql <<<"$SEQUENCES_SQL"
} 2>"$W/errors" | LC_ALL=C sort > "$W/restored" || die "checking the restored copy failed"
target_sql <<<"select line from backup_info.facts;" | LC_ALL=C sort > "$W/expected"
[ -s "$W/expected" ] || die "the file carries no fingerprints to check against"

if ! cmp -s "$W/expected" "$W/restored"; then
  # Names only. Values stay out of the log.
  echo "Differences from production:"; diff "$W/expected" "$W/restored" | grep '^[<>]' | cut -f1,2 | sort -u | head -40 || true
  die "the restored copy does not match production"
fi
echo "Restore matches production: $(grep -c '^rows' "$W/expected") tables, $(wc -l < "$W/expected") checks, $((SECONDS - STARTED)) seconds."
