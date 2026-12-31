# PROOF: WORK-2026122802

MERGE_SHA: 453b3b67616ac4300e45048eafe6398d5966564f

Issue: WORK-2026122802
Tier: T2
Verified source commit: 4857a12beb22e5563d55d36b994da27f3d4ee8f0
result: pass
Scope: what the collector does when college football or basketball is named. This change turns no league on.

## ASSERTIONS:

- [x] The collector accepts `NCAAF` and `NCAAB` only when the league setting names them, by SGO's exact code. With no setting it runs NBA, NFL, MLB and NHL. Test: "college leagues run only when named, by SGO's exact code".
- [x] A live college request asks for and stores only the full-game moneyline, spread and total. Tests: "NCAAF asks for and stores only the three game lines" and the same for NCAAB.
- [x] A college game, its lines and its results are saved with our own teams. Tests: "a NCAAF game is saved with our teams, its three game lines and its results", the same for NCAAB, and "an upcoming college game is linked before any result exists".
- [x] A team that is not on the reviewed list is never linked by name, and one league never uses the other's ids. Tests: "a college team missing from the id list is never linked by name", "one college league never uses the other one's ids", "each college team id belongs to its own league and names one of our teams once".
- [x] Smart Form lists the three lines under their own markets and saves a pick on each. Tests in `offer-market.test.ts` and `smart-form-validation.test.ts`.
- [x] The existing NBA, NFL, MLB and NHL tests in these files pass.
- [ ] SGO's real college reply. Not seen: the first live cycle must show more than 0 games, linked teams and only these three markets.
- [ ] NCAAB teams in the production catalog. Not part of this change: until they are added, NCAAB games save without linked teams.

## EVIDENCE:

```
pnpm type-check                               exit 0
eslint on the 7 changed code and test files   exit 0
sgo-request-contract.test.ts                  20 tests, 20 pass, 0 fail
ingestor.test.ts                              137 tests, 137 pass, 0 fail
smart-form-validation.test.ts                 184 tests, 184 pass, 0 fail
offer-market.test.ts                          6 tests, 6 pass, 0 fail
```

Deliberate breaks, each made alone and undone, run on sgo-request-contract.test.ts:

```
unchanged                                     pass 20  fail 0
the three-line limit is removed for college   pass 18  fail 2
team ids are not swapped on games             pass 19  fail 1
team ids are not swapped on results           pass 18  fail 2
any league name is accepted                   pass 19  fail 1
college is refused even when named            pass 19  fail 1
```

## Verification

- `pnpm type-check`, eslint, the four test files and the deliberate breaks were run on the lane's workstation on the verified commit. The replies in the tests are made up.
- `npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` gives Verdict: PASS.
- `pnpm test` and `pnpm verify` were not run on the workstation for this commit. CI runs their steps on the pull request's head.

Not run: `pnpm test:db` against staging, any SGO request, and any deployment.

## Merge SHA Binding

Merge SHA: `453b3b67616ac4300e45048eafe6398d5966564f`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2070
