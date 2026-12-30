# Diff summary: WORK-2026122991

Verified source commit: `a57ff119c903478e0aefc667fb24838824ea0e45`.

Against main: 19 files changed, 1093 insertions(+), 2 deletions(-). Code, tests and docs only, without the lane records and this proof.

| Area | Change |
|---|---|
| `.github/workflows/business-backup.yml` | Daily job, main only. It dumps business records with a read-only login, restores and compares them, then encrypts and uploads. |
| `scripts/backup/business-*` | Backup, restore, restore test, setup, login SQL, drill and test cases. |
| `scripts/backup/restore-drill.test.ts` | Loads the new test cases. |
| `deploy/monitoring/business-backup-watch.sh`, `.github/workflows/deploy-monitoring.yml` | Hourly check on the application server that alerts when no good backup is newer than 30 hours. Installed by the next monitoring deploy. |
| `docs/05_operations/`, `.gitattributes`, `.ops/work/` | Runbook, secret names, Linux line endings, work order. |

No migration, application code, provider call, deploy or member post.

## SHA Binding

Merge SHA: c9a90ed449a5220acd69bf75aa5a35380b2210c2
Verified source commit: a57ff119c903478e0aefc667fb24838824ea0e45
PR: https://github.com/griff843/Unit-Talk-v2/pull/2084
