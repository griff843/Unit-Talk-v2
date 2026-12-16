# Diff summary: WORK-2026121551

MERGE_SHA: pending merge

PR: https://github.com/griff843/Unit-Talk-v2/pull/1953
Verified source commit: aef5ac8c41efc5f3551d15db7afed368afef99ee

A switched-off service stays up instead of restarting, and the deploy check survives one restart. Six files, 512 insertions(+), 8 deletions(-).

| File | Change |
|---|---|
| `apps/ingestor/src/index.ts` | Switched off, it stays up and keeps writing its heartbeat file, marked `parked` |
| `apps/worker/src/index.ts` | Switched off, it stays up and keeps its liveness file fresh |
| `.github/workflows/deploy.yml` | The last production check waits until three containers are settled, and reads everything once more if one restarted |
| `apps/ingestor/src/heartbeat.test.ts`, `apps/worker/src/healthcheck.test.ts` | Start each service for real, switched off |
| `scripts/ci/deploy-parked-mode.test.ts` | Run the deploy step against a stand-in server |

No migration, setting, mode, permission or delivery change.
