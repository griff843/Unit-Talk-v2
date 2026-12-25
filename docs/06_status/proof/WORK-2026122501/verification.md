# PROOF: WORK-2026122501

MERGE_SHA: 85e9dc49382e76554c0be9b720f60355f2762fb5

Issue: WORK-2026122501
Tier: T2
Verified source commit: 225aaa489f004e0efe6f8ba1dda2339a61138f6f
result: pass
Scope: Smart Form only.

## ASSERTIONS:

- [x] An SGO points offer with no player is the game total and is saved as game_total_ou (offer-market.test.ts, browser test).
- [x] A market the form does not support is not listed under another market (offer-market.test.ts).
- [x] Each price shows its age, and "Stale" past 30 minutes (offer-quote.test.ts, browser test). That the age updates while the form stays open was checked by reading the code only.
- [x] After a re-check, an unchanged price stays and a moved price leaves the ticket (browser tests). A missing price is told apart in offer-quote.test.ts.
- [x] A failed re-check says so and keeps the last known prices (browser test).
- [x] A reply for a game the capper has left is ignored. Checked by reading the code only; no test covers it.
- [x] The saved offer holds the source quote, and edited fields are listed (offer-quote.test.ts, form-utils.test.ts, browser tests).
- [x] Manual entry still works (existing Smart Form unit and browser suites).

## EVIDENCE:

```
CI run 51768961102 on 225aaa489f004e0efe6f8ba1dda2339a61138f6f: verify, pr-static and all four disposable database jobs passed
pr-static log totals: 10756 tests, 10736 pass, 0 fail, 19 skipped, 1 todo
Smart Form unit tests on 225aaa489f004e0efe6f8ba1dda2339a61138f6f: 261 tests, 261 pass, 0 fail
scripts/ci/r-level-check.ts --base origin/main: Verdict PASS
Browser tests on e967c8446: 63 tests, 62 pass, 1 skipped
Live price to saved pick, disposable databases, run 51742068018 on daae2a858: 4/4 fresh, 4/4 upgraded
```

## Verification

- pr-static in CI runs the pnpm verify static chain: pnpm lint, pnpm type-check, pnpm build and pnpm test. It passed on the verified commit.
- The Smart Form unit tests and scripts/ci/r-level-check.ts were also run in a cloud container on the verified commit.
- The browser tests ran in Chromium against a local in-memory API, on e967c8446. apps/smart-form, apps/api and packages are identical there and on the verified commit. They took more than one run. The full run used the sign-in bypass and gave 58 passes, 1 skip and 4 failures. Three of those are sign-in tests that need the bypass off, and pass without it. The fourth hit the local API's request limit, and passes alone.
- The live price test ran on daae2a858, where apps/smart-form is identical. It used fixture prices, not SGO. It is not in this change, because a delivery-ui lane covers one app; it goes in its own order.

Not run: pnpm test:db against staging, any SGO request, and any deployment. Real SGO prices have not been seen in the form.

## Merge SHA Binding

Merge SHA: `85e9dc49382e76554c0be9b720f60355f2762fb5`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2032
