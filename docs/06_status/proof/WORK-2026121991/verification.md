# PROOF: WORK-2026121991

MERGE_SHA: 041b38a91c91e1b4fe94cd57d40027e0a2026aca

Issue: WORK-2026121991
Tier: T2
Execution SHA: fb4ad63bf7c118feaa2131bef953cf6269eada01
result: settlement checks passed, local writable verification blocked and advisory dashboard QA failed

## ASSERTIONS:

These assertions use local synthetic fixtures. The fixture-dependent browser test did not run in CI. The unit test count excludes Playwright.

- [x] A posted pick with one open review offers Settle Pick on both routes. The workbench explicitly says Not settled.
- [x] A validated Track Only pick offers initial settlement before a result and correction afterwards. A review linked to a final result and a superseding correction both offer correction. Missing history on a settled pick and an orphaned correction withhold both actions.
- [x] A Wichita State -6.5 win at 78-69 can reach confirmation with synthetic evidence. Changing the score to 70-69 disables confirmation until an override reason is supplied. An unresolved team shows Score check unavailable.
- [x] Fixture logs contained only GET and HEAD requests. No operator submission, delivery activation or live pick changes.

## EVIDENCE:

```text
$ pnpm type-check
Passed in pnpm verify:static.

$ pnpm test
Passed in pnpm verify:static, including 782 Command Center unit tests with 0 failures and 0 skipped.

$ pnpm ops:preflight (existing branch, delivery-ui, T2)
PASS, 56 checks

$ cd apps/command-center
$ pnpm build
Next production build passed. Restored Next's generated next-env.d.ts before final lint.

$ pnpm exec tsx --test src/lib/{settlement-state,settlement-score-check,operator-grading-context,server-api,server-action-guard}.test.ts
105 passed, 0 failed

$ pnpm exec playwright test --config playwright.recovery.config.ts settlement-truth.spec.ts -g review-only
1 passed (5.3s), 2 routes x 2 viewports. Both forms canceled without submission.

$ pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Rules matched: operator-ui
```

## Verification

An authenticated local Chromium session used the built app with read-only synthetic API and database responses. Set CC_REVIEW_ONLY_SPREAD_FIXTURE_ID to a posted pick with one manual_review row, Wichita State at Kansas State, Wichita State -6.5, odds -115. The isolated browser test requires that fixture and skips without it. The test exercised /settlement?pickId=... and /picks/[id]. Before the refresh, same-tab reload to visible Settle Pick on the workbench measured 413, 380, 361 ms at 390x844 and 389, 357, 358 ms at 1440x900. No horizontal overflow. These are local timings.

An additional local browser probe checked seven fixture variants on each route at phone width. All 14 checks passed. The orphaned row triggered a load error on the workbench and an unverified-history warning on pick detail. Neither exposed a settlement or correction action.

Before the refresh, the local daily_ops advisory ran on loopback with service preflight skipped because the fixture supplied only Command Center and its read dependencies. The first fixture lacked a health response. After supplying it, the 5xx check passed. The Home shell check still missed lifecycleCard and workerStatus. The generic readiness selector also timed out on a hidden Next element. No dashboard or QA runner changes.

## Refresh and PM review

After #1983 merged at fbeedcd31, [lane closure](https://github.com/griff843/Unit-Talk-v2/actions/runs/50483977731) completed at 9d6826c8c. The merge wrapper updated #1985 from 4f814eda1 to fb4ad63bf. All seven reviewed source and test hashes match. The refreshed production build and the local browser checks above ran again, with 202 GET, 36 HEAD and zero write requests.

Six additional local assertions passed against isPickAlreadySettled. Reversing the correction history still selected the effective result and rejected a stale identity. A posted pick with a final outcome, a validated pick with a manual review, multiple open reviews, and a missing identity for correction all withheld controls. These were ad hoc checks, outside the committed suite. Multiple reviews can leave an operator unable to proceed after reload. A missing identity blocks both settlement and correction. The selected form or error appears before the lookup heading, with shorter guidance.

Local pnpm verify passed verify:static on Node 22.24.0, including lint, type checking, build, unit tests and migration checks. The overall command exited 1 when ci:assert-staging refused loopback before writable tests. The guard stayed in place. No live submission was tested. Disposable database proof and local browser checks cover separate paths.

The hosted advisory tested Home and failed while reporting its result. It provides no Settle coverage. The [prior audit](https://github.com/griff843/Unit-Talk-v2/actions/runs/50457913889) reported 32 dependency findings, including 3 critical and 13 high. PM classified those as existing on main and requiring separate follow-up. This PR changes no dependency manifest or lockfile. See the current executor result on the PR for final-head CI and advisory results.

## Merge SHA Binding

Merge SHA: `041b38a91c91e1b4fe94cd57d40027e0a2026aca`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1985
