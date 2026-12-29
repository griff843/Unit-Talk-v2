# PROOF: WORK-2026121891

MERGE_SHA: 03be325968ccb24a25c9bd00d253e1f468843b24

Issue: WORK-2026121891
Tier: T2
Execution SHA: 250787fcf43e4240e2d5829a5db1319e4a0b7081
result: partial (CI required)

## ASSERTIONS:

- [x] Desktop and mobile Home reloads display all three panels during delayed frames. The operator record remains unique after callbacks resume. No extra Home RSC requests, page errors or horizontal overflow were observed.
- [x] With runtime health unavailable the independent fixture count of 31 picks and the empty delivery queue are still visible.
- [x] No delivery configuration, production data or Performance chart changes.

## EVIDENCE:

```text
$ pnpm ops:preflight WORK-2026121891 (scoped T2 delivery-ui)
VERDICT: PASS (38 checks including PB1 and PB2)

$ pnpm --filter @unit-talk/command-center build
Next.js production build passed.

$ pnpm exec tsx --test apps/operator-web/src/server.test.ts apps/command-center/src/lib/server-api.test.ts
20 passed, 0 failed.

$ pnpm exec playwright test e2e/recovery/cc-refresh.spec.ts e2e/recovery/overview-truth.spec.ts --workers=1 --reporter=list
3 passed with the local synthetic backend, including an unavailable health response.

$ pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Rules matched: operator-ui

$ pnpm type-check
Passed as part of static verification.

$ pnpm test
Command Center passed all 779 tests during static verification.

$ pnpm test:db
Approved staging smoke tests passed.

$ pnpm verify
Local static verification passed. Approved staging recorded 172 passes and one failure. WORK0302 requires CI for its writable artwork proof. The local run stopped there. GitHub verification is required for the remaining tests.
```

## Verification

The browser used an authenticated production build on loopback with synthetic data. The read fixture returned a count of 31 for all governed picks, no unsent outbox rows and HTTP 503 for health. The two refresh tests delayed animation frames after a successful first visit and required completed panels within four seconds of document load. These checks do not measure live production latency.

## Merge SHA Binding

Merge SHA: `03be325968ccb24a25c9bd00d253e1f468843b24`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1974
