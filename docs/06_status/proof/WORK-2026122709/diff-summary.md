# Diff summary: WORK-2026122709

Verified source commit: `6743f3c7aff4c7cb8338ff336b0f40b5917026d5`. Ingestor code and tests: 3 files, 207 insertions, 6 deletions. The order, lane records and this proof are not counted.

| File | Change |
|---|---|
| `.ops/work/WORK-2026122709.md` | The order. |
| `apps/ingestor/src/sgo-request-contract.ts` | A list of leagues limited to game lines, holding only NFL. A live request for such a league names the full-game moneyline, spread and total, both sides. A check that refuses any other price. |
| `apps/ingestor/src/ingest-league.ts` | Applies that check before prices are stored. For NFL, `raw_payloads` and `odds_snapshots` get the existing summary instead of the raw reply. |
| `apps/ingestor/src/sgo-request-contract.test.ts` | Four new tests. |

No migration, setting, deployment or delivery change.

## SHA Binding

Merge SHA: 90a97115898aa60cf3cf8fa3ede8cc46d7b76096
PR: https://github.com/griff843/Unit-Talk-v2/pull/2062
