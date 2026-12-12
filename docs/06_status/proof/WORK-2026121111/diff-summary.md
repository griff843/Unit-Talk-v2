# Diff summary: WORK-2026121111

| File | Change |
|---|---|
| `.github/workflows/ci.yml` | **New job `ephemeral-db-proof`**, PR-only: calls `ephemeral-db-proof.yml`. `staging-db-proof` now runs on push only.<br>**`verify`** needs both producers and runs `if: always()`. It asserts the producer matching the event succeeded and the other was skipped.<br>On PRs it downloads and verifies the fresh and upgrade receipts. The truth summary adds an `ephemeral_db` line. |
| `.github/workflows/ephemeral-db-proof.yml` | Renamed "Ephemeral DB proof". Its own `pull_request` trigger is removed (push to main, `workflow_call` and dispatch remain). The cancel-drill upload fails if no files are found. Header updated. |
| `scripts/ci/ephemeral-db/ephemeral-proof.ts` | **Receipts:** a `ephemeral-db-proof-receipt/v1` receipt per leg, bound to the run, with one hashed log per suite path. `verify-receipt` re-derives every outcome from its log and re-runs the gate.<br>**Fatal suites:** `gateFails` makes regressions and unclassified suites fatal.<br>**Logs:** keyed on the full path, and a receipt whose suites share a log path is refused. |
| `scripts/ci/ephemeral-db/ephemeral-proof.test.ts` | Tests for receipts, tampering, rebinding, host, suite set and log collision. Mutation tests for the workflow binding. |
| `scripts/ci/staging-path-enforcement.test.ts` | Accepts the list form `needs: [staging-db-proof, …]`. Out of the lock, under PM scope-override/v1 bound to the head. |
| `.ops/work/WORK-2026121111.md`, `.ops/sync/WORK-2026121111.yml`, `docs/06_status/lanes/WORK-2026121111.json` | The lane's work order, sync file and manifest. |
| `docs/06_status/proof/WORK-2026121111/*` | This proof. |

## SHA Binding

Merge SHA: 54fd9fd69b0cbfc1a73ce9c0b963a35ed5b0edf3
PR: https://github.com/griff843/Unit-Talk-v2/pull/1919
