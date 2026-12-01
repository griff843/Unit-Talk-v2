# PROOF: WORK-2026113002

MERGE_SHA: pending merge

> Pre-merge the merge row is intentionally the placeholder; the code commit below carries
> the verified implementation identity. `post-merge-lane-close.yml` binds the merge SHA.

Issue: WORK-2026113002
Tier: T2
Lane type: governance
Branch: claude/work-2026113002-entrypoint-portability
Code commit: 455d064ee3179803001f89f7e2b9a3506a6bba6e (base `main` 9de358f6e)
result: pass — the guard test is red on `main` and green with the fix; lint, type-check and the full `pnpm test` exit 0.

## ASSERTIONS:

- [x] `scripts/ops/preflight.ts`, `scripts/ops/carry-forward-collect.ts`, `scripts/ops/ci-dispatch-watchdog.ts` and `scripts/warehouse/retention.ts` use `import.meta.url === pathToFileURL(process.argv[1]).href`, so their `main()` runs on Windows.
- [x] `scripts/ci/entrypoint-check-portability.test.ts` fails on `main`, listing the five broken sites, and passes with this change; `scripts/ci/file-scope-guard.ts` (T1 floor) is held at exactly 1 in its `KNOWN_BROKEN` ratchet.
- [x] The scanner flags both broken variants and accepts the portable form (`the scanner flags the broken entrypoint check and accepts the portable one`).
- [x] `preflight.test.ts`'s binding-order test still locates the `main()` guard.
- [x] `pnpm lint`, `pnpm type-check` and `pnpm test` exit 0; `scripts/ci/r-level-check.ts` PASS (no rules matched).

## EVIDENCE:

```text
# Guard test against main's versions of the five scripts (summarized: the failing test and the sites it listed)
not ok - no script uses an entrypoint check that never matches on Windows
  scripts/ci/file-scope-guard.ts:933
  scripts/ops/carry-forward-collect.ts:366
  scripts/ops/ci-dispatch-watchdog.ts:308
  scripts/ops/preflight.ts:521
  scripts/warehouse/retention.ts:470

# With this change
$ pnpm exec tsx --test scripts/ci/entrypoint-check-portability.test.ts scripts/ops/preflight.test.ts
# tests 61
# pass 61
# fail 0
```

Windows laptop: on `main`, `pnpm ops:preflight` exits 0 and writes no result. With this change (measured at `5e4fa6a6d`, code identical to `455d064ee`) it reaches `main()`, prints its full check list and writes its result sidecar.

## Verification

Run on code commit `455d064ee` in the lane worktree (WSL Ubuntu 24.04, node 24, pnpm 10.29.3):

```text
$ pnpm lint          # exit 0
$ pnpm type-check    # exit 0
$ pnpm test          # exit 0
# tests 8248
# pass 8234
# fail 0
```

R-level check on the PR branch:

```text
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 12
Rules matched: (none) — no R-level artifacts required for this diff
```

## Merge SHA Binding

Merge SHA: pending merge
PR: #1863
