# PROOF: WORK-2026122612

MERGE_SHA: 33fbf363726b490239bb3462050106fa5c04f5ed

Issue: WORK-2026122612
Tier: T2
Verified source commit: d23c917604fc8b63f02b0779aa4a536bea8682c2
result: pass
Scope: Smart Form only.

## ASSERTIONS:

- [x] Every NBA player market id in the order's list has its own stat name (form-utils.test.ts, "names every NBA player market SGO prices").
- [x] Threes, points + assists and blocks + steals save from a live price with the matching stat, line, odds and source price (throwaway browser test, one each).
- [x] First-half points + rebounds + assists, and rebound prices with no known market, are not listed (offer-market.test.ts and the throwaway browser test).
- [x] Team and game markets are unchanged (existing offer-market.test.ts tests and existing browser tests).
- [x] A book with prices is no longer called empty before a market is chosen, and a book with none still is (throwaway browser test only; no test in the PR covers this).

## EVIDENCE:

```
CI run 52020405294 on d23c917604fc8b63f02b0779aa4a536bea8682c2: verify, pr-static and all four disposable database jobs passed
pr-static log totals: 10790 tests, 10770 pass, 0 fail, 19 skipped, 1 todo
Smart Form unit tests: 271 tests, 271 pass, 0 fail
Existing browser tests: 17 tests, 17 pass (good-down-to 4, live-offer-recheck 5, multi-leg-slip 4, offline-offer-slip 4)
Throwaway browser tests: 6 tests, 6 pass. On the code before this change the first 4 all fail, and so does the book status test
pnpm type-check: exit 0
eslint on the changed library and test files: 0 errors. BetForm.tsx is on eslint's ignore list
```

Deliberate breaks, each run on the form-utils and offer-market tests (67 pass unchanged):

```
the exact stat table is not used             pass 65  fail 2
blocks + steals left out of the table        pass 66  fail 1
part-of-game prices listed                   pass 66  fail 1
unmapped prices listed                       pass 66  fail 1
full-game prices treated as part of the game pass 65  fail 2
```

## Verification

- pr-static in CI runs the `pnpm verify` static chain: pnpm lint, pnpm type-check, pnpm build and pnpm test. It passed on the verified commit.
- `scripts/ci/r-level-check.ts --base origin/main` gives Verdict: PASS.
- The unit and browser tests were run on the lane's workstation. The browser tests used Chromium, made-up fixture data, a local in-memory API and the sign-in bypass.
- The throwaway browser tests are not in the PR, because the order's file scope has no browser test file.

Not run: the other Smart Form browser specs, `pnpm test:db` against staging, any SGO request, and any deployment. The price counts in the order were not measured again. Real production prices were not checked in the form with this change; that needs a deploy.

## Merge SHA Binding

Merge SHA: `33fbf363726b490239bb3462050106fa5c04f5ed`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2058
