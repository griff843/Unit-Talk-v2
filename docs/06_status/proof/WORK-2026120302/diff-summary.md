# Diff summary: WORK-2026120302

`logMarketMismatchIfNeeded` (the CLV market-mismatch diagnostic) read every `sgo` row in `provider_offer_history`. That table is partitioned by day, so the read planned against every partition. It now reads only this event's offers, in a 30-day window ending at the event start. Postgres can then prune partitions when it plans the query.

| File | Change |
|---|---|
| `apps/api/src/clv-service.ts` | `logMarketMismatchIfNeeded` passes `{ providerEventId, snapshotAtOrAfter: eventStart - 30d, snapshotAtOrBefore: eventStart }` to `listByProvider('sgo', …)`, with both bounds normalized through `Date#toISOString()`. It returns `[]` when the event start can't be parsed. The existing in-memory `snapshot_at <= eventStartTime` filter still runs afterward. |
| `apps/api/src/clv-service.test.ts` | Pins the exact scope passed, and an offer 31 days before start exercises the lower bound. In-memory `listByProvider` scope tests cover: both bounds inclusive, rows outside the window excluded, other event excluded, null `snapshot_at` excluded, and bounds in a `-04:00` offset compared as instants. |
| `packages/db/src/repositories.ts` | New `ProviderOfferEventScope` type with its own doc. `listByProvider(providerKey, scope?)` takes an optional scope, and the unscoped behaviour is unchanged. The existing doc stays attached to `ScopedProviderOfferLookup`. |
| `packages/db/src/runtime-repositories.ts` | In-memory and Supabase `listByProvider` apply `provider_event_id` plus inclusive `snapshot_at` bounds when a scope is given. |
| `.ops/work/WORK-2026120302.md` | Work order. |
| `docs/06_status/lanes/WORK-2026120302.json`, `.ops/sync/WORK-2026120302.yml` | Lane registry from `ops:lane-start` and `ops:lane-link-pr`. |
| `docs/06_status/proof/WORK-2026120302/*` | This proof bundle. |

## Why it matters

`runtime-repositories.ts` raises "Failed to list provider offers" from only two methods: `listByProvider` (line 5841 on main) and `listAll` (line 5896). In non-test code on main, the only caller of either is `apps/api/src/clv-service.ts:867`, `providerOffers.listByProvider('sgo')` in `logMarketMismatchIfNeeded`, which grading runs. The Track Only settlement proof on PR #1875 (job 145704490171, failing assertion at line 329, `grade.errors === 0`) hit this: 8 picks graded and 1 errored with `Failed to list provider offers: canceling statement due to statement timeout`.

## Behavior change disclosed

CLV values, settlement results and grading are unchanged. The market-mismatch diagnostic used to return `[]` almost every time: the unscoped read hit PostgREST's 1,000-row `max_rows` cap newest-first, so it rarely contained the pick's event. With the scoped read, `clvAvailableMarkets` will now hold the real list. That field is in the settlement payload (`apps/api/src/settlement-service.ts:1067`) and on the Command Center pick page (`apps/command-center/src/app/picks/[id]/page.tsx`). This is diagnostic data only.

## SHA Binding

Merge SHA: ddc05b23338db5a127de4960fdbf149dd113e372
PR: https://github.com/griff843/Unit-Talk-v2/pull/1877
