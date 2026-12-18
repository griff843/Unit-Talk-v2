# DB_SCALING_STRATEGY — ARCHIVED

**Status:** Archived 2026-12-16. **Not authority.** Historical evidence only.

Superseded under the founder decisions of 2026-12-16 (GitHub issue #1747). Use these instead:

| Question | Authority |
| --- | --- |
| Retention and maintenance | [`docs/05_operations/DB_MAINTENANCE_RETENTION_SPEC.md`](DB_MAINTENANCE_RETENTION_SPEC.md). **It is a draft**: it approves nothing to run |
| Archiving old data | [`docs/05_operations/WAREHOUSE_ARCHIVE_CONTRACT.md`](WAREHOUSE_ARCHIVE_CONTRACT.md) |
| Capacity work in progress and its owner | [`docs/mission/plan.md`](../mission/plan.md) |

**Do not run its SQL.** It schedules nightly deletes, including from `audit_log`. Deleting production data is reserved to Griff. Its volumes are for a free-tier database in April 2026 and are far below today's.

The full original is kept in Git history: [this file at commit `7e18cef6f`](https://github.com/griff843/Unit-Talk-v2/blob/7e18cef6fb3fe23da50b705a34b32822a969f2b8/docs/05_operations/DB_SCALING_STRATEGY.md).
Read it to see why a decision was made, never to decide what to build.

This stub exists so that links in proof bundles, closed lane manifests and code comments still resolve.
It carries no requirement.
