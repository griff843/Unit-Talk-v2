# Diff summary: WORK-2026122509

Verified source commit: `33d70f49f482bbdc0e05dbd32f760a30a0c2383c`.

Figures from `git diff --stat <merge base with main>...33d70f49f -- . ':!docs/06_status' ':!.ops'`: 3 files, 227 insertions, 23 deletions. Scope of this figure: code and tests only, without the lane records and this proof.

| File | Change |
|---|---|
| `packages/db/src/runtime-repositories.ts` | An SGO price whose feed id is exactly that of one of the event's players now carries that player's id and name, with or without an alias. A player alias that holds only `participant_id` is used when it names one of the event's players. An id that also has a team or other non-player alias, and a price from another provider, resolve as before. One more column is read from `provider_entity_aliases`. |
| `packages/db/src/provider-offer-readers.test.ts` | Two new tests over a whole event read: six player cases, and seven team, other and foreign cases that must resolve as before, in both alias orders. |
| `apps/api/src/t1-proof-work-2026110705-provider-offer-reader-live.test.ts` | The existing live test now also stores two player prices, one player with no alias and one whose alias has only `participant_id`, and saves a Track Only pick from each. |

No migration, data change, provider call, deploy or member post.

## SHA Binding

Merge SHA: a6d4e29f82c9b1b54b13ecd28c8ea5904f541208
Verified source commit: 33d70f49f482bbdc0e05dbd32f760a30a0c2383c
PR: https://github.com/griff843/Unit-Talk-v2/pull/2052
