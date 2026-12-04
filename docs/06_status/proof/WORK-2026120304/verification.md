# PROOF: WORK-2026120304

MERGE_SHA: pending merge

> Scaffolded by `ops:lane-start`. Nothing below has been run. Record each command
> actually executed and its real result before review. `post-merge-lane-close.yml`
> binds the merge SHA; never write one here by hand.

Issue: WORK-2026120304
Tier: T2
result: PASS

## ASSERTIONS:

- [x] The vendored hooks, skill and lock match Agent-OS Core 0.3.2 (`capabilities-2026.12.04`, Agent-OS `9089e62`). The changes from #1874 were brought over byte-identical and then re-pinned to 0.3.2 in `73e0e30a9`.
- [x] The vendored hooks pass their focused tests (`node --test scripts/agent-os-hooks.test.mjs`, 7/7).
- [x] `pnpm lint` passes: the 0.3.1 raw byte-order mark is now escaped.
- [x] `scripts/agent-os-hooks.test.mjs` is wired into `test:agent-tools` (`331ac8a8d`), and the executable-wiring check passes. `verify:static` passes.

## EVIDENCE:

Head under test: 331ac8a8d933a354fa682ed93bc533bdf68a8ac6. Lines below are verbatim from the lane worktree (WSL Ubuntu 24.04, Node 24.22.3, pnpm 10.29.3).

`node --test scripts/agent-os-hooks.test.mjs`:

```
✔ git-guard blocks pushes to main, including the 0.3.1 separator bypasses (2.022897ms)
✔ git-guard allows feature-branch pushes and non-push commands (0.306053ms)
✔ git-guard block mode exits 2 and ask mode asks instead (0.294565ms)
✔ session-context reports failed probes as unknown, never clean (0.231524ms)
✔ session-context summarizes PR checks by outcome (0.556932ms)
✔ session-context collects state from a real repository and reads a BOM lock file (16.084644ms)
✔ session-context hook prints SessionStart JSON and exits 0 outside git (26.446529ms)
ℹ tests 7
ℹ pass 7
ℹ fail 0
```

## Verification

Run at 331ac8a8d933a354fa682ed93bc533bdf68a8ac6:

```
pnpm verify   exit 1 after 672s. verify:static PASS. ci:assert-staging OK (xskgrzbteyqdufktjrjx).
  totals: 8,666 tests, 8,636 pass, 1 fail, 28 skipped
  ✖ WORK-2026101401: repaired performance readers reconcile with exact live PostgREST counts (76026.180224ms)
    Error: Failed to listByLifecycleStates: population membership changed while paging
```

The one failure is a live-DB staging test that saw concurrent writes while paging. That code is outside this diff, so live-DB proof is deferred to the staging CI run on the PR head.

## Verification at f481c3a

Run at f481c3a033a7066cfb13dddbc0c19a9a1aedac7c. That commit only adds proof files, so the code is the same as at 331ac8a8d. Results:

```
pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD --pr-body-file <PR #1875 body>
  exit 0. Verdict: PASS. Changed files: 14. Rules matched: (none). No R-level artifacts required for this diff.
pnpm type-check   (pnpm exec tsc -b tsconfig.json)
  exit 0
pnpm test         exit 0 after 250s
  totals across 124 runs: 8,258 tests, 8,244 pass, 0 fail, 13 skipped, 1 todo
```

The r-level-check arguments match the R-Level Compliance Check workflow.

## Merge SHA Binding

Merge SHA: pending merge
PR: pending
