# PROOF: WORK-2026121531

MERGE_SHA: a6f850f37b3555292cb03ae5a357a415d454f766

Issue: WORK-2026121531
Tier: T2
Lane type: verification
Branch: claude/work-2026121531-sgo-journey-proof
Verified source SHA: f8639b184054bf56c612d1534134515ce90440fa. Later commits are proof corrections, the order amendment (`1e7dda6c4`, `3fd96c636`), and two merges from `main` (`2a6e6cb2f`, `82fd1e2b8`). The merges bring in 263 files under `apps/`, `packages/` and `supabase/`, WORK-2026121527 among them. This lane's own two files are unchanged by them. The run on a head that contains them is CI run 50445770239 on `82fd1e2b82bf5a881c77dc23c121b51512451602`: `sgo-journey-staging.t1-proof.test.ts` passes 22 of 22 on both legs.
Disposable database, before the price-saving changes: 22 of 22 on both legs (fresh install and upgrade) at ad16ddb922146838f8e1aa0ff60bfd5f83a68616, CI jobs 153808404177 and 153808404195. `verify` (153811278835) and the check that a breaking migration is caught (153808404305) also passed there. The first run, at 8ffa230341c308d6e4639f3e50e4f2fa5adf71d0, passed 21 of 22: one test trusted a count that is wrong on a repeat (`validation-report.md`, finding 5).
Hosted staging: NOT RUN (runs on `main` after the merge)
Status: **not complete.** Objectives 4 and 9 are on hold and untested; objective 3 moved to WORK-2026121563. It may merge by PM decision (2026-12-18), with those recorded as they are, not as passed. It is not merged yet.

## Summary

Fixture odds now go through the real ingestion code, are read back from the database, and become CLV when a Track Only pick settles. SGO is never called.

## ASSERTIONS:

- [x] Open and close prices are stored with their own lines. A total without its historical line stores neither, and moneylines store no line.
- [x] Each market has one opener, and an identical second run adds nothing. A backfill never invents an opener.
- [x] For a total only: a CLV is saved for the right pick, against the right closing price, book and time, and an opening price alone gives no CLV. Moneyline and spread picks get no CLV (`validation-report.md`, finding 1).
- [ ] **Objective 3, the value of CLV: NOT PASSED, moved to its own product order, WORK-2026121563.** The sign is reversed, the size is wrong, and the line is ignored. See `validation-report.md`, findings 3 and 4.
- [x] A page over our own limit is never requested, and the next cycle waits.
- [x] An abort part-way leaves no event and no price.
- [x] A pick for another date does not settle.
- [x] A database over its size limit stops ingestion before any SGO call or write.
- [x] With results off, none is requested, saved or graded.
- [x] No delivery row is written and no outside host is called.
- [ ] **ON HOLD, not tested: objective 4, closing recovery.** It depends on WORK-2026121554's closing-price changes, which are not on `main`. The PM decided (2026-12-18) to merge this verification with it recorded as on hold, not passed.
- [ ] **ON HOLD, not tested: objective 9, stale close.** It depends on WORK-2026121554's closing-price changes, which are not on `main`. The PM decided (2026-12-18) to merge this verification with it recorded as on hold, not passed.
- [ ] **Later check:** test objectives 4 and 9 through this same staging path right after WORK-2026121554 merges, and record the result against that merge SHA.
- [x] The evidence head contains the price-saving changes, as the order amended on 2026-12-18 requires: WORK-2026121527 (`0813a9709`), and WORK-2026121528, which has no lane of its own (its storage half was folded into WORK-2026121527, and its closing-price half into WORK-2026121518, #1948). The head `82fd1e2b8` and the earlier evidence head `3fd96c636` contain `0813a9709`. The verified source `f8639b18` and the run at `ad16ddb92` do not. The 1554 product fix is no longer required for this PR; objectives 4 and 9 wait for it, in their later check.

## EVIDENCE:

### In memory

The same tests with the database replaced by the repository's in-memory one, in a folder with no settings file. This is a check of the tests, not database proof.

```text
tests 22  pass 22  fail 0
NOT RUN: a saved stop, and the real grading process that alerts on it (disposable database only)
```

### Faults added on purpose

Each was made in a scratch copy of the product code, then the in-memory run was repeated. The scratch copy and its changes were not committed, so these results cannot be rerun from the repository. They were shown in memory, not against a database.

The two the order names, and the database read-back test each fails, as the independent review traced from the code (review of 82fd1e2b8, 2026-12-19; not rerun against a database):

- A missing total line falls back to the current line: `objective 2: a total without its historical line stores no open or close price` (`sgo-journey-staging.t1-proof.test.ts`, about line 578).
- A backfill marks the first price seen as the opener: `objective 2: a backfill stores the opener SGO sent and never invents one` (about line 599).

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

Run on 504f77492fd113be4aa7ea22ab7221412df4f0e9, in a separate clone with no `local.env`. The two commits after it, up to the verified source SHA, change only the work order's text and the lane's record of it.

```text
every step of pnpm verify:static except env:check   exit 0
  (this includes pnpm type-check, pnpm build and pnpm test)
npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD   PASS, rules matched: none
```

`env:check` was left out because it fails without a `local.env`, and local test runs here must not have one. A first run of the whole command stopped at that step. CI `verify` runs it.

The live suite was not run from the laptop.

Since that run, the branch took a merge from `main` (`2a6e6cb2f`) and the order amendment (`1e7dda6c4`, `3fd96c636`). Neither changes this lane's proof tooling. A second merge from `main` (`82fd1e2b8`) followed. CI at that head, `82fd1e2b82bf5a881c77dc23c121b51512451602`, is the run for it: run 50445770239. There, `verify`, both `ephemeral-db-proof` legs (fresh install and upgrade from the production schema, 336 of 336 tests each, this suite 22 of 22), the mutation leg and the cancellation-recovery drill all pass. An earlier run at `3fd96c636`, run 50429359799, also passed.

## Known gaps

- **"Check issue references" fails on this PR, by PM decision (2026-12-18, option b).** The message of commit `6a3a4561d4fac4884dafe32e6883e77765a4f694` (the proof correction) names two other work orders in full. `branch-discipline-guard` reads every commit message in the PR and requires one issue id, so it fails with `multiple_issue_references`. Rewriting that message would need a force push, which this lane does not use, so the commit stays as it is. The check is not one of the required checks on `main` (`verify`, Executor Result Validation, Merge Gate and P0 Protocol). The proof's content is not affected: only the commit message names the other orders.

- **Shared staging gets cycle rows for MLB.** On shared staging the run adds `system_runs` rows of type `ingestor.cycle` and `provider_cycle_status` rows for `sgo` and `MLB`. Some record success and some failure (the budget and abort cases). They are new rows, not edits, but they are keyed by league, not by this run's fixture. A freshness or monitoring reader on staging could count them as real MLB ingestion: a success could hide staleness, and a failure could raise an alert.
- **"No row outside this run's fixture is marked closing" has no read-back test.** It holds by construction: the list of started games is replaced with this run's games only. Grading is limited to this run's picks, and `attempted: 4` is asserted. Only the budget-row half of that clause is read back (`objective 13: the shared budget row is left as it was found`, about line 958), and on shared staging that test runs on `main` after the merge.
- **The test deletes a fixed file on the host.** It removes `/tmp/unit-talk-ingestion-monitor-state.json` (`INGESTION_MONITOR_STATE_PATH`, about line 891), on the disposable-database path only. On a machine that also runs the ingestion monitor, that resets the monitor's alert de-duplication.

## Merge SHA Binding

Merge SHA: `a6f850f37b3555292cb03ae5a357a415d454f766`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1951
