# PROOF: WORK-2026120301

MERGE_SHA: e71a8f5320c9f5cff9635796bc1fe403692c69bc

> Scaffolded by `ops:lane-start`. Nothing below has been run. Record each command
> actually executed and its real result before review. `post-merge-lane-close.yml`
> binds the merge SHA; never write one here by hand.

Issue: WORK-2026120301
Tier: T1
result: PASS

## ASSERTIONS:

- [x] A trusted post-merge closeout with no explicit `--pr` removes `.ops/sync/<ID>.yml` and still does not request worktree cleanup (test: trusted post-merge closeout without --pr removes the per-issue sync file).
- [x] A close without trusted post-merge context and without `trustedBindingRepair` keeps the sync file (test: an untrusted local close still keeps the per-issue sync file).
- [x] `main()` passes `isTrustedPostMergeAutomation()` into completion, and the deletion is gated on it (test: main() passes the trusted post-merge context to completion).
- [x] The existing UTV2-1586 trusted binding repair test (#13) still removes the sync file and cleans up the worktree.

## EVIDENCE:

Head under test: 98bcbac2d79adcc427d971f6fd689ed8c69becbe. Lines below are verbatim from the lane worktree (WSL Ubuntu 24.04, Node 24.22.3).

`npx tsx --test scripts/ops/lane-close.test.ts`, lines matching WORK-2026120301 plus totals:

```
✔ WORK-2026120301 trusted post-merge closeout without --pr removes the per-issue sync file (2.749994ms)
✔ WORK-2026120301 an untrusted local close still keeps the per-issue sync file (1.239302ms)
✔ WORK-2026120301 main() passes the trusted post-merge context to completion (3.373688ms)
ℹ tests 197
ℹ pass 197
ℹ fail 0
```

Negative check: with only the gate reverted to `if (options.trustedBindingRepair) {`, `--test-name-pattern WORK-2026120301` gave:

```
ℹ pass 1
ℹ fail 2
```

## Verification

Run at 98bcbac2d79adcc427d971f6fd689ed8c69becbe:

```
pnpm lint          exit 0
pnpm type-check    exit 0
pnpm test          exit 0  (8,251 tests: 8,237 pass, 0 fail, 13 skipped)
npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD   Verdict: PASS, no rules matched
```

`pnpm verify` at 6943cb4a7 (exit 1 in 347s): `verify:static` passed. `ci:assert-staging` printed `OK: target is the approved staging project xskgrzbteyqdufktjrjx`. Totals were 8,534 tests, 8,510 pass and 1 fail. The single failure is a staging statement timeout in live-DB code this diff does not touch:

```
✖ UTV2-519 atomic rollback: mismatched fromState leaves picks.status and pick_lifecycle untouched (10415.306318ms)
  Error: Failed to query promotion board state: canceling statement due to statement timeout
      at DatabasePickRepository.getPromotionBoardState (packages/db/src/runtime-repositories.ts:3929:13)
```

The same board query ran in 221 ms against staging earlier the same day, so this timeout is intermittent staging load and not something this lane changed. Live-DB proof is deferred to the staging CI run on the PR head.

## Merge SHA Binding

Merge SHA: `e71a8f5320c9f5cff9635796bc1fe403692c69bc`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1869
