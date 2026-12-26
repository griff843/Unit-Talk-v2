# PROOF: WORK-2026122507

MERGE_SHA: pending merge
ASSERTIONS: 7
EVIDENCE: docs/06_status/proof/WORK-2026122507/verification.md, docs/06_status/proof/WORK-2026122507/diff-summary.md, docs/06_status/proof/WORK-2026122507/evidence.json

Issue: WORK-2026122507
Tier: T1
result: pass
Verified source commit: 167d843a4cc2094267c36cf6ed4b8fb46871ac3e
Hosted staging: NOT RUN by this PR. The staging proof runs on main after the merge.
Production: NOT CHANGED by this proof. It was only read, for the timings below. Nothing was deployed.

## Summary

Smart Form read one page of at most 1,000 player prices per game, so a busy game lost the rest and was labelled "Partial offers". The reader now returns every page, up to 10,000 prices of each kind.

## ASSERTIONS:

Unit tests are in `packages/db/src/provider-offer-readers.test.ts`. The live tests are in the provider-offer-reader live suite.

- [x] **AC1** A game with more than 1,000 current player prices is returned whole, without repeats. Unit test: "an event with more than one page of player prices is returned whole, newest first". Live: 1,050 stored, 1,050 returned, 1,050 distinct keys.
- [x] **AC2, real database** A price past the first page can be picked and saved Track Only. The live test stores 1,050 player prices with the same timestamp ahead of two players, checks that neither player is on the first page, and saves a pick for each. Each saved pick matches its one stored source price, and no delivery is queued.
- [x] **AC3** "Partial offers" appears only when a read reaches its ceiling of 10 pages. Unit test: "a current-offer read that passes its page ceiling is flagged truncated, not presented as complete".
- [x] **AC4** Stale, empty and failed reads behave as before. Existing unit tests, and the stale and empty cases of the live test.
- [x] **Many feed ids** An event with 1,052 distinct feed ids is read without an over-long URL. The live test found this: at 63bbd6db0 it failed with "Failed to load entity aliases: URI too long" (run 51898568474, job 160456398840). The fixture is unchanged and passes with the fix. A unit test covers the same count.
- [x] **Breaks** Each deliberate break fails a test. See the table under EVIDENCE.
- [ ] **After deploy:** a production game with more than 1,000 player prices shows all of them in Smart Form. Not shown yet, and not claimed.

## EVIDENCE:

### Unit tests (cloud container and the lane's workstation, no database)

```text
packages/db/src/provider-offer-readers.test.ts      # tests 15   # pass 15   # fail 0
npx eslint <the changed .ts files>                  rc=0
npx tsc --noEmit -p packages/db                     no errors
```

### Deliberate breaks (same 15 tests)

```text
stop after the first page                           # pass 13  # fail 2
stop at a short page                                # pass 14  # fail 1
never report the ceiling                            # pass 14  # fail 1
repeat the last row of each page                    # pass 9   # fail 6
look up every feed id in one request                # pass 14  # fail 1
look up only the first group of feed ids            # pass 14  # fail 1
```

### PR CI on 167d843a4 (run 51899321659)

```text
pr-static (job 160458984874):                                                  success
verify (job 160461606606):                                                     success
Fresh install + live suites (job 160458985208):                                success, provider-offer-reader 4/4, PASS: all 38 gated baseline suites pass on the disposable database.
Upgrade from production schema + live suites (job 160458985131):               success, provider-offer-reader 4/4, PASS: all 38 gated baseline suites pass on the disposable database.
Cancellation-recovery drill (job 160458985294):                                success
Upgrade leg catches a breaking migration (mutation) (job 160458985185):        success
```

### Cost of the extra pages (production, read-only, 2026-12-26 about 04:34Z)

`EXPLAIN ANALYZE` for the busiest game: 1,165 player prices in a table of about 506,000 rows. Database time only, one warm run each, so these are indications and not a benchmark.

```text
main's single read (newest first, limit 1000)       1,454 ms   1,000 of 1,165 rows
new first page (key order)                            186 ms   1,000 rows
new later page (after a key part-way through)          79 ms     213 rows
new last, empty page                                    8 ms       0 rows
```

The first, cold run of each was slower: 6,153 ms for main's read and 456 ms for the new first page. The table still has no index on the game id; adding one is out of scope. The five NBA games with the most prices had 14 to 19 feed ids each, so the long URL did not occur in production for them.

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on 167d843a4cc2094267c36cf6ed4b8fb46871ac3e (run 51899321659, job 160461606606), together with all four disposable-database jobs. `npx tsx scripts/ci/r-level-check.ts --base origin/main`: Verdict: PASS.

## Runtime Verification

Runtime evidence is the CI disposable-database jobs on 167d843a4cc2094267c36cf6ed4b8fb46871ac3e, which use the real repository through PostgREST. Neither staging nor production was changed, and no service was deployed or restarted.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2055
