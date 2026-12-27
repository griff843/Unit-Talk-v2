# Diff summary: WORK-2026122716

Verified source commit: `6781d41d886abf1e6b6c1cc1c88174ea05ba5547`.

Figures from `git diff --stat` against main at 5e2876da3, code and tests only, without the lane records and this proof: 2 files, 250 insertions, 60 deletions.

| File | Change |
|---|---|
| `packages/db/src/runtime-repositories.ts` | Listing a day's games reads only the home and away links. Participant, team alias and player assignment lookups are split so each id list fits a URL. Game links are read in ordered pages. A request that fails still raises the same error. |
| `packages/db/src/canonical-reference-schema.test.ts` | Seven new tests that send real client URLs to a stand-in that refuses a long URL and caps a response at 1,000 rows. |

No migration, data change, provider call, deploy or member post.

## SHA Binding

Merge SHA: pending merge
Verified source commit: 6781d41d886abf1e6b6c1cc1c88174ea05ba5547
PR: https://github.com/griff843/Unit-Talk-v2/pull/2063
