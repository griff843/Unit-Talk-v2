# PROOF: WORK-2026121546

MERGE_SHA: 5582ecf027af0bb0cc0ba97281380a299a759387

Issue: WORK-2026121546
Tier: T1
Lane type: governance
Branch: claude/work-2026121546-close-work-migration-lanes
Verified source SHA: 7f8b54c3d2e6c9f447f5fd1026c38c0d2b8c94b2 (later commits touch only this proof directory and the lane manifest)
Hosted staging: NOT RUN (runs on `main` after the merge)

## Summary

A migration lane with a `WORK-` id could not close after its merge, because one check accepted only `UTV2-` and `UNI-` ids. This lets `WORK-` ids reach the same check. The check itself is unchanged.

## ASSERTIONS:

- [x] A `WORK-` migration lane whose later commits changed only its own proof files passes the check after the merge.
- [x] When the evidence names the merge commit as its verified source, a `WORK-` lane that changed code after its receipts is refused, and so is one that changed another lane's proof files. This does not hold for every kind of evidence; see "Known limit".
- [x] Malformed ids stay refused.
- [x] Putting the old pattern back, or loosening it, fails a named test.
- [x] With the fix, the real proof of WORK-2026121533 passes every closing check that applies to it, in a scratch copy.
- [ ] **Not proven until after the merge:** the real close of WORK-2026121533.

## EVIDENCE:

### The failure on GitHub

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/49805266850, the automatic close of WORK-2026121533 after its merge e3037a00844c0859895a0e24b99826aad73452f2:

```text
[FAIL] C6 runtime-proof closeout requires evidence valid for the manifest-declared proof profile
[FAIL] P6 shared evidence contract failed: runtime_proof.head: migration receipt ancestry could not be mechanically verified: post-merge migration receipt ancestry requires a valid issue_id
[FAIL] P9 proof does not satisfy its declared runtime/migration/static evidence profile
[FAIL] R1 declared proof profile failed: runtime_proof.head: migration receipt ancestry could not be mechanically verified: post-merge migration receipt ancestry requires a valid issue_id
[FAIL] R2 declared proof profile failed: runtime_proof.head: migration receipt ancestry could not be mechanically verified: post-merge migration receipt ancestry requires a valid issue_id
```

### The same close, replayed in a scratch copy

A clone of e3037a00844c0859895a0e24b99826aad73452f2, before this lane opened. The clone's manifest was set to the state the close job gives it (status `merged`, with the merge commit), and the proof was bound with `proof-generate.ts WORK-2026121533 --merge-sha`. Then `truth-check.ts WORK-2026121533 --json` ran twice:

```text
== as on main
rc 1
fail 45 checks, pass 29
C6, P6, P9, R1 and R2 fail, with the messages above
== with the one-word fix
rc 0
pass 45 checks, pass 34
```

The other 11 checks were skipped, because they don't apply to this lane. Nothing in the real repository was changed.

### Rules broken on purpose

Each change was made to the pattern alone, in a scratch copy of the same patch, then `proof-schema.test.ts` was run. All 4 were caught by the new test:

```text
old pattern        tests 121  pass 120  fail 1
any prefix         tests 121  pass 120  fail 1
no start anchor    tests 121  pass 120  fail 1
no end anchor      tests 121  pass 120  fail 1
```

### Known limit, not caused by this change

The check compares the receipts with the pull request's head, and with the evidence's own `verified_source_sha`. Passing either one is enough. When that field is the receipt commit itself, as in WORK-2026121533, the second comparison always passes, so code changed after the receipts is not caught. The reviewer showed this on main's code with a `UTV2-` id too, so it is older than this change.

WORK-2026121533 is not affected: the reviewer compared its receipt commit with its pull request head directly in git, and only its own three proof files differ. The gap needs its own order. Until then, that comparison is made by hand for each migration lane.

### Independent review

The aos-workforce session approved the patch, sha256 `e4a4ecd22589662f06d9c9389f654e851ad1a83cfa8af082e9e5f8e79dbf92dc`, with no changes. It ran all 121 tests, two of the four breakages, and the failed check on WORK-2026121533's real evidence. It did not run the full close command. It reported the limit above.

## Verification

Run in the lane worktree on 7f8b54c3d2e6c9f447f5fd1026c38c0d2b8c94b2.

```text
$ npx tsx --test scripts/ops/proof-schema.test.ts
# tests 121
# pass 121
# fail 0
# skipped 0
$ npx eslint scripts/ops/proof-schema.ts scripts/ops/proof-schema.test.ts
exit 0
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Rules matched: (none) — no R-level artifacts required for this diff
```

**Not run locally:** `pnpm verify`, `pnpm verify:static`, `pnpm test`, `pnpm test:db` and `pnpm type-check`. CI's `verify` job runs them in full on the pull request.

## Runtime Verification

No application, worker, database schema or delivery code changed. SHA 7f8b54c3d2e6c9f447f5fd1026c38c0d2b8c94b2. The change takes effect in the close job after a merge, so the real close of WORK-2026121533 is checked there.

## Merge SHA Binding

Merge SHA: 5582ecf027af0bb0cc0ba97281380a299a759387
PR: https://github.com/griff843/Unit-Talk-v2/pull/1947
Verified source SHA: 7f8b54c3d2e6c9f447f5fd1026c38c0d2b8c94b2
