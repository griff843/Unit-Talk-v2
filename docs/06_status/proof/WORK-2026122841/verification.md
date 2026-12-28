# PROOF: WORK-2026122841

MERGE_SHA: 7161791535b0c16afd5da089545b15a8832217cc

Issue: WORK-2026122841
Tier: T2
Verified source commit: ee4d5a70ab934660159c1b57105a0dd9b4be1f08
result: pass
Scope: which NHL prices a live fetch asks for and stores. This change does not turn NHL on.

## ASSERTIONS:

- [x] A live NHL request asks for both sides of the full-game moneyline, puck line and total, and nothing else. A historical request still asks for every market. Test: "a live NHL request asks for both sides of the three game lines, and a historical one for every market".
- [x] Goals and shots props, a regulation moneyline and a first-period total in the reply are not stored, and the raw reply is saved only as the summary. Test: "NHL stores only the moneyline, puck line and game total even if the reply carries more".
- [x] A Utah game links both teams by the feed's id. Test: "an NHL game links both teams by the feed id, though our catalog still says Utah Hockey Club".
- [x] A game goes from three priced markets on its Eastern date to a final that adds no price. Test: "an NHL game goes from three priced markets on its Eastern date to a final that adds no prices".
- [x] NBA, NFL and MLB do not change. Their existing tests pass, and the shared league list is the same.
- [ ] SGO's real NHL reply to this filter. Not seen: the first live cycle must show more than 0 NHL games and only these three markets.

## EVIDENCE:

```
pnpm type-check                               exit 0
pnpm lint                                     exit 0
pnpm test                                     exit 0: 9801 tests, 9781 pass, 0 fail, 19 skipped, 1 todo
sgo-request-contract, odds-history-schedule
  and ingestor test files                     182 tests, 182 pass, 0 fail
```

Deliberate breaks, each made alone and undone, run on sgo-request-contract.test.ts:

```
unchanged                              pass 11  fail 0
the NHL limit is removed               pass 8   fail 3
the request filter is removed          pass 9   fail 2
the stored-price filter is removed     pass 8   fail 3
the player check is removed            pass 8   fail 3
the raw reply is saved whole           pass 9   fail 2
```

## Verification

- `pnpm type-check`, `pnpm lint`, `pnpm test`, the three test files and the deliberate breaks were run on the lane's workstation on the verified commit. The replies in the tests are made up.
- `scripts/ci/r-level-check.ts` against main gives Verdict: PASS.
- `pnpm verify` was not run end to end on the workstation. CI runs its steps on the pull request's head.

Not run: `pnpm test:db` against staging, any SGO request, and any deployment.

## Merge SHA Binding

Merge SHA: `7161791535b0c16afd5da089545b15a8832217cc`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2069
