# Diff summary: WORK-2026122402

The product code is unchanged since `580703eeb0d4001fc5edd10ae57a7170e2070ff7`. The verified source commit `d71fdbda734e29528f7eb639ad44649da0f5f810` adds the lane records, one live-database test and its line in the work order.

Figures from `git diff --stat origin/main...HEAD -- . ':!docs/06_status' ':!.ops'`: 8 files, 581 insertions, 75 deletions. Scope of this figure: code and tests only, without the lane records and this proof.

| File | Change |
|---|---|
| `packages/db/src/runtime-repositories.ts` | A participant upsert starts from the stored metadata and applies the keys the caller sent, so keys it did not send stay. A null headshot or logo still keeps the stored one. A move from one known team to another clears the old jersey number unless a jersey is sent (`CLEAR_JERSEY_ON_TEAM_CHANGE`). A name the caller made up does not replace a stored name. The database repository saves a changed row only at the version it read (`xmin`), and reads and merges again if another writer got there first, up to five times, then throws. New rows go in one request; changed rows one request each, eight at a time; unchanged rows are not written. `updateMetadata` follows the same version rule. |
| `packages/db/src/repositories.ts` | One new optional field on `ParticipantUpsertInput` that marks a made-up name, and a corrected comment: a batch is not all-or-none, and calling it again is safe. |
| `apps/ingestor/src/entity-resolver.ts` | The game import sends only `team_external_id`, and only when the feed names a team. It no longer sends null headshot, position and jersey. It marks a name built from the provider id as made up. |
| `apps/ingestor/src/dry-run-repositories.ts` | The dry run follows the same name rule. |
| `apps/ingestor/src/availability-feed.test.ts` | Eight new tests, driven through the real `resolveSgoEntities` or a direct upsert. |
| `packages/db/src/canonical-reference-schema.test.ts` | Four new tests with a second writer between the read and the write. |
| `packages/db/src/grade-result-repository.test.ts` | One existing test changed: it asserted a single bulk write, and now asserts new rows in one request and a stored row only at the version that was read. |
| `apps/ingestor/src/t1-proof-work-2026121528-skipped-prices-live.test.ts` | One new test in an already gated live suite: the real game import and overlapping writers on a real database. |

No migration, data change, provider call, deploy or member post.

## SHA Binding

Merge SHA: c79301ff53efab6e8fe15fcd64e41ff77d0355d7
Verified source commit: d71fdbda734e29528f7eb639ad44649da0f5f810
PR: https://github.com/griff843/Unit-Talk-v2/pull/2036
