# Diff summary: WORK-2026122841

Verified source commit: `ee4d5a70ab934660159c1b57105a0dd9b4be1f08`. Ingestor code and tests: 3 files, 183 insertions, 10 deletions. The order, lane records and this proof are not counted.

| File | Change |
|---|---|
| `.ops/work/WORK-2026122841.md` | The order. |
| `apps/ingestor/src/sgo-request-contract.ts` | NHL joins the leagues whose live collection is limited to the three full-game lines, as its own condition. |
| `apps/ingestor/src/sgo-request-contract.test.ts` | Four NHL tests; NHL leaves the list of leagues with a full request. |
| `apps/ingestor/src/odds-history-schedule.test.ts` | One test stored an NHL prop as sample data. It now uses MLB. |

No migration, setting, deployment or delivery change.

## SHA Binding

Merge SHA: 7161791535b0c16afd5da089545b15a8832217cc
PR: https://github.com/griff843/Unit-Talk-v2/pull/2069
