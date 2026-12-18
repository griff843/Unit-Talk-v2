# PROOF: WORK-2026121533

MERGE_SHA: e3037a00844c0859895a0e24b99826aad73452f2

Issue: WORK-2026121533
Tier: T1
result: pass
Verified source commit: f82c64daec92574bdc5c63e9916064d87cb8f469
Applied to hosted staging: NO. Applied to production: NO. Merging this PR applies neither migration.

## ASSERTIONS:

- [x] **Both migrations apply, roll back to an identical schema and apply again,** on plain Postgres 16, in PR CI.
- [x] **AC6:** both apply in version order, both roll back in reverse order, and both apply again with the same result.
- [x] **AC7:** either one can be rolled back on its own while the other stays.
- [x] **1536-AC7:** its rollback keeps a partition that holds rows, even when the row is committed while the rollback runs.
- [x] **Each migration refuses to replace a function that is already there,** and changes nothing when it refuses.
- [x] **Only `service_role` can read the size function,** and no API role can run the partition function.
- [x] **Inserts for today and the next 60 days are stored.** Day 61 is still refused.
- [x] The code is the independently reviewed combined patch, plus one reviewed fix to 1536's rollback.
- [ ] **Not proven here:** anything on hosted staging or production. Neither has these migrations yet.

## This PR has no live-DB test

"Require live-DB proof for runtime changes" is red and stays red. It passes only if the PR also changes a live-DB test file, or carries a label that skips the check. This PR changes migrations, rollbacks and generated types, and no such test. The PM decided to leave it red, without the label. It isn't one of the four checks main requires.

**What proves the migrations instead:**
- the real-Postgres drills in this PR;
- AC6 and AC7 on a throwaway Postgres 16;
- the author's and the independent reviewer's runs on Supabase's own Postgres.

**Still to come:** catalog checks on staging, after the migrations are applied there by hand. Then a live test that calls the size function. It doesn't exist yet. It is being added in WORK-2026121518.

## EVIDENCE:

### Drills on real Postgres, in this PR

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49796717535 on f82c64daec92574bdc5c63e9916064d87cb8f469. Both drill jobs passed.

Round-trip drill, job 153417991751:

```text
=== Drilling: 20261021090000_work_2026121533_ingest_database_bytes ===
  pre-up hash: 1f5dd57add8cb9758b8aa13d13ce408a0ceacd87b70d5c01fb449c2a10067b44
  post-up hash: c2c8de198dcb34f94c1dbccad56306b7ca28048a8d95c1469c54fcd4f2e323cc
  post-down hash: 1f5dd57add8cb9758b8aa13d13ce408a0ceacd87b70d5c01fb449c2a10067b44
  post-reup hash: c2c8de198dcb34f94c1dbccad56306b7ca28048a8d95c1469c54fcd4f2e323cc
=== Drilling: 20261021100000_work_2026121536_offer_history_forward_provisioner ===
  pre-up hash: c2c8de198dcb34f94c1dbccad56306b7ca28048a8d95c1469c54fcd4f2e323cc
  post-up hash: bce86e6f119dfbf4fa1a4c15c67f13315c86c79fa4231d312a6ff7e9db7f3a6b
  post-down hash: c2c8de198dcb34f94c1dbccad56306b7ca28048a8d95c1469c54fcd4f2e323cc
  post-reup hash: bce86e6f119dfbf4fa1a4c15c67f13315c86c79fa4231d312a6ff7e9db7f3a6b
PASS: All new migrations passed the schema round-trip drill.
```

Refusal drill, job 153417991757:

```text
  [PASS] refuses when public.ingest_database_bytes() pre-exists — raised SQLSTATE 42723
  [PASS] no DDL ran when public.ingest_database_bytes() pre-exists — schema fingerprint identical before and after the attempt
  [PASS] applies on an empty scratch schema — created all declared targets: public.ingest_database_bytes()
  [PASS] refuses when public.provision_provider_offer_history_forward(date, integer) pre-exists — raised SQLSTATE 42723
  [PASS] no DDL ran when public.provision_provider_offer_history_forward(date, integer) pre-exists — schema fingerprint identical before and after the attempt
  [PASS] applies on an empty scratch schema — created all declared targets: public.provision_provider_offer_history_forward(date, integer)
drilled 2 migration(s)
```

The same run's "Down-script presence check" job failed on that commit, only because the evidence file still named the commit before the rollback fix. Its down-script check and its own tests passed:

```text
npx tsx --test scripts/ci/migration-reversibility-gate.test.ts
# tests 10
# pass 10
# fail 0
# skipped 0
```

### AC6 and AC7, on a throwaway Postgres 16

Run by the lane on a local container with no network, on the files of f82c64daec92574bdc5c63e9916064d87cb8f469. The other 139 migrations ran first, the way the CI drill does it: errors from missing Supabase extensions are ignored.

```text
server: 16.16 (Debian 16.16-1.pgdg13+1)  files: 51378668c73f 6d30656991c5 cb17679adfdf 4ec55dfebdad 
baseline migrations: 139
start 21b7c85d53de28bb size_fn=false provisioner=false partitions=0
== AC6: both, in version order, back in reverse order, and again
PASS  apply 1533
PASS  apply 1536
size_fn=true provisioner=true partitions=61
PASS  roll back 1536
PASS  schema is back to 1533 only (69f21097f6da1abf)
PASS  roll back 1533
PASS  schema is back to the start (21b7c85d53de28bb)
size_fn=false provisioner=false partitions=0
PASS  apply 1533 again
PASS  apply 1536 again
PASS  same result both times (6ef166fa989f4050)
size_fn=true provisioner=true partitions=61
== AC7: roll back 1533 alone, 1536 stays
PASS  roll back 1533
size_fn=false provisioner=true partitions=61
PASS  apply 1533 again
PASS  both in place again (6ef166fa989f4050)
== AC7: roll back 1536 alone, 1533 stays
PASS  roll back 1536
size_fn=true provisioner=false partitions=0
PASS  schema is 1533 only (69f21097f6da1abf)
PASS  apply 1536 again
PASS  both in place again (6ef166fa989f4050)
PASS  the schema hash changes when either one is missing
result: PASS
```

### A production-like test, on a throwaway Supabase Postgres 17.11

Run by the lane on the same files. Production has a trigger, `ensure_rls`, that turns row security on for every new table. Hosted staging isn't set up the same way, and its partitions already run to 30 June 2027, so it can't test this. So this ran on Supabase's own Postgres image, set up like production: `ensure_rls` on, the 60 existing partitions with row security, `pg_cron` installed, and the files applied as `postgres`, which is not a superuser:

```text
server 17.11 image public.ecr.aws/supabase/postgres:17.11.0.018, files 51378668c73f cb17679adfdf 
baseline migrations: 139
== SETUP: trigger, then the 60 existing partitions
PASS  ensure_rls is active: O
PASS  existing partitions: 60
PASS  check B before: 0
PASS  postgres is not a superuser: f
== APPLY as postgres
PASS  1533 applies: 0
PASS  check A: t|f|f|t
PASS  1536 applies: 0
 count 
-------
    61
PASS  partitions after: 121
PASS  check B after: 0
PASS  new partitions with row security: 61
PASS  policies on the table and partitions: 0
info  table rights on new partitions, anon SELECT: 61 of 61, signed-in SELECT: 61 of 61
PASS  daily job: 17 0 * * * true postgres
== DIRECT ACCESS to every new partition, one real row in each
info  anon insert refused on 61
info  anon rows=0 on 61
info  authenticated insert refused on 61
info  authenticated rows=0 on 61
info  service_role insert ok on 61
info  service_role rows=1 on 61
PASS  anon reads nothing from all 61: 1
PASS  signed-in reads nothing from all 61: 1
PASS  control: the rows are there for service_role: 1
PASS  anon insert refused on all 61: 1
PASS  signed-in insert refused on all 61: 1
== CONTROL: same check with row security switched off on one new partition
PASS  check B notices: 1
info  anon reads on that partition: rows=2
== FUNCTIONS
PASS  anon cannot run the new function
PASS  authenticated cannot run the new function
PASS  service_role cannot run the new function
PASS  refuses: select public.drop_old_provider_offer_history_partitions(7)
PASS  refuses: select public.drop_provider_offer_history_partitions_before(date '2026-06-01')
PASS  partitions still: 121
result: PASS
```

`anon` and `authenticated` hold table rights on the new partitions, so row security is what keeps them out. The control shows this: with it switched off on one partition, `anon` reads that partition's rows. The trigger was recreated from its function in the baseline migration, so this is not a reading of production.

### The rollback while odds are being written

The first version of 1536's rollback counted a partition's rows before it locked the table. If an insert was committed in between, the rollback dropped the partition with that row in it. The automated review on this PR found it, and the independent reviewer confirmed it. f82c64daec92574bdc5c63e9916064d87cb8f469 locks the table first.

This two-session test ran the old script, then the fixed one, on a throwaway Supabase Postgres 17.11 with no network. `/old.sql` is the earlier rollback and `/new.sql` is the one at f82c64daec92574bdc5c63e9916064d87cb8f469:

```text
server 17.11
cb17679adfdf0c25068accae836ef905576b86e7b0f133f8586c9d0e5ccbfd60  /m/20261021100000_work_2026121536_offer_history_forward_provisioner.sql
b637d0c2920f61e434a2a41f437bfefa7cadd3754ad2a453ecbde2f40471679b  /old.sql
4ec55dfebdad4e0edc43adc79723cfdc89d10258fb4e29684ac0e4d2870a1227  /new.sql
== CURRENT SCRIPT, insert commits during the rollback
PASS  migration applies: 0
PASS  partitions: 121
info  rollback exit 0 after 4504 ms, insert exit 0; rollback: dropped=61 refused=0
PASS  insert was committed: 0
info  row afterwards: partition gone
PASS  the fault is reproduced: a committed row was dropped
== FIXED SCRIPT, the insert outlasts the 5-second limit
PASS  migration applies: 0
PASS  partitions: 121
info  rollback exit 3 after 5880 ms, insert exit 0; ERROR:  canceling statement due to lock timeout
PASS  it gives up on the lock
PASS  nothing changed: partitions: 121
PASS  nothing changed: new function still there: t
PASS  row kept: 1
== FIXED SCRIPT, insert commits during the rollback
info  rollback exit 0 after 4712 ms, insert exit 0; rollback: dropped=60 refused=1
PASS  rollback exit: 0
PASS  insert was committed: 0
PASS  row kept: 1
PASS  still attached, the other 60 dropped: 61
== FIXED SCRIPT, insert made straight into a partition
PASS  migration applies: 0
PASS  partitions: 121
info  rollback exit 0 after 4409 ms, insert exit 0; rollback: dropped=59 refused=2
PASS  rollback exit: 0
PASS  row kept: 1
PASS  both partitions with rows stay attached: 62
== FIXED SCRIPT, nothing else running
PASS  migration applies: 0
PASS  partitions: 121
PASS  rollback exit: 0
info  rollback: dropped=61 refused=0
PASS  back to the 60 older partitions: 60
PASS  new function gone: f
PASS  old functions restored exactly: e00b86854d4bae774fb9aecb9808f9ad,13d2def07e97b9239c7bc0b3b4d76905
PASS  daily job gone: 0
result: PASS
```

The first case shows the fault: the old script dropped a committed row. The fixed script kept the row every time. When it couldn't get the lock within 5 seconds, it gave up and changed nothing.

### On Supabase's own Postgres, before this lane opened

These ran on the same two migrations and the same 1533 rollback, with the same file hashes, on local throwaway Supabase databases. For 1536's rollback they used the version before the lock was added.

| Check | Result |
|---|---|
| Size function, called through the API as `service_role` | 17077939 bytes, a whole JSON number |
| Size function, called as `anon` and `authenticated` | refused, 42501 |
| Inserts for today, +1, +30 and +60 days | stored |
| Insert for +61 days | refused, 23514 |
| The daily job, run by `pg_cron` itself, with one day removed | the day came back |
| Both old partition-dropping functions, as owner and as `service_role` | refuse; no partition goes |
| Rollback with 4 partitions holding rows | those 4 stay, with their rows; the empty ones go |
| Apply while another session holds the table | gives up and changes nothing |

### Independent review

The aos-workforce session approved the combined patch, sha256 `fc2965d310a77917f87f7228405361d1e8f27d7708bd23ef090cb0e12a965d78`, with no required finding. Codex then found the rollback fault above on the PR. aos-workforce had missed it, and confirmed it by reading the script. It approved the fix, sha256 `0e4ad7471e2526d078cb4e024dba22aa92865bc09fd408f39db19ab2b5cb594f`, from the code and the raw test output above; it did not run that test itself. It also approved the two together, sha256 `9050567c2e6e92dd90e53ac8f099438eed0291233f539e594d50a4aaab4672a8`. It had earlier run each half on Supabase Postgres 17.11 and plain Postgres 16.16. Apart from that fix, the files at f82c64daec92574bdc5c63e9916064d87cb8f469 give the same git tree as the combined patch on the lane's base. It did not check staging, production or PR CI.

### Staging suites, without these migrations

Staging DB Proof, run https://github.com/griff843/Unit-Talk-v2/actions/runs/49796716904, job 153417998650, started by hand on f82c64dae because PRs don't run it: pass. The job passed on its first attempt. The database smoke test passed 9 of 9. The live suites, `pnpm test:t1-proof:live`, ran 35 test files: 247 tests, 247 passed, 0 failed, 0 skipped. The whole job, which also runs the ordinary tests, counted 9486 tests: 9468 passed, 0 failed, 17 skipped, 1 marked todo. None of the 17 skipped ones is in that live list.

It runs the existing suites against hosted staging, project `xskgrzbteyqdufktjrjx`. Staging does not have these migrations, and the run does not apply them.

### CI on f82c64dae

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49796717617, first attempt: success. `verify` passed. So did all four temporary-database jobs, with both migrations applied: fresh install (job 153418742954) and upgrade from production's schema (job 153418743000) each report:

```text
PASS: all 36 gated baseline suites pass on the disposable database.
```

Live Schema Parity passed: run https://github.com/griff843/Unit-Talk-v2/actions/runs/49796717548, job 153418047465. It compares tables and columns. It doesn't compare functions, and it leaves out the daily partitions, so it stays green whether or not a database has these migrations.

## Verification

| Check | Result |
|---|---|
| `pnpm verify` in PR CI on f82c64dae | pass, run 49796717617, job 153420522259, first attempt |
| `pnpm test:db` | pass on hosted staging without these migrations, in the Staging DB Proof job above |
| Round-trip and refusal drills, PR CI | pass |
| AC6 and AC7, local Postgres 16 | pass |

**Not run locally:** `pnpm verify`, `pnpm test`, `pnpm test:db`, type-check and ESLint. PR CI ran them.

`tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: PASS, no rules matched (run locally on the lane branch)

## Known limits

- **Each apply is a separate manual step and needs the owner's approval.** It must name its target and apply only these two files. Hosted staging's migration history lists 5 entries, so `supabase db push` can't be used there.
- **Row security on the new partitions depends on production's existing `ensure_rls` trigger.** After the production apply, the number of partitions without row security must be 0.
- **Hosted staging can't show that.** It isn't set up the same way as production, and its partitions already run to 30 June 2027. Applying 1536 there adds no partition and no daily job.
- **The apply locks the odds-history table** for a few seconds. If another session is using it, the apply gives up and can be retried. It hasn't been timed on production.
- **Once 1536's rollback has run, the old `pg_cron` job 5 must stay off,** because the old drop functions work again.

## Merge SHA Binding

Merge SHA: `e3037a00844c0859895a0e24b99826aad73452f2`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1946
