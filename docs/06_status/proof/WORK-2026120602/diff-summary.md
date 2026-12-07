# Diff summary: WORK-2026120602

| File | Change |
|---|---|
| `scripts/ops/readiness-ledger-store.ts` | New. Publishes the readiness ledger to `ops/readiness-ledger` (or `main` on rollback) and resolves the baseline: newest of branch and main, fail closed on a missing file or a failed read. CLI `show` / `publish`. |
| `scripts/ops/readiness-ledger-store.test.ts` | New. Real-git tests for publish, resolve, integrity and rollback cases. |
| `scripts/ops/readiness-refresh.ts` / `.test.ts` | Refresh writes through the store instead of committing to `main`. |
| `scripts/ci/readiness-refresh-workflow.ts` / `.test.ts` | Workflow assertions for the refresh job's publish and snapshot steps. |
| `.github/workflows/readiness-refresh.yml` | Publishes to the ledger branch; snapshot fails closed on read errors. Target from repo var `READINESS_LEDGER_TARGET` (default `branch`). |
| `.github/workflows/readiness-regression-gate.yml` | Baseline from the published ledger via the store; proves the reader first; keeps the PR-edit check on the proposed ledger file. |
| `.ops/work/WORK-2026120602.md` | Work order. |
| `docs/06_status/lanes/WORK-2026120602.json`, `.ops/sync/WORK-2026120602.yml` | Lane metadata from `ops:lane-start`; `pr_url` set to #1881. |
| `docs/06_status/proof/WORK-2026120602/*` | This proof bundle. |

Rollback: set repo variable `READINESS_LEDGER_TARGET=main`.

## SHA Binding

Merge SHA: 4c067851a063d0af2e924e77e3b5d88c02d22572
PR: https://github.com/griff843/Unit-Talk-v2/pull/1881
