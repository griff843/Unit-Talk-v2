# Diff summary: WORK-2026121571

MERGE_SHA: pending merge

PR: https://github.com/griff843/Unit-Talk-v2/pull/1957
Verified source commit: acb13dfaa763d3b90d8e6e05790c583d3abdff1c

Seven test files, 185 insertions(+), 65 deletions(-).

| Files, in `apps/ingestor/src/` | Change |
|---|---|
| `ingest-league-timeout.test.ts` | Own reply folder, and both hung-league tests use a test clock |
| `ingestor-cycle-singleton.test.ts`, `ingestor-loop-resilience.test.ts`, `ingestor.test.ts`, `player-prop-ingest.test.ts`, `provider-offer-replay.test.ts` | Own reply folder |
| `sgo-usage-budget.test.ts` | Own reply folder. The live tests still read their settings from the original folder |

No collector code, limit or CI change.
