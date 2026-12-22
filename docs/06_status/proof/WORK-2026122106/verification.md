# PROOF: WORK-2026122106

MERGE_SHA: pending merge

Issue: WORK-2026122106
Tier: T1
Verified source commit: 93d0ca7a4af59aa6f37f4fe08fb5d75e040024dc
result: pending live database proof

## ASSERTIONS:

- [x] F01: `force_promote` on a Track Only pick returns 409 `TRACK_ONLY_PICK`, with no target and with each of the three targets.
- [x] F02: a refusal leaves the stored pick, history, audit and outbox rows identical, and makes no call except reading the pick.
- [x] F03: a pick with both Track Only and a delivery authorization is refused with `TRACK_ONLY_PICK`.
- [x] F04: `suppress` on a Track Only pick still returns 200 and records its audit row.
- [x] F05: ordinary picks can still be force-promoted. Human capper, finished and invalid requests keep their responses.
- [x] F06 to F08: the screen hides the button on a Track Only pick and says why, keeps earlier history visible, and shows other picks as before.
- [x] F09: removing each rule made its tests fail. The code was then restored and passed.
- [ ] F11: the refusal changes no stored row on a disposable Supabase database.

## EVIDENCE:

Negative controls, each run with one rule removed and then restored:

```
server check removed:  not ok F01, F02 (rows), F02 (calls), F02 (stored mode), F03    # pass 119  # fail 5
button rule removed:   not ok F06, F07, F07, page x3                                  # pass 11   # fail 6
note rule removed:     not ok F06, F06, page x1                                       # pass 14   # fail 3
restored:              promotion-edge-integration 124 of 124; Command Center 17 of 17
```

Live database proof:

Pending: the disposable database jobs run on the pull request.

## Verification

Run on the desktop with Node v22.24.0, the version CI uses, on commit 93d0ca7a4af59aa6f37f4fe08fb5d75e040024dc.

- `pnpm verify`: the static phase passed (lint, type-check, build, `pnpm test`, which includes `test:apps-api-core` and `test:command-center`). Totals: 9964 tests, 9944 passed, 0 failed, 19 skipped, 1 todo. The live database phase was then BLOCKED by the staging identity guard.
- `pnpm test:db`: BLOCKED locally by the same guard, before any database access.
- `tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: `Verdict: PASS`, `Rules matched: operator-ui`.

Limits:

- The R-level `qa-experience` requirement is met by an older tracked artifact unrelated to this change. That is weak evidence. The new page test renders the real pick page instead. No browser session was run.
- The first preflight failed one unrelated worker test on the desktop's system Node 22.22.1. It passes on 22.24.0, and the full preflight passed there.
- Rerun Promotion is outside this scope. `rerun-promotion-controller.ts` has no Track Only check, so a Track Only pick that passes on score could still be marked `qualified` by it. The page test shows such a pick keeps its score note and has no force promote button. No test here runs Rerun Promotion on a Track Only pick.

No Discord contact, production access, merge or deployment.

## Merge SHA Binding

Merge SHA: pending merge
PR: pending
