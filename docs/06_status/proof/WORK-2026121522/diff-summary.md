# Diff summary: WORK-2026121522

SGO offers show the right line, price and team.

| File | Change |
|---|---|
| `apps/ingestor/src/sgo-fetcher.ts` | Each price keeps its own source's line. One spread row per game, book and price type, stated from the home side. Team totals and prices with no line are dropped and counted. |
| `apps/ingestor/src/line-drop-alerter.ts` (new) | One ops webhook message when a book starts losing prices and one when it recovers. State is kept in `system_runs`. |
| `apps/ingestor/src/ingest-league.ts`, `ingestor-runner.ts`, `index.ts` | Records and logs dropped prices, and connects the alerter to the ops webhook. |
| `apps/ingestor/src/provider-offer-staging.ts` | Startup is refused unless the staging mode is `off`. |
| `packages/db/src/runtime-repositories.ts` | Open and close prices never write `provider_offer_current`. The offer reader returns one offer per team for spreads and moneylines. |
| `packages/alert-runtime/src/alert-agent-service.ts` | Compares an SGO price only with the same book, and ignores open and close prices. |
| `apps/ingestor/src/ingestor.test.ts`, `packages/db/src/provider-offer-readers.test.ts`, `apps/api/src/alert-agent-service.test.ts`, `apps/api/src/smart-form-validation.test.ts` | Tests for each rule. Fixtures that gave a book a price but no line of its own now have one. |
| `apps/api/src/t1-proof-work-2026110705-provider-offer-reader-live.test.ts` | Adds the real-database case. |
| `docs/05_operations/PROVIDER_KNOWLEDGE_BASE.md` | Records how SGO lines are read and stored. |
| `.ops/work/WORK-2026121522.md` | The work order. |

No schema change. `package.json` is unchanged.

## SHA Binding

Merge SHA: dcbf09bf44a91380261dbea4c81361a637a5b027
PR: https://github.com/griff843/Unit-Talk-v2/pull/1943
