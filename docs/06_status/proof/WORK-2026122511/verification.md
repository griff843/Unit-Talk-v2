# PROOF: WORK-2026122511

MERGE_SHA: pending merge
ASSERTIONS: 7
EVIDENCE: docs/06_status/proof/WORK-2026122511/verification.md, docs/06_status/proof/WORK-2026122511/diff-summary.md, docs/06_status/proof/WORK-2026122511/evidence.json

Issue: WORK-2026122511
Tier: T1
result: pass
Verified source commit: 7c7596394785275078619136d397e5e354fb7c3e
Hosted staging: NOT RUN by this PR. The staging proof runs on main after the merge.
Production: NOT CHANGED and not read. Nothing was deployed.

## Summary

Moneyline and spread picks settled without a closing-line value, because the closing price was looked up under the wrong name and a spread had no side. Each pick is now compared with its own team's closing price.

## ASSERTIONS:

Unit tests are in `clv-service.test.ts` and `grading-service.test.ts` under `apps/api/src`. "Live" is the closing-price live suite, test 3, on both disposable databases.

- [x] **AC1** A full-game moneyline or spread is compared with its own team's price, graded or settled by hand. Unit: "a spread or moneyline is compared with its own team's closing price and line". Live: home and away, both markets, both ways.
- [x] **AC2** A spread gets a value only at the close's own line. Unit: "a moved spread keeps both lines from the pick's side and gives no value" and "a pick'em spread matches on both sides". The journey suite's moved spread is saved as `closing_line_moved` with lines 2.5 and 1.5.
- [x] **AC3** Team and game come from grading's own rules, and a team without one home or away role gets no value. Unit: "without one certain side for the pick's team there is no value", and the existing tests for teams that meet again.
- [x] **AC4** A first-half moneyline is never compared with a full-game price. Unit: "a first-half moneyline saved as a moneyline is not compared with the full game".
- [x] **AC5** The trusted-close rules are unchanged. Unit: "a team close that cannot be trusted gives no value", and the existing closing-price tests.
- [x] **AC6, real database** The live test covers both markets and both teams, graded and looked up the way a posted pick settled by hand is. 9 of 9 live tests pass on each database.
- [x] **AC7** Results, grades, profit and loss, and delivery are unchanged. The existing grading and settlement tests pass, and the journey suite finds no delivery row.
- [ ] **After deploy:** a real settled moneyline or spread shows a closing-line value. Not shown yet, and not claimed.

## EVIDENCE:

### Unit tests (the lane's workstation, no database)

```text
clv-service, grading-service and settlement-service tests   # tests 372   # pass 372   # fail 0   # skipped 0
eslint on the changed .ts files                              rc=0
pnpm type-check                                              rc=0
```

### Deliberate breaks (clv-service and grading-service tests, 322 in all)

```text
the away team keeps the home team's line           # pass 320  # fail 2
every spread line is turned round                  # pass 319  # fail 3
a pick'em line becomes -0                          # pass 321  # fail 1
moneyline and spread names swapped                 # pass 309  # fail 13
a first-half moneyline treated as the full game    # pass 321  # fail 1
a team with two roles still gets one               # pass 321  # fail 1
a moved spread is still valued                     # pass 320  # fail 2
the value uses the stored line, not the pick's     # pass 321  # fail 1
two games that day: the start time is ignored      # pass 319  # fail 3
automatic grading passes no side                   # pass 321  # fail 1
the team price is looked up by participant         # pass 322  # fail 0
```

The last break changes nothing: both places that find a team's side already pass no participant, so that guard is a second safeguard and no test can see it.

### PR CI on 7c7596394 (run 52015930104)

```text
pr-static (job 160828857562):                                            success
verify (job 160832006281):                                               success
Fresh install + live suites (job 160828858110):                          success, closing price 9/9, journey 25/25, PASS: all 38 gated baseline suites pass on the disposable database.
Upgrade from production schema + live suites (job 160828858179):         success, closing price 9/9, journey 25/25, PASS: all 38 gated baseline suites pass on the disposable database.
Cancellation-recovery drill (job 160828858311):                          success
Upgrade leg catches a breaking migration (mutation) (job 160828857850):  success
```

### Side effect to review

More picks will get a closing-line value, and that value feeds a capper's trust score. `computeClvTrustAdjustment` in `apps/api/src/clv-feedback.ts` averages a capper's automatically graded picks from the last 30 days. With at least 10 values it adds or removes 5 or 10 points when a later pick is evaluated. Moneyline and spread picks now count towards those 10. The formula and thresholds are unchanged. This effect was read in the code, not measured.

### Known limits

- Team totals and partial-game markets still get no closing-line value. They are out of scope.
- Earlier settlements are not corrected.
- No independent review of this commit is recorded here.

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on 7c7596394785275078619136d397e5e354fb7c3e (run 52015930104, job 160832006281), together with all four disposable-database jobs.

## Runtime Verification

Runtime evidence is the CI disposable-database jobs on 7c7596394785275078619136d397e5e354fb7c3e. Neither staging nor production was changed, and no service was deployed or restarted.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2057
