# PROOF: WORK-2026121994

MERGE_SHA: bb8ebcfd3879d2f418fc0f24bd09213b1a8da90c

Issue: WORK-2026121994
Tier: T2
Original reorder source commit: cd97e595da41784f68b9d83c3795d09b2c0e8332

## ASSERTIONS:

- [x] Original cleanup spent most of its time deleting system runs in both disposable databases.
- [x] Deleting price rows first preserved the filters and left both run deletions below 30 seconds in the first comparison only.
- [x] AC10 checked all three remaining counts after cleanup on both databases.

## EVIDENCE:

AC10 cleanup output from [CI run 50582739600](https://github.com/griff843/Unit-Talk-v2/actions/runs/50582739600) at `6a6f27c238cf8f88a6e02e49066ed79405331739`. Times are milliseconds. Both disposable databases retained zero fixture rows.

```text
Fresh install
# {"ac10CleanupMs":{"postponedPrices":12.758056640625,"eveningPrices":1232.346923828125,"vacuum":1059.669921875,"systemRuns":2155.37109375,"events":107.678955078125,"total":4642},"beforeBytes":180387840,"afterBytes":0,"remaining":[0,0,0]}
Upgrade
# {"ac10CleanupMs":{"postponedPrices":5.01806640625,"eveningPrices":1686.662109375,"vacuum":693.0771484375,"systemRuns":2495.060791015625,"events":206.735107421875,"total":5195},"beforeBytes":189038592,"afterBytes":0,"remaining":[0,0,0]}
```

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

[Repeat run](https://github.com/griff843/Unit-Talk-v2/actions/runs/50544456849) at c0bb32e8cf772fff1172be121a62c4188eeac029 passed CI in 11m50s but missed the 30-second target after upgrade. Fresh AC10 took 85.462s including 28.771s deleting runs and 0.416s unmeasured. Upgraded AC10 took 80.215s including 31.153s deleting runs and 0.465s unmeasured. Both reported zero leftover prices, runs and events. Population AC10 took 347.820s.

The PM amendment requires two full runs on the revised test. Check total cleanup including the evening partition vacuum against 24 seconds and run deletion against 30 seconds on both disposable legs.

## Final test code and independent repeat

Claude PM reviewed commit 44bd2cdbafb7faa9672f7e91f0b19c3eb8850243. It runs one ordinary VACUUM on the opted-in disposable evening partition between price deletion and run deletion. [Attempt 1](https://github.com/griff843/Unit-Talk-v2/actions/runs/50546078926/attempts/1) passed in 9m49s and [attempt 2](https://github.com/griff843/Unit-Talk-v2/actions/runs/50546078926/attempts/2) passed in 10m17s on that same commit. Each seeded 662,400 evening rows. Times are seconds. Total cleanup includes VACUUM, startup and leftover queries.

| Attempt and leg | AC10 | Cleanup | VACUUM | Run deletion | Unmeasured | Partition bytes before → after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 fresh | 56.176 | 4.309 | 0.722 | 2.505 | 0.339 | 180355072 → 0 |
| 1 upgraded | 59.857 | 8.123 | 3.679 | 2.464 | 0.306 | 189038592 → 0 |
| 2 fresh | 44.411 | 3.898 | 1.189 | 1.497 | 0.220 | 180338688 → 0 |
| 2 upgraded | 43.966 | 6.100 | 3.152 | 1.465 | 0.245 | 189071360 → 0 |

All four checks returned zero prices, runs and events. Cleanup stayed under 24 seconds and run deletion under 30 seconds. Production-revision population took 246.198s and 279.454s. No change to that code is included. On attempt 2 static checks finished 55 seconds after the upgrade job. End-to-end changes also reflect runner variation. Parallel jobs overlap, so savings cannot be added.

## Verification

- Preflight passed 39 checks. Claude PM reviewed the source revision and confirmed the baseline.
- Ubuntu Node 22.24.0 ran pnpm verify on all three code revisions. The static stage passed including pnpm type-check and pnpm test. The command then exited 1 because ci:assert-staging rejected the credential-free local target. The work order excludes staging and production. No live database was contacted locally.
- pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD passed on all three code revisions with no matching rules.
- The hosted CI workflow ran the database tests on the three code revisions and the reorder repeat. Separate merge checks and owner approval are still required.

## Merge SHA Binding

Merge SHA: `bb8ebcfd3879d2f418fc0f24bd09213b1a8da90c`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1988
