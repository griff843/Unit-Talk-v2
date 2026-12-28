# Diff summary: WORK-2026122713

Verified source commit: `810564b063a156101200957bf8651becf6f9e22e`. Ingestor code and tests: 2 files, 50 insertions. The order, lane records and this proof are not counted.

| File | Change |
|---|---|
| `.ops/work/WORK-2026122713.md` | The order. |
| `apps/ingestor/src/ingest-league.ts` | The archive call for a live results reply passes a zero size limit, so `raw_payloads` gets the existing summary instead of the whole reply. A backfill keeps the usual limit. |
| `apps/ingestor/src/ingestor.test.ts` | One new test. |

No migration, setting, deployment or delivery change.

## SHA Binding

Merge SHA: 063bb6f78be58efb5f75333e39c6d4415be7dcb3
PR: https://github.com/griff843/Unit-Talk-v2/pull/2065
