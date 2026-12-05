# Diff summary: WORK-2026120302

The CLV market-mismatch diagnostic read every `sgo` row in `provider_offer_history`. That table is partitioned by day, so the read planned against every partition. It now reads only this event's offers, in a window that ends at the event start. Postgres can then prune partitions when it plans the query.

| File | Change |
|---|---|
| `apps/api/src/clv-service.ts` | `findMarketMismatchCandidates` passes `{ providerEventId, snapshotAtOrAfter: eventStart - 30d, snapshotAtOrBefore: eventStart }` to `listByProvider('sgo', …)`. It returns `[]` when the event start can't be parsed. (+20/-1) |
| `apps/api/src/clv-service.test.ts` | New test: "market-mismatch diagnostic reads only the event-scoped, partition-prunable offer window". (+136) |
| `packages/db/src/repositories.ts` | New `ProviderOfferEventScope` type. `listByProvider(providerKey, scope?)` takes an optional scope, and the unscoped behaviour is unchanged. (+17/-1) |
| `packages/db/src/runtime-repositories.ts` | In-memory and Supabase `listByProvider` apply `provider_event_id` plus inclusive `snapshot_at` bounds when a scope is given. (+31/-9) |
| `.ops/work/WORK-2026120302.md` | Work order. (+43) |
| `docs/06_status/lanes/WORK-2026120302.json`, `.ops/sync/WORK-2026120302.yml` | Lane registry from `ops:lane-start` and `ops:lane-link-pr`. |
| `docs/06_status/proof/WORK-2026120302/*` | This proof bundle. |

## Why it matters

`runtime-repositories.ts` raises "Failed to list provider offers" from only two methods: `listByProvider` (line 5841 on main) and `listAll` (line 5896). In non-test code on main, the only caller of either is `apps/api/src/clv-service.ts:867`, `providerOffers.listByProvider('sgo')`. The market-mismatch diagnostic runs that call during grading. The Track Only settlement proof on PR #1875 (job 145704490171, failing assertion at line 329, `grade.errors === 0`) hit this: 8 picks graded and 1 errored with `Failed to list provider offers: canceling statement due to statement timeout`.

## SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1877
