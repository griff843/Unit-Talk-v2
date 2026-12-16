# Diff summary: WORK-2026121119

A hard SGO usage limit that stops ingestion when usage cannot be trusted.

| File | Change |
|---|---|
| `apps/ingestor/src/sgo-usage-budget.ts` (new) | The budget: reserve before sending, limits, lease, account-usage check, recorded stop. |
| `apps/ingestor/src/sgo-budget-store.ts` (new) | Keeps count, lease and stop in one `system_runs` row. No schema change. |
| `apps/ingestor/src/history-retention-step.ts` (new) | Retention as its own step, off by default, never while a stop is recorded. |
| `apps/ingestor/src/sgo-fetcher.ts`, `sgo-key-manager.ts`, `ingest-league.ts` | Every live SGO request needs the budget. |
| `apps/ingestor/src/ingestor-runner.ts`, `index.ts` | Startup refusals, usage check before each cycle, idle while stopped, no retention at loop end. |
| `apps/ingestor/src/circuit-breaker.ts` | Budget refusals and 429s are not counted as SGO failures. |
| `apps/ingestor/src/provider-ingestion-policy.ts`, `packages/config/src/env.ts`, `.env.example` | The settings and their checks. |
| `apps/ingestor/src/sgo-usage-budget.test.ts`, `ingestor-exit-retention.test.ts` (new) | Tests, including one on a real database. |
| `package.json` | Adds both files to the test commands, and the first also to the live list. |
| `docs/05_operations/db-writer-classification.json` | Classifies both test files. |
| `docs/05_operations/PROVIDER_KNOWLEDGE_BASE.md` | Account-usage section. |
| `.ops/work/WORK-2026121119.md` | Corrects how often the scheduled monitor runs. |
| `scripts/ci/ephemeral-db/baseline.json`, `ephemeral-proof.test.ts` | Outside the lane lock: registers the real-database test, suite count 35 to 36. |

## SHA Binding

Merge SHA: 525e6474d5b3e49a652100b58782e6c89f094b70
PR: https://github.com/griff843/Unit-Talk-v2/pull/1940
