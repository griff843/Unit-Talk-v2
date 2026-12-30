# PROOF: WORK-2026122992

MERGE_SHA: pending merge
ASSERTIONS: 8
EVIDENCE: docs/06_status/proof/WORK-2026122992/verification.md, docs/06_status/proof/WORK-2026122992/diff-summary.md, docs/06_status/proof/WORK-2026122992/evidence.json

Issue: WORK-2026122992
Tier: T1
result: pass
Verified source commit: c359194f958af0aeba55b16009b11a7ea4b2752d
Production: already applied, the index removal on 2026-12-28 and the six access migrations on 2026-12-29.
Hosted staging: the six access migrations are applied. The index removal is not.
Merging runs no SQL.

## Summary

This records seven migrations that production already has. Six close `raw_payloads`, `provider_offers` and five reporting views to `anon` and `authenticated`. One records the removal of eight unused indexes.

The access migrations were applied before merge. That is an owner-approved exception to `DB_MIGRATION_WORKFLOW.md` Step 6.

## ASSERTIONS:

- [x] **Files match production.** Each access migration's SHA-256 equals the statement in production's history.
- [x] **Public roles are closed out.** `anon` and `authenticated` have no select, insert, update or delete on the seven objects, in production and staging.
- [x] **The applications keep access.** `service_role` can read all seven and insert into `raw_payloads`. New rows arrived after the change.
- [x] **Reversible.** Apply, undo and apply again converge for all seven migrations. The schema drill leaves out grants, so the six access migrations were also tested by role on a local database.
- [x] **The repository matches production.** Live Schema Parity passes with these files.
- [x] **Fresh install works.** All seven apply to an empty database, and the live suites pass.
- [x] **Reviewed.** Codex reviewed ac53ee8e, which has the same SQL. Its findings and the answers are below.
- [x] **Staging still works.** The database suites pass on hosted staging after the access change.

## Not proven or different

- The index record is not the exact statement production ran. It drops the same eight indexes, uses `if exists`, and leaves out a one-time check that the indexes were unused. It was copied unchanged from #2073, which no longer carries it. The work order still says that #2073 does.
- Live Schema Parity doesn't compare grants. The read-back below covers them.
- No new live-DB test file is added.
- Undoing an access migration reopens public access. The undo scripts set a chosen open state, which matches production's earlier access. They don't restore staging's wider earlier grants on `provider_offers`, on purpose.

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

### Reads as the application roles, 2026-12-30 UTC

Under `set local role service_role` in a read-only transaction, `select ... limit 1` succeeded on all seven objects in production and in staging. In production:

```text
service_role          bypassrls=true   reads raw_payloads and provider_offers
warehouse_reader      bypassrls=true   reads raw_payloads
shadow_parity_reader  bypassrls=true   reads provider_offers
column grants to anon, authenticated or PUBLIC on the seven objects: 0
```

### Access by role on a fresh database

Local throwaway Postgres 17, built from this repository's migrations with production's grants, then with staging's. Each check runs as the named role. Production-like output:

```text
-- prodlike: before
  read picks_current_state: anon=ok[0 ] auth=ok[0 ] service=ok[0 ]
  read current_certification_state: anon=ok[0 ] auth=ok[0 ] service=ok[0 ]
  read canonical_reference_bootstrap_summary: anon=ok[1 ] auth=ok[1 ] service=ok[1 ]
  read sgo_replay_coverage: anon=ok[0 ] auth=ok[0 ] service=ok[0 ]
  read v_governed_pick_performance: anon=ok[0 ] auth=ok[0 ] service=ok[0 ]
  read provider_offers: anon=ok[0 ] auth=ok[0 ] service=ok[0 ]
  read raw_payloads: anon=ok[1 ] auth=ok[1 ] service=ok[1 ]
  insert raw_payloads: anon=ok[row ] service=ok[row ]
  delete via provider_offers: anon=DENIED
  shadow reads provider_offers=ok[0 ] warehouse reads raw_payloads=ok[1 ]
  acl df2d50f815874d2deece0908003000f6  -
  applied 20261229194137_service_role_only_raw_payloads_provider_offers.sql
  applied 20261229194155_service_role_only_picks_current_state.sql
  applied 20261229194235_service_role_only_current_certification_state.sql
  applied 20261229194237_service_role_only_canonical_reference_bootstrap_summary.sql
  applied 20261229194238_service_role_only_sgo_replay_coverage.sql
  applied 20261229194239_revoke_governed_pick_performance_anon.sql
-- prodlike: after
  read picks_current_state: anon=DENIED auth=DENIED service=ok[0 ]
  read current_certification_state: anon=DENIED auth=DENIED service=ok[0 ]
  read canonical_reference_bootstrap_summary: anon=DENIED auth=DENIED service=ok[1 ]
  read sgo_replay_coverage: anon=DENIED auth=DENIED service=ok[0 ]
  read v_governed_pick_performance: anon=DENIED auth=DENIED service=ok[0 ]
  read provider_offers: anon=DENIED auth=DENIED service=ok[0 ]
  read raw_payloads: anon=DENIED auth=DENIED service=ok[1 ]
  insert raw_payloads: anon=DENIED service=ok[row ]
  delete via provider_offers: anon=DENIED
  shadow reads provider_offers=ok[0 ] warehouse reads raw_payloads=ok[1 ]
  acl 38691004f0ba38c31ce1125b19f2b3c8  -
6
  re-apply: identical
  applied 20261229194239_revoke_governed_pick_performance_anon.down.sql
  applied 20261229194238_service_role_only_sgo_replay_coverage.down.sql
  applied 20261229194237_service_role_only_canonical_reference_bootstrap_summary.down.sql
  applied 20261229194235_service_role_only_current_certification_state.down.sql
  applied 20261229194155_service_role_only_picks_current_state.down.sql
  applied 20261229194137_service_role_only_raw_payloads_provider_offers.down.sql
-- prodlike: undone
  read picks_current_state: anon=ok[0 ] auth=ok[0 ] service=ok[0 ]
  read current_certification_state: anon=ok[0 ] auth=ok[0 ] service=ok[0 ]
  read canonical_reference_bootstrap_summary: anon=ok[1 ] auth=ok[1 ] service=ok[1 ]
  read sgo_replay_coverage: anon=ok[0 ] auth=ok[0 ] service=ok[0 ]
  read v_governed_pick_performance: anon=ok[0 ] auth=ok[0 ] service=ok[0 ]
  read provider_offers: anon=ok[0 ] auth=ok[0 ] service=ok[0 ]
  read raw_payloads: anon=ok[1 ] auth=ok[1 ] service=ok[1 ]
  insert raw_payloads: anon=ok[row ] service=ok[row ]
  delete via provider_offers: anon=DENIED
  shadow reads provider_offers=ok[0 ] warehouse reads raw_payloads=ok[1 ]
6
  apply after undo: identical
```

The staging-like run gave the same results after apply, re-apply and undo.

### Live Schema Parity

https://github.com/griff843/Unit-Talk-v2/actions/runs/52659300661, job 162963389622, on c359194f958af0aeba55b16009b11a7ea4b2752d:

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

The extension difference is on the workflow's allow list. Before the index record was added, the same check failed on those eight indexes only: https://github.com/griff843/Unit-Talk-v2/actions/runs/52642878069.

### Round-trip drill

https://github.com/griff843/Unit-Talk-v2/actions/runs/52659300628, job 162963315216:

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

Same run, job 162963315648. It covers the five view migrations:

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

https://github.com/griff843/Unit-Talk-v2/actions/runs/52659300696, job 162963427906, passed. From its log:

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

Codex (gpt-6.2-sol, read-only) reviewed ac53ee8e, which has the same SQL as the verified source commit. It reported no P0 or P1 and asked for changes on three P2 and two P3 findings. The access SQL must stay identical to what production ran, so they are answered here, not by editing it.

| Finding | Answer |
|---|---|
| P2: a fresh replay depends on grants the files don't create | True, and it is what every Supabase project here provides. If they are missing, the first migration stops with an error for `raw_payloads` and `provider_offers`. The view migrations wouldn't notice a missing grant on a table underneath. The role tests above and the fresh-install suites pass. |
| P2: undo scripts restore a preset state, not the exact earlier one | True, now stated above. Running the `raw_payloads` undo twice fails on the existing policy names and changes nothing. |
| P2: the index record drops by name without production's checks | True, and its header says so. Production won't run it, because its history has this version. On a new database, the baseline creates these exact indexes. Kept as reviewed in #2073. |
| P3: `utv2-736-clv-roi-report.ts` can fall back to the anon key | It prefers the service key, is run by hand, and WORK-2026121563 already says not to quote its results. Not changed. |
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

Ran in PR CI on c359194f958af0aeba55b16009b11a7ea4b2752d: https://github.com/griff843/Unit-Talk-v2/actions/runs/52659300696, job 162967733513, success. It was not run locally.

## Runtime Verification

Hosted staging, project xskgrzbteyqdufktjrjx: https://github.com/griff843/Unit-Talk-v2/actions/runs/52649962109, job 162932553721, success. It ran the existing suites on commit ac53ee8e3e83ba99152681f513b13c2b29253dc7, with the six access migrations already applied there. Between that commit and c359194f958af0aeba55b16009b11a7ea4b2752d, only lane and proof records changed: `.ops/sync/WORK-2026122992.yml` and files under `docs/06_status/`.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2083
