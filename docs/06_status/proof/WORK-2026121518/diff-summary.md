# Diff summary: WORK-2026121518

SGO collection stops safely, grading uses a true closing price, and a person is told when odds stop arriving.

| Area | Change |
|---|---|
| `apps/ingestor/src/sgo-usage-budget.ts`, `sgo-budget-store.ts`, `sgo-fetcher.ts`, `sgo-key-manager.ts`, `ingestor-runner.ts`, `ingest-league.ts`, `index.ts` | After a refusal every SGO request waits 15, 30, then 60 minutes, across restarts, and then stops for a person. Ingestion stops above 45 GB or 4 GB of growth in a day, or when the size can't be read twice. |
| `apps/ingestor/src/provider-ingestion-policy.ts`, `packages/config/src/env.ts`, `.env.example` | The two storage settings and their ceilings. |
| `apps/ingestor/src/raw-provider-payload-archive.ts`, `provider-quarantine.ts` | At most 5 GB or 2,000 saved replies, oldest deleted first. |
| `apps/api/src/ingestion-monitor.ts` (new), `grading-cron.ts` | A check every 5 minutes that sends an ops alert when ingestion stops or a league has no good cycle. |
| `packages/db/src/closing-price.ts` (new), `repositories.ts`, `runtime-repositories.ts`, `index.ts` | One written rule for the closing price. An opening price is never one. |
| `apps/api/src/clv-service.ts`, `settlement-service.ts` | One-sided closing prices are compared fairly, and the saved evidence uses labels the database accepts. |
| `apps/api/src/market-universe-materializer.ts` | The closing line, over and under come from one row of one book. |
| `scripts/ops/pick-truth-audit.ts` | The pick audit uses the same closing-price rule. |
| `package.json` | Adds the new test files to their test commands. |
| `docs/05_operations/PROVIDER_KNOWLEDGE_BASE.md` | Describes the refusal and storage rules. |
| `docs/05_operations/db-writer-classification.json`, `scripts/ci/ephemeral-db/baseline.json`, `ephemeral-proof.test.ts` | Register the new live test. |
| Test files | Tests for each rule, and real-database tests. |
| `.ops/work/WORK-2026121518.md` | The work order. |

No schema change. Each fix is its own commit.

## SHA Binding

Merge SHA: 0251d397071d6f5b327c355525ddca16c962609a
PR: https://github.com/griff843/Unit-Talk-v2/pull/1948
