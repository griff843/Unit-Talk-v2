# Diff summary: WORK-2026121571

MERGE_SHA: cb9bbb471b5a3e3ca085aa077712038f7ccb2f3e

PR: https://github.com/griff843/Unit-Talk-v2/pull/1957
Verified source commit: 807749ae2a4897cd5a455b61a9a4a75b97e8ebe6

Seven test files, 185 insertions(+), 65 deletions(-).

| Files, in `apps/ingestor/src/` | Change |
|---|---|
| `ingest-league-timeout.test.ts` | Own reply folder, and both hung-league tests use a test clock |
| `ingestor-cycle-singleton.test.ts`, `ingestor-loop-resilience.test.ts`, `ingestor.test.ts`, `player-prop-ingest.test.ts`, `provider-offer-replay.test.ts` | Own reply folder |
| `sgo-usage-budget.test.ts` | Own reply folder. The live tests still read their settings from the original folder |

No collector code, limit or CI change.
