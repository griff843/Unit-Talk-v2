# Diff summary: WORK-2026121526

Verified source commit: `21d4197d20622388ea9219e73528907c8eef6458` (tree `2a709b6a34c8aaa4f2d698401699f32fe1ebc424`), on main `5859e64572a52a56cbede08817e246ca046177a3`.

No result notice or recap posts while its delivery switch is off; grading never leaves a pick settled without a result; a result entered after a manual review is saved; NHL and NFL bets settle correctly. WORK-2026121529 and WORK-2026121535 are folded in. No database change, no deploy, no switch change.

## Commits

`git log --oneline 5859e6457..21d4197d2`, oldest last:

| Commit | What | Patch, sha256 |
|---|---|---|
| `21d4197d2` | the recap card test sorts rows by key even when a key is missing | `WORK-2026121526-recap-card-test-sort-v2-PROPOSED.patch`, `007bbb8bd4c1bb98a33e718992646acbd822118cb4ad1b8ec4c9c7965f039096` |
| `bd6a87ad9` | the recap card test compares rows in a fixed order | `WORK-2026121526-recap-card-test-sort-PROPOSED.patch`, `a8151df1629e351db03c5bc725e2d607cee717fdd9150f2f7aa3c3a33666d9c4` |
| `26231bc81` | recap card fixture | `WORK-2026121526-recap-card-fixture.patch`, `4f12ffef1a9d6dd9306436a13c3c17b717bc436b163153d70c1d4d7a8a3434b3` |
| `b37e243a6` | NHL goals props settle on goals (C v2, `--3way`) | `WORK-2026121526-C-nhl-goals-v2.patch`, `5d50ed18bbb6ad4f747363cbc2fe3da0e3f75b67694ccc2f97538bfba7d7f367` |
| `e0be47def` | NFL and NHL prop names match their markets (B v2, `--3way`) | `WORK-2026121526-B-nfl-nhl-prop-names-v2.patch`, `3f436f79616876e72c46bc78831a7cba732f5d6c57d703b1c2df36df77953b90` |
| `ad9c0d59d` | NHL shootouts settle correctly (A) | `WORK-2026121526-A-nhl-shootouts.patch`, `347c1e593308ca9b485e8f6098cd7ca236dbc2b2960ba478a7530144d855a639` |
| `cd257d3f0` | recap service reads settled results (recap-service v2) | `WORK-2026121526-recap-service-v2.patch`, `995221881c1b00d50b783be3325d19d222e7d87a0a5a781e435ba3f25fec8181` |
| `d236bfc28` | settlement races, reviews and delivery switches | `COMBINED-1526-1529-1535.patch`, `90ff571c57aa06c2427381aef4a61ae4add34df9ee3209ebe38b2efe63207dbd`, applied with `--exclude=apps/api/src/recap-service.ts` |
| `e6e92c02b`, `ee230797d` | lane manifest and order | order sha256 `f762c2332cea378852cd1f7d3be18e93caf06c2776394969f039795409cc6c31` |

Each patch matched its approved sha256 before it was applied. B and C were written before #1959 changed the same files. They were applied with `git apply --3way`, nothing was left unmerged, and the `+`/`-` lines of each commit hash the same as the approved patch: B `9d7ca8c247427a7e`, C `0b61a027af9a1a32`. The two test-sort commits were approved by the PM on 2026-12-18 after the CI failures described in `verification.md`.

The PM rebuilt the branch independently from the approved files on `5859e6457` and reported the same result as `bd6a87ad9`, apart from the lane's own files.

## Files changed

Scope of the figures: code and tests only, excluding `docs/06_status/**` and `.ops/**`. Command: `git diff --stat 5859e6457 21d4197d2 -- apps packages`.

```text
 apps/api/src/clv-service.test.ts                                    | 127 +++++++++++
 apps/api/src/clv-service.ts                                         |  13 +-
 apps/api/src/grading-service.test.ts                                | 364 ++++++++++++++++++++++++++++-
 apps/api/src/grading-service.ts                                     |  70 +++---
 apps/api/src/human-capper-recap-gate.ts                             | 163 ++++++++++++-
 apps/api/src/member-performance-service.test.ts                     |  20 ++
 apps/api/src/member-performance-service.ts                          |  13 +-
 apps/api/src/recap-card-cases.ts                                    |  35 ++-
 apps/api/src/recap-scheduler.ts                                     |  12 +-
 apps/api/src/recap-service.test.ts                                  | 418 +++++++++++++++++++++++++++++++++-
 apps/api/src/recap-service.ts                                       | 182 +++++++++------
 apps/api/src/server.test.ts                                         |  10 +
 apps/api/src/settlement-service.test.ts                             | 117 ++++++++++
 apps/api/src/settlement-service.ts                                  | 294 +++++++++++++++++-------
 apps/api/src/t1-proof-utv2-1886-settlement-batch.test.ts            | 127 +++++++++++
 apps/api/src/t1-proof-utv2-1923-human-capper-delivery.test.ts       |   9 +
 apps/api/src/t1-proof-utv2-1951-settlement-recap-provenance.test.ts | 139 +++++++++++
 apps/api/src/t1-proof-utv2-845.test.ts                              |  16 +-
 apps/ingestor/src/results-resolver.test.ts                          | 104 ++++++++-
 apps/ingestor/src/results-resolver.ts                               |  42 +++-
 apps/ingestor/src/sgo-fetcher.ts                                    |  16 ++
 apps/smart-form/e2e/phase-one.spec.ts                               |   4 +-
 packages/domain/src/market-key.test.ts                              |   8 +-
 packages/domain/src/market-key.ts                                   |  18 +-
 24 files changed, 2092 insertions(+), 229 deletions(-)
```

Every other changed path is the lane's own: `.ops/work/WORK-2026121526.md`, `.ops/sync/WORK-2026121526.yml`, `docs/06_status/lanes/WORK-2026121526.json` and this proof folder. No migration, SQL or `supabase/` file is changed.

## Not in this change

- No deploy, no switch change, no schema or data change, no production read.
- Results stay off. NHL can't be collected while results are on until one real shootout game and one overtime game have been read and confirm NHL-AC1; NFL needs the same kind of check.

## Merge SHA Binding

Verified source commit: 21d4197d20622388ea9219e73528907c8eef6458
Merge SHA: b8e6b06a78428aebfae41d8c29cc9497287dc84f
PR: https://github.com/griff843/Unit-Talk-v2/pull/1976
