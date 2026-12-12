# PROOF: WORK-2026121111

MERGE_SHA: 54fd9fd69b0cbfc1a73ce9c0b963a35ed5b0edf3

Issue: WORK-2026121111
Tier: T1
Lane type: governance
result: the per-PR ephemeral DB proof is verify's required DB proof on pull requests. Verified on `6ac6441e8518b22a13e8dc47867b537f23e588a5`, in CI (run 48975826177) and locally (full suite)

## ASSERTIONS:

- [x] **verify requires the producer for the event.** On `pull_request` it requires `ephemeral-db-proof` success and `staging-db-proof` skipped. On `push` it is the other way round. Any other event fails. Run 48975826177 logs `event: pull_request; staging-db-proof: skipped; ephemeral-db-proof: success`.
- [x] **verify re-checks both receipts and trusts no declared outcome.**
  - Each receipt (fresh, upgrade) is bound to repository, workflow, run, attempt, job, sha and label, and to a loopback host.
  - Each receipt carries one hashed log per suite, re-derives every outcome from its log, and re-runs the gate.
  - Tests: `scripts/ci/ephemeral-db/ephemeral-proof.test.ts` (seal, rebinding, host, log edit, missing and relocated logs, lying outcome, missing, extra, duplicate and empty suites).
- [x] **The binding cannot be quietly weakened.** `dbProofBindingProblems` refuses 9 workflow mutants: dropped needs, dropped `always()`, wrong event mapping, a `pull_request` trigger on the reusable workflow, a duplicate trigger, and others.
- [x] **One log per suite path.**
  - `apps/api` and `apps/worker` share the basename `t1-proof-work-2026103007-human-capper-delivery-live.test.ts`. The old basename keying overwrote the API suite's log in every earlier advisory run.
  - Logs are now keyed on the full path, and a receipt whose suites share a log path is refused.
  - The new test fails on the old keying.
- [x] **A breaking migration turns verify red through the upgrade leg.** `upgrade-mutation-check` applies a NOT NULL, no-default column to a seeded table on every run, and must see the upgrade leg refuse it.
- [x] **`staging-db-proof` runs only on push**, and `ephemeral-db-proof.yml` no longer has its own `pull_request` trigger.
  - Its runs come only from `ci.yml` (`workflow_call`), push to main, or dispatch.
  - `staging-path-enforcement.test.ts` accepts the list form of `needs:`.

## EVIDENCE:

```text
# CI run 48975826177, head 6ac6441e8, job verify (150637757351): SUCCESS
event: pull_request; staging-db-proof: skipped; ephemeral-db-proof: success
[ephemeral-proof] verify-receipt fresh: PASS: ephemeral fresh proof verified: run 48975826177 attempt 1 @ 26808180051bf2d3a7fa14a7d6d3c65644d9ee29, loopback 127.0.0.1, 34 suites re-derived from their logs, gate passes
[ephemeral-proof] verify-receipt upgrade: PASS: ephemeral upgrade proof verified: run 48975826177 attempt 1 @ 26808180051bf2d3a7fa14a7d6d3c65644d9ee29, loopback 127.0.0.1, 34 suites re-derived from their logs, gate passes

# ephemeral-db-proof / Upgrade leg catches a breaking migration (mutation): SUCCESS
upgrade leg refused the breaking migration (expected)
population assertion refused unpopulated-db (expected)
population assertion refused missing-inventory (expected)

# Negative control: CI run 48974687751, head 34ae4dfc2, job verify (150634272002): FAILURE, as it should
[ephemeral-proof] verify-receipt fresh: FAIL: log logs/t1-proof-work-2026103007-human-capper-delivery-live.test.ts.log does not match its recorded hash (edited log)
```

That first real run surfaced a real defect: the API suite's log had been lost in every earlier run. It is fixed in 6ac6441e8.

### Breaking-migration proof

A separate throwaway draft PR was planned, with one NOT NULL, no-default migration, never merged. The PM gave Tier-C plan approval for exactly that probe.

**It was not performed.** The executing session's auto-mode classifier blocked writing the migration, and the PM directed that nobody route around the block.

PM decision (option c): instead, three things together prove that the binding gates pull requests end to end:
1. the in-run `upgrade-mutation-check` above;
2. `verify` requiring that workflow's jobs;
3. the first real run, where `verify` correctly failed the PR on a receipt mismatch.

## Verification

Run on `6ac6441e8518b22a13e8dc47867b537f23e588a5` (canonical WSL worktree):

- [x] `pnpm type-check`: exit 0.
- [x] `pnpm test`: exit 0. Summed: 8418 tests, 8400 pass, 0 fail, 17 skipped; no `not ok` line.
- [x] `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: `Verdict: PASS`.
- [x] `npx tsx --test` on `ephemeral-proof.test.ts`, `workflow.test.ts` and `staging-path-enforcement.test.ts`: 99/99. eslint is clean.
- [x] CI run 48975826177: `verify` passes, along with all four `ephemeral-db-proof / *` jobs.
- [x] **`pnpm verify`** (`pnpm verify:static && pnpm test:live-db`):
  - **In CI:** the required `verify` job ran both halves on head 6a56cf73a46b0f9d404722b53296b77fa2d0a6b7 (run 48977021822, job 150641501665): SUCCESS.
    - It runs `pnpm verify:static` in full.
    - For `test:live-db`, it uses this lane's per-PR ephemeral DB proof (the fresh and upgrade receipts, verified on the runner's loopback stack).
  - **Locally:** deliberately not run. That worktree holds a `local.env` with live credentials, and `test:live-db` would use them against a hosted database. Its static half is covered locally by `pnpm type-check` and `pnpm test` above, and by the R-level check.
- [x] Codex review of exact head 6ac6441e8: no major issues.

## Merge SHA Binding

Merge SHA: 54fd9fd69b0cbfc1a73ce9c0b963a35ed5b0edf3
PR: https://github.com/griff843/Unit-Talk-v2/pull/1919
Execution SHA: 6ac6441e8518b22a13e8dc47867b537f23e588a5
