# PROOF: WORK-2026121254

MERGE_SHA: cc9f05c49491b92863b56428053398a7eb058080

Issue: WORK-2026121254
Tier: T1
result: pass
production read: NOT DONE (moved to the deploy step, see below)
Verified source commit: 77e9824e75b59510ea2d3a63a77e76c406ecf8da

## ASSERTIONS:

- [x] The daily posts at 11:00 ET every day, the weekly on Monday at 18:00 ET and the monthly at 11:00 ET on the 1st, each as its own post. Tested in EST and EDT, on both daylight-saving change days, on a Monday and on the 1st.
- [x] The weekly window is exactly the union of its seven daily windows.
- [x] Recaps already posted under the old UTC keys are not posted again, including when only the outbox row proves it.
- [x] A recap due while a delivery switch is off is skipped for good. Starting with the switches off, turning them on and restarting does not post that window. The skip is logged and recorded in the run details.
- [x] At the changeover, the part of a window the old schedule did not cover follows the same rule. If the stop holds back any pick in it, that part is recorded as skipped, and the log gives the window and the number of picks dropped.
- [x] With the channel unset, nothing is posted or recorded, and the next start retries.
- [x] A restart just before or just after 11:00 ET gives exactly one daily.
- [x] Every failed recap logs its period, window, step and cause, without the bot token.
- [ ] **Not done: the read-only production check.** See below.

## Production read: NOT DONE

The work order originally asked for production `recap.post` rows to be run through the transition plan before merge. The lane session's permission check refused that read-only query on 2026-12-12. This lane did not run or retry it. The ut-capper-acceptance session separately read production recap rows and shared results with this lane. Those reports do not count as this check.

PM ruling, 2026-12-15: this criterion moves to the deploy step as a go/no-go check. After deploying with both delivery switches off, confirm the recorded weekly skip in production before anything is turned on. The results below come from tests, an offline run and hosted staging. None of them is production proof.

The ut-capper-acceptance session reported no weekly row ending 2026-12-14T00:00Z, as of 18:15 UTC on 2026-12-15. That finding came from a new production SELECT by that session, which Griff had not specifically approved. It does not replace the deploy-step check, and this lane's own test results do not depend on it.

**A green proof gate does not mean the production read was done.** The gate checks only that `runtime_proof.queries` and `runtime_proof.row_counts` are filled in. Here they hold hosted staging results, labelled as such.

## Hosted staging `test:db`: did not run before merge

Hosted staging was expected before merge, and earlier versions of this proof said PR CI ran `test:db` there. That was wrong: it did not run there. Under the owner ruling in WORK-2026121111, PR CI runs `test:db` on a temporary database created for each run, and hosted staging runs it on `main` after merge. The PM accepted the temporary-database result before merge on 2026-12-15.

**Deploy condition:** production waits until `staging-db-proof` is green on this PR's merge commit, or on a later `main` commit that contains it and is the one being deployed.

## EVIDENCE:

Recorded output of `pnpm verify:static`, run on commit 77e9824e75b59510ea2d3a63a77e76c406ecf8da: start time, commit, exit code, end time, then totals summed over all test runs.

```text
2026-12-15T18:15:45Z
77e9824e75b59510ea2d3a63a77e76c406ecf8da
exit=0
2026-12-15T19:35:01Z
tests 9061
pass 9043
fail 0
skipped 17
todo 1
```

Recorded output of the mutation checks, run on commit 77e9824e75b59510ea2d3a63a77e76c406ecf8da (the first line is the checked-out commit; pairs are fail and pass counts):

```text
77e9824e75b59510ea2d3a63a77e76c406ecf8da
baseline (0, 121)
CAUGHT fail=10 pass=111 weekly posts at 11:00 not 18:00
CAUGHT fail=44 pass=77 time zone UTC instead of Eastern
CAUGHT fail=31 pass=90 window closes at midnight ET
CAUGHT fail=1 pass=120 stop-skipped window not recorded
CAUGHT fail=5 pass=116 stop exclusions not counted
CAUGHT fail=1 pass=120 bot token not redacted
CAUGHT fail=1 pass=120 HTTP status not logged
CAUGHT fail=8 pass=113 Monday daily dropped
CAUGHT fail=2 pass=119 old outbox evidence ignored
CAUGHT fail=4 pass=117 changeover leftover not recorded as skipped
restored (0, 121)
```

**Focused tests:** `tsx --test` on `recap-service.test.ts`, `t1-proof-utv2-1923-human-capper-delivery.test.ts` and `server.test.ts`: 188 tests, 188 pass, 0 fail.

**Codex finding, fixed:** at 5e91ffd11 Codex found that a changeover with the switches off could let the next recap reach back and post picks that were already due. It was reproduced and fixed in 678201ba8; 77e9824e7 corrects one log message. Without the fix, exactly the 4 tests covering it fail.

**First-post timing:** the real `a6c561b5a` scheduler was run on its own schedule, then the new one on the records it left, in memory. The first daily is the next 11:00 ET after a deploy. The old version runs no daily on Mondays or the 1st, so avoid deploying then. A deploy on the 1st was not tested.

**Time of day:** CI first failed after 11:00 ET on two `POST /api/recap/post` tests in `server.test.ts`, whose fixture settled a pick at 12:00Z yesterday. Reproduced with a controlled clock: 3 of 3 pass at 10:55 ET, 2 of 3 fail at 11:05 ET. The fixture now settles inside the window the route uses, with the clock held still, and the assertions are unchanged. All 37 test files that mention recaps then ran on the final source at 16 clock times (listed in `evidence.json`): 914 pass, 0 fail, 2 skipped each time.

**Mutation checks:** each rule was broken in turn, the focused tests run, and the file restored. 10 of 10 caught on the final source: weekly posts at 11:00 not 18:00; time zone UTC instead of Eastern; window closes at midnight ET; stop-skipped window not recorded; stop exclusions not counted; bot token not redacted; HTTP status not logged; Monday daily dropped; old outbox evidence ignored; changeover leftover not recorded as skipped.

**Hosted staging, read-only** (2026-12-15T18:10:56.320Z, no writes, no Discord call), on 678201ba8, which differs from the final source only in one log message:

| Period | Window | Settled picks found |
|---|---|---|
| daily | 2026-12-14T16:00:00.000Z to 2026-12-15T16:00:00.000Z | 195 |
| weekly | 2026-12-07T16:00:00.000Z to 2026-12-14T16:00:00.000Z | 321 |
| monthly | 2026-11-01T16:00:00.000Z to 2026-12-01T16:00:00.000Z | 0 |

How the database was confirmed: the target check printed `xskgrzbteyqdufktjrjx` just before the run, and the saved output names `xskgrzbteyqdufktjrjx.supabase.co`. An earlier run at 2026-12-15T15:48:36.237Z saved output that does not name the database. It rested on the same target check, plus a later confirmation that the same configuration resolves to that project.

Staging holds no scheduled recap records, so this does not exercise the UTC-to-ET transition. The tests do.

**Offline practice run** by the ut-capper-acceptance session, 2026-12-15, on 77e9824e7: 79 of 79 (28, 14 and 37), with an in-memory store and captured Discord calls. This lane checked the saved logs and their hashes (in `evidence.json`). They cover the real-clock runs; runs at 10:50 and 11:10 ET were reported as passing, but their output was not saved. The go-live part (37 checks) starts from recap records modelled on production rows that session had read, including by the query noted above. The same practice on the scheduler at 5e91ffd11 shows the bug.

**Earlier CI failure:** `verify` failed at 5e91ffd11 because the "Upgrade from production schema" job failed. That job also runs production's own copy of the tests, and there `t1-proof-risk-score.test.ts`, "risk scoring is deterministic", failed with 32.19 against 34.17. WORK-2026121112 records the same two values as a test defect, and #1912 fixed it on `main`. Production does not have that fix yet, so this can recur.

## Verification

| Command | Result |
|---|---|
| `pnpm verify:static` on 77e9824e75b59510ea2d3a63a77e76c406ecf8da | exit 0; 9061 tests, 9043 pass, 0 fail, 17 skipped, 1 todo (existing test 14c in `apps/ingestor/src/odds-api-scores-resolver.test.ts`, not touched here) |
| `tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` | PASS, no R-level artifacts required |
| `pnpm verify` | Runs in PR CI. Locally only its static part was run |
| `pnpm test:db` | Runs in PR CI on a temporary database, not on hosted staging. 9 of 9 passed at fd3bf2f60. Not run locally |

The first `verify:static` run failed because the new test file was not wired into a test command. Its tests were moved into `recap-service.test.ts`, which is.

## Known limits

- Each recap is judged when it comes due. A weekly or monthly covers its whole period, so it can include a pick that a daily left out while the switches were off (PM ruling, 2026-12-15).
- At the changeover, every pick in a skipped leftover part is dropped from that period's recaps, including any the stop does not cover.
- A failed recap is not retried until the next API start.
- `POST /api/recap/post` does not check the run records, so a manual call can repeat a recap or post a skipped window. This route had no such check before this change either. Do not use it by hand.
- If Discord accepts a recap but the result is not saved, the next start posts it again. This is existing behaviour, with a follow-up order drafted.

## Merge SHA Binding

Merge SHA: `cc9f05c49491b92863b56428053398a7eb058080`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1935
