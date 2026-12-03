# PROOF: WORK-2026120301

MERGE_SHA: pending merge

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

## Merge SHA Binding

Merge SHA: pending merge
PR: pending
