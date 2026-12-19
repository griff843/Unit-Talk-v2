# Diff summary: WORK-2026121579

Verified source commit: `1868b2e2417439155b4ac05f965a0af16722a47a` (tree `c52262f5faf4c2094a32983558d56704a1483c53`), on main `db2b8165a6d03d1befae518b2b0efb238345e95d`.

Recaps and results: `/recap` works, the monthly posts at 8 PM ET, voids count, corrections are labelled, unauthorized picks never post, and result notices show no closing-line value. No database change, no deploy, no switch change.

## Commits

`git log --oneline db2b8165a..1868b2e24`:

| Commit | What |
|---|---|
| `1868b2e24` | recaps and results: `WORK-2026121579-v2.patch`, sha256 `7203fa4b43e48ca056136a79e9d0c52445cade1f4f119baec4ee6f005a6bd2f3`, applied unchanged with `git apply --index` |
| `862f5e6d4` | lane manifest and sync metadata |
| `86c299895` | order, sha256 `7ba8fe58d6e8293d561dbfe25c70a7fd13d2c045e9b1a1d8fe9b755fcfe65613` |

The patch matched its sha256 before it was applied. The `+`/`-` lines of `1868b2e24` hash the same as the patch's (`8219ebd35f442fa4`).

## Files changed

Scope of the figures: the patch commit only. Command: `git diff --stat 1868b2e24^ 1868b2e24`.

```text
 apps/api/src/grading-service.test.ts                                  | 165 +++++++++++++++++--
 apps/api/src/grading-service.ts                                       |  83 +++++++---
 apps/api/src/human-capper-recap-gate.ts                               |  12 +-
 apps/api/src/member-performance-routes.test.ts                        |  50 +++++-
 apps/api/src/member-performance-service.test.ts                       |  81 ++++++++-
 apps/api/src/member-performance-service.ts                            | 126 ++++++++++++--
 apps/api/src/member-picks.test.ts                                     |  33 ++++
 apps/api/src/recap-card-cases.ts                                      |  13 +-
 apps/api/src/recap-card-step.ts                                       |  20 ++-
 apps/api/src/recap-scheduler.ts                                       |   8 +-
 apps/api/src/recap-service.test.ts                                    | 283 +++++++++++++++++++++++++++++---
 apps/api/src/recap-service.ts                                         | 115 ++++++++++---
 apps/api/src/routes/member-performance.ts                             |  58 ++++++-
 apps/api/src/routes/settlements-query.ts                              |  23 ++-
 apps/api/src/server.ts                                                |   8 +-
 apps/api/src/settlement-correction.ts                                 |  40 +++++
 .../src/t1-proof-work-2026103007-human-capper-delivery-live.test.ts   |  99 ++++++++++-
 apps/discord-bot/src/api-client.ts                                    |   3 +
 apps/discord-bot/src/commands/recap.ts                                |  24 ++-
 apps/discord-bot/src/commands/results.ts                              |  16 +-
 apps/discord-bot/src/discord-bot-foundation.test.ts                   |  39 +++++
 docs/03_product/DISCORD_COMMAND_CATALOG.md                            |   5 +-
 docs/03_product/DISCORD_RECAPS_CHANNEL_CONTRACT.md                    |   2 +-
 docs/05_operations/RECAP_CONTRACT.md                                  |  43 +++--
 24 files changed, 1209 insertions(+), 140 deletions(-)
```

Every other changed path is the lane's own: `.ops/work/WORK-2026121579.md`, `.ops/sync/WORK-2026121579.yml`, `docs/06_status/lanes/WORK-2026121579.json` and this proof folder. No migration, SQL or `supabase/` file is changed.

## Not in this change

- No deploy, no switch change, no schema or data change, no production read, nothing posted.

## Merge SHA Binding

Verified source commit: 1868b2e2417439155b4ac05f965a0af16722a47a
Merge SHA: ac3012b20c389452e13ab3e813a19e32ea74f9ba
PR: https://github.com/griff843/Unit-Talk-v2/pull/1980
