# Diff summary: WORK-2026122508

Verified source commit: `31722e3d5c3acd72cec04797f3e4204a852b294a`. Ingestor code and tests: 2 files, 36 insertions, 2 deletions. Lane records and this proof are not counted.

| File | Change |
|---|---|
| `.ops/work/WORK-2026122508.md` | The order. |
| `apps/ingestor/src/sgo-fetcher.ts` | Reads the feed's `LA_CLIPPERS_NBA` as our catalog's `LOS_ANGELES_CLIPPERS_NBA`, for the team and for its players. Every other id is kept as sent. |
| `apps/ingestor/src/ingestor.test.ts` | One test: the Clippers team and player get the catalog id, and the other team and player keep theirs. |

No API, database, migration or delivery change. No stored data is changed.

## SHA Binding

Merge SHA: af56d0637de258ecfca0a317b240e0de03477835
PR: https://github.com/griff843/Unit-Talk-v2/pull/2053
