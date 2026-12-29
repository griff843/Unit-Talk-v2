# Diff summary: WORK-2026122521

| File | Change |
|---|---|
| `.github/workflows/migration-reversibility-gate.yml` | Runs the whole-day test on migration pull requests. |
| `.github/workflows/warehouse-price-removal.yml` | Manual check and removal runs. The daily job is off. |
| `.ops/work/WORK-2026122521.md` | The work order. |
| `db/migrations-rollback/20261228052553_drop_eight_unused_legacy_quarantine_indexes.down.sql` | Puts the eight indexes back. |
| `db/migrations-rollback/20261228150000_work_2026122521_whole_day_price_removal.down.sql` | Undoes the migration. Refuses once a day has been planned. |
| `docs/02_architecture/HISTORICAL_MARKET_DATA_WAREHOUSE.md` | Says how removal and restore work, and that 14 days stay in the database. |
| `docs/05_operations/WAREHOUSE_ARCHIVE_CONTRACT.md` | Says how removal and restore work, and that 14 days stay in the database. |
| `docs/05_operations/WAREHOUSE_HISTORICAL_BACKFILL_PLAN.md` | Says how removal and restore work, and that 14 days stay in the database. |
| `scripts/warehouse/README.md` | Says how removal and restore work, and that 14 days stay in the database. |
| `scripts/warehouse/backfill.ts` | 14 days instead of 45, missed days are tried again, and an empty file can't replace an archived day. |
| `scripts/warehouse/cli.ts` | 14 days instead of 45, missed days are tried again, and an empty file can't replace an archived day. |
| `scripts/warehouse/conveyor-workflow.test.ts` | Tests for the changes beside it. |
| `scripts/warehouse/conveyor.test.ts` | Tests for the changes beside it. |
| `scripts/warehouse/conveyor.ts` | 14 days instead of 45, missed days are tried again, and an empty file can't replace an archived day. |
| `scripts/warehouse/retention-day.live.test.ts` | Archives, compares, removes and restores a whole day on a real Postgres, with the refusals. |
| `scripts/warehouse/retention.test.ts` | Tests for the changes beside it. |
| `scripts/warehouse/retention.ts` | The commands that drive the database functions. |
| `supabase/migrations/20261228052553_drop_eight_unused_legacy_quarantine_indexes.sql` | Record of the index removal already done in production on December 28. |
| `supabase/migrations/20261228150000_work_2026122521_whole_day_price_removal.sql` | The plan, prove, remove and restore functions, the pick and closing-price checks, and the receipt tables. |

## SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2073
Execution SHA: 9cbd7e9d48f33d653c189edee4f93ecc5f6fa087
