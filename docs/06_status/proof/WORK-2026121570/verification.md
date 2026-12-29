# PROOF: WORK-2026121570

MERGE_SHA: ceb5cee2ee2160d5ffee0c34d4ee69bfb39c182c

Issue: WORK-2026121570
Tier: T2
result: pass
Verified source commit: 2d129054d4e8e36622623e61edeea77681af5cad
Full test suite: NOT RUN on this commit before the PR (runs in PR CI)

## ASSERTIONS:

- [x] Test 21 passes with the same checks, and fails when the planner ignores the configured total.
- [x] Running the file doesn't change the modification time of `docs/governance/CONCURRENCY_CONFIG.json`. With the old helper it does.
- [x] The helper puts the real read back, also when the test inside it fails.
- [x] No other test under `scripts/` writes the real file.
- [x] The two clashing files run side by side repeatedly without a failure. With the old helper called in a loop, the lane-start tests do fail.

## EVIDENCE:

### The clash, shown

A loop called the helper's own code, taken from each version of the file, while the two lane-start tests that had failed ran eight times beside it: "completes an offline resume without corrupting the lane contract" and "persists one contract to both roots, merging each against its own record".

```text
old helper: 7 of 8 runs of the two lane-start tests failed; helper calls 32780
      8 CONCURRENCY_CONFIG.json: Unexpected end of JSON input
new helper: 0 of 8 runs of the two lane-start tests failed; helper calls 478440
limits file intact
```

**A weaker comparison came first and showed nothing:** ten runs of the lane-start file beside test 21 alone failed 0 of 10 times with either helper, because test 21 writes only twice per run.

### Both whole files side by side, new helper

```text
0 of 10 failed
# tests 178 # pass 178 # fail 0
```

### The test file

```text
scripts/ops/lane-maximizer.test.ts # tests 94 # pass 94 # fail 0
new test leaves the file alone
eslint ok
```

With the planner changed to ignore the configured total:

```text
not ok 57 - 21. synthesized policy clamps total to the configured total, not maxClaude + maxCodex, when config total is smaller
# fail 1
```

### No other test writes the file

Every test file that names `CONCURRENCY_CONFIG` or its path constant was read. Only `scripts/ops/lane-maximizer.test.ts` wrote the real file. `lane-start.test.ts` copies it into its own temporary folder, and the others only read it.

### Full static check

`pnpm verify:static` ran in a clean copy with this same change on top of WORK-2026121557's hook commit 4dda00deaff828c515b19979124f0a1ad525bc54, with made-up settings from the CI file.

```text
verify:static rc=0
133 test summaries with # fail 0, none with a failure
```

The two checks before it, on that hook commit without this change, each failed one lane-start test with "Unexpected end of JSON input".

### Type check and R-level check

Both ran in the lane worktree after main was merged in, on the same test file.

```text
pnpm type-check
rc=0

npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 7
Rules matched: (none) — no R-level artifacts required for this diff
```

### Independent review

The reviewer approved the order and this patch, sha256 61b17f8548811baf4e72be7b1c80b575e36d275b2d69595301f196580ae9268f, with no required changes. They ran the failure inside the helper themselves: the real read comes back.

## Verification

The commands and their output are above, for 2d129054d4e8e36622623e61edeea77681af5cad. **Not run locally:** `pnpm verify` and `pnpm test`. PR CI runs `pnpm verify` on the PR head.

## Runtime Verification

None. One test file changes. Nothing was deployed, and no database was read or changed.

## Merge SHA Binding

Merge SHA: `ceb5cee2ee2160d5ffee0c34d4ee69bfb39c182c`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1954
