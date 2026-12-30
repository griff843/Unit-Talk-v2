# PROOF: WORK-2026122992

MERGE_SHA: 1c788f61d1361048c99168600a6ed1a3cb4ee8e2
ASSERTIONS: 8
EVIDENCE: docs/06_status/proof/WORK-2026122992/verification.md, docs/06_status/proof/WORK-2026122992/diff-summary.md, docs/06_status/proof/WORK-2026122992/evidence.json

Issue: WORK-2026122992
Tier: T1
result: pass
Verified source commit: df48e7b3e83cc68ecab733ad2a73fa48d49dd9e4
Production: already applied, the index removal on 2026-12-28 and the six access migrations on 2026-12-29.
Hosted staging: the six access migrations are applied. The index removal is not.
Merging runs no SQL.

## Summary

This records seven migrations that production already has. Six close `raw_payloads`, `provider_offers` and five reporting views to `anon` and `authenticated`. One records the removal of eight unused indexes.

The access migrations were applied before merge. That is an owner-approved exception to `DB_MIGRATION_WORKFLOW.md` Step 6.

## ASSERTIONS:

- [x] **Files match production.** Each access migration's SHA-256 equals the statement in production's history.
- [x] **Public roles are closed out.** `anon` and `authenticated` have no table or column privileges on the seven objects, in production and staging.
- [x] **The applications keep access.** `service_role` can read all seven and insert into `raw_payloads`. New rows arrived after the change, though the count doesn't identify which role wrote them.
- [x] **Reversible.** Apply, undo and apply again converge for all seven migrations. The schema drill leaves out grants, so the six access migrations were also tested by role on a local database, where every step had to succeed.
- [x] **The repository matches production.** Live Schema Parity passes with these files.
- [x] **Fresh install works.** All seven apply to an empty database, and the live suites pass.
- [x] **Reviewed.** Codex reviewed ac53ee8e, which has the same SQL. Its findings and the answers are below.
- [x] **Staging still works.** The database suites pass on hosted staging after the access change.

## Not proven or different

- The index record is not the exact statement production ran. It drops the same eight indexes, uses `if exists`, and leaves out a one-time check that the indexes were unused. It was copied unchanged from #2073, which no longer carries it.
- Live Schema Parity doesn't compare grants. The read-back below covers them.
- No new live-DB test file is added.
- Undoing an access migration reopens public access. The undo scripts set a chosen open state. This proof doesn't show that it equals production's earlier access exactly. They don't restore staging's wider earlier grants on `provider_offers`, on purpose.

## EVIDENCE:

### Production history against the files

`sha256(array_to_string(statements, ''))` from `supabase_migrations.schema_migrations`, read 2026-12-29 21:54 UTC. `sha256sum` of each file gives the same values:

```text
20261229194137  8d6b6565774faf3a8b3d3e8ccb5b1f580ea9bb52959b5c2733de5b0a4b7c0979
20261229194155  376b381028757d82121bb34c3131755c45626fba2884475f1acd24b77d787069
20261229194235  ee22003c58fdb5dc8f3117d3eaf607d1fea625075e2571742934fb4faa6acbeb
20261229194237  3083909671e012511896a9cead3f7febde3ab891e8d80e31765dfe11fcdd3682
20261229194238  60fae1f81b427d981c110ebf060315d51f7d8309539e7ed0945cb7a2ca62e4a4
20261229194239  832eedb7f8649c552395604479ca5ab23bccc41498fd98511c800be1bb304059
```

### Access read back, 2026-12-29 21:54 UTC

`has_table_privilege` for select, insert, update and delete, read-only. Condensed from one row per object and role.

Production:

```text
object                                  anon            authenticated   service_role
canonical_reference_bootstrap_summary   none            none            select
current_certification_state             none            none            select
picks_current_state                     none            none            select
provider_offers                         none            none            select
raw_payloads                            none            none            select insert update delete
sgo_replay_coverage                     none            none            select
v_governed_pick_performance             none            none            select
```

Hosted staging:

```text
object                                  anon            authenticated   service_role
canonical_reference_bootstrap_summary   none            none            select
current_certification_state             none            none            select
picks_current_state                     none            none            select
provider_offers                         none            none            select insert update delete
raw_payloads                            none            none            select insert update delete
sgo_replay_coverage                     none            none            select
v_governed_pick_performance             none            none            select
```

New `raw_payloads` rows in production after the change, from `select count(*), max(created_at) ... where created_at > '2026-12-29 19:42:39+00'`, read at 21:55:01 UTC:

```text
rows_since_change: 72
newest: 2026-12-29 21:51:07.666198+00
```

### All table privileges, 2026-12-30 03:00 UTC

A wider read-only check in both environments: select, insert, update, delete, truncate, references, trigger and maintain, for three roles on all seven objects, plus column-level grants for `anon` and `authenticated`:

```text
environment  checks  anon/authenticated privileges  service_role can read  service_role can insert into raw_payloads
production   168     0                              7 of 7                 yes
staging      168     0                              7 of 7                 yes
```

### Reads as the application roles, 2026-12-30 UTC

Under `set local role service_role` in a read-only transaction, `select ... limit 1` succeeded on all seven objects in production and in staging. In production:

```text
service_role          bypassrls=true   reads raw_payloads and provider_offers
warehouse_reader      bypassrls=true   reads raw_payloads
shadow_parity_reader  bypassrls=true   reads provider_offers
column grants to anon, authenticated or PUBLIC on the seven objects: 0
```

### Access by role on a fresh database

A local throwaway Postgres 17.12, on df48e7b3e83cc68ecab733ad2a73fa48d49dd9e4. The script below builds everything from this repository, once with production's grants on `provider_offers` and once with staging's. A denial counts only if Postgres returns 42501, its permission error. The script stops at the first unexpected result. The fingerprint covers table and column grants, view options, row-security settings and full policy definitions.

```text
prodlike: open: 26 role checks as expected
prodlike: up   20261229194137_service_role_only_raw_payloads_provider_offers.sql
prodlike: up   20261229194155_service_role_only_picks_current_state.sql
prodlike: up   20261229194235_service_role_only_current_certification_state.sql
prodlike: up   20261229194237_service_role_only_canonical_reference_bootstrap_summary.sql
prodlike: up   20261229194238_service_role_only_sgo_replay_coverage.sql
prodlike: up   20261229194239_revoke_governed_pick_performance_anon.sql
prodlike: closed: 34 role checks as expected, public privileges left: 0
prodlike: fingerprint 9e10a7d53661799982a71416f49aebdfb67f67b31735a7c6d4a39399a392874a
prodlike: up again: same fingerprint
prodlike: down 20261229194239_revoke_governed_pick_performance_anon.down.sql
prodlike: down 20261229194238_service_role_only_sgo_replay_coverage.down.sql
prodlike: down 20261229194237_service_role_only_canonical_reference_bootstrap_summary.down.sql
prodlike: down 20261229194235_service_role_only_current_certification_state.down.sql
prodlike: down 20261229194155_service_role_only_picks_current_state.down.sql
prodlike: down 20261229194137_service_role_only_raw_payloads_provider_offers.down.sql
prodlike: open: 26 role checks as expected
prodlike: closed: 34 role checks as expected, public privileges left: 0
prodlike: up after down: same fingerprint
stagelike: open: 26 role checks as expected
stagelike: up   20261229194137_service_role_only_raw_payloads_provider_offers.sql
stagelike: up   20261229194155_service_role_only_picks_current_state.sql
stagelike: up   20261229194235_service_role_only_current_certification_state.sql
stagelike: up   20261229194237_service_role_only_canonical_reference_bootstrap_summary.sql
stagelike: up   20261229194238_service_role_only_sgo_replay_coverage.sql
stagelike: up   20261229194239_revoke_governed_pick_performance_anon.sql
stagelike: closed: 34 role checks as expected, public privileges left: 0
stagelike: fingerprint 346387cec59e6f9aae16d97b045ac741e0504b1efc8a335b974c0cba3562eb18
stagelike: up again: same fingerprint
stagelike: down 20261229194239_revoke_governed_pick_performance_anon.down.sql
stagelike: down 20261229194238_service_role_only_sgo_replay_coverage.down.sql
stagelike: down 20261229194237_service_role_only_canonical_reference_bootstrap_summary.down.sql
stagelike: down 20261229194235_service_role_only_current_certification_state.down.sql
stagelike: down 20261229194155_service_role_only_picks_current_state.down.sql
stagelike: down 20261229194137_service_role_only_raw_payloads_provider_offers.down.sql
stagelike: open: 26 role checks as expected
stagelike: closed: 34 role checks as expected, public privileges left: 0
stagelike: up after down: same fingerprint
PASS: every step succeeded
```

Three deliberate faults, to show that the test can fail. Each one exited 1:

```text
a migration that errors             FAIL: supabase/migrations/20261229194238_service_role_only_sgo_replay_coverage.sql
a denial with another error         FAIL: anon should get 42501: truncate no_such_table: rc=1 ERROR:  42P01
one migration replaced by a no-op   FAIL: anon should get 42501: select * from v_governed_pick_performance limit 1: rc=0
```

The whole script:

```bash
#!/usr/bin/env bash
# Usage: role-test.sh <repository root> <psql base address of an empty Postgres 17>
# Stops at the first unexpected result. A denial counts only if it is SQLSTATE 42501.
set -euo pipefail
cd "$1"; U=$2
M=supabase/migrations; D=db/migrations-rollback
BASE=$M/00000000000000_baseline_live_schema.sql
UP=$(ls $M/202612291942* $M/2026122919413* $M/2026122919415* | sort)
[ "$(wc -w <<<"$UP")" = 6 ]
OBJ="picks_current_state current_certification_state canonical_reference_bootstrap_summary sgo_replay_coverage v_governed_pick_performance provider_offers raw_payloads"
INS="insert into raw_payloads(provider_key,league,run_id,kind,payload_hash,payload,snapshot_at) values('t','NBA',gen_random_uuid(),'odds','h','{}',now())"
fail(){ echo "FAIL: $*"; exit 1; }
sql(){ psql "$U/$DB" -X -q -v ON_ERROR_STOP=1 -c "$1" >/dev/null; }
file(){ psql "$U/$DB" -X -q -v ON_ERROR_STOP=1 -f "$1" >/dev/null 2>/tmp/role-test.err || { cat /tmp/role-test.err; fail "$1"; }; }
expect(){ # allow|deny role statement
  local out rc=0
  out=$(psql "$U/$DB" -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=sqlstate -c "begin; set local role $2; $3; rollback;" 2>&1 >/dev/null) || rc=$?
  if [ "$1" = allow ]; then [ $rc = 0 ] || fail "$2 should be allowed: $3: $out"
  else [ $rc != 0 ] && [ "$out" = "ERROR:  42501" ] || fail "$2 should get 42501: $3: rc=$rc $out"; fi
  N=$((N+1)); }
state(){ # open|closed
  N=0; local p=allow o r; [ "$1" = closed ] && p=deny
  for o in $OBJ; do
    for r in anon authenticated; do expect $p $r "select * from $o limit 1"; done
    expect allow service_role "select * from $o limit 1"
  done
  for r in anon authenticated; do expect $p $r "$INS"; done
  expect allow service_role "$INS"
  if [ "$1" = closed ]; then
    for r in anon authenticated; do
      expect deny $r "delete from raw_payloads"; expect deny $r "update raw_payloads set kind = kind"
      expect deny $r "truncate raw_payloads"; expect deny $r "delete from provider_offers"
    done
    left=$(psql "$U/$DB" -X -tA -v ON_ERROR_STOP=1 -c "select count(*) from unnest(string_to_array('$OBJ',' ')) o, unnest(array['anon','authenticated']) r, unnest(array['select','insert','update','delete','truncate','references','trigger','maintain']) p where has_table_privilege(r, 'public.'||o, p) or (p in ('select','insert','update','references') and has_any_column_privilege(r, 'public.'||o, p))")
    [ "$left" = 0 ] || fail "$left privileges left"
  fi
  expect allow shadow_parity_reader "select * from provider_offers limit 1"
  expect allow warehouse_reader "select * from raw_payloads limit 1"
  echo "$DB: $1: $N role checks as expected${left:+, public privileges left: $left}"; left=; }
print(){ psql "$U/$DB" -X -tA -v ON_ERROR_STOP=1 -c "select c.relname, c.relacl, c.reloptions, c.relrowsecurity, c.relforcerowsecurity, (select string_agg(attname||attacl::text, ',' order by attnum) from pg_attribute where attrelid = c.oid and attacl is not null), (select string_agg(p::text, ',' order by policyname) from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname = any(string_to_array('$OBJ', ' ')) order by 1" | sha256sum | cut -c1-64; }

DB=postgres
sql "create role anon; create role authenticated; create role service_role bypassrls; create role warehouse_reader bypassrls; create role shadow_parity_reader bypassrls noinherit"
for DB in prodlike stagelike; do
  psql "$U/postgres" -X -q -v ON_ERROR_STOP=1 -c "create database $DB"
  sql "grant usage on schema public to anon, authenticated, service_role, warehouse_reader, shadow_parity_reader; alter default privileges in schema public grant all on tables to anon, authenticated, service_role; alter default privileges in schema public grant all on functions to anon, authenticated, service_role"
  file $BASE
  sql "grant select on provider_offers to shadow_parity_reader; grant select on raw_payloads, provider_offers_legacy_quarantine to warehouse_reader"
  if [ $DB = prodlike ]; then sql "revoke all on provider_offers from anon, authenticated, service_role; grant select, maintain on provider_offers to anon, authenticated, service_role; revoke all on provider_offers_legacy_quarantine from anon, authenticated"; fi
  sql "$INS"
  state open
  for f in $UP; do file $f; echo "$DB: up   $(basename $f)"; done; state closed; A=$(print); echo "$DB: fingerprint $A"
  for f in $UP; do file $f; done; [ "$A" = "$(print)" ] || fail "re-apply differs"; echo "$DB: up again: same fingerprint"
  for f in $(sort -r <<<"$UP"); do g=$D/$(basename $f .sql).down.sql; file $g; echo "$DB: down $(basename $g)"; done; state open
  for f in $UP; do file $f; done; [ "$A" = "$(print)" ] || fail "up after down differs"; state closed; echo "$DB: up after down: same fingerprint"
done
echo "PASS: every step succeeded"
```

### Live Schema Parity

https://github.com/griff843/Unit-Talk-v2/actions/runs/52661784438, job 162975978960, on df48e7b3e83cc68ecab733ad2a73fa48d49dd9e4:

```text
  relations: expected=71, actual=71, drift=0
  columns: expected=925, actual=925, drift=0
  constraints: expected=264, actual=264, drift=0
  indexes: expected=257, actual=257, drift=0
  policies: expected=2, actual=2, drift=0
  triggers: expected=39, actual=39, drift=0
  extensions: expected=5, actual=6, drift=1
Verdict:    PASS
```

This is the run's second attempt. The first stopped before comparing anything, because the runner couldn't start a local container (job 162971726712). The extension difference is on the workflow's allow list. Before the index record was added, the same check failed on those eight indexes only: https://github.com/griff843/Unit-Talk-v2/actions/runs/52642878069.

### Round-trip drill

https://github.com/griff843/Unit-Talk-v2/actions/runs/52661784294, job 162971649711:

```text
=== Drilling: 20261228052553_drop_eight_unused_legacy_quarantine_indexes ===
  pre-up hash: 70b21063f00acf4fd6538b38559759b8e8533f1a91016fa0610032496c459d93
  post-up hash: a0d67a3aca539f8df211aade2469f952d974691490fe55fbd166d1865a9208f2
  post-down hash: 70b21063f00acf4fd6538b38559759b8e8533f1a91016fa0610032496c459d93
  post-reup hash: a0d67a3aca539f8df211aade2469f952d974691490fe55fbd166d1865a9208f2
PASS: 20261228052553_drop_eight_unused_legacy_quarantine_indexes (pre-up → post-down verified; round-trip verified)
=== Drilling: 20261229194137_service_role_only_raw_payloads_provider_offers ===
  pre-up hash: a0d67a3aca539f8df211aade2469f952d974691490fe55fbd166d1865a9208f2
  post-up hash: 7ba87337f608ade45325858f1d2b9557c5b2dcf65291e0a7c9d3a43f21bb04b0
  post-down hash: a0d67a3aca539f8df211aade2469f952d974691490fe55fbd166d1865a9208f2
  post-reup hash: 7ba87337f608ade45325858f1d2b9557c5b2dcf65291e0a7c9d3a43f21bb04b0
PASS: 20261229194137_service_role_only_raw_payloads_provider_offers (pre-up → post-down verified; round-trip verified)
=== Drilling: 20261229194155_service_role_only_picks_current_state ===
  pre-up hash: 7ba87337f608ade45325858f1d2b9557c5b2dcf65291e0a7c9d3a43f21bb04b0
  post-up hash: aa2612b598117b8611cc69e3e92b7a78b9a62ef2c2dc6b8bd9f33aa1ad766d1e
  post-down hash: 7ba87337f608ade45325858f1d2b9557c5b2dcf65291e0a7c9d3a43f21bb04b0
  post-reup hash: aa2612b598117b8611cc69e3e92b7a78b9a62ef2c2dc6b8bd9f33aa1ad766d1e
PASS: 20261229194155_service_role_only_picks_current_state (pre-up → post-down verified; round-trip verified)
=== Drilling: 20261229194235_service_role_only_current_certification_state ===
  pre-up hash: aa2612b598117b8611cc69e3e92b7a78b9a62ef2c2dc6b8bd9f33aa1ad766d1e
  post-up hash: 6718d05c8dfc0d16e8e8348e663488bacc830cd4596f52c5a952ba4f458b0668
  post-down hash: aa2612b598117b8611cc69e3e92b7a78b9a62ef2c2dc6b8bd9f33aa1ad766d1e
  post-reup hash: 6718d05c8dfc0d16e8e8348e663488bacc830cd4596f52c5a952ba4f458b0668
PASS: 20261229194235_service_role_only_current_certification_state (pre-up → post-down verified; round-trip verified)
=== Drilling: 20261229194237_service_role_only_canonical_reference_bootstrap_summary ===
  pre-up hash: 6718d05c8dfc0d16e8e8348e663488bacc830cd4596f52c5a952ba4f458b0668
  post-up hash: 054e49972291aac431f20a174573bc5226ea6262421472414ae224d9b8d2874c
  post-down hash: 6718d05c8dfc0d16e8e8348e663488bacc830cd4596f52c5a952ba4f458b0668
  post-reup hash: 054e49972291aac431f20a174573bc5226ea6262421472414ae224d9b8d2874c
PASS: 20261229194237_service_role_only_canonical_reference_bootstrap_summary (pre-up → post-down verified; round-trip verified)
=== Drilling: 20261229194238_service_role_only_sgo_replay_coverage ===
  pre-up hash: 054e49972291aac431f20a174573bc5226ea6262421472414ae224d9b8d2874c
  post-up hash: 87160a6d663c3429cd1812348a09105ff6588ba6b548ad49c5959c1e7b93356d
  post-down hash: 054e49972291aac431f20a174573bc5226ea6262421472414ae224d9b8d2874c
  post-reup hash: 87160a6d663c3429cd1812348a09105ff6588ba6b548ad49c5959c1e7b93356d
PASS: 20261229194238_service_role_only_sgo_replay_coverage (pre-up → post-down verified; round-trip verified)
=== Drilling: 20261229194239_revoke_governed_pick_performance_anon ===
  pre-up hash: 87160a6d663c3429cd1812348a09105ff6588ba6b548ad49c5959c1e7b93356d
  post-up hash: b70ad9f54aa748babc4cd948d0b620a6cdb1e300cefc7cff104aa8f7c27d5a97
  post-down hash: 87160a6d663c3429cd1812348a09105ff6588ba6b548ad49c5959c1e7b93356d
  post-reup hash: b70ad9f54aa748babc4cd948d0b620a6cdb1e300cefc7cff104aa8f7c27d5a97
PASS: 20261229194239_revoke_governed_pick_performance_anon (pre-up → post-down verified; round-trip verified)
PASS: All new migrations passed the schema round-trip drill.
```

### Privilege-only view drill

Same run, job 162971649425. It covers the five view migrations:

```text
=== Drilling privilege-only view policy: supabase/migrations/20261229194155_service_role_only_picks_current_state.sql ===
privilege-only-view-drill: supabase/migrations/20261229194155_service_role_only_picks_current_state.sql
  [PASS] classification — single target public.picks_current_state
  [PASS] target resolves to a view — public.picks_current_state has relkind v
  [PASS] permissive pre-state — roles hold ALL, PUBLIC none, security_invoker reset
  [PASS] declared post-state — security option and all 21 role/privilege assertions match the marker
  [PASS] rollback exact restoration — pre-state restored exactly
  [PASS] up/down/up parity — reapply matches first apply exactly
privilege-only-view-drill: PASS
=== Drilling privilege-only view policy: supabase/migrations/20261229194235_service_role_only_current_certification_state.sql ===
privilege-only-view-drill: supabase/migrations/20261229194235_service_role_only_current_certification_state.sql
  [PASS] classification — single target public.current_certification_state
  [PASS] target resolves to a view — public.current_certification_state has relkind v
  [PASS] permissive pre-state — roles hold ALL, PUBLIC none, security_invoker reset
  [PASS] declared post-state — security option and all 21 role/privilege assertions match the marker
  [PASS] rollback exact restoration — pre-state restored exactly
  [PASS] up/down/up parity — reapply matches first apply exactly
privilege-only-view-drill: PASS
=== Drilling privilege-only view policy: supabase/migrations/20261229194237_service_role_only_canonical_reference_bootstrap_summary.sql ===
privilege-only-view-drill: supabase/migrations/20261229194237_service_role_only_canonical_reference_bootstrap_summary.sql
  [PASS] classification — single target public.canonical_reference_bootstrap_summary
  [PASS] target resolves to a view — public.canonical_reference_bootstrap_summary has relkind v
  [PASS] permissive pre-state — roles hold ALL, PUBLIC none, security_invoker reset
  [PASS] declared post-state — security option and all 21 role/privilege assertions match the marker
  [PASS] rollback exact restoration — pre-state restored exactly
  [PASS] up/down/up parity — reapply matches first apply exactly
privilege-only-view-drill: PASS
=== Drilling privilege-only view policy: supabase/migrations/20261229194238_service_role_only_sgo_replay_coverage.sql ===
privilege-only-view-drill: supabase/migrations/20261229194238_service_role_only_sgo_replay_coverage.sql
  [PASS] classification — single target public.sgo_replay_coverage
  [PASS] target resolves to a view — public.sgo_replay_coverage has relkind v
  [PASS] permissive pre-state — roles hold ALL, PUBLIC none, security_invoker reset
  [PASS] declared post-state — security option and all 21 role/privilege assertions match the marker
  [PASS] rollback exact restoration — pre-state restored exactly
  [PASS] up/down/up parity — reapply matches first apply exactly
privilege-only-view-drill: PASS
=== Drilling privilege-only view policy: supabase/migrations/20261229194239_revoke_governed_pick_performance_anon.sql ===
privilege-only-view-drill: supabase/migrations/20261229194239_revoke_governed_pick_performance_anon.sql
  [PASS] classification — single target public.v_governed_pick_performance
  [PASS] target resolves to a view — public.v_governed_pick_performance has relkind v
  [PASS] permissive pre-state — roles hold ALL, PUBLIC none, security_invoker reset
  [PASS] declared post-state — security option and all 21 role/privilege assertions match the marker
  [PASS] rollback exact restoration — pre-state restored exactly
  [PASS] up/down/up parity — reapply matches first apply exactly
privilege-only-view-drill: PASS
```

### Fresh install

https://github.com/griff843/Unit-Talk-v2/actions/runs/52661784492, job 162971765083, passed. From its log:

```text
Applying migration 20261228052553_drop_eight_unused_legacy_quarantine_indexes.sql...
Applying migration 20261229194137_service_role_only_raw_payloads_provider_offers.sql...
Applying migration 20261229194155_service_role_only_picks_current_state.sql...
Applying migration 20261229194235_service_role_only_current_certification_state.sql...
Applying migration 20261229194237_service_role_only_canonical_reference_bootstrap_summary.sql...
Applying migration 20261229194238_service_role_only_sgo_replay_coverage.sql...
Applying migration 20261229194239_revoke_governed_pick_performance_anon.sql...
```

## Independent review

Codex (gpt-6.2-sol, read-only) reviewed ac53ee8e, which has the same SQL as the verified source commit. It reported no P0 or P1 and asked for changes on three P2 and two P3 findings. The access SQL must stay identical to what production ran, so they are answered here, not by editing it. It then re-checked 71697c5c, confirmed that the SQL was unchanged, and asked for corrections to this proof and the work order. At 24bd43ac it accepted those and asked for a stricter local role test. The test above replaces the earlier one.

| Finding | Answer |
|---|---|
| P2: a fresh replay depends on grants the files don't create | True. CI's Supabase setup, production and hosted staging have them. This proof makes no claim about any other project. If they are missing, the first migration stops with an error for `raw_payloads` and `provider_offers`. The view migrations wouldn't notice a missing grant on a table underneath. The role tests above, with their script, and the fresh-install suites pass. |
| P2: undo scripts restore a preset state, not the exact earlier one | True, now stated above. Running the `raw_payloads` undo twice fails on the existing policy names and changes nothing. |
| P2: the index record drops by name without production's checks | True, and its header says so. Production won't run it, because its history has this version. On a new database, the baseline creates these exact indexes. Kept as reviewed in #2073. |
| P3: `utv2-736-clv-roi-report.ts` can fall back to the anon key | It prefers the service key, is run by hand, and WORK-2026121563 already says not to quote its old results. With the anon key it can now give an incomplete report. Not changed. |
| P3: "Undo:" comments name old filenames | True. The right names are below. |

Undo script for each access migration, in `db/migrations-rollback/`. Run the newest first:

```text
20261229194137_service_role_only_raw_payloads_provider_offers.down.sql
20261229194155_service_role_only_picks_current_state.down.sql
20261229194235_service_role_only_current_certification_state.down.sql
20261229194237_service_role_only_canonical_reference_bootstrap_summary.down.sql
20261229194238_service_role_only_sgo_replay_coverage.down.sql
20261229194239_revoke_governed_pick_performance_anon.down.sql
```

## Verification

Command: pnpm verify

Ran in the staging workflow on df48e7b3e83cc68ecab733ad2a73fa48d49dd9e4: https://github.com/griff843/Unit-Talk-v2/actions/runs/52661786985, job 162971980506, success. It was not run locally.

PR CI on the same commit ran `pnpm verify:static`, then the required `verify` job, which checks the static, fresh-install and upgrade receipts: https://github.com/griff843/Unit-Talk-v2/actions/runs/52661784492, job 162975245394, success.

## Runtime Verification

Hosted staging, project xskgrzbteyqdufktjrjx: https://github.com/griff843/Unit-Talk-v2/actions/runs/52661786985, job 162971980506, success. It ran the existing suites on commit df48e7b3e83cc68ecab733ad2a73fa48d49dd9e4, with the six access migrations already applied there.

## Merge SHA Binding

Merge SHA: `1c788f61d1361048c99168600a6ed1a3cb4ee8e2`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2083
