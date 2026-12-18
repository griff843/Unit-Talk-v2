# PROOF: WORK-2026120303

MERGE_SHA: 8c483f73274f55358228b2535490b884dd95bbdb

Issue: WORK-2026120303
Tier: T1
result: pass
Verified source commit: 72c141c584569b0338a261c80626a37401451dff
Hosted staging: NOT RUN. The separate native writable-staging run planned for this lane was cancelled before it ran, and PR CI's `Writable DB proof (staging only)` job was skipped. No runtime claim.
Production: NOT READ OR CHANGED
Merge: NOT CLAIMED. This bundle is pre-merge; `post-merge-lane-close.yml` binds the merge SHA.

## Summary

`Required Check Refresh` is the broker that reruns the exact-head native check run when a trusted signal completes. Before this change it threw on every `workflow_run` completion that is not a refresh signal, so the broker went red on runs that carry no signal. This change ends three known non-signal classes with a log line and no read or mutation:

- a trusted `CI` or `Executor Result Validator` pull_request run whose conclusion is not `success`;
- a `Merge Gate` run from `.github/workflows/merge-gate.yml` with event `pull_request`;
- a `CI` run from `.github/workflows/ci.yml` with event `push`.

Every other refusal still throws at its original point, and both no-op returns sit after the repository, head-repository, completion and payload/API identity checks.

## ASSERTIONS:

- [x] The three non-signal classes above end without `pulls.get`, `paginate` or `reRunWorkflow`. Test: "required check refresh: known non-signal completions end green without reads or mutation".
- [x] A lookalike identity with the right name and event but the wrong path is refused by the identity guard with "Untrusted workflow_run identity", for both the CI push class and the Merge Gate class. Test: "WORK-2026100801 rework: literal broker refuses every target and final-identity mismatch without rerun", cases "non-signal identity with wrong path" and "merge gate non-signal identity with wrong path".
- [x] Wrong repository, wrong head repository, incomplete run, payload/API mismatch, unknown workflow, wrong event, PR resolution, PR state, base and head checks, the live-HEAD recheck and newest-target-incomplete still refuse without rerun. Same refusal test, unchanged cases.
- [x] Real signals still rerun: the Merge Gate `pull_request_review` positive test still asserts one rerun.
- [x] Each guard is pinned: removing the path half of the CI push guard fails the suite (see "Broken on purpose").
- [ ] **Not proven here:** the broker's behaviour on real GitHub `workflow_run` events. `workflow_run` runs the workflow from the default branch, so that is only observable after merge. Writable DB proof (staging only) is skipped in PR CI and is not claimed.

## EVIDENCE:

### Commit chain

```text
5e5f132f7  fix: the workflow change, and its tests
9530d5a07  work order (tree identical to the offline-tested 1a2d247)
4f1d92862  lane readmission metadata
1adba1f08  merge of origin/main 89a5fb933   <- pnpm verify:static ran here
7bc9ab4d8  test fix from the independent review
72c141c58  PR link in the lane manifest     <- verified source commit; contains 7bc9ab4d8
180cc100e  this proof bundle only
```

### Historical failure reconciliation

The 28 historical failures of `Required Check Refresh` reconcile as 25 non-signals plus 3 timing races:

```text
CI push runs on main                         4   non-signal (now ends green)
Merge Gate pull_request runs                 9   non-signal (now ends green)
trusted upstream run concluded non-success  12   non-signal (now ends green)
timing races                                 3   still refuse, by design
total                                       28
```

### Offline broker fixtures

Offline exact #1871 head 1a2d247 passed all 4 non-signal broker fixtures with zero PR reads or rerun requests. The tree of 1a2d247 is byte-identical to 9530d5a07 (`git diff --stat 1a2d247 9530d5a07` is empty); 9530d5a07 is the rewrite into WORK-2026120303-only commits.

### Focused tests on 72c141c584569b0338a261c80626a37401451dff (Linux, WSL, Node 24)

```text
npx tsx --test scripts/ops/workflow-hardening.test.ts
ℹ pass 130
ℹ fail 0
```

### Broken on purpose

Each mutant changes one line of `.github/workflows/required-check-refresh.yml` in the lane worktree, runs the file, and is reverted.

```text
guard ignores path for every class      test before fix: fail 1   test after fix: fail 1
guard ignores path for the CI class     test before fix: fail 0   test after fix: fail 1
restored                                pass 130, fail 0
```

With the whole workflow change reverted (the file put back to origin/main 89a5fb933, blob a32d97f5c6ef67b8cbca603b0924ccecfd0218ca) and the final tests unchanged:

```text
workflow reverted to main   pass 129, fail 1
  failed: required check refresh: known non-signal completions end green without reads or mutation
restored                    blob e4f5055a97ef7dbda5cdb7099c359ba76f2f063e
```

The second mutant line is the independent review's finding: before the fix, the CI push lookalike was refused by the earlier payload/API path check, so it never reached the identity guard.

### Full static check

`pnpm verify:static` on the lane worktree at 1adba1f08b93081db471e06c17c7ca8b6957a2ec (origin/main merged in; the only later code change is the test fix above, re-run as the focused file), with every database setting pointed at an unreachable loopback placeholder:

```text
verify:static exit=0
pass 9566
fail 0
```

### Admission

```text
pnpm ops:preflight WORK-2026120303 --tier T1 --readmit-existing-branch --lane-type governance --executor claude
VERDICT: PASS (58 checks)
PT1 BLOCKED_BY_CONTAINMENT  (admitted under route B, docs/governance/PT1_CONTAINMENT_ADMISSION_DECISION.md §8)
ops:lane-start  code=lane_readmitted_existing_branch  metadata_commit=4f1d928622f982ce7d49de87d1555d4ccf27719a  lease_reserved
ops:lane-link-pr  code=lane_linked  pr_url=https://github.com/griff843/Unit-Talk-v2/pull/1871
```

### Database proof, CI isolated path only

No laptop, staging or live database was read or written (WORK-2026121256). Database proof comes from PR CI's ephemeral loopback database on the exact head 72c141c584569b0338a261c80626a37401451dff, run https://github.com/griff843/Unit-Talk-v2/actions/runs/50204983758, attempt 3:

```text
ephemeral-db-proof / Fresh install + live suites               job 154843666604  success  37/37 gated suites
ephemeral-db-proof / Upgrade from production schema + live suites job 154843666291  success  37/37 gated suites
ephemeral-db-proof / Cancellation-recovery drill               job 154843666528  success
ephemeral-db-proof / Upgrade leg catches a breaking migration  job 154843666466  success
verify                                                         job 154845387533  success  tests 10368, pass 10348, fail 0
Writable DB proof (staging only)                               job 154843669181  skipped
Lane-record push check                                         job 154843667934  skipped
```

`verify` runs 10368 tests: 10348 pass, 0 fail, 19 skipped, 1 todo.

Exact-head CI on 180cc100e9ea1fc852ee695c4ef9898ac68f1555, whose source files are identical to 72c141c58 (it adds only this bundle), run https://github.com/griff843/Unit-Talk-v2/actions/runs/50209886781, attempt 1:

```text
verify                                                         job 154853047025  success  tests 10368, pass 10348, fail 0, skipped 19, todo 1
  its "Verify (static)" step runs eslint, tsc -b and the test suites
ephemeral-db-proof / Fresh install + live suites               job 154851511252  success
ephemeral-db-proof / Upgrade from production schema + live suites job 154851510858  success
ephemeral-db-proof / Cancellation-recovery drill               job 154851511480  success
ephemeral-db-proof / Upgrade leg catches a breaking migration  job 154851511239  success
Writable DB proof (staging only)                               job 154851513980  skipped
```

Earlier attempts of run 50204983758, recorded for completeness:

```text
attempt 1  Upgrade from production schema + live suites  job 154835144589  failure
           scripts/ops/track-only/odds-api-scores-staging.t1-proof.test.ts (WORK-2026111102 test 38):
           the same 7 actual_value rows in exactly reversed order. Not touched by this lane.
attempt 1  verify  job 154837009336  failure (fails closed because ephemeral-db-proof failed)
attempt 2  failed jobs only: Upgrade leg job 154838843220 success;
           verify job 154840239244 failure: artifact ephemeral-db-proof-fresh-50204983758-2 not found
           (artifact names carry run_attempt; a failed-jobs-only rerun does not rebuild the fresh leg's artifact)
```

Known CI gap, not a failure of this change: a failed-jobs-only rerun of this workflow cannot pass `verify`, because `verify` downloads the fresh leg's artifact by the new attempt number. Attempt 3 reran every job. In attempt 3, `verify`'s "Audit production dependencies" step reported vulnerabilities and exited 1; the job still succeeded, so that step does not gate `verify`.

### Independent review

A fresh reviewer read only the work order, the diff and the base workflow. No blocking findings. One should-fix (the CI push lookalike never reached the identity guard) is fixed in 7bc9ab4d87dc55ad4281fa40e5be7931c564cf52 and pinned by the mutant above. Nits left as they are: object-map lookups by run name (pre-existing pattern; worst case is a no-op return), no `head_branch` check on the CI push class (`ci.yml` pushes only on main today), "refusing" wording in a green log line, and the failure fixtures using an empty PR list.

## Verification

On the final code (72c141c58, and 180cc100e, whose source is identical): the focused file, the two mutants and the reverted-workflow run above, locally; and PR CI `verify` (eslint, tsc -b, the test suites) on both heads.

`pnpm verify:static` ran locally at 1adba1f08, before the test fix 7bc9ab4d8. That fix changes one test file only. For the final code, lint, type-check and the full suite rest on PR CI `verify`.

**Uncovered, local or CI:**

- `pnpm test:db` and `pnpm test:live-db`: not run on the laptop (WORK-2026121256). The ephemeral-db-proof legs above are the only database coverage.
- `Writable DB proof (staging only)`: skipped in PR CI. Not claimed; G6 requires it green on the merge SHA at closeout.
- The broker on real `workflow_run` events: observable only after merge.
- Full `pnpm test`, lint and type-check on the final code: not run locally; PR CI `verify` runs them (above).

## Merge SHA Binding

Merge SHA: `8c483f73274f55358228b2535490b884dd95bbdb`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1871
