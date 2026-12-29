# PROOF: WORK-2026121563

MERGE_SHA: b8fe0918c6adf725333cc41259ac0261c9feb0c1

Issue: WORK-2026121563
Tier: T1
Verified source commit: 484ef4a577040b56c8053cbd9b5aae97e1383e08
result: pass
Scope: focused review fixes. Prior hosted results below apply to the earlier implementation only.

## ASSERTIONS:

- [x] Same-line closing implied probability minus pick implied probability, including +7.3756% for +120 closing at -112. Moved lines preserve result, profit and evidence without CLV.
- [x] Trust uses real grading. Ten usable positive or negative results shift trust in the expected direction. Nine usable plus five unavailable produce no adjustment.
- [x] Isolated mutations to rules 1, 4, 5, 8, 10 and 12 each failed a named test after its unmodified control passed. See evidence.json.
- [x] On the prior implementation, fresh and upgraded disposable database suites each passed 23/23 SGO journey checks and 8/8 live closing-price checks. Shared staging follows an approved merge.

- [x] Manual settlements and corrections keep the first closing snapshot. A correction adds the missing snapshot when the original had no close.
- [x] Both prop sides use the linked market identity or the event path, with the actual fresh price from history. The totals grid includes -105 and +105.
- [x] No eligible settlement reports an unavailable rate. Zero wins among eligible settlements remains 0%.
- [ ] Rerun the full suite and both disposable database legs on the updated PR head. Shared staging requires a separate merge.

- [x] Current source on aced115ffe313b3c556864bea8d191fabe3257fb passed the [fresh database job](https://github.com/griff843/Unit-Talk-v2/actions/runs/50969050632/job/157349661128). Its SGO journey passed 23/23 and its closing-price suite passed 8/8.

## EVIDENCE:

The SGO journey read back three latest settlements for the better, worse and moved-line fixtures. The latest delivery lookup across all statuses returned no row for any of six Track Only picks. See evidence.json for the repository calls and filters.

```
[ephemeral-proof] fresh pass        scripts/ops/track-only/sgo-journey-staging.t1-proof.test.ts (23/23, 5s)
[ephemeral-proof] fresh pass        apps/api/src/t1-proof-work-2026121518-closing-price-live.test.ts (8/8, 60s)
```


```
# tests 384
# suites 0
# pass 384
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 2171.177079
Verdict: PASS
Changed files: 31
Rules matched: settlement-grading, operator-ui

rate tests 3 passed

```

## Verification

pnpm type-check passed. Focused tests ran with pnpm exec tsx --test.
Previous source a845f541eed20d50b6bb1446603682a005365b6e only. pnpm verify was requested on the desktop. Local static phase passed with {'tests': 9945, 'pass': 9925, 'fail': 0, 'skipped': 19, 'todo': 1}. The staging identity guard then refused loopback.
pnpm test:db stopped at the local staging identity check before database access.
[Hosted source checks](https://github.com/griff843/Unit-Talk-v2/actions/runs/50965304188) at the time of capture

- [x] pr-static = success
- [x] ephemeral-db-proof / Upgrade from production schema + live suites = success
- [x] ephemeral-db-proof / Upgrade leg catches a breaking migration (mutation) = success
- [x] ephemeral-db-proof / Fresh install + live suites = success
- [x] ephemeral-db-proof / Cancellation-recovery drill = success
- [x] verify = success

The final PR head needs fresh checks. No deployment was run.

## Merge SHA Binding

Merge SHA: `b8fe0918c6adf725333cc41259ac0261c9feb0c1`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1995
