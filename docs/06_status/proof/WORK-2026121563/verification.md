# PROOF: WORK-2026121563

MERGE_SHA: pending merge

Issue: WORK-2026121563
Tier: T1
Verified source commit: a845f541eed20d50b6bb1446603682a005365b6e
result: pass
Scope: disposable database proof and hosted source verification only. Shared staging has not run.

## ASSERTIONS:

- Same-line closing implied probability minus pick implied probability, including +7.3756% for +120 closing at -112. Moved lines preserve result, profit and evidence without CLV.
- Trust uses real grading. Ten usable positive or negative results shift trust in the expected direction. Nine usable plus five unavailable produce no adjustment.
- Isolated mutations to rules 1, 4, 5, 8, 10 and 12 each failed a named test after its unmodified control passed. See evidence.json.
- Fresh and upgraded disposable database suites each passed 23/23 SGO journey checks and 8/8 live closing-price checks. Shared staging follows an approved merge.

## EVIDENCE:

```
# tests 382
# suites 0
# pass 382
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 4137.600443

Verdict: PASS
Changed files: 30
Rules matched: settlement-grading, operator-ui
```

## Verification

pnpm type-check passed. Focused tests ran with pnpm exec tsx --test.
pnpm verify was requested on the desktop. Local static phase passed with {'tests': 9945, 'pass': 9925, 'fail': 0, 'skipped': 19, 'todo': 1}. The staging identity guard then refused loopback.
pnpm test:db stopped at the local staging identity check before database access.
[Hosted source checks](https://github.com/griff843/Unit-Talk-v2/actions/runs/50965304188) at the time of capture

- pr-static = success
- ephemeral-db-proof / Upgrade from production schema + live suites = success
- ephemeral-db-proof / Upgrade leg catches a breaking migration (mutation) = success
- ephemeral-db-proof / Fresh install + live suites = success
- ephemeral-db-proof / Cancellation-recovery drill = success
- verify = success

The final PR head needs fresh checks. No deployment was run.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1995
