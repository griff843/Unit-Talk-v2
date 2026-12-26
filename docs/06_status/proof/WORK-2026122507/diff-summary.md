# Diff summary: WORK-2026122507

Verified source commit: `56b14b016e3ca9ac023bc950425ccf3f53cc9c44`.

Figures from `git diff --shortstat <merge base with main>...56b14b016 -- . ':!docs/06_status' ':!.ops'`: 3 files changed, 183 insertions(+), 70 deletions(-). Scope of this figure: code and tests only, without the lane records and this proof.

| File | Change |
|---|---|
| `packages/db/src/runtime-repositories.ts` | The event price reader follows the primary key page by page, 1,000 rows at a time, until an empty page, for at most 10 pages of each kind (game prices and player prices). After a non-empty tenth page it reads one more key, and only that key marks the event partial. The feed ids of an event are looked up in requests of at most 4,000 URL bytes. |
| `packages/db/src/provider-offer-readers.test.ts` | New tests for a game larger than one page and for more feed ids than one URL holds; the page ceiling is tested at, just under and just over the limit, for both kinds of price. |
| `apps/api/src/t1-proof-work-2026110705-provider-offer-reader-live.test.ts` | The 1,050-price game must now come back whole. The pick test adds 1,050 player prices with one shared timestamp ahead of the two players it picks, so both picks come from past the first page. |

No migration, index, data change, provider call, deploy or member post.

## SHA Binding

Merge SHA: a3dc1bcbac9998e07eb62677d45dfe112f227098
Verified source commit: 56b14b016e3ca9ac023bc950425ccf3f53cc9c44
PR: https://github.com/griff843/Unit-Talk-v2/pull/2055
