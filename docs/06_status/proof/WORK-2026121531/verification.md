# PROOF: WORK-2026121531

MERGE_SHA: pending merge

Issue: WORK-2026121531
Tier: T2
Lane type: verification
Branch: claude/work-2026121531-sgo-journey-proof
Verified source SHA: 7b741592f2e7164bcaf7b79a57bc8bf180b464a6 (later commits touch only this proof directory and the lane manifest)
Disposable database: first run on 945550b6fdfdb68c38594ad639b775459cb2c707, 21 of 22 passed on both legs. The failing test trusted a count that is wrong on a repeat (`validation-report.md`, finding 5). Fixed in the verified source SHA. The rerun is in this pull request's CI.
Hosted staging: NOT RUN (runs on `main` after the merge)
Status: **not complete.** Objectives 4 and 9 are on hold.

## Summary

Fixture odds now go through the real ingestion code, are read back from the database, and become CLV when a Track Only pick settles. SGO is never called.

## ASSERTIONS:

- [x] Open and close prices are stored with their own lines. A total without its historical line stores neither, and moneylines store no line.
- [x] Each market has one opener, and an identical second run adds nothing. A backfill never invents an opener.
- [x] The size of CLV matches a sum done by hand from the stored closing price. An opening price alone gives no CLV.
- [ ] **PRODUCT FAULT: the sign of CLV is reversed, and the line is ignored.** See `validation-report.md`, findings 3 and 4.
- [x] A page over our own limit is never requested, and the next cycle waits.
- [x] An abort part-way leaves no event and no price.
- [x] A pick for another date does not settle.
- [x] A database over its size limit stops ingestion before any SGO call or write.
- [x] With results off, none is requested, saved or graded.
- [x] No delivery row is written and no outside host is called.
- [ ] **ON HOLD: objective 4, closing recovery.**
- [ ] **ON HOLD: objective 9, stale close.**
- [ ] **Final run:** needs the product fix, WORK-2026121527 and WORK-2026121528 on `main`. Anything before that is a progress check.

## EVIDENCE:

### In memory

The same tests with the database replaced by the repository's in-memory one, in a folder with no settings file. This is a check of the tests, not database proof.

```text
tests 22  pass 22  fail 0
NOT RUN: a saved stop, and the real grading process that alerts on it (disposable database only)
```

### Faults added on purpose

Each was made in a scratch copy of the product code, then the in-memory run was repeated.

```text
caught   a missing total line falls back to the current line
caught   a backfill marks the first price seen as the opener
caught   the opening price counts as a close
caught   the pick date is ignored
caught   a full database does not stop ingestion
caught   results off is ignored by the grading trigger
caught   our own hourly object limit is ignored
MISSED   one abort check removed (the code has 9, and the others still stop the run)
caught   all 9 abort checks removed
```

### What stands in for the real thing

- SGO, which answers from memory.
- The list of started games. It holds only this run's games, so shared staging prices belonging to others are not marked as closing.
- The saved SGO budget, on shared staging only. It is kept in memory there, because that row belongs to everyone.
- The SGO name for `game_total_ou`, only when the database has none.

### The two staging migrations

Copied from the session notes. This records the apply. **No link to an approval was found.**

```text
1533 + 1536 applied to STAGING (project xskgrzbteyqdufktjrjx), 2026-12-16. Production was not touched.
Merge e3037a00844c0859895a0e24b99826aad73452f2. Main CI run 49805267295 (with the staging proof): success, attempt 1.
Applied with the Supabase connector's apply_migration, one file per call.

READ JUST BEFORE, 14:00:45Z
size_fn_absent=true  provisioner_absent=true
old_drop_md5=9cfd7d3da8a30da28e32aae3f0e16aa7  before_drop_md5=13d2def07e97b9239c7bc0b3b4d76905
partitions=365  partition_list_md5=835c24fdbda4e33642bb0ca368edf323  without_row_security=365  no_pg_cron=true  table_owner=postgres

1533 APPLIED, recorded as version 20261216140529
sha256 of the SQL staging stored: 51378668c73f6a1d5d29e7936406833f9fb0d08f922d6866c86c0560dc9c6b3b  (same as the merged file)
CHECK A: present=true anon_can=false signed_in_can=false server_can=true   (expected true, false, false, true)

1536 APPLIED, recorded as version 20261216140747
sha256 of the SQL staging stored: cb17679adfdf0c25068accae836ef905576b86e7b0f133f8586c9d0e5ccbfd60  (same as the merged file)
READ AFTER, 14:08:05Z
partitions=365 (none added)  partition_list_md5=835c24fdbda4e33642bb0ca368edf323 (unchanged)
CHECK B: 365, the same as before. Expected on staging, which has no ensure_rls trigger. Production must return 0.
New function: anon=false authenticated=false service_role=false  owner and grants: postgres {postgres=X/postgres}
Old delete functions, both called with harmless cutoffs in a block that undoes itself: old=55000 before=55000, so both refuse.
No pg_cron on staging, so no daily job was created there.
```

## Verification

Run on 7b741592f2e7164bcaf7b79a57bc8bf180b464a6, in a separate clone with no `local.env`.

```text
every step of pnpm verify:static except env:check   exit 0
  (this includes pnpm type-check, pnpm build and pnpm test)
npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD   PASS, rules matched: none
```

`env:check` was left out because it fails without a `local.env`, and local test runs here must not have one. A first run of the whole command stopped at that step. CI `verify` runs it.

The live suite was not run from the laptop.

## Merge SHA Binding

Merge SHA: pending merge
PR: pending
