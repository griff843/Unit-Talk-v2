# PROOF: WORK-2026121892

MERGE_SHA: 3067c967d99d5500e23a68c80b9aabae74033a55

Issue: WORK-2026121892
Tier: T2
Execution SHA: 2c2486d6e66ccb77a9116390c2c2db0b4edec4d7
result: partial (CI required)

## ASSERTIONS:

- [x] Desktop and mobile Home reloads display all three panels during delayed frames. The operator record remains unique after callbacks resume. No extra Home RSC requests, page errors or horizontal overflow were observed.
- [x] With runtime health unavailable the independent fixture count of 31 picks and the empty delivery queue are still visible.
- [x] No delivery configuration, production data or Performance chart changes.

## EVIDENCE:

```text
$ pnpm ops:preflight WORK-2026121892 (scoped T2 delivery-ui)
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
Passed as part of static verification, including 779 Command Center tests.

$ pnpm test:db
Approved staging smoke tests passed.

$ pnpm verify
Local static verification passed. Approved staging recorded 172 passes and one failure. WORK0302 requires CI for its writable artwork proof. The local run stopped there. GitHub verification is required for the remaining tests.
```

## Verification

The browser used an authenticated production build on loopback with synthetic data. The read fixture returned a count of 31 for all governed picks, no unsent outbox rows and HTTP 503 for health. The two refresh tests delayed animation frames after a successful first visit and required completed panels before releasing a delayed image, with a four-second timeout. These checks do not measure live production latency. In a separate local benchmark on the same component, 18 of 18 reloads across both widths with 400–600 ms mock responses completed in 0.69–1.832 s. With a deliberately slow 2.6 s delivery read, all six reloads showed record and activity within 700 ms, while health waited for real results.

## Merge SHA Binding

Merge SHA: `3067c967d99d5500e23a68c80b9aabae74033a55`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1979
