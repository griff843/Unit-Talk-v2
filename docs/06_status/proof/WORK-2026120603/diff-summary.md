# Diff summary: WORK-2026120603

This change repairs the Stage 1 monitors and adds a declared `PROVIDER_INGESTION_POSTURE`. Under that posture the monitors report a distinct PARKED verdict instead of a red alarm. The default (unset) behaviour is unchanged, and no repository variable is set by this lane.

| File | Change |
|---|---|
| `scripts/ops/db-health-checks.ts` | Ports #1847's tripwire corrections:<br>- Autovacuum is judged against each relation's effective reloptions and its partition-tree members.<br>- TOAST is measured as a dead-tuple ratio.<br><br>Review fix 2:<br>- Missing or unparseable TOAST counters are `not_run` and unobserved. A real `0` is preserved.<br>- The floor-suppression message now states the ratio, the ratio threshold and the dead-tuple floor.<br>- New `describeUnobservedChecks` and `renderUnobservedSection` helpers. |
| `scripts/ops/db-health-tripwire.ts` | Alerts go to a GitHub issue comment (`DB_TRIPWIRE_ALERT_ISSUE`) instead of Linear. Unobserved checks are shown in the step summary and beside the `--assert-healthy` verdict. |
| `.github/workflows/db-health-tripwire.yml` | `issues: write`, `DB_TRIPWIRE_ALERT_ISSUE` and `TOAST_DEAD_TUPLE_RATIO_THRESHOLD` added. The Linear secret is removed. |
| `scripts/provider-ingestion-posture.ts` | New. Parses `PROVIDER_INGESTION_POSTURE`: `parked`, `active` or unset. Any other value is refused. Also emits the PARKED annotation. |
| `scripts/ingestor-alert-check.ts` + test | Applies the posture to freshness findings. Review fix 3: under `parked`, the results verdict uses provider-sourced rows only (`sgo`, `odds-api`). All-source freshness is shown as an observation. |
| `.github/workflows/ingestor-staleness-alert.yml` | Binds `PROVIDER_INGESTION_POSTURE` from the repository variable. |
| `scripts/grading-alert-evaluate.ts` + test | New. The pure grading verdict. Review fix 1: PARKED only for a finished, error-free `degraded_stale_input` run with stale or missing input. |
| `scripts/grading-alert-check.ts`, `.github/workflows/grading-staleness-check.yml` | Use the evaluator and the posture variable. |
| `.github/workflows/worktree-cleanup.yml` | On-demand only. Calls `ops:lane-clean --issue "$ISSUE" --dry-run --json` with `contents: read` and no Linear token. |
| `scripts/ops/workflow-hardening.test.ts` | Tripwire, alert-target, TOAST and worktree-cleanup assertions, including the review-fix fixtures. |
| `package.json` | Registers `scripts/grading-alert-evaluate.test.ts` in `test:ops` (one-line change). |
| `docs/06_status/monitor-inventory-2026-12-06.md` | Inventory of all 19 scheduled workflows and the eight in-scope monitors. |
| `.ops/work/WORK-2026120603.md`, lane manifest (`pr_url` bound), sync metadata, this proof | Governance records. |

Reserved for Griff and not in this diff:
- retention
- cron job 5
- the `vault.supabase_vault` parity drift
- `discord:canary` rows
- ci-doctor inventories
- setting `DB_TRIPWIRE_ALERT_ISSUE` or `PROVIDER_INGESTION_POSTURE`

## SHA Binding

Verified source SHA: 56298b8762143b6c135b7b53214eed721b2dd4a3
Merge SHA: df63e53d9ff95d5e68a85cd6a6820a0e63ad05cc
PR: https://github.com/griff843/Unit-Talk-v2/pull/1880
