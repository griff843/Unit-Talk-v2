# Diff summary: WORK-2026121581

| File | Change |
|---|---|
| `packages/db/src/repositories.ts` | Adds `listByIds` to `EventRepository`: events in the order given, repeats once, unknown ids left out. |
| `packages/db/src/runtime-repositories.ts` | `listByIds` for the in-memory and database repositories. The database one asks for 100 ids per request and throws on a failed read. `listByParticipant` now reads its links in ordered pages, because one response stops at `POSTGREST_MAX_ROWS` without saying so. |
| `packages/db/src/member-performance-read-completeness.test.ts` | Tests for the new and paged reads. |
| `apps/api/src/grading-service.ts` | `resolvePickEventByTeams` and `resolvePickEvent` read their candidate games with one `listByIds` call instead of one `findById` per game. |
| `apps/api/src/grading-service.test.ts` | Tests for grading's game reads. |
| `apps/api/src/clv-service.ts` | `resolvePickEventContext` uses `listByIds` in the same way. |
| `apps/api/src/clv-service.test.ts` | Tests for the closing-price game read. |
| `apps/api/src/fixture-capped-links.ts` | New, used only by tests: in-memory links served through the real database reader, by a stand-in that stops at `POSTGREST_MAX_ROWS` rows per response. |
| `apps/api/src/market-universe-materializer.test.ts` | Its test stand-in gains the new read. |
| `apps/ingestor/src/odds-api-scores-resolver.ts` | Reads the two teams' shared games with one `listByIds` call instead of one `findById` per game. |
| `apps/ingestor/src/odds-api-scores-resolver.test.ts` | Tests for the resolver's game read. |
| `apps/ingestor/src/dry-run-repositories.ts` | The dry run's `listByIds` returns its own unsaved games first and reads only the rest from the database. |
| `apps/ingestor/src/write-surface.ts` | Adds `events.listByIds` to the allowed reads. |
| `.ops/work/WORK-2026121581.md` | The approved order. |

No migration, data change, deploy or switch.

## SHA Binding

Merge SHA: 988e5d1a2f135f912e9094be01702f2bec6063cb
Verified source commit: eda26e5e1e6fd2330121019ae8a93d2ffb25da53
