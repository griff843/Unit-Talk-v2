# Diff summary: WORK-2026122521

| File | Change |
|---|---|
| `.github/workflows/migration-reversibility-gate.yml` | Runs the whole-day test on migration pull requests. |
| `.github/workflows/warehouse-price-removal.yml` | Manual check and removal runs. The daily job is off. |
| `.ops/work/WORK-2026122521.md` | The work order. |
| `db/migrations-rollback/20261228150000_work_2026122521_whole_day_price_removal.down.sql` | Undoes the migration. Refuses once a day has been planned. |
| `docs/02_architecture/HISTORICAL_MARKET_DATA_WAREHOUSE.md` | Says how removal and restore work, and that 14 days stay in the database. |
| `docs/05_operations/WAREHOUSE_ARCHIVE_CONTRACT.md` | Says how removal and restore work, and that 14 days stay in the database. |
| `docs/05_operations/WAREHOUSE_HISTORICAL_BACKFILL_PLAN.md` | Says how removal and restore work, and that 14 days stay in the database. |
| `docs/05_operations/contracts/provider-offer-current-identity-v1.md` | Says how removal and restore work, and that 14 days stay in the database. |
| `scripts/backup/business-backup-drill.sh` | Drill cases for the new schema. |
| `scripts/backup/business-backup.sh` | The daily business backup knows the new scratch schema, checks its permissions, leaves its price copies out, and starts again if an old price table is removed while it runs. Without this it would stop once the migration is applied. |
| `scripts/backup/business-facts.sql` | The daily business backup knows the new scratch schema, checks its permissions, leaves its price copies out, and starts again if an old price table is removed while it runs. Without this it would stop once the migration is applied. |
| `scripts/backup/business-scope.sh` | The daily business backup knows the new scratch schema, checks its permissions, leaves its price copies out, and starts again if an old price table is removed while it runs. Without this it would stop once the migration is applied. |
| `scripts/warehouse/README.md` | Says how removal and restore work, and that 14 days stay in the database. |
| `scripts/warehouse/backfill.ts` | 14 days instead of 45, missed days are tried again, and an empty file can't replace an archived day. |
| `scripts/warehouse/cli.ts` | 14 days instead of 45, missed days are tried again, and an empty file can't replace an archived day. |
| `scripts/warehouse/conveyor-workflow.test.ts` | Tests for the changes beside it. |
| `scripts/warehouse/conveyor.test.ts` | Tests for the changes beside it. |
| `scripts/warehouse/conveyor.ts` | 14 days instead of 45, missed days are tried again, and an empty file can't replace an archived day. |
| `scripts/warehouse/export-partition.ts` | 14 days instead of 45, missed days are tried again, and an empty file can't replace an archived day. |
| `scripts/warehouse/object-store.test.ts` | Tests for the changes beside it. |
| `scripts/warehouse/object-store.ts` | 14 days instead of 45, missed days are tried again, and an empty file can't replace an archived day. |
| `scripts/warehouse/retention-day.live.test.ts` | Archives, compares, removes and restores a whole day on a real Postgres, with the refusals. |
| `scripts/warehouse/retention.test.ts` | Tests for the changes beside it. |
| `scripts/warehouse/retention.ts` | The commands that drive the database functions. |
| `supabase/migrations/20261228150000_work_2026122521_whole_day_price_removal.sql` | The plan, prove, remove and restore functions, the pick and closing-price checks, and the receipt tables. |

## SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2073
Execution SHA: 8946340380d16f587a62cf641b29f0d99a52d3db
