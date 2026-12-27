# Diff summary: WORK-2026122511

Verified source commit: `6be85d9e0d527c48a29120b76d3995c7c7decd9c`.

Figures from `git diff --shortstat <merge base with main>...6be85d9e0 -- . ':!docs/06_status' ':!.ops'`: 8 files changed, 893 insertions(+), 74 deletions(-). Scope of this figure: code and tests only, without the lane records and this proof.

| File | Change |
|---|---|
| `apps/api/src/clv-service.ts` | A full-game moneyline or spread is looked up under SGO's own market name, one row per game. The pick's side is its team's home or away role. For the away team the stored spread line is turned round before it is compared. Only SGO's own price can be the close: when the lookup answers with another feed's row, the trusted window is read again and only SGO's rows are considered. |
| `apps/api/src/grading-service.ts` | Three existing functions are exported so CLV uses grading's own rules for team and game. Their code is unchanged. The grading pass also accepts the closing-price reader. |
| `apps/api/src/settlement-service.ts` | Automatic grading passes the team's home or away role to CLV. Graded, hand-settled and corrected picks all pass the closing-price reader. |
| `apps/api/src/clv-service.test.ts`, `apps/api/src/grading-service.test.ts` | Thirteen new tests, six of them for provider isolation. |
| `apps/api/src/t1-proof-work-2026121518-closing-price-live.test.ts` | New live test: both markets, both teams, graded and looked up by hand. A second new live test saves another feed's prices under SGO's key and compares the database with memory. |
| `scripts/ops/track-only/sgo-journey-proof.ts`, `scripts/ops/track-only/sgo-journey-staging.t1-proof.test.ts` | The journey also saves away, home and moved spread picks and checks their closing price. |

No migration, data change, provider call, deploy or member post.

## SHA Binding

Merge SHA: 308f8dbfa1e510d158bf12ae0dcbf2a9dd85092c
Verified source commit: 6be85d9e0d527c48a29120b76d3995c7c7decd9c
PR: https://github.com/griff843/Unit-Talk-v2/pull/2057
