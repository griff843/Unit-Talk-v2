# Diff summary: WORK-2026122511

Verified source commit: `7c7596394785275078619136d397e5e354fb7c3e`.

Figures from `git diff --shortstat <merge base with main>...7c7596394 -- . ':!docs/06_status' ':!.ops'`: 8 files changed, 528 insertions(+), 60 deletions(-). Scope of this figure: code and tests only, without the lane records and this proof.

| File | Change |
|---|---|
| `apps/api/src/clv-service.ts` | A full-game moneyline or spread is looked up under SGO's own market name, one row per game. The pick's side is its team's home or away role. For the away team the stored spread line is turned round before it is compared. |
| `apps/api/src/grading-service.ts` | Three existing functions are exported so CLV uses grading's own rules for team and game. Their code is unchanged. |
| `apps/api/src/settlement-service.ts` | Automatic grading passes the team's home or away role to CLV. |
| `apps/api/src/clv-service.test.ts`, `apps/api/src/grading-service.test.ts` | Seven new tests. |
| `apps/api/src/t1-proof-work-2026121518-closing-price-live.test.ts` | New live test: both markets, both teams, graded and looked up by hand. |
| `scripts/ops/track-only/sgo-journey-proof.ts`, `scripts/ops/track-only/sgo-journey-staging.t1-proof.test.ts` | The journey also saves away, home and moved spread picks and checks their closing price. |

No migration, data change, provider call, deploy or member post.

## SHA Binding

Merge SHA: pending merge
Verified source commit: 7c7596394785275078619136d397e5e354fb7c3e
PR: https://github.com/griff843/Unit-Talk-v2/pull/2057
