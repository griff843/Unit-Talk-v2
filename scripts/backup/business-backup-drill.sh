#!/usr/bin/env bash
# Usage: business-backup-drill.sh        (needs Docker)
# Proves the business backup on made-up data: replays every migration into PostgreSQL 17, backs it up with
# the login from business-backup-role.sql, restores it, then breaks things on purpose and expects a refusal.
# Never touches production. Needs no credentials.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); . "$HERE/business-scope.sh"; REPO=$(cd "$HERE/../.." && pwd); NAME=business-backup-drill-$$
if [ "${1:-}" != --inside ]; then
  trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
  docker run -d --name "$NAME" --network none -e POSTGRES_HOST_AUTH_METHOD=trust -v "$REPO:/repo:ro" "$POSTGRES_IMAGE" >/dev/null
  for _ in $(seq 60); do docker exec "$NAME" pg_isready -q -h 127.0.0.1 -U postgres && break; sleep 1; done
  docker exec -u postgres "$NAME" bash /repo/scripts/backup/business-backup-drill.sh --inside
  exit
fi

export SHOW_ERRORS=1 # made-up data only
B=/repo/scripts/backup; T=$(mktemp -d); PASS=0
admin() { psql -X -q -At -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d "${DB:-app}" "$@"; }
backup() { rm -rf "$T/out"; BACKUP_SOURCE_URL="${URL:-postgresql://business_backup_reader:drill@127.0.0.1/app}" bash "${SCRIPTS:-$B}/business-backup.sh" "$T/out" >"$T/log" 2>&1; }
ok() { PASS=$((PASS + 1)); echo "ok   $1"; }
bad() { echo "FAIL $1"; sed 's/^/     /' "$T/log" | tail -15; exit 1; }
refuses() { # <name> <expected text> <command...>
  local name=$1 text=$2; shift 2
  if "$@"; then bad "$name (it was accepted)"; fi
  grep -q -- "$text" "$T/log" || bad "$name (wrong reason)"
  [ ! -e "$T/out/business.sql.gz" ] || bad "$name (left a file that looks proved)"
  ok "$name"
}
restore() { bash "$B/business-restore.sh" "$@" >"$T/log" 2>&1; }

DB=postgres admin -c 'create database app'
admin -f "$B/business-platform-stub.sql" 2>/dev/null
admin <<'SQL'
alter database app set search_path = public, extensions;
create table cron.job (jobid bigserial, jobname text, schedule text, command text, active boolean default true, username text default current_user, database text default current_database(), nodename text default 'localhost', nodeport int default 5432);
create function cron.schedule(a text, b text, c text) returns bigint language sql as 'insert into cron.job(jobname, schedule, command) values (a, b, c) returning jobid';
create function cron.unschedule(a text) returns boolean language sql as 'delete from cron.job where jobname = a; select true';
create function cron.unschedule(a bigint) returns boolean language sql as 'delete from cron.job where jobid = a; select true';
create table auth.users (id uuid); create table storage.objects (id uuid); create table vault.secrets (id uuid);
-- Supabase's own default grants, so permission checks compare something real.
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges for role supabase_admin in schema public grant all on tables to service_role;
create schema supabase_migrations;
create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
SQL
export PGOPTIONS='-c client_min_messages=error'
n=0
for f in /repo/supabase/migrations/*.sql; do
  sed -E 's/create extension if not exists "?pg_cron.*;/select 1;/I' "$f" | admin -d app >/dev/null 2>"$T/log" || bad "migration $(basename "$f")"
  admin -c "insert into supabase_migrations.schema_migrations values ('$(basename "$f")', array[E'x;\n\\\\t'], 'drill')"; n=$((n + 1))
done
unset PGOPTIONS
echo "replayed $n migrations"
admin >/dev/null <<'SQL'
insert into picks (id, market, selection, odds, stake_units, source, status, posted_at, metadata)
  select md5('p' || g)::uuid, 'moneyline', E'Made-up "team" \\ \t é中 \n' || g, -110, 1 + g % 3, 'smart-form', 'posted', now(), jsonb_build_object('n', g, 'note', E'a\\b"c') from generate_series(1, 2000) g;
insert into distribution_outbox (pick_id, target, status, payload, idempotency_key) select id, 'discord:official-picks', 'sent', '{}', id::text from picks;
insert into settlement_records (pick_id, result, source, settled_by) select id, 'win', 'operator', 'drill' from picks;
insert into audit_log (entity_type, action, payload) select 'drill', 'seed', jsonb_build_object('g', g, 'x', g / 7.0) from generate_series(1, 20000) g;
insert into member_tiers (discord_id, tier, source, changed_by) select 'drill-' || g, 'free', 'system', 'drill' from generate_series(1, 500) g;
insert into system_runs (id, run_type, status) select md5('r' || g)::uuid, 'worker.heartbeat', 'succeeded' from generate_series(1, 5000) g;
insert into sportsbooks (id, display_name) values ('drill-book', 'Drill') on conflict do nothing;
insert into provider_cycle_status (run_id, provider_key, league, cycle_snapshot_at, stage_status) select md5('r' || g)::uuid, 'drill-book', 'NBA', now(), 'merged' from generate_series(1, 7) g;
insert into raw_payloads (id, provider_key, league, run_id, kind, payload_hash, payload, snapshot_at) select md5('w' || g)::uuid, 'drill-book', 'NBA', gen_random_uuid(), 'odds', md5(g::text), '{}', now() from generate_series(1, 5) g;
insert into odds_snapshots (id, provider_key, market_key, league, run_id, snapshot_at, price_blob, raw_payload_id, prior_snapshot_id) select md5('s' || g)::uuid, 'drill-book', 'ml', 'NBA', gen_random_uuid(), now(), '{}', md5('w' || g)::uuid, case g when 2 then md5('s3')::uuid end from generate_series(5, 1, -1) g;
insert into odds_snapshot_corrections (snapshot_id, new_snapshot_id, corrected_by, reason) values (md5('s1')::uuid, md5('s2')::uuid, 'drill', 'drill');
do $$ begin if not exists (select 1 from pg_event_trigger where evtname = 'ensure_rls') then
  create or replace function public.rls_auto_enable() returns event_trigger language plpgsql as 'begin end';
  create event trigger ensure_rls on ddl_command_end when tag in ('CREATE TABLE', 'SELECT INTO') execute function public.rls_auto_enable(); end if; end $$;
SQL
admin -c 'create role drill_member nologin; grant drill_member to authenticator'
sed "s/__VERIFIER__/drill/" "$B/business-backup-role.sql" | admin

# --- It works ------------------------------------------------------------------------------------
backup || bad "backup and restore on made-up data"; ok "backup and restore on made-up data: $(grep 'Restore matches' "$T/log")"
mv "$T/out/business.sql.gz" "$T/good.sql.gz"
gzip -dc "$T/good.sql.gz" > "$T/good.sql"
# Roles are shared by every database on a server, so the second copy skips the lines that create them.
DB=postgres admin -c 'create database copy'
grep -v '^create role' "$B/business-platform-stub.sql" | DB=copy admin 2>/dev/null
DB=copy admin -c "alter default privileges in schema public grant all on tables to anon, authenticated, service_role" # as in a new Supabase project
export RESTORE_TARGET_URL=postgresql://postgres@127.0.0.1/copy
restore "$T/good.sql.gz" || bad "restore into a separate empty database"; ok "restore into a separate empty database"
[ "$(DB=copy admin -c 'select count(*) from system_runs')" = 7 ] || bad "only referenced run history is saved"; ok "only referenced run history is saved (7 of 5,000)"
[ "$(DB=copy admin -c 'select count(*) from raw_payloads')/$(DB=copy admin -c 'select count(*) from odds_snapshots')" = 3/3 ] || bad "a correction's price snapshots are saved"; ok "a correction's price snapshots are saved, following earlier versions"
grep -q 'business_backup_reader.*password' "$T/good.sql" && bad "no password in the file"; ok "no password in the file"
grep -q '^grant drill_member to authenticator with' "$T/good.sql" || bad "role memberships are saved"; ok "role memberships are saved"

altered() { sed "$1" "$T/good.sql" | gzip -1 > "$T/altered.sql.gz"; ! cmp -s <(gzip -dc "$T/altered.sql.gz") "$T/good.sql" || bad "the '$1' alteration changed nothing"; restore "$T/altered.sql.gz" --throwaway; }

# The fingerprints of permissions as the first backups wrote them. Files made then must keep passing.
PGOPTIONS="-c search_path=pg_catalog" admin -c "select md5(pg_get_functiondef(f.oid) || ' grants=' || (select string_agg(coalesce(g.rolname, 'PUBLIC') || ':' || a.privilege_type, ' ' order by g.rolname, a.privilege_type) from aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) a left join pg_roles g on g.oid = a.grantee)) from pg_proc f where f.pronamespace = 'public'::regnamespace and f.prokind = 'f'
  union all select md5(string_agg(coalesce(g.rolname, 'PUBLIC') || ':' || a.privilege_type, ' ' order by g.rolname, a.privilege_type)) from pg_namespace n, aclexplode(n.nspacl) a left join pg_roles g on g.oid = a.grantee where n.nspname = 'public' and g.rolname is distinct from 'pg_database_owner'
  union all select md5(string_agg(coalesce(g.rolname, 'PUBLIC') || ':' || a.privilege_type, ' ' order by g.rolname, a.privilege_type)) from pg_default_acl d, aclexplode(d.defaclacl) a left join pg_roles g on g.oid = a.grantee where d.defaclnamespace = 'public'::regnamespace and d.defaclrole = 'postgres'::regrole group by d.oid" | sort -u > "$T/first"
[ "$(wc -l < "$T/first")" -gt 50 ] && [ "$(grep -oFf "$T/first" "$T/good.sql" | sort -u | wc -l)" = "$(wc -l < "$T/first")" ] || bad "older files keep passing"; ok "older files keep passing: $(wc -l < "$T/first") permission fingerprints are unchanged"

# --- Old prices are being checked, put back or removed while it runs --------------------------------
# Stand-ins run $T/meanwhile just before the structure dump, just before the data dump, and when the file is being written, after the last look at any table.
mkdir "$T/bin"
printf '#!/usr/bin/env bash\ncase "$*" in *"section pre-data"*|*"section data"*) bash "%s/meanwhile" "$*" ;; esac\nexec %s "$@"\n' "$T" "$(command -v pg_dump)" > "$T/bin/pg_dump"
printf '#!/usr/bin/env bash\n[ "$*" != -6 ] || bash "%s/meanwhile" "writing"\nexec %s "$@"\n' "$T" "$(command -v gzip)" > "$T/bin/gzip"; chmod +x "$T/bin/"*
meanwhile() { rm -f "$T/count"; { echo "sql() { psql -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d app -c \"\$1\"; }"; echo "$1"; } > "$T/meanwhile"; }
restarts() { grep -c 'a table was removed while the backup ran' "$T/log" || true; }
COPY=proof_0123456789abcdef0123456789abcdef_0123456789abcdef
new_day() { echo "create table public.provider_offer_history_p$1 partition of public.provider_offer_history for values from ('$2') to ('$3')"; }

[ "$(DB=copy admin -c "select has_schema_privilege('warehouse_retention_recovery', 'warehouse_load', 'usage')")" = t ] || bad "the price copies' schema is restored with its permissions"; ok "the price copies' schema is restored with its permissions"
refuses "a lost permission on the price copies' schema" "schema.*warehouse_load" altered '/^GRANT USAGE ON SCHEMA warehouse_load TO warehouse_retention_recovery;/d'
refuses "a role that may pass on its access to the price copies' schema" "schema.*warehouse_load" altered '/^GRANT USAGE ON SCHEMA warehouse_load TO warehouse_retention_recovery;/s/;/ with grant option;/'
refuses "a role that may pass on a function" "function" altered '0,/^GRANT ALL ON FUNCTION .* TO service_role;/{/^GRANT ALL ON FUNCTION .* TO service_role;/s/;/ with grant option;/}'
refuses "default grants that may be passed on" "default grants" altered '0,/^ALTER DEFAULT PRIVILEGES .* TO service_role;/{/^ALTER DEFAULT PRIVILEGES .* TO service_role;/s/;/ with grant option;/}'
admin -c 'alter table public.member_tiers set schema warehouse_load'; refuses "a business table moved in with the price copies" "would not be saved: .*member_tiers" backup; admin -c 'alter table warehouse_load.member_tiers set schema public'
for part in pre-data data; do
  admin -c "create table warehouse_load.$COPY (g bigint primary key)" -c "insert into warehouse_load.$COPY values (1)"
  meanwhile "case \"\$1\" in *'section $part'*) sql 'drop table warehouse_load.$COPY' ;; esac"
  PATH="$T/bin:$PATH" backup || bad "a price copy dropped before the $part dump"
  [ "$(restarts)" = 0 ] || bad "a price copy dropped before the $part dump (it started again)"
  gzip -dc "$T/out/business.sql.gz" > "$T/during.sql"; ! grep -q $COPY "$T/during.sql" || bad "a price copy is left out"
  ok "a price copy dropped before the $part dump does not stop it, and is left out"
  admin -c "$(new_day 20990101 2099-01-01 2099-01-02)"
  meanwhile "case \"\$1\" in *'section $part'*) [ -e '$T/count' ] || sql 'drop table public.provider_offer_history_p20990101'; touch '$T/count' ;; esac"
  PATH="$T/bin:$PATH" backup || bad "an old price day removed before the $part dump"
  [ "$(restarts)" = 1 ] || bad "an old price day removed before the $part dump (expected one restart)"
  gzip -dc "$T/out/business.sql.gz" > "$T/during.sql"; ! grep -q provider_offer_history_p20990101 "$T/during.sql" || bad "the removed day is left out"
  ok "an old price day removed before the $part dump: it starts again once and is proved"
done
admin -c "$(new_day 20990101 2099-01-01 2099-01-02)"
meanwhile "case \"\$1\" in *'section data'*) sql 'drop table public.provider_offer_history_p20990101; $(new_day 20990101 2099-01-01 2099-01-02 | sed "s/'/'\\\\''/g")' ;; esac"
PATH="$T/bin:$PATH" refuses "a table removed during every attempt" "removed during every attempt" backup; [ "$(restarts)" = 3 ] || bad "it stops after three attempts"
admin -c 'drop table public.provider_offer_history_p20990101'
meanwhile 'case "$1" in *"section data"*) kill $PPID ;; esac'
PATH="$T/bin:$PATH" refuses "any other failure, without starting again" "the data dump failed" backup; [ "$(restarts)" = 0 ] || bad "it started again after another failure"
mkdir "$T/scripts"; cp "$B"/business-* "$T/scripts/"
printf '#!/usr/bin/env bash\npsql -X -q -h 127.0.0.1 -U postgres -d app -c "drop table if exists public.provider_offer_history_p20990101" 2>/dev/null\necho "ERROR: the restored copy does not match production" >&2; exit 1\n' > "$T/scripts/business-restore.sh"
DROP_DAY="case \"\$1\" in 'writing') [ -e '$T/count' ] || sql 'drop table public.provider_offer_history_p20990101'; touch '$T/count' ;; esac"
admin -c "$(new_day 20990101 2099-01-01 2099-01-02)"; meanwhile "$DROP_DAY"
PATH="$T/bin:$PATH" backup || bad "an old price day removed while the file is written"
[ "$(restarts)" = 0 ] || bad "an old price day removed while the file is written (it started again)"; ok "an old price day removed while the file is written: the finished copy is kept"
rm -rf "$T/out"; admin -c "$(new_day 20990101 2099-01-01 2099-01-02)"; meanwhile "$DROP_DAY"
SCRIPTS="$T/scripts" PATH="$T/bin:$PATH" refuses "a copy that doesn't match after a removal: one new start, then reported" "does not match production" backup; [ "$(restarts)" = 1 ] || bad "expected one new start after a removal"
admin -c "$(new_day 20990101 2099-01-01 2099-01-02)"
SCRIPTS="$T/scripts" refuses "a copy that doesn't match, without starting again even if a table is removed then" "does not match production" backup; [ "$(restarts)" = 0 ] || bad "it started again after a mismatch"
rm -rf "$T/out"

# --- It refuses ----------------------------------------------------------------------------------
refuses "a target that already has tables" "already has tables" restore "$T/good.sql.gz"
RESTORE_TARGET_URL='postgresql://postgres.zfzdnfwdarxucxtaojxm@127.0.0.1/copy' refuses "the production project" "refusing to restore into production" restore "$T/good.sql.gz"
head -c 200000 "$T/good.sql.gz" > "$T/cut.sql.gz"; refuses "a cut-off file" "damaged" restore "$T/cut.sql.gz" --throwaway
refuses "one changed value" "rows.*public.picks" altered '0,/smart-form/s/smart-form/smart-farm/'
refuses "a missing row" "rows.*public.member_tiers" altered '/\tdrill-77\t/d'
refuses "a missing index" "index" altered '/^CREATE INDEX picks_status_idx /d'
refuses "a missing trigger" "trigger" altered '/^CREATE TRIGGER picks_fsm_guard /d'
refuses "a lost permission change" "relation" altered '0,/^GRANT .* ON TABLE public.picks TO service_role;/{/^GRANT .* ON TABLE public.picks TO service_role;/d}'
refuses "a role that inherits when it should not" "role.*warehouse_retention_executor" altered '/create role warehouse_retention_executor /s/ noinherit//'
refuses "a lost role membership" "membership.*drill_member" altered '/^grant drill_member to authenticator /d'
refuses "lost default grants" "default grants" altered '/^ALTER DEFAULT PRIVILEGES .* TO service_role;/d'
refuses "row security left off" "relation.*public.picks" altered '/^ALTER TABLE public.picks ENABLE ROW LEVEL SECURITY;/d'
URL=postgresql://postgres@127.0.0.1/app refuses "an administrator login" "administrative rights" backup
admin -c 'grant update on public.picks to business_backup_reader'; refuses "a login that can write" "can change tables" backup; admin -c 'revoke update on public.picks from business_backup_reader'
admin -c 'alter role business_backup_reader nobypassrls'; refuses "a login that would miss rows" "would miss rows" backup; admin -c 'alter role business_backup_reader bypassrls'
admin -c 'create schema billing'; refuses "a schema it does not know" "billing" backup; admin -c 'drop schema billing'
admin -c "insert into auth.users values (gen_random_uuid())"; refuses "sign-in accounts it does not cover" "auth.users now holds data" backup; admin -c 'delete from auth.users'
admin -c 'alter default privileges revoke execute on functions from public'; refuses "default grants it can't restore" "default grants this backup" backup; admin -c 'alter default privileges grant execute on functions to public'
URL=postgresql://business_backup_reader:SECRETVALUE@127.0.0.1:1/app refuses "an unreachable database, without printing the login" "read-only snapshot" backup
! grep -q SECRETVALUE "$T/log" || bad "the login was printed"
psql -X -q -d postgresql://business_backup_reader:drill@127.0.0.1/app -c "set default_transaction_read_only = off" -c "delete from public.picks" >"$T/log" 2>&1 && bad "the backup login can't delete"
grep -q 'permission denied' "$T/log" || bad "the backup login can't delete (wrong reason)"; ok "the backup login can't delete, even with its read-only setting off"

# --- A write during the backup does not mix two moments ------------------------------------------
( for i in $(seq 400); do admin -c "insert into audit_log (entity_type, action, payload) values ('drill', 'during', '{}'); update picks set metadata = metadata || '{\"i\":$i}' where id = md5('p1')::uuid"; done ) & WRITER=$!
backup || bad "backup while rows change"; kill $WRITER 2>/dev/null || true; wait $WRITER 2>/dev/null || true; ok "backup while rows change"
echo "$PASS checks passed"
