# Diff summary: WORK-2026121531

The existing staging journey proof now starts from odds. Before, it saved no prices and computed no CLV.

**Not finished.** Objectives 4 (closing recovery) and 9 (stale close) are on hold until their product fix is on `main`. This pull request stays a draft until both pass.

| File | Change |
|---|---|
| `scripts/ops/track-only/sgo-journey-proof.ts` | Fixture odds, a stand-in for SGO that records each request, and the run from odds to CLV through the real ingestion, submission and grading code. |
| `scripts/ops/track-only/sgo-journey-staging.t1-proof.test.ts` | 15 new tests in the existing suite. The 7 older tests are unchanged. |
| `docs/06_status/proof/WORK-2026121531/**` | This proof. |

No `apps/**` or `packages/**` source changed. No suite, migration or workflow was added.

## SHA Binding

Merge SHA: pending merge
Verified source SHA: 945550b6fdfdb68c38594ad639b775459cb2c707
PR: pending
