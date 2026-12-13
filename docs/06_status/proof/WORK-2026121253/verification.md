# PROOF: WORK-2026121253

MERGE_SHA: 7963e56c105fc12b081e93cd79511f01c2308610

Issue: WORK-2026121253
Tier: T1
Lane type: hygiene
result: pass. On existing-branch readmission of a repo-owned WORK- lane, preflight PL1 reads the work order at the readmitted branch head. It fails closed when the branch lacks it, and when origin/main holds a different copy. Every other path still reads control-main HEAD. Verified on `ca10de798312a2a882dc3f4184f74ddce71e26ac`, in CI (run 49054244997, event pull_request, attempt 1) and locally (two suites, type-check, four negative controls).

## Summary

- **`scripts/ops/preflight.ts`:**
  - **`workOrderReaderFor(issueId, readmissionContext)`:** returns `readmissionWorkOrderReader(branch_head_sha, origin_main_sha)` only for a WORK- identity with a resolved readmission context. Otherwise it returns the existing `readCommittedWorkOrder`.
  - **`readmissionWorkOrderReader`:** passes with the branch copy when origin has none, or the same blob. It refuses when the branch head lacks the file, and when origin's blob differs, naming both blobs.
  - **`WorkOrderReader`'s return type is widened:** `string | null`, unchanged, plus `{ text, source }` and `{ refused }`. PL1 reports the source or the refusal. PL2 and PL4 read the text PL1 resolved, with their logic unchanged.
  - **`main()`:** passes `workOrderReaderFor(issueId, readmissionContext)` to `runLinearChecks`.
- **`scripts/ops/preflight.test.ts`:** 6 tests (below). The `runWorkChecks` helper gained optional `reader` and `readmit` inputs, and its defaults are unchanged.
- **Code commit:** 35bf9d398. `ca10de798` adds only the link-pr lane metadata.
- **Why lane-start is unchanged:** its readmission path already resolves the task contract from the readmitted branch's worktree ahead of the control checkout (`resolveLaneTaskContract`). Only PL1 still insisted on control-main HEAD.

## ASSERTIONS:

- [x] **Positive:** a WORK- readmission whose work order is only at the branch head passes PL1. The detail names the branch head, and PL2 and PL4 pass on the same text. An identical origin copy also passes. `ok 2447` in CI.
- [x] **Fail-closed:** the branch head lacks the work order, even with an origin copy present. PL1 fails and the verdict is FAIL. `ok 2448`.
- [x] **Fail-closed:** origin/main holds a different copy. PL1 fails, naming both blobs. `ok 2449`.
- [x] **Scope:** a fresh WORK- lane and a UTV2- readmission keep `readCommittedWorkOrder`, and the branch is never consulted. A fresh WORK- lane whose work order is only on a branch still fails PL1 ("not committed at HEAD"). `ok 2450`.
- [x] **Real git:** the default reader reads a committed work order and its blob at a real revision, and refuses an absent one. `ok 2451`.
- [x] **Wiring:** `main()` hands PL1 the readmission-aware reader. `ok 2452`.
- [x] **Each new guard fails its own test when removed** (negative controls below).
- [x] **Existing suites pass:** `preflight.test.ts` 92/92 and `lane-start.test.ts` 80/80 locally, plus all of test:ops in CI.

## EVIDENCE:

```text
# Local, WSL worktree, code identical to 35bf9d398 / ca10de798
$ npx tsx --test scripts/ops/preflight.test.ts
# tests 92
# pass 92
# fail 0
$ npx tsx --test scripts/ops/lane-start.test.ts
# tests 80
# pass 80
# fail 0
$ pnpm type-check
type-check rc=0

# Negative controls: each mutation applied to preflight.ts, the WORK-2026121253 tests run, then the file restored (cmp-verified)
$ npx tsx --test --test-name-pattern="WORK-2026121253" scripts/ops/preflight.test.ts
== NC1 main() wiring reverted to readCommittedWorkOrder
not ok 6 - WORK-2026121253: preflight main() hands PL1 the readmission-aware reader
# pass 5
# fail 1
== NC2 selector never reads the branch
not ok 4 - WORK-2026121253 AC: only a WORK- readmission with a resolved context reads from the branch
# pass 5
# fail 1
== NC3 absent-on-branch guard removed (falls back to origin copy)
not ok 2 - WORK-2026121253 AC: a readmitted WORK- lane whose branch head lacks the work order FAILS PL1
# pass 5
# fail 1
== NC4 origin-mismatch guard removed
not ok 3 - WORK-2026121253 AC: a readmitted WORK- lane whose origin/main copy differs from its branch copy FAILS PL1
# pass 5
# fail 1
restored
== restored WORK-2026121253 tests
# pass 6
# fail 0
```

```text
# CI run 49054244997, head ca10de798312a2a882dc3f4184f74ddce71e26ac, event pull_request, attempt 1
# job verify (150893156688): SUCCESS
event: pull_request; staging-db-proof: skipped; ephemeral-db-proof: success
ok 2447 - WORK-2026121253 AC: a readmitted WORK- lane whose work order is only at its branch head passes PL1
ok 2448 - WORK-2026121253 AC: a readmitted WORK- lane whose branch head lacks the work order FAILS PL1
ok 2449 - WORK-2026121253 AC: a readmitted WORK- lane whose origin/main copy differs from its branch copy FAILS PL1
ok 2450 - WORK-2026121253 AC: only a WORK- readmission with a resolved context reads from the branch
ok 2451 - WORK-2026121253: the default reader resolves work orders and blobs from real git revisions
ok 2452 - WORK-2026121253: preflight main() hands PL1 the readmission-aware reader
# pnpm test:ops suite (contains preflight.test.ts and lane-start.test.ts), inside pnpm verify:static
# tests 3967
# pass 3953
# fail 0
# cancelled 0
# skipped 14
[ephemeral-proof] verify-receipt fresh: PASS: ephemeral fresh proof verified: run 49054244997 attempt 1 @ 93112235173c4c1bcca2433813673f91e59f9471, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
[ephemeral-proof] verify-receipt upgrade: PASS: ephemeral upgrade proof verified: run 49054244997 attempt 1 @ 93112235173c4c1bcca2433813673f91e59f9471, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
# ephemeral-db-proof jobs, same run, all SUCCESS:
#   Fresh install + live suites (150892195031)
#   Upgrade from production schema + live suites (150892195032)
#   Upgrade leg catches a breaking migration (mutation) (150892195164)
#   Cancellation-recovery drill (150892195254)
```

## Verification

Verification commands for SHA `ca10de798312a2a882dc3f4184f74ddce71e26ac`:

- **`pnpm verify`:** not run locally. `ops:lane-start` copied `local.env` (live credentials) into this worktree, and the standing rule forbids running `pnpm verify` or the full `pnpm test` there. Before every push, `local.env` was confirmed gitignored, absent from `git ls-files`, and absent from the PR diff.
- **The full suite comes from CI `verify`** on the exact SHA, run 49054244997 (above). Its `pnpm verify:static` includes `pnpm test:ops`.
- **Ran locally:** the two suites above, `pnpm type-check`, and NC1 to NC4.
- **Commits after `ca10de798`** touch only `docs/06_status/proof/WORK-2026121253/**`.

## Runtime Verification

This lane changes preflight admission logic only: which revision PL1 reads a work order from, on readmission. It has no database, worker, API or delivery surface. The required DB proof for pull requests is CI's per-runner loopback ephemeral database (`ci-ephemeral-db`), and both receipts for run 49054244997 pass (above). No hosted database was reached, and no `pnpm test:db` or live-DB command was run for this lane.

## Known gaps and follow-ups

- **No live readmission has run on this code yet.** After merge, the live confirmation is #1776's (WORK-2026102205) readmission, then WORK-2026120601's (#1899), in main == origin windows.
- **Lane-start is unchanged.** Its readmission path already prefers the branch's own work order for the task contract. If a branch's copy and origin's copy differed, PL1 now refuses before lane-start runs.
- **Not addressed (friction item 10, related gap):** a started or parked lane's own work order still can't be amended on origin by another lane, because of `file_scope_lock`. That is a separate decision.

## Merge SHA Binding

Merge SHA: `7963e56c105fc12b081e93cd79511f01c2308610`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1928
