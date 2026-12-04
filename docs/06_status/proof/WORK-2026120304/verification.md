# PROOF: WORK-2026120304

MERGE_SHA: pending merge

> Scaffolded by `ops:lane-start`. Nothing below has been run. Record each command
> actually executed and its real result before review. `post-merge-lane-close.yml`
> binds the merge SHA; never write one here by hand.

Issue: WORK-2026120304
Tier: T2
result: FAIL

## ASSERTIONS:

- [x] The vendored hooks, skill and lock match Agent-OS Core 0.3.2 (`capabilities-2026.12.04`, Agent-OS `9089e62`). The changes from #1874 were brought over byte-identical and then re-pinned to 0.3.2 in `73e0e30a9`.
- [x] The vendored hooks pass their focused tests (`node --test scripts/agent-os-hooks.test.mjs`, 7/7).
- [x] `pnpm lint` passes: the 0.3.1 raw byte-order mark is now escaped.
- [ ] `pnpm verify` passes. It does not yet: `scripts/agent-os-hooks.test.mjs` is not wired into any test command (WIRING_TEST_UNWIRED_NEW).

## EVIDENCE:

Head under test: b31500b5e02b472543e3b789867718a74ebb47a9. Lines below are verbatim from the lane worktree (WSL Ubuntu 24.04, Node 24.22.3, pnpm 10.29.3).

`node --test scripts/agent-os-hooks.test.mjs`:

```
✔ git-guard blocks pushes to main, including the 0.3.1 separator bypasses (2.472684ms)
✔ git-guard allows feature-branch pushes and non-push commands (0.479793ms)
✔ git-guard block mode exits 2 and ask mode asks instead (0.357729ms)
✔ session-context reports failed probes as unknown, never clean (0.182784ms)
✔ session-context summarizes PR checks by outcome (0.629941ms)
✔ session-context collects state from a real repository and reads a BOM lock file (20.249066ms)
✔ session-context hook prints SessionStart JSON and exits 0 outside git (26.558549ms)
ℹ tests 7
ℹ pass 7
ℹ fail 0
```

## Verification

Run at b31500b5e02b472543e3b789867718a74ebb47a9:

```
pnpm verify        exit 1 (12s) in verify:static:
  [automation-coverage] verdict=FAIL fail=1
  [FAIL] WIRING_TEST_UNWIRED_NEW scripts/agent-os-hooks.test.mjs - test file is not reachable from any package script or workflow command and is not in the reviewed wiring baseline
pnpm lint          exit 0
pnpm type-check    exit 0
pnpm test          exit 0  (8,251 tests: 8,237 pass, 0 fail, 13 skipped)
```

The new test has to be wired into a test command or given a reviewed wiring-baseline entry before `pnpm verify` can pass.

## Merge SHA Binding

Merge SHA: pending merge
PR: pending
