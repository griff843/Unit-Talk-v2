# PROOF: WORK-2026113002

MERGE_SHA: 3d0055692b6d1aa093f7e46fb344f49ae4c5ca07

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

Canonical gate, run on `8c7d0cda9` (code identical to `455d064ee`) in the lane worktree, staging target asserted (`xskgrzbteyqdufktjrjx`):

```text
$ pnpm verify        # exit 1, blocked only in test:live-db by a CI-only variable
verify:static        # PASS (db-client-boundary, sync-check, system-alignment, automation-coverage, env:check, lint, type-check, build)
pnpm test            # PASS (every suite)
test:live-db
  ci:assert-staging  # OK: target is the approved staging project xskgrzbteyqdufktjrjx
  test:db            # 9 skipped: SUPABASE_ANON_KEY not configured locally
  test:t1-proof:live # 1 fail:
✖ WORK-2026103007 live staging: canonical authorization/release persists one outbox; Track Only and removed allowlist cannot enqueue
  AssertionError [ERR_ASSERTION]: CI_FIXTURE_RUN_ID is required for cross-process fixture identity
      at apps/api/src/t1-proof-work-2026103007-human-capper-delivery-live.test.ts:49:10
# totals: 8,676 tests, 8,646 pass, 1 fail, 28 skipped, 1 todo
```

The failing assertion is a CI-only fixture-identity variable, not code in this diff. The full gate is not claimed green locally. CI's `verify` job, which runs the staging live-DB stage with that identity, passed on this PR head `8c7d0cda9`, as did `Writable DB proof (staging only)`.

## Merge SHA Binding

Merge SHA: `3d0055692b6d1aa093f7e46fb344f49ae4c5ca07`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1863
