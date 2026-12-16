# Diff summary: WORK-2026121533

Two migrations with their rollbacks, and their entries in the generated types. No application code changes.

| File | Change |
|---|---|
| `supabase/migrations/20261021090000_work_2026121533_ingest_database_bytes.sql` | New read-only function that returns the database size. Only `service_role` can call it |
| `db/migrations-rollback/20261021090000_work_2026121533_ingest_database_bytes.down.sql` | Drops that function, and refuses if this migration didn't create it |
| `supabase/migrations/20261021100000_work_2026121536_offer_history_forward_provisioner.sql` | New function that creates missing daily odds-history partitions, the next 60 days of them, and a daily job. The two old drop functions now refuse |
| `db/migrations-rollback/20261021100000_work_2026121536_offer_history_forward_provisioner.down.sql` | Removes the job and the new function, restores the two old ones, and drops only empty new partitions. It locks the table before it counts rows |
| `packages/db/src/database.types.ts` | One entry for each new function |
| `.ops/work/WORK-2026121533.md` | The work order |

## SHA Binding

Verified source commit: f82c64daec92574bdc5c63e9916064d87cb8f469
Merge SHA: e3037a00844c0859895a0e24b99826aad73452f2
PR: https://github.com/griff843/Unit-Talk-v2/pull/1946
