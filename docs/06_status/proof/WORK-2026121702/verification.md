# PROOF: WORK-2026121702

MERGE_SHA: pending merge

Issue: WORK-2026121702
Tier: T2
Execution SHA: 0a1f1e4cc5bd6ca01641b882b8d037c580b529ad
result: fail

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
The GitHub workflow supplies this identifier to the shared staging fixture chain.
```

## Verification

The first full attempt found a mismatch with the existing unauthenticated Home refusal text. The original copy was restored and the focused route suite passed on the corrected commit. Verification ran in the admitted WSL worktree. The browser used a synthetic backend bound to loopback. Production was untouched.

## Merge SHA Binding

Merge SHA: pending merge
