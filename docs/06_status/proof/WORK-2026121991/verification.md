# PROOF: WORK-2026121991

MERGE_SHA: pending merge

Issue: WORK-2026121991
Tier: T2
Execution SHA: 3ceef9bb2ca2ed590b5d899579f8e60355d8ed0d
result: settlement checks passed, local writable verification blocked and advisory dashboard QA failed

## ASSERTIONS:

- [x] A posted pick with one open review offers Settle Pick on both routes. The workbench explicitly says Not settled.
- [x] A validated Track Only pick offers initial settlement before a result and correction afterwards. A review linked to a final result and a superseding correction both offer correction. Missing history on a settled pick and an orphaned correction withhold both actions.
- [x] A Wichita State -6.5 win at 78-69 can reach confirmation with synthetic evidence. Changing the score to 70-69 disables confirmation until an override reason is supplied. An unresolved team shows Score check unavailable.
- [x] Fixture logs contained only GET and HEAD requests. No operator submission, delivery activation or live pick changes.

## EVIDENCE:

```text
$ pnpm type-check
Passed in pnpm verify:static.

$ pnpm test
Passed in pnpm verify:static, including 782 Command Center tests with 0 failures and 0 skipped.

$ pnpm ops:preflight (existing branch, delivery-ui, T2)
PASS, 56 checks

$ cd apps/command-center
$ pnpm build
Next production build passed. Restored Next's generated next-env.d.ts before final lint.

$ pnpm exec tsx --test src/lib/{settlement-state,settlement-score-check,operator-grading-context,server-api,server-action-guard}.test.ts
105 passed, 0 failed

$ pnpm exec playwright test --config playwright.recovery.config.ts settlement-truth.spec.ts -g review-only
1 passed (5.9s), 2 routes x 2 viewports. Both forms canceled without submission.

$ pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Rules matched: operator-ui
```

## Verification

An authenticated local Chromium session used the built app with read-only synthetic API and database responses. Set CC_REVIEW_ONLY_SPREAD_FIXTURE_ID to a posted pick with one manual_review row, Wichita State at Kansas State, Wichita State -6.5, odds -115. The isolated browser test requires that fixture and skips without it. The test exercised /settlement?pickId=... and /picks/[id]. Same-tab reload to visible Settle Pick on the workbench measured 413, 380, 361 ms at 390x844 and 389, 357, 358 ms at 1440x900. No horizontal overflow. These are local timings.

An additional local browser probe checked seven fixture variants on each route at phone width. All 14 checks passed. The orphaned row triggered a load error on the workbench and an unverified-history warning on pick detail. Neither exposed a settlement or correction action.

The local daily_ops advisory ran on loopback with service preflight skipped because the fixture supplied only Command Center and its read dependencies. The first fixture lacked a health response. After supplying it, the 5xx check passed. The Home shell check still missed lifecycleCard and workerStatus. The generic readiness selector also timed out on a hidden Next element. No dashboard or QA runner changes.

The final pnpm verify passed verify:static including lint, type checking, build, 782 Command Center tests and migration checks on Node 22.24.0. The writable test:live-db step exited 1 at ci:assert-staging. The loopback host is not an approved staging project. No staging credentials were changed and the guard was left in place. All four disposable database jobs passed for the execution SHA in https://github.com/griff843/Unit-Talk-v2/actions/runs/50457135944 . Those jobs do not establish a writable staging result.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1985
