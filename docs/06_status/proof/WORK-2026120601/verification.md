# PROOF: WORK-2026120601

MERGE_SHA: 4808e7bd4fc856c0b5ca10ab5295213500aec306

Issue: WORK-2026120601 · Tier: T1 · Profile: static governance
Verified source: b3c1b59971889c2bcd16d821cafe266b7df83b72 (readmitted head; implementation unchanged since 4dbd2105b6239f5f4649fa83ec903c37764fec66)
PR: https://github.com/griff843/Unit-Talk-v2/pull/1899 (draft)
Rework baseline: e9d4cdd9123ffa134b39abddb8103ac4fe46f57d

## Merge SHA Binding

Merge SHA: `4808e7bd4fc856c0b5ca10ab5295213500aec306`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1899
## ASSERTIONS:

- [x] Already-done repair receives the acquisition obtained by ensureCloseoutMergeLock and releases that acquisition.
- [x] Refused repair releases preserve the held mutex and return warnings through CLI JSON output.
- [x] CLI tests exercise --repair-merged without --pr in isolated Git repositories, both with a fresh acquisition and with a pre-held acquisition.
- [x] A failed stash over a measured clean tree releases its own mutex without pulling.
- [x] Every wrapper release identity argument has a test that fails when removed: seven merge-wrapper sites and two merge-train sites.
- [x] Helper and CLI acquisition/warning forwarding each have a mutation-sensitive regression.
- [x] No mutations remain. Implementation changes are limited to lane-close.ts, lane-close.test.ts and merge-wrapper.test.ts.
- [x] Vendor SHA256 and Git blob still match the packet pins. No authority, workflow or required-check changes in this epoch.

## EVIDENCE:

```text
pnpm exec tsx --test scripts/ops/lane-close.test.ts scripts/ops/merge-mutex.test.ts scripts/ops/merge-wrapper.test.ts scripts/ops/ops-merge-wrapper.test.ts
exit 0; tests 335; pass 335; fail 0; skipped 0

pnpm verify:static
exit 0; tests 8912; pass 8894; fail 0; skipped 17; todo 1

pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 48 (review head 4c76cbd92; implementation source had 47)
Rules matched: (none) — no R-level artifacts required for this diff
```

Four tests were added to the 331-test focused baseline; no tests were removed. The static gate includes lint, type-check, build and test. Existing focused coverage includes persisted fence refusal, legitimate drain, crash recovery, cross-process serialization, original acquisition refusal and pinned Agent-OS guard protocol checks.

## Mutation verification

Each mutation removes only one `expected: lock.lock` argument, runs this exact command, then restores original bytes:

```text
pnpm exec tsx --test scripts/ops/merge-wrapper.test.ts scripts/ops/ops-merge-wrapper.test.ts
```

| Source site | Exit | Regression detecting removal |
|---|---|---|
| merge-wrapper.ts:550 | 1 | dry-run for git-merge-main releases the lock |
| merge-wrapper.ts:639 | 1 | in-progress merge refusal releases the mutex (plus 12 others) |
| merge-wrapper.ts:699 | 1 | failed stash over a clean tree releases its own acquisition (new) |
| merge-wrapper.ts:753 | 1 | tree changes between pre-flight and merge (TOCTOU) |
| merge-wrapper.ts:813 | 1 | pre-merge authorization failure releases the lock |
| merge-wrapper.ts:937 | 1 | non-conflicting autostash pop failure releases the mutex (plus one other) |
| merge-wrapper.ts:968 | 1 | ordinary wrapper completion/release assertions |
| ops-merge-wrapper.ts:1462 | 1 | merge-train dry-run releases the lock |
| ops-merge-wrapper.ts:1538 | 1 | merge-train happy path releases the lock (plus six others) |

The following command also exits 1 for each independent removal of helper acquisition forwarding, helper warning forwarding, CLI acquisition forwarding and CLI warning forwarding:

```text
pnpm exec tsx --test --test-name-pattern='already-done repair' scripts/ops/lane-close.test.ts
```

All 13 mutations were detected by named failing tests. [mutation-results.json](mutation-results.json) records every result, failing test and local log path.

## Verification

The persisted workflow receipt and --expected-lock-json remain unchanged. **--expected-lock-json guards against mistakes, not misuse**, because an operator could paste current status output instead of the original acquisition. Stale operator messages in merge-wrapper.ts suggesting release by issue/branch remain outside this epoch's scope.

Writable live-DB proof is blocked/deferred: target identity could not be resolved from its URL (host=unparseable). Writable DB verification requires xskgrzbteyqdufktjrjx. Run it through the staging-ci GitHub environment with CI_SUPABASE_* credentials.

No pnpm verify, test:db or live-DB suite was run locally, per the PM ruling. Exact-head hosted CI, PM approval, Griff final approval, post-merge writer smoke and first-request local-authority confirmation remain pending. Shared admission and handover are not activated.

File Scope Lock, Executor Result Validation and Merge Gate are expected external failures under this epoch's ruling. PM coordinates the scope override and review at the final head. Historical branch-discipline and native proof-schema diagnostics remain recorded; no history rewrite, validator or workflow changes are authorized. The native proof-schema failure was not re-run this epoch and is not claimed as a passing gate.

Model-routing.json describes a prior outer-wrapper run. Current provenance and executor-result/v1 publication remain the outer wrapper's responsibility. No PM approval, READY_FOR_REVIEW attestation, truth-check success, lane finalization, reconciliation or post-merge closeout is claimed.

Logs: /tmp/WORK-2026120601-focused-rework.log, /tmp/WORK-2026120601-verify-static-rework.log and /tmp/WORK-2026120601-r-level-rework.log.

Hosted proof checks at 4c76cbd92 caught a required-heading regression in this proof refresh. Restoring the exact `## Verification` heading resolves both local validators:

```text
pnpm exec tsx scripts/ops/proof-auditor-gate.ts --proof-dir docs/06_status/proof/WORK-2026120601 --sha 4c76cbd929874f5f191226ecf6284b7ca527476d --json
PASS; no failures
pnpm exec tsx scripts/ops/runtime-verifier-gate.ts --proof-dir docs/06_status/proof/WORK-2026120601 --sha 4c76cbd929874f5f191226ecf6284b7ca527476d --json
PASS; no failures
```

Both retain advisory exact-SHA embedding warnings. Final-head hosted confirmation remains pending.

## Exact-head re-verification (2026-12-18, readmission)

The lane was readmitted on 2026-12-18 (`lane_readmitted_existing_branch`) and refreshed with main through `pnpm ops:merge-wrapper git-merge-main` (clean merge of origin/main 47001dfef). No file in the lane's 16-path scope changed between the verified source `4dbd2105b` and the refreshed head `b3c1b59971889c2bcd16d821cafe266b7df83b72`, so the mutation results above still describe the code under review. Re-run at `b3c1b59971889c2bcd16d821cafe266b7df83b72`:

```text
pnpm exec tsx --test scripts/ops/lane-close.test.ts scripts/ops/merge-mutex.test.ts scripts/ops/merge-wrapper.test.ts scripts/ops/ops-merge-wrapper.test.ts
exit 0; tests 335; pass 335; fail 0; skipped 0

pnpm verify:static
exit 0

grep -c 'expected: lock.lock' scripts/ops/merge-wrapper.ts scripts/ops/ops-merge-wrapper.ts
9 sites (7 + 2)
```

Mutation check re-run at `b3c1b59971889c2bcd16d821cafe266b7df83b72` (scratch copy, files restored after each run): removing each `expected: lock.lock` argument in turn and running `pnpm exec tsx --test scripts/ops/merge-wrapper.test.ts scripts/ops/ops-merge-wrapper.test.ts` gave exit 1 every time:

| Source site | Exit |
|---|---|
| merge-wrapper.ts:550 | 1 |
| merge-wrapper.ts:639 | 1 |
| merge-wrapper.ts:699 | 1 |
| merge-wrapper.ts:753 | 1 |
| merge-wrapper.ts:813 | 1 |
| merge-wrapper.ts:937 | 1 |
| merge-wrapper.ts:968 | 1 |
| ops-merge-wrapper.ts:1462 | 1 |
| ops-merge-wrapper.ts:1538 | 1 |

9 of 9 detected; the unmutated baseline passed and the scratch tree was clean afterwards.

The lane manifest is linked to PR #1899 by `pnpm ops:lane-link-pr` (`lane_linked`, status `in_review`), committed on the branch.

No pnpm verify, test:db or live-DB suite was run locally. Exact-head hosted CI remains the authority for this head.

### Known gaps at this head

- "Check issue references" (branch discipline) fails on inherited commits `cbbaf0ede` and `f4c0d9034`, which name WORK-2026121255. It is not a required check on main (required: verify, Executor Result Validation, Merge Gate, P0 Protocol). No history rewrite is authorized, so it stays red and advisory.
- File Scope Lock counts the first manifest's 12 paths; the four wrapper paths from amendment 2 need a `scope-override/v1` at the final head from an authorized account.
- PB2's full-suite timing test (`apps/api/src/submission-service.test.ts`, 5 s artwork budget) is flaky on main and outside this lane's scope.
