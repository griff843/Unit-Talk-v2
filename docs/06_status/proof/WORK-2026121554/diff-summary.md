# Diff summary: WORK-2026121554

MERGE_SHA: fbeedcd31037012f13841f9618ac31a5964456d3

PR: https://github.com/griff843/Unit-Talk-v2/pull/1983
Verified source commit: 096b4752d0b71a3c35d4f719bf407da4b6b5493f

Closing prices are recovered from saved history by one writer, past days can be rebuilt, and an untrusted CLV counts nowhere. Against `main` at be3f05846fca7a5130914b5bfb0e6d57ace0248b, not counting the order, lane, sync and proof files: 33 files changed, 3373 insertions(+), 969 deletions(-) (`git diff --stat be3f05846 096b4752d -- . ':!docs/06_status' ':!.ops'`).

| File | Change |
|---|---|
| `packages/db/src/closing-price.ts` | The one closing-price rule: our own price, at most 30 minutes before a known start, Pinnacle first, never SGO's own close. Plans marks, and keeps key lists under the URL limit |
| `packages/db/src/repositories.ts`, `packages/db/src/runtime-repositories.ts` | The closing-price repository: history windows, marks, saved starts and day records, in memory and on the database (approved singleton patch d2e4fcb7…) |
| `packages/db/src/market-universe-repository.ts` | The materializer's write no longer sets, changes or clears a closing value |
| `apps/api/src/closing-line-recovery-service.ts` | Recovery and the late pass: marks closes, follows moved starts, and records a day as finished only when it is |
| `apps/api/src/clv-service.ts`, `settlement-service.ts`, `clv-feedback.ts`, `model-performance-service.ts`, `alert-query-service.ts`, `apps/command-center/src/lib/data/analytics.ts` | Grading uses the shared rule and the game's own start; a CLV counts only when its close was trusted |
| `apps/ingestor/src/ingest-league.ts` | The SGO collector no longer calls `listStartedBySnapshot` or `markClosingLines`. The results repoll in `ingestor-runner.ts` still calls `listStartedBySnapshot`, outside this order |
| `apps/api/src/market-universe-materializer.ts` | No longer reads closing offers |
| `apps/api/src/index.ts` | Recovery runs in every mode, one run at a time per process, as the only writer of closing marks |
| `scripts/ops/closing-price-rebuild.ts`, `package.json` | The late pass as a package command (`ops:closing-price-rebuild`, approved addendum f49c161e…) |
| `apps/api/src/t1-proof-work-2026121518-closing-price-live.test.ts` | Real-database tests for AC4, AC5, AC10 and AC11 |
| The other `*.test.ts` files | Unit tests for AC1 to AC9 and AC11, helpers that mark seeded CLV as trusted, and the URL-length tests |
| `docs/05_operations/PROVIDER_KNOWLEDGE_BASE.md` | One line on where closing prices now come from |

No migration, setting, delivery or provider change. No SGO call.

## SHA Binding

Merge SHA: fbeedcd31037012f13841f9618ac31a5964456d3
PR: https://github.com/griff843/Unit-Talk-v2/pull/1983
