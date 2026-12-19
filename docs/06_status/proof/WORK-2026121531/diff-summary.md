# Diff summary: WORK-2026121531

The existing staging journey proof now starts from odds. Before, it saved no prices and computed no CLV.

**Not finished.** Objectives 4 (closing recovery) and 9 (stale close) are on hold and untested until their product fix is on `main`. The order amended on 2026-12-18 lets this pull request merge with them recorded that way. They are tested in a later check, after WORK-2026121554 merges.

| File | Change |
|---|---|
| `scripts/ops/track-only/sgo-journey-proof.ts` | Fixture odds, a stand-in for SGO that records each request, and the run from odds to CLV through the real ingestion, submission and grading code. |
| `scripts/ops/track-only/sgo-journey-staging.t1-proof.test.ts` | 15 new tests in the existing suite. The 7 older tests are unchanged. |
| `docs/06_status/proof/WORK-2026121531/**` | This proof. |

No `apps/**` or `packages/**` source changed. No suite, migration or workflow was added.

## SHA Binding

Merge SHA: a6f850f37b3555292cb03ae5a357a415d454f766
Verified source SHA: f8639b184054bf56c612d1534134515ce90440fa
PR: https://github.com/griff843/Unit-Talk-v2/pull/1951
