# PROOF: WORK-2026121702

MERGE_SHA: 45b17c163c6a61dd550382121bf877da86320f7b

Issue: WORK-2026121702
Tier: T2
Execution SHA: 3537fba7642739b40283f0c2dc3903e500a3ba00
result: pass

## ASSERTIONS:

- [x] The authenticated Home shows scoped operator counts and remains usable when runtime API health is unavailable.
- [x] Worker heartbeat, runtime API and Discord controls are evaluated independently. The Home model tests cover current, overdue and unknown observations.
- [x] The unauthenticated routes still fail closed. The corrected commit passed the eight existing refusal and redirect tests.
- [x] The Home stays within the tested 390-pixel viewport.
- [x] The scope contains read-only operator UI and associated governance evidence. Discord delivery remains off and the Performance chart is excluded.

## EVIDENCE:

```text
$ pnpm exec tsx --test apps/operator-web/src/server.test.ts apps/command-center/src/lib/server-api.test.ts apps/command-center/src/lib/operations-home-model.test.ts
23 passed, 0 failed, 0 skipped

$ pnpm exec tsx --test src/lib/unauthenticated-route-renders.test.tsx
8 passed, 0 failed, 0 skipped (Command Center package)

$ pnpm test:e2e:recovery overview-truth.spec.ts --retries=1
1 passed (10.7s). Local loopback fixture only, desktop and 390-pixel mobile viewport.
Run on 8b0492e2b. The final application commit only restores the anonymous refusal title.

$ pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Rules matched: operator-ui

$ pnpm verify
Local static verification passed, including 779 Command Center tests.
Approved staging target confirmed. Database smoke: 9 passed, 0 failed, 0 skipped.
Local full verification stopped in the unchanged WORK-2026103007 human-capper delivery proof.
AssertionError: CI_FIXTURE_RUN_ID is required for cross-process fixture identity.
The GitHub workflow supplied a run-scoped fixture ID on its disposable databases.

$ pnpm type-check
PASS as part of local static verification on the application commit.

$ pnpm test
PASS as part of local static verification. Command Center reported 779 passed, 0 failed, 0 skipped.

$ pnpm test:db
Approved staging smoke ran as part of local verify. 9 passed, 0 failed, 0 skipped.

GitHub CI run 50146000339 on 3537fba7642739b40283f0c2dc3903e500a3ba00:
- Required verify job passed.
- Fresh install and production-schema upgrade live suites passed on disposable databases.
- Cancellation recovery and migration mutation passed.
```

## Verification

The first full attempt found a mismatch with the existing unauthenticated Home refusal text. The original copy was restored and the focused route suite passed on the corrected commit. Verification ran in the admitted WSL worktree. The browser used a synthetic backend bound to loopback. Production was untouched.

## Merge SHA Binding

Merge SHA: `45b17c163c6a61dd550382121bf877da86320f7b`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1967
