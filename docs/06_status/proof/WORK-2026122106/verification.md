# PROOF: WORK-2026122106

MERGE_SHA: pending merge

Issue: WORK-2026122106
Tier: T1
Verified source commit: 93d0ca7a4af59aa6f37f4fe08fb5d75e040024dc
result: FAIL. F04 fails on a real database. The refusal passed there.

## ASSERTIONS:

- [x] F01: `force_promote` on a Track Only pick returns 409 `TRACK_ONLY_PICK`, with no target and with each of the three targets.
- [x] F02: a refusal leaves the stored pick, history, audit and outbox rows identical, and makes no call except reading the pick.
- [x] F03: a pick with both Track Only and a delivery authorization is refused with `TRACK_ONLY_PICK`.
- [ ] F04: `suppress` on a Track Only pick still returns 200 and records its audit row. FAILS on a real database. It passes only against the in-memory store, which does not enforce the database constraint.
- [x] F05: ordinary picks can still be force-promoted. Human capper, finished and invalid requests keep their responses.
- [x] F06 to F08: the screen hides the button on a Track Only pick and says why, keeps earlier history visible, and shows other picks as before.
- [x] F09: removing each rule made its tests fail. The code was then restored and passed.
- [ ] F11: the live file is 10 of 11 on the fresh disposable database. All four refusals returned 409 and left the full rows unchanged. The same test then failed at its suppress control, so F11 is not met.

## EVIDENCE:

Negative controls, each run with one rule removed and then restored:

```
server check removed:  not ok F01, F02 (rows), F02 (calls), F02 (stored mode), F03    # pass 119  # fail 5
button rule removed:   not ok F06, F07, F07, page x3                                  # pass 11   # fail 6
note rule removed:     not ok F06, F06, page x1                                       # pass 14   # fail 3
restored:              promotion-edge-integration 124 of 124; Command Center 17 of 17
```

Live database proof:

Fresh disposable database, head de6d521e1bc8ca19eea196d14214f7408b3153f7, [job 157639212796](https://github.com/griff843/Unit-Talk-v2/actions/runs/51055807129/job/157639212796): FAILED.

```
fresh fail  t1-proof-work-2026092802-track-only-intent-live.test.ts (10/11)
not ok 10 - WORK-2026122106 live: force promote on a Track Only pick is refused and changes no stored row
  error: 'Failed to persist promotion history: new row for relation "pick_promotion_history" violates check constraint "pick_promotion_history_override_action_check"'
```

Every other live file in that job passed. The [upgrade database](https://github.com/griff843/Unit-Talk-v2/actions/runs/51055807129/job/157639212188), built from the production schema, failed the same test with the same error, also 10 of 11. `pr-static` passed. The failing assertion is kept as written.

## Open gap: suppress fails on a real database

This defect is on `main` and predates this change. This branch does not touch the code involved.

- The controller passes `suppress` and `persistPromotionDecision` stores it unchanged in `override_action`. The baseline constraint allows only null, `force_promote`, `suppress_from_best_bets` and `suppress_from_trader_insights`. The call therefore fails for every pick, not only Track Only picks.
- It is not harmless when it fails. The code updates `picks` first and inserts history second, with no transaction. After the insert fails, it restores metadata but sets the promotion status, target, score, reason, version, decided time and decider to null instead of their earlier values. It does not check whether that second update worked.
- The error is thrown before either audit write, so no history or audit row records the attempt.
- The partial write is read from the code. No test here has read the rows back after a failed suppress.
- Not checked: the live production constraint and whether any production pick was affected. That needs separate authority.

A fix needs files outside this scope: a migration for the constraint, or the service, contract or repository code. The order says to stop in that case.

## Verification

Run on the desktop with Node v22.24.0, the version CI uses, on commit 93d0ca7a4af59aa6f37f4fe08fb5d75e040024dc.

- `pnpm verify`: the static phase passed (lint, type-check, build, `pnpm test`, which includes `test:apps-api-core` and `test:command-center`). Totals: 9964 tests, 9944 passed, 0 failed, 19 skipped, 1 todo. The live database phase was then BLOCKED by the staging identity guard.
- `pnpm test:db`: BLOCKED locally by the same guard, before any database access.
- `tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: `Verdict: PASS`, `Rules matched: operator-ui`.

Limits:

- The R-level `qa-experience` requirement is met by an older tracked artifact unrelated to this change. That is weak evidence. The new page test renders the real pick page instead. No browser session was run.
- The first preflight failed one unrelated worker test on the desktop's system Node 22.22.1. It passes on 22.24.0, and the full preflight passed there.
- Rerun Promotion is outside this scope. `rerun-promotion-controller.ts` has no Track Only check, so a Track Only pick that passes on score could still be marked `qualified` by it. The page test shows such a pick keeps its score note and has no force promote button. No test here runs Rerun Promotion on a Track Only pick.

GitHub applied `tier:T1` automatically. No Discord contact, production access, merge or deployment.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1999
