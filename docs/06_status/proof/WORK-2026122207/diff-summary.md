# Diff summary: WORK-2026122207

| File | Change |
|---|---|
| scripts/ops/preflight.ts | Finds the repository from a github.com `origin` first, checks its name over REST, and keeps `gh repo view` as the fallback. |
| scripts/ops/preflight.test.ts | Three new tests for that lookup. |
| scripts/ops/lease-registry.ts | A lease reserve takes the shared registry lock and is refused while the registry is closed, its fence can't be read or the lock can't be taken. |
| scripts/ops/lease-registry.test.ts | Three new tests for that refusal, the delegation guard and the lock. |
| scripts/codex-dispatch.test.ts | The disabled-profile test uses a profile that stays disabled. |

The remaining changes are the work order, lane record, sync record and this proof. The PR checks, merge gate, tiers and existing leases are unchanged.

## SHA Binding

Merge SHA: pending merge
PR: #2008
