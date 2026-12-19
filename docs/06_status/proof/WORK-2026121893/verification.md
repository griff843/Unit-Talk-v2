# PROOF: WORK-2026121893

MERGE_SHA: a7f87f2ed5ae3e3b657b69b8f9c66c9df0ee50b1

Issue: WORK-2026121893
Tier: T2
Execution SHA: 3d1711b1867be0f696be0f80612c078e34e09fcd
result: application checks passed at 82450a1c5, governance pending

## ASSERTIONS:

- [x] Desktop and mobile Home reloads display all three panels during delayed frames. The operator record remains unique after callbacks resume. No extra Home RSC requests, page errors or horizontal overflow were observed.
- [x] With runtime health unavailable the independent fixture count of 31 picks and the empty delivery queue are still visible.
- [x] No delivery configuration, production data or Performance chart changes.

## EVIDENCE:

```text
$ pnpm ops:preflight WORK-2026121893 (scoped T2 delivery-ui)
VERDICT: PASS (including PB1 and PB2)

$ pnpm --filter @unit-talk/command-center build
Next.js production build passed in an isolated preview. Changed files matched the admitted source byte for byte.

$ pnpm exec tsx --test apps/operator-web/src/server.test.ts apps/command-center/src/lib/server-api.test.ts
20 passed, 0 failed.

$ pnpm exec playwright test e2e/recovery/cc-refresh.spec.ts e2e/recovery/overview-truth.spec.ts --workers=1 --reporter=list
3 passed with the local synthetic backend, including an unavailable health response.

$ pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Rules matched: operator-ui

$ pnpm type-check
Workspace type-check and Command Center type-check passed after building the dependency declarations.

$ pnpm test
781 Command Center tests passed in the lane.

$ pnpm verify:static (GitHub Actions)
Static verification, Command Center tests and ephemeral database proof passed on 82450a1c515c0bbd2490344a826790ae2ea75b82. See https://github.com/griff843/Unit-Talk-v2/actions/runs/50396230215 . Recheck CI after branch updates.
```

## Verification

An authenticated loopback production build used synthetic data. The recovery fixture supplied 31 picks, no unsent rows, a fresh heartbeat during the request and HTTP 503 for runtime health. Worker showed Current while API showed Unknown.

Production statement statistics showed heartbeat reads averaging 0.10 ms and some pick counts exceeding 1 s. Direct read-only SQL equivalents of the two new projections returned 4 picks and 3 governed outbox rows in 8.734 ms and 0.586 ms. This excludes HTTP, exact count overhead and rendering. Statistics span requests and cannot establish the sole cause of live delays.

See refresh-timings.csv. Same-tab Chromium reloads at 1440x900 and 390x844 used alternating four and five picks, 480 ms per simulated database call, 30 ms runtime and 5 trials per width per concurrency limit. Timed from reload until all three panel labels were visible. With four slots, desktop median fell from 2381 to 1352 ms and phone width from 2340 to 1327 ms. With 100 slots medians fell from 866 to 628 ms and 856 to 667 ms. Activity appeared first under contention. All 20 new samples saw Current compared with 20 Unknown before. This models contention and does not establish production concurrency or physical phone performance.

## Merge SHA Binding

Merge SHA: `a7f87f2ed5ae3e3b657b69b8f9c66c9df0ee50b1`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1982
