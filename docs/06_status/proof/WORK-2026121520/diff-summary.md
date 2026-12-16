# Diff summary: WORK-2026121520

A deploy mode that collects SGO odds with limits while everything else stays in human-capper mode. Off when merged.

| File | Change |
|---|---|
| `.github/workflows/deploy.yml` | Adds the `human-capper-data` mode, its checks, its settings and its readiness checks. Prints the server's memory and CPU count. |
| `.github/workflows/ingestor-staleness-alert.yml` | Line-movement alerts are live only when a new variable is exactly `true`. Passes the two SGO variables to the monitor. |
| `scripts/ingestor-alert-check.ts` | Saves no line move while alerts are off. Skips the results check while results are off in data-only mode. |
| `deploy/rollback.sh` | Every rollback leaves ingestion off and says so. |
| `docs/05_operations/INGESTOR_RUNTIME_SUPERVISION.md` | Emergency stop, start and shutdown steps. |
| `docs/05_operations/RUNTIME_MODE_REF.md`, `SGO_REACTIVATION_GATE.md` | Describe the mode, and point to the steps. No gate requirement changes. |
| Four test files | Tests for each rule. |
| `scripts/ci/ops-p0-containment-workflow.test.ts` | One assertion narrowed: `deploy.yml` may set the board flag only to `false`, only in the data-only mode. |
| `.ops/work/WORK-2026121520.md` | The work order. |

No application code and no schema change.

## SHA Binding

Merge SHA: 75c14313ed59866b7fa76043022a3f9aa40c0ee9
PR: https://github.com/griff843/Unit-Talk-v2/pull/1949
