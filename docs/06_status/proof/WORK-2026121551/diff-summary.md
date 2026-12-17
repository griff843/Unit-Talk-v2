# Diff summary: WORK-2026121551

MERGE_SHA: 010c7ac0a726fbdf2584bf1a82ea34a0a496aa1e

PR: https://github.com/griff843/Unit-Talk-v2/pull/1953
Verified source commit: 00ed770b63fb5e8cc30a3fe236c8f956401ff089

A switched-off service stays up instead of restarting, and the deploy check survives one restart. Nine files, 533 insertions(+), 12 deletions(-), not counting the order, lane and proof files.

| File | Change |
|---|---|
| `apps/ingestor/src/index.ts` | Switched off, it stays up and keeps writing its heartbeat file, marked `parked` |
| `apps/worker/src/index.ts` | Switched off, it stays up and keeps its liveness file fresh |
| `.github/workflows/deploy.yml` | The last production check waits until three containers are settled, and reads everything once more if one restarted |
| `apps/ingestor/src/heartbeat.test.ts`, `apps/worker/src/healthcheck.test.ts` | Start each service for real, switched off |
| `scripts/ci/deploy-parked-mode.test.ts` | Run the deploy step against a stand-in server |
| `apps/ingestor/src/ingest-fail-closed.test.ts`, `apps/ingestor/src/ingestor-exit-retention.test.ts` | One check in each waited for a switched-off ingestor to end. It now requires the ingestor to stay up |
| `docs/05_operations/db-writer-classification.json` | Registers the two service test files, as the repository requires for tests that start a service |

No migration, setting, mode, permission or delivery change.
