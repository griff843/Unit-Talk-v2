# PROOF: WORK-2026120601

MERGE_SHA: pending merge

Issue: WORK-2026120601
Tier: T1
result: pass

The result above records GitHub CI on 5fbdbc9006c19319d9c1af0d918d8601169d97ba.

## ASSERTIONS:

- Focused lane-close and mutex tests cover persisted fence refusal, legitimate release, exact-token recovery, and concurrent cleanup.
- The registry configuration identifies this laptop and remains in local mode.

## EVIDENCE:

The owner-started native preflight passed 41 checks on the local work-order commit. The focused command below then ran in the admitted setup worktree with the transplant installed.

```text
pnpm exec tsx --test scripts/ops/merge-mutex.test.ts scripts/ops/lane-close.test.ts
220 passed, 0 failed
```

Before setting the registry identity, all twelve source paths matched the independently reviewed #1898 blobs and Git file modes. The setup commit binds the initial authority to the laptop registry.

## Verification

GitHub Actions run 48484630009 passed on 5fbdbc9006c19319d9c1af0d918d8601169d97ba. It ran the static and writable staging portions of the pnpm verify contract as separate jobs, passed the real T1 live suites with seeded synthetic fixtures, and verified the staging receipt. The ephemeral database workflow 48484629733 also passed on the same head.

The separate local pnpm verify invocation completed static verification but stopped in the live suite because the CI-only cross-process fixture run ID was absent. It is not the basis of the passing result above.

Independent review cleared the scope and the native PR binding delta. Native Codex model-routing evidence and post-merge smoke are pending.

## Merge SHA Binding

Merge SHA: pending merge
PR: pending
