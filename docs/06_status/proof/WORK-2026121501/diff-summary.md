# Diff summary: WORK-2026121501

Verified source SHA: 36dad3895b4aedd0cdc19ebd54de766f99c1e007 (later commits touch only `docs/06_status/proof/WORK-2026121501/**`).

| File | Change |
|---|---|
| `apps/ingestor/src/sgo-fetcher.ts` | New `resolveHistoricalLine`. Totals need `open/closeOverUnder`, spreads need `open/closeSpread`. Without the matching line the open or close price is dropped, never paired with the current `row.line`. Moneylines unchanged. |
| `apps/ingestor/src/ingest-league.ts` | New `resolveSgoOpeningFlag`. Explicit provider open always wins; first-seen inference only on live ingest, never on historical backfill, never for a close row, never when the batch has an explicit open for the combination. |
| `apps/ingestor/src/ingestor.test.ts` | 12 tests named `#1936 …`: reproduction (212.5 / 210.5 / 213.5), missing lines, spreads, moneylines, backfill without explicit open, replay, `findOpeningLine` (CLV fallback input), live first-seen, decision table. |
| `.ops/work/WORK-2026121501.md` | Work order. |
| `docs/06_status/lanes/WORK-2026121501.json`, `.ops/sync/WORK-2026121501.yml` | Lane control plane written by `ops:lane-start`. |
| `docs/06_status/proof/WORK-2026121501/**` | This proof. |

No schema, package, workflow, provider-configuration or delivery change.

## SHA Binding

Merge SHA: bcaeede71d124cc06d95e02b39397a35bf22c23a
PR: https://github.com/griff843/Unit-Talk-v2/pull/1937
