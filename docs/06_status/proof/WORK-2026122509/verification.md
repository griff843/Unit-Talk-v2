# PROOF: WORK-2026122509

MERGE_SHA: a6d4e29f82c9b1b54b13ecd28c8ea5904f541208
ASSERTIONS: 8
EVIDENCE: docs/06_status/proof/WORK-2026122509/verification.md, docs/06_status/proof/WORK-2026122509/diff-summary.md, docs/06_status/proof/WORK-2026122509/evidence.json

Issue: WORK-2026122509
Tier: T1
result: pass
Verified source commit: 33d70f49f482bbdc0e05dbd32f760a30a0c2383c
Hosted staging: NOT RUN by this PR. The staging proof runs on main after the merge.
Production: NOT CHANGED by this proof. Nothing was deployed.

## Summary

Every live player price reached Smart Form without its player, because the reader took the player only from an alias's `player_id` or `team_id`, and production aliases hold only `participant_id`. The form hides such prices once a player is selected. A price now names the event's own player with that exact feed id.

## ASSERTIONS:

Unit tests are in `packages/db/src/provider-offer-readers.test.ts`. The live test is in the provider-offer-reader live suite.

- [x] **AC1** A player price carries the id and name of the event's own player with that exact feed id, with no alias, and with an alias that points elsewhere. Test: "a player price names the event player the form selects, whatever the alias holds".
- [x] **AC2** A player alias with only `participant_id` is used when it names one of the event's players, and not when it names someone else. Same test.
- [x] **AC3** An id that also has a team or other non-player alias, and a price from another provider, resolve as before. Test: "team, other and foreign ids resolve as before, whatever player shares them". This test also passes on main's code.
- [x] **AC4** A price with no exact match keeps no player. First test, the last two cases.
- [x] **AC5** Team prices are unchanged. Second test, and the spread case in the live test.
- [x] **AC6, real database** On both disposable CI databases, a player with no alias and one whose alias has only `participant_id` each get their own price. Each saved Track Only pick matches its stored price, and nothing is queued for delivery. Live suite, 4 of 4 on each.
- [x] **Breaks** Each deliberate break fails a test. See the table under EVIDENCE.
- [ ] **After deploy:** a real player prop is saved in production and matches its stored price. Not shown yet, and not claimed.

## EVIDENCE:

### Unit tests (cloud container, no database)

Run on files identical to the verified source commit.

```text
packages/db/src/provider-offer-readers.test.ts      # tests 13   # pass 13   # fail 0
npx eslint <the changed .ts files>                  rc=0
npx tsc --noEmit -p packages/db, -p apps/api        no errors
```

### Deliberate breaks (same 13 tests)

```text
no match on the event's players                     # pass 12  # fail 1
alias participant_id ignored                        # pass 12  # fail 1
match prices from any provider                      # pass 12  # fail 1
ignore team and other aliases on the same id        # pass 12  # fail 1
accept an alias that names anyone                   # pass 11  # fail 2
main's reader with these tests                      # pass 12  # fail 1
```

### PR CI on 33d70f49f (run 51880965008)

```text
pr-static (job 160399960628):                                                  success
verify (job 160402500952):                                                     success
Fresh install + live suites (job 160399960971):                                success, provider-offer-reader 4/4, PASS: all 38 gated baseline suites pass on the disposable database.
Upgrade from production schema + live suites (job 160399960999):               success, provider-offer-reader 4/4, PASS: all 38 gated baseline suites pass on the disposable database.
Cancellation-recovery drill (job 160399961231):                                success
Upgrade leg catches a breaking migration (mutation) (job 160399961024):        success
```

### Independent replay (reported by Codex, not run by this lane)

Codex reported this at 2026-12-26 02:06Z for this commit. With archived April prices, a test login and an isolated Postgres, Smart Form in Chromium matched the player and saved a Track Only prop at the quoted line, book and odds. The result was HTTP 201, one validated pick and no outbox rows.

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on 33d70f49f482bbdc0e05dbd32f760a30a0c2383c (run 51880965008, job 160402500952), together with all four disposable-database jobs. `npx tsx scripts/ci/r-level-check.ts --base origin/main`: Verdict: PASS.

## Work order record

The acceptance lines on alias-only players were corrected after the lane started, when a review found that the first version also changed team prices. The lane's sync record still holds the earlier wording (contract hash ff56f3a1). Only the Codex executor reads that record, and this lane does not use it. The current wording is in `.ops/work/WORK-2026122509.md`, and this proof is written against it.

## Runtime Verification

Runtime evidence is the CI disposable-database jobs on 33d70f49f482bbdc0e05dbd32f760a30a0c2383c, which use the real repository through PostgREST. Neither staging nor production was changed, and no service was deployed or restarted.

## Merge SHA Binding

Merge SHA: `a6d4e29f82c9b1b54b13ecd28c8ea5904f541208`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2052
