# PROOF: WORK-2026121554

MERGE_SHA: fbeedcd31037012f13841f9618ac31a5964456d3

Issue: WORK-2026121554
Tier: T1
result: pass
Verified source commit: 096b4752d0b71a3c35d4f719bf407da4b6b5493f
Full test suite: NOT RUN on the laptop (barred there); `pnpm verify` runs in PR CI and passed on the verified source commit
Hosted staging: NOT RUN (AC13's staging half runs on `main` after the merge)
Deploy: NOT RUN

## Summary

For SGO prices, closing prices are now chosen only by recovery, from saved price history, with one rule: the last price we saw ourselves, at most 30 minutes before a known start, Pinnacle first. The SGO collector no longer marks closes. A late pass rebuilds past days and records a day as finished only when every game in it has been checked. A CLV saved before trusted closes counts in no rating or average.

## ASSERTIONS:

- [x] AC1. An old price gives no CLV, and the settlement records how old it was.
- [ ] **AC2, steady line: NOT PROVEN BY A NAMED UNIT TEST.** The real-database test "the late pass gives the same closes … after a stop halfway" includes a market whose price never changes, and it passes on both legs. No mutation was run against it (the live suite is barred on the laptop), and no unit test is named for AC2. The PM has put a unit-level test on the WORK-2026121563 list.
- [x] AC3. 30 minutes passes and 31 does not, and a price after the start never counts. No test names the one-lost-poll case separately; it is covered only through the 30-minute limit.
- [x] AC4. Recovery marks real saves in history and in the current row, a second run writes no mark (it rewrites only the game's saved-starts record in `system_runs`), and today's game is found among more than 1,000 older games (real database). A newer price after the start leaves the current row unmarked.
- [x] AC5. The late pass gives the same closes, row for row, as running on time, in memory and on the real database after a stop halfway. It records a day as finished only after 3 days, and only when every game in it has had its 3 checks at its current start.
- [x] AC6. `market_universe` is set, a wrong value replaced, cleared without a trusted close, and never inserted. A pick linked to the row gets the same CLV as one that is not.
- [x] AC7. No start, or a date alone, gives no trusted close. The start on the game wins over the one saved with the pick. A start moved 45 minutes, a game postponed three weeks, and a crash after the start is saved each end with only the new close marked.
- [x] AC8. Pinnacle first. SGO's own closing price is never a price we saw and is never marked, cleared or used.
- [x] AC9. A CLV saved before trusted closes counts in no rating or average, through the real functions in `clv-feedback.ts`.
- [x] AC10. On the disposable database: one full evening (662,400 rows in one partition), one day of the late pass, and the postponed case across 45 daily partitions, each timed. The query plans are for hand-written SQL equivalent to the history read, not the request the app actually sends; in those plans each search reads at most two partitions. `ingest-league.ts` no longer calls `listStartedBySnapshot` or `markClosingLines`.
- [x] AC11. Recovery and the late pass at once, two recoveries at once, and two recoveries across a start change each leave one mark. That no day is recorded as finished too early while such runs are midway is not asserted separately. The materializer's write after recovery, and after the late pass, leaves the close in place.
- [x] AC12. 16 mutations, one rule each, and each makes a named test fail.
- [x] AC13, PR-head half. The real-database tests pass on both disposable-database legs at the verified source commit.
- [ ] **AC13, staging half: NOT RUN.** Shared staging runs on `main` after the merge.
- [ ] **AC14: later.** WORK-2026121531's objectives 4 and 9 are tested against this code after the merge, in their own check.

## EVIDENCE:

### Disposable databases on a GitHub runner

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/50445775975 (pull_request, attempt 1) on 096b4752d0b71a3c35d4f719bf407da4b6b5493f. The databases were on the runner. No staging, no production.

```text
summary-fresh.md:   Suites: 38 · pass 38 · fail 0 (pinned to staging 0) · all-skipped 0 · partly-skipped 0
                    Tests: 327 · pass 327 · fail 0 · skipped 0
summary-upgrade.md: Suites: 38 · pass 38 · fail 0 (pinned to staging 0) · all-skipped 0 · partly-skipped 0
                    Tests: 327 · pass 327 · fail 0 · skipped 0
```

The closing-price suite, `apps/api/src/t1-proof-work-2026121518-closing-price-live.test.ts`, on each leg:

```text
ok 1 - real database: the closing price follows the written rule
ok 2 - real database: grading saves one-sided and two-sided evidence, and no other label is allowed
ok 3 - real database: recovery marks the trusted close on real saves, writes nothing twice, and follows a moved start
ok 4 - real database AC4: today's game is found among more than 1,000 older games, and a newer price after the start leaves the current row unmarked
ok 5 - real database AC5: the late pass gives the same closes, row for row, as running on time, after a stop halfway
ok 6 - real database AC11: recovery and the late pass at once, two recoveries at once, and two recoveries across a start change
ok 7 - real database AC11: the materializer's write after recovery, and after the late pass, leaves the close in place
ok 8 - real database AC10: recovery, the late pass and the postponed case stay fast, and each search reads at most two partitions
fresh:   # tests 8 # pass 8 # fail 0 # skipped 0 # duration_ms 297007.677376
upgrade: # tests 8 # pass 8 # fail 0 # skipped 0 # duration_ms 303709.47217
```

### AC10: times and plans

From the AC10 report each leg prints into its log.

```text
                          fresh        upgrade
eveningRows               662400       662400
seedMs                    36349        23704
partitionBytes            172253184    180649984
latePassDayMs             12850        10738
recoveryEveningMs         7014         6264
postponedRecoveryMs       2002         2435
savedStartsCompared       2071         2071
dailyPartitionsSpanned    45           45
indexes                   idx_provider_offer_history_event_snapshot
statementLimits           anon 3s, authenticated 8s, authenticator 8s, service_role none

Execution Time, with index / without index
search          fresh                 upgrade               partitions read
eveningGame     2.964 / 60.021 ms     3.290 / 67.988 ms     p20261224
postponedOld    0.022 / 0.027 ms      0.031 / 0.030 ms      p20261220
postponedNew    0.019 / 0.025 ms      0.053 / 0.030 ms      p20270129
acrossMidnight  0.053 / 0.047 ms      0.048 / 0.056 ms      p20261224 + p20261223
```

These plans are of hand-written SQL equivalent to the repository's history read (`readHistoryWindow`), not of the request PostgREST actually sends, so the partition claim is about that SQL. Without the index, the evening search reads the whole partition's primary key (fresh: Bitmap Index Scan, rows=95590) to return 2,400 rows. The full plans are in each leg's artifact, `ephemeral-db-proof-{fresh,upgrade}-50445775975-1`, in the closing-price suite's log. These times are from CI's disposable database. On H1b (run 50434639948) the same report gave a late-pass day of 7822 / 9439 ms and an evening recovery of 4620 / 4929 ms: the times vary between runners. Nothing was timed on staging or production.

### AC12: mutations

Each mutation changes one rule in the product code of a scratch copy whose tree equals H1b, 564f7d55ea095795935b74e3c9110e8d5b6ba1c1, then runs the four focused files (`closing-line-recovery-service`, `clv-service`, `settlement-service`, `clv-feedback`), and is restored from `HEAD`. Baseline: `# tests 167 # pass 167 # fail 0`. The tree was clean after the last one.

```text
rule broken                                                     failing tests  one named failing test
AC1   no age limit on a close                                   6    WORK-2026121554 AC1: an old price gives no CLV, and says how old it was
AC3a  30 minutes no longer passes                               12   AC3: 30 minutes passes and 31 does not; a price after the start never counts
AC3b  a price after the start counts                            1    WORK-2026121554 rule 1: the shared choice refuses a price from after the start, or with no time
AC4a  recovery re-marks on every run                            5    AC4: marks the trusted close in history and in the current row; a second run writes nothing
AC4b  the current row is marked whenever its market has a close 1    AC4: a newer price after the start leaves the current row unmarked
AC5   a day is finished without every game having its checks    1    AC5: a game that fails during the late pass keeps its day unfinished until it has had its 3 checks
AC5b  a day is finished before it is 3 days old                 1    AC5: the late pass gives the same closes as running on time, and finishes a day only when it is
AC6   market_universe is not cleared without a trusted close    2    AC6: market_universe is set, a wrong value replaced, cleared without a trusted close, and never inserted
AC7a  a date alone counts as a start                            1    WORK-2026121554 AC7: without a start there is no trusted close, and a date alone is not a start
AC7b  the start saved with the pick wins over the game's        1    WORK-2026121554 AC7: the start on the game wins over the one saved with the pick
AC7c  old marks are not cleared when the start moves            4    AC7: a start that moves 45 minutes later leaves only the new close marked
AC8a  Pinnacle is not preferred                                 2    AC8: Pinnacle first; SGO's own closing row is never marked, cleared or used
AC8b  SGO's own close can be chosen                             2    WORK-2026121554 AC8: SGO's own closing price is never a price we saw
AC9   a CLV counts without closeTrusted                         2    WORK-2026121554 AC9: the shared check counts only a CLV from a trusted close
AC11  a run does not keep the start it used                     1    AC11: two recoveries during a start change still leave one mark, on the new close
```

That is 15 lines for 16 mutations: AC7b was run twice.
- **AC7b, first try.** It changed only the start used by the `market_universe` lookup in `clv-service.ts`. All tests passed, because grading reads the start through `eventStartTime` in two other places. Changing all three places where CLV reads a start makes the named AC7 test fail, as above.
- **AC5, before the new test.** On 8ee3be8bf, replacing the finish condition with `const done = true` failed no test, because no test had a game fail during a late pass. Commit 564f7d55e adds the test named in the AC5 line. It fails one game once, at the re-read of its start: after its close is marked and before its checks are recorded. Both closes are then marked, so only the finish condition can keep the day open. With the mutation, it fails on its assertion "a day with a failed game is not finished" (actual `['2026-04-10']`, expected `[]`). It passes on the real code.

AC2 has no mutation. Its only test is in the real-database suite, which is barred on the laptop.

### Which tree each local run used

The mutations, focused tests and static stages ran on the tree of 564f7d55ea095795935b74e3c9110e8d5b6ba1c1 (H1b, tree 0eb4b289cae8279e9ff61fcabf60f0ee06fdfa0a). The verified source commit 096b4752d0b71a3c35d4f719bf407da4b6b5493f is a merge-wrapper refresh of the proof commit 5b68b8a7e from `main` be3f05846. Between H1b and it, the only changes outside this proof folder are the 11 files of the merged command-center order WORK-2026121893 (its page, data module, their tests, and its order, lane and proof files). No file of this lane changed, and none of the changed files is imported by the tests above. The sha256 of every one of this lane's 33 files is the same at both commits.

### Focused tests, lint and type-check

Each file run alone with `npx tsx --test --test-reporter=tap <file>`, in a scratch copy whose tree equals H1b, 564f7d55ea095795935b74e3c9110e8d5b6ba1c1 (tree 0eb4b289cae8279e9ff61fcabf60f0ee06fdfa0a), with no `local.env`:

```text
apps/api/src/closing-line-recovery-service.test.ts   # tests 16  # pass 16  # fail 0  # skipped 0
apps/api/src/clv-service.test.ts                     # tests 86  # pass 86  # fail 0  # skipped 0
apps/api/src/settlement-service.test.ts              # tests 49  # pass 49  # fail 0  # skipped 0
apps/api/src/clv-feedback.test.ts                    # tests 16  # pass 16  # fail 0  # skipped 0
apps/ingestor/src/ingestor.test.ts                   # tests 129 # pass 129 # fail 0  # skipped 0
packages/db/src/provider-offer-repository.test.ts    # tests 24  # pass 24  # fail 0  # skipped 0
apps/api/src/market-universe-materializer.test.ts    # tests 16  # pass 16  # fail 0  # skipped 0
apps/api/src/alert-query-service.test.ts             # tests 7   # pass 7   # fail 0  # skipped 0
apps/api/src/model-performance-service.test.ts       # tests 13  # pass 13  # fail 0  # skipped 0
apps/api/src/promotion-edge-integration.test.ts      # tests 116 # pass 116 # fail 0  # skipped 0
apps/ingestor/src/odds-history-schedule.test.ts      # tests 40  # pass 40  # fail 0  # skipped 0
apps/command-center/src/lib/data/analytics.test.ts   # tests 30  # pass 30  # fail 0  # skipped 0
```

The two live-database helper tests the branch changes (`t1-proof-utv2-1137-settlement-corrections`, `t1-proof-utv2-1907-capper-attribution`) ran only in the disposable-database legs above.

### Static stages

The stages of `pnpm verify:static` before `pnpm test`, in a scratch copy whose tree equals H1b, 564f7d55ea095795935b74e3c9110e8d5b6ba1c1, with no `local.env`:

```text
STAGE ci:db-client-boundary = 0      [db-client-boundary] OK: every site is classified and none is reachable from `pnpm test`
STAGE ops:sync-check = 0
STAGE ops:system-alignment-check = 0 [system-alignment] verdict=PASS fail=0 warn=0
STAGE ops:automation-coverage-check = 0  [automation-coverage] verdict=PASS fail=0 warn=133 classified=15
STAGE env:check = 1                  Missing env file: local.env   (expected: the copy has no local.env)
STAGE lint = 0
STAGE type-check = 0
STAGE build = 0
npx eslint apps/api/src/closing-line-recovery-service.test.ts   exit 0
```

### Approved singleton and package files

Against `main` at be3f05846fca7a5130914b5bfb0e6d57ace0248b (the merge base of the verified source commit), the diffs of the three approved files hash the same as in the approved patch d2e4fcb79f45ee016d3f6453e4fd8cdfe1256707244b1d46d2f636207ee4f231:

```text
packages/db/src/repositories.ts          93a30f633dfad280   (sha256 of `git diff`, first 16 hex)
packages/db/src/runtime-repositories.ts  1fea8d83f5caf4bc
packages/db/src/closing-price.ts         6c3615706058e8d7
package.json, the whole diff against main:
+    "ops:closing-price-rebuild": "tsx scripts/ops/closing-price-rebuild.ts",
```

The `package.json` line is the one in the approved addendum f49c161ec2036112ef9ef6133bd2db904261f001bff5786be42c8d8c45d43a10.

## Verification

- `pnpm verify` (verify job 155655168161): **success** on 096b4752d0b71a3c35d4f719bf407da4b6b5493f, in PR CI run 50445775975.
- `pnpm verify`, `pnpm test` and `pnpm test:db`: **not run on the laptop.** The full suite is barred there. PR CI runs `pnpm verify` and the disposable-database suites.
- Run locally, on the H1b tree (see "Which tree each local run used"): the focused tests, ESLint, and the static stages before `pnpm test`, all above.

## Runtime Verification

On 096b4752d0b71a3c35d4f719bf407da4b6b5493f: the disposable-database run above, both legs. Nothing was deployed. No staging or production system was read or changed. No SGO call was made.

## Process breaches and disclosures

- **v2 pushed before its approval.** "Approve v2" was typed at 2026-12-19T01:25:12Z. It did not name the files or the patch sha. I took it as the approval, committed 04a8cc8a2 at 01:28:48Z and pushed it at about 01:31:03Z. The full approval, naming both singleton files and the patch sha256 d2e4fcb7…, was typed at 01:53:04Z. The pushed content is the same as the approved patch. This is recorded on the PR: https://github.com/griff843/Unit-Talk-v2/pull/1983#issuecomment-7858683818
- **"Rerun failed jobs" used once.** On 04a8cc8a2, the upgrade leg of run 50425725006 failed on runner Docker networking, and I reran only the failed jobs (attempt 2), instead of the whole run. Every later run cited here is a whole run, attempt 1.
- **`verify:static` not run before review.** v2 went to review without the full static stages. CI then failed it on `ci:db-client-boundary` (a direct client in a test). Addendum 2 (3e93f7f76) fixed it and added the `package.json` line that `ops:automation-coverage-check` requires.
- **`local.env` in the lane worktree.** `ops:lane-start` copied a `local.env` into the lane worktree. No test or static stage ran there. Every local run cited here ran in a scratch copy without one.

## Known limits

- **AC2** has no named unit test and no mutation run (see ASSERTIONS).
- **AC3's one-lost-poll case** has no test of its own.
- **A crash between marking a close and the second save of a start** is repaired only through the next run's check of saved starts. No test crashes at exactly that point.
- **Speed** was measured only on CI's disposable database, not on staging or production data.
- **AC13's staging half and AC14** run after the merge.
- **Collector calls outside this order.** The finalized-results repoll in `apps/ingestor/src/ingestor-runner.ts` (line 628) still calls `listStartedBySnapshot` every cycle, to find games for results. The Odds API path still calls `markClosingLines` (`apps/ingestor/src/ingest-odds-api.ts`, line 232), which the order leaves as it is. Only the SGO collector (`ingest-league.ts`) stopped marking closes.
- **Paging assumes PostgREST returns at least 1,000 rows a page.** The paged reads stop at the first page with fewer than 1,000 rows. If `max_rows` were set below 1,000, reads would stop early without an error. That holds on the disposable database; staging and production settings were not checked.
- **`setHistoryMarks` has no exclusion of its own for SGO's `:close` rows.** It relies on the planning functions, which never select them. `setCurrentMarks` does exclude them.
- **The AC10 helper can read `SUPABASE_DB_URL` from a `local.env`** up to two folders above the working folder. It uses it only after the loopback check, so a non-loopback URL is refused.
- **The order file on the branch is stale.** `.ops/work/WORK-2026121554.md` still says "DRAFT 6 … Not registered" and "No new test file, so `package.json` stays unchanged", and does not list `package.json` in its file scope. Griff's approvals of the singleton patch (sha256 d2e4fcb7…) and of addendum 2 (sha256 f49c161e…), and the scope override for `package.json` on the PR, supersede it.

## Merge SHA Binding

Merge SHA: `fbeedcd31037012f13841f9618ac31a5964456d3`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1983
