# PROOF: WORK-2026122709

MERGE_SHA: 90a97115898aa60cf3cf8fa3ede8cc46d7b76096

Issue: WORK-2026122709
Tier: T2
Verified source commit: 6743f3c7aff4c7cb8338ff336b0f40b5917026d5
result: pass
Scope: the ingestor's live NFL collection. NFL is not turned on by this change.

## ASSERTIONS:

- [x] A live NFL request asks only for the full-game moneyline, spread and total, both sides, with and without the Pinnacle-only option ("a live NFL request asks for both sides of the three game lines and nothing else").
- [x] A prop, a team total or a half in the NFL reply is not stored ("NFL stores only the three game lines even if the reply carries more").
- [x] Both database copies of the raw NFL reply are the summary, however small the reply is (same test).
- [x] NBA, MLB and NHL requests do not change, and historical NFL requests do not change ("historical NFL and every other league keep the full request").
- [x] NBA still stores a player prop, a half and a small reply whole ("NBA still stores the player prop, the half and a small reply whole").
- [ ] A real NFL reply from SGO gives more than 0 games and only these three markets. Not shown yet: it needs NFL turned on and a deploy.

## EVIDENCE:

```
CI run 52119140551 on 6743f3c7aff4c7cb8338ff336b0f40b5917026d5: verify, pr-static and all four disposable database jobs passed
pr-static log totals: 10856 tests, 10836 pass, 0 fail, 19 skipped, 1 todo
all apps/ingestor/src tests: 624 tests, 603 pass, 0 fail, 20 skipped, 1 todo
pnpm type-check: exit 0
eslint on the three code files: 0 errors
```

Deliberate breaks, each run on sgo-request-contract.test.ts (7 pass unchanged):

```
the request filter is removed          pass 6  fail 1
the stored-price filter is removed     pass 6  fail 1
the player check is removed            pass 6  fail 1
the raw NFL reply is saved whole       pass 6  fail 1
NBA is limited too                     pass 5  fail 2
historical NFL is limited too          pass 6  fail 1
```

## Verification

- pr-static in CI runs the `pnpm verify` static chain: pnpm lint, pnpm type-check, pnpm build and pnpm test. It passed on the verified commit.
- `scripts/ci/r-level-check.ts` against main gives Verdict: PASS. Rule matched: ingestor-provider.
- The ingestor tests, type-check, eslint and the deliberate breaks were run on the lane's workstation with the files of the verified commit. The replies in the tests are made up.

Not run: `pnpm test:db` against staging, any SGO request, and any deployment.

## Merge SHA Binding

Merge SHA: `90a97115898aa60cf3cf8fa3ede8cc46d7b76096`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2062
