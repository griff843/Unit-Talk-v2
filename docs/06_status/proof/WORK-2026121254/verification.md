# PROOF: WORK-2026121254

MERGE_SHA: pending merge

Issue: WORK-2026121254
Tier: T1
result: pass
production read: NOT DONE (moved to the deploy step, see below)
Verified source commit: e1fc4660440b738474053c263b6527b084536dcd

## ASSERTIONS:

- [x] The daily posts at 11:00 ET every day, the weekly on Monday at 18:00 ET and the monthly at 11:00 ET on the 1st, each as its own post. Tested in EST and EDT, on both daylight-saving change days, on a Monday and on the 1st.
- [x] The weekly window is exactly the union of its seven daily windows.
- [x] Recaps already posted under the old UTC keys are not posted again, including when only the outbox row proves it.
- [x] A recap due while a delivery switch is off is skipped for good. Starting with the switches off, turning them on and restarting posts nothing. The skip is logged and recorded in the run details.
- [x] With the channel unset, nothing is posted or recorded, and the next start retries.
- [x] A restart just before or just after 11:00 ET gives exactly one daily.
- [x] Every failed recap logs its period, window, step and cause, without the bot token.
- [ ] **Not done: the read-only production check.** See below.

## Production read: NOT DONE

The work order originally asked for production `recap.post` rows to be run through the transition plan before merge. The lane session's permission check refused that read-only query on 2026-12-12. It was not retried, worked around or handed to another session.

PM ruling, 2026-12-15: this criterion moves to the deploy step as a go/no-go check. After deploying with both delivery switches off, confirm the recorded weekly skip in production before anything is turned on. The results below come from tests, an offline run and hosted staging. None of them is production proof.

**A green proof gate does not mean the production read was done.** The gate checks only that `runtime_proof.queries` and `runtime_proof.row_counts` are filled in. Here they hold hosted staging results, labelled as such.

## EVIDENCE:

**Focused tests:** `tsx --test apps/api/src/recap-service.test.ts apps/api/src/t1-proof-utv2-1923-human-capper-delivery.test.ts`: 114 tests, 114 pass, 0 fail.

**Time of day:** CI first failed after 11:00 ET on two `POST /api/recap/post` tests in `server.test.ts`, whose fixture settled a pick at 12:00Z yesterday. Reproduced with a controlled clock: 3 of 3 pass at 10:55 ET, 2 of 3 fail at 11:05 ET. The fixture now settles inside the window the route uses, with the clock held still, and the assertions are unchanged. All 38 test files that mention recaps then ran at 16 clock times (listed in `evidence.json`): 907 pass, 0 fail, 2 skipped each time.

**Mutation checks:** each rule was broken in turn, the focused tests run, and the file restored. 9 of 9 caught: weekly posts at 11:00, not 18:00; UTC instead of Eastern time; window closes at midnight; stop-skipped window not recorded; stop exclusions not counted; bot token not removed from the cause; HTTP status not logged; Monday daily dropped; old outbox evidence ignored.

**Hosted staging, read-only** (2026-12-15T15:48:36.237Z, target asserted as `xskgrzbteyqdufktjrjx`, no writes, no Discord call):

| Period | Window | Settled picks found |
|---|---|---|
| daily | 2026-12-13T16:00:00.000Z to 2026-12-14T16:00:00.000Z | 0 |
| weekly | 2026-12-07T16:00:00.000Z to 2026-12-14T16:00:00.000Z | 505 |
| monthly | 2026-11-01T16:00:00.000Z to 2026-12-01T16:00:00.000Z | 0 |

Staging holds no scheduled recap records, so this does not exercise the UTC-to-ET transition. The tests do.

**Offline practice run** by the ut-capper-acceptance session, 2026-12-15: 28 of 28, on this recap source, with an in-memory store and captured Discord calls.

## Verification

| Command | Result |
|---|---|
| `pnpm verify:static` on e1fc4660440b738474053c263b6527b084536dcd | exit 0; 8999 tests, 8981 pass, 0 fail, 17 skipped, 1 todo (existing test 14c in `apps/ingestor/src/odds-api-scores-resolver.test.ts`, not touched here) |
| `tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` | PASS, no R-level artifacts required |
| `pnpm verify` | Runs in PR CI. Locally only its static part was run |
| `pnpm test:db` | Runs in PR CI on hosted staging. Not run locally |

The first `verify:static` run failed because the new test file was not wired into a test command. Its tests were moved into `recap-service.test.ts`, which is.

## Known limits

- A failed recap is not retried until the next API start.
- `POST /api/recap/post` does not check the run records, so a manual call can repeat a recap or post a skipped window. This route had no such check before this change either. Do not use it by hand.
- If Discord accepts a recap but the result is not saved, the next start posts it again. This is existing behaviour, with a follow-up order drafted.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1935
