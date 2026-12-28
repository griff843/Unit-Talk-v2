# Diff summary: WORK-2026122716

Verified source commit: `45eb2163e9586212d172cfd2b778dab3daac57cf`.

Figures from `git diff --stat` against main at 5e2876da3, code and tests only, without the lane records and this proof: 3 files, 351 insertions, 60 deletions.

| File | Change |
|---|---|
| `packages/db/src/runtime-repositories.ts` | Listing a day's games reads only the home and away links. Participant, team alias and player assignment lookups are split so each id list fits a URL. Game links are read in ordered pages. A request that fails still raises the same error. |
| `packages/db/src/canonical-reference-schema.test.ts` | Seven new tests that send real client URLs to a stand-in that refuses a long URL and caps a response at 1,000 rows. |
| `apps/api/src/t1-proof-utv2-1842-fallback-event-gate.test.ts` | One new live test: thirteen NFL games with 90 players each on a real database. It first shows that one URL holding every id is refused, then lists, searches and opens a game, and removes its rows. |

No migration, data change, provider call, deploy or member post.

## SHA Binding

Merge SHA: b86226cd548edaca6eaa1f152ff47953d88fb8a4
Verified source commit: 45eb2163e9586212d172cfd2b778dab3daac57cf
PR: https://github.com/griff843/Unit-Talk-v2/pull/2063
