# PROOF: WORK-2026121994

MERGE_SHA: pending merge

Issue: WORK-2026121994
Tier: T2
Verified source commit: cd97e595da41784f68b9d83c3795d09b2c0e8332

## ASSERTIONS:

- [x] Original cleanup spent most of its time deleting system runs in both disposable databases.
- [x] Deleting price rows first preserved the filters and left both run deletions below 30 seconds.
- [x] AC10 checked all three remaining counts after cleanup on both databases.

## EVIDENCE:

## Measured results for [Unit Talk #1988](https://github.com/griff843/Unit-Talk-v2/pull/1988)

[Original order](https://github.com/griff843/Unit-Talk-v2/actions/runs/50541886415) at 324394c241833b81ad2c0fa18d270e30f434beb4 and [prices first](https://github.com/griff843/Unit-Talk-v2/actions/runs/50543527244) at cd97e595da41784f68b9d83c3795d09b2c0e8332 both passed CI. Times below are seconds from the disposable database logs.

| AC10 run | Test before → after | Run deletion before → after | Unmeasured before → after | Leftover prices, runs, events after |
| --- | ---: | ---: | ---: | --- |
| Fresh | 286.524 → 69.239 | 232.564 → 26.004 | 0.300 → 0.423 | 0, 0, 0 |
| Upgraded | 308.596 → 57.661 | 258.326 → 22.835 | 0.380 → 0.316 | 0, 0, 0 |
| Population | 351.952 → 164.555 | unavailable | 309.216 → 134.841 | unavailable |

The unmeasured time is the test duration less every recorded phase including cleanup. The production revision used for population lacks the new timers. Its change is runner variation, excluded from the claimed savings. No deployment took place.

Fresh and upgraded AC10 passed with 662,400 evening rows each and all original assertions. The two jobs run concurrently. The post-upgrade AC10 saved 251 seconds in this pair. Total workflow duration changed from 16m02s to 7m45s, including a 187-second drop in the unchanged population test. These observations do not guarantee future run times. The 30-second deletion target needs manual inspection on each candidate.

Use the eventual squash merge of #1988 as the boundary for the parallel CI 20-run comparison. Keep the samples before and after it separate. No merge has occurred at measurement time.

## Verification

- Preflight passed 39 checks. Claude PM reviewed the source revision and confirmed the baseline.
- Ubuntu Node 22.24.0 ran pnpm verify on each code revision. The static stage passed including pnpm type-check and pnpm test. The command then exited 1 because ci:assert-staging rejected the credential-free local target. The work order excludes staging and production. No live database was contacted locally.
- pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD passed on each code revision with no matching rules.
- The hosted CI workflow ran the database tests on both heads. Separate merge checks and owner approval are still required.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1988
