# PROOF: WORK-2026122541

MERGE_SHA: 539379e4c0cbcaae9bf784ad9b6d882e941f302a

Issue: WORK-2026122541
Tier: T2
Verified source commit: 8c04793d371eb08f671ac6e1879b26cd5451cd2b
result: pass
Scope: Smart Form only. The API does not check or use the limit yet.

## ASSERTIONS:

- [x] A limit is saved as `metadata.goodDownTo` with the capper's worst line and odds, and shows on the receipt (good-down-to.test.ts, browser test "a limit is saved with the pick and shown on the receipt").
- [x] Left blank, nothing is saved. A half left blank is the pick's own line or odds (good-down-to.test.ts, browser test "a pick without a limit is saved without one").
- [x] A moneyline limit has only odds (good-down-to.test.ts).
- [x] A limit easier than the pick is refused with a reason, for overs, unders and spreads. Odds are compared only when the line is the same (good-down-to.test.ts, browser test "a limit better than the pick blocks the submission and says why").
- [x] Choosing the other team clears the limit (browser test). Clearing on a change of game, market, player, stat or side was checked by reading the code only.
- [x] Existing slip, live-price and offline submission flows still work (13 existing browser tests).

## EVIDENCE:

```
CI run 51820583967 on 8c04793d371eb08f671ac6e1879b26cd5451cd2b: verify, pr-static and all four disposable database jobs passed
pr-static log totals: 10763 tests, 10743 pass, 0 fail, 19 skipped, 1 todo
Smart Form unit tests on 8c04793d371eb08f671ac6e1879b26cd5451cd2b: 268 tests, 268 pass, 0 fail
Browser tests on 8c04793d371eb08f671ac6e1879b26cd5451cd2b: 17 tests, 17 pass (good-down-to 4, live-offer-recheck 5, multi-leg-slip 4, offline-offer-slip 4)
eslint on the changed Smart Form files: 0 errors
```

Deliberate breaks, each run on good-down-to, form-utils and form-schema tests (142 pass unchanged):

```
a blank limit is saved            pass 140  fail 2
over and under directions swapped pass 138  fail 4
easier odds are allowed           pass 141  fail 1
a moneyline keeps a leftover line pass 141  fail 1
moneyline null in the result      pass 142  fail 0   not covered: the line is already dropped one step earlier
```

## Verification

- pr-static in CI runs the `pnpm verify` static chain: pnpm lint, pnpm type-check, pnpm build and pnpm test. It passed on the verified commit.
- `scripts/ci/r-level-check.ts --base origin/main` gives Verdict: PASS.
- The unit tests, eslint and the browser tests were run in a cloud container on the verified commit. The browser tests used Chromium, made-up fixture data, a local in-memory API and the sign-in bypass.

Not run: the other Smart Form browser specs, `pnpm test:db` against staging, any SGO request, and any deployment.

## Merge SHA Binding

Merge SHA: `539379e4c0cbcaae9bf784ad9b6d882e941f302a`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2049
