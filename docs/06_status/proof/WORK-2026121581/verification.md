# PROOF: WORK-2026121581

MERGE_SHA: 988e5d1a2f135f912e9094be01702f2bec6063cb

Issue: WORK-2026121581
Tier: T1
result: pass
Verified source commit: eda26e5e1e6fd2330121019ae8a93d2ffb25da53
Hosted staging: NOT RUN (the live scores suite's time on main is recorded after the merge)
Full test suite: NOT RUN locally (`pnpm verify` runs in PR CI)

## Summary

Grading, closing prices and the scores resolver read a team's or player's games with one `listByIds` call, 100 ids per request, instead of one `findById` per game. Participant links are read in ordered pages, so a team with more links than one response holds keeps all of them. The code is the patch Griff approved for this lane (sha256 `16e6985fdc1e82a3cecc1da6a994616c5ec2c79f727e6c9bdf3954ba7abadf71`), applied unchanged.

## ASSERTIONS:

- [x] For each of the four places, the number of game reads is the same with 2 older games as with 150, and the result is the same. Tests in `grading-service.test.ts`, `clv-service.test.ts`, `odds-api-scores-resolver.test.ts` and `member-performance-read-completeness.test.ts`.
- [x] 719 ids take 8 requests. Order is kept, repeats come back once, and unknown ids are left out. `member-performance-read-completeness.test.ts`.
- [x] A team with 1,001 games keeps all of them, and the three cases in the order's table come out right.
- [x] A same-day game from another feed still blocks a score, even behind 150 older games.
- [x] A failed read of games or of the list stops with an error.
- [x] The dry run still reads its own unsaved games first, and `events.listByIds` is on the list of allowed reads.
- [x] Every existing live suite passes on a real database, on a fresh install and on an upgrade from production's schema: 37 suites, 305 of 305 tests in each.
- [ ] **Each new test fails when its part of the change is taken out:** not rerun in this lane. The order's author reports eight deliberate breakages, each failing a new test, on main `cb9bbb471`. That result is theirs.
- [ ] **Not proven here:** the scores suite's time on main against hosted staging. That is recorded after the merge, next to the 786 to 792 seconds before.

## EVIDENCE:

### Local, in the lane's worktree (WSL Ubuntu 24.04, commit eda26e5e1e6fd2330121019ae8a93d2ffb25da53)

No database. `local.env` is present in the worktree but gitignored; these runs need no connection.

```text
packages/db/src/member-performance-read-completeness.test.ts  # tests 128 # pass 128 # fail 0 # skipped 0
apps/ingestor/src/odds-api-scores-resolver.test.ts            # tests 38 # pass 37 # fail 0 # skipped 0 (1 todo, already on main)
apps/api/src/grading-service.test.ts                          # tests 185 # pass 185 # fail 0 # skipped 0
apps/api/src/clv-service.test.ts                              # tests 57 # pass 57 # fail 0 # skipped 0
apps/api/src/market-universe-materializer.test.ts             # tests 24 # pass 24 # fail 0 # skipped 0
$ npx eslint <the 13 changed .ts files>
eslint ok (13 files)
$ pnpm type-check
rc=0 (63 s)
```

The one to-do test is "14c" in `odds-api-scores-resolver.test.ts`, marked as still to write before this lane.

### Real database: the temporary one on the GitHub runner

PR CI run https://github.com/griff843/Unit-Talk-v2/actions/runs/49986051803, "ephemeral-db-proof", on eda26e5e1e6fd2330121019ae8a93d2ffb25da53. The database is at 127.0.0.1 on the runner (`UNIT_TALK_DB_PROOF_TARGET: ephemeral-loopback`). No staging, production or SGO.

The first attempt at "Fresh install + live suites" failed before any test ran: `failed to set up container networking: driver failed programming external connectivity on endpoint supabase_db_unit-talk-v2`, then `supabase start failed`. Only the failed job was rerun. The rerun passed, and the other three jobs had passed the first time.

```text
Fresh install + live suites (job 154080656654):              success, 37 suites, 305/305 tests
Upgrade from production schema + live suites (job 154080659048): success, 37 suites, 305/305 tests
Cancellation-recovery drill:                                 success
Upgrade leg catches a breaking migration (mutation):         success
[ephemeral-proof] fresh pass    scripts/ops/track-only/odds-api-scores-staging.t1-proof.test.ts (10/10, 3s)
[ephemeral-proof] upgrade pass  scripts/ops/track-only/odds-api-scores-staging.t1-proof.test.ts (10/10, 4s)
```

**About the upgrade leg's setup step:** it fills the database by running the live suites on production's release code (`a6c561b5a`), not on this PR's code. Twelve suites, the scores suite among them, did not pass there ("did not pass on production code"). The job does not count those runs. The 305 of 305 above are this PR's code.

**The scores suite's 3 to 4 seconds is not comparable** with the 786 to 792 seconds before. That was against hosted staging with its full history, and this is a near-empty temporary database. The comparable number comes after the merge.

## Verification

Command: pnpm verify. It runs in this PR's CI on Linux, together with both database jobs, and is not run locally. The local commands and results above are on commit eda26e5e1e6fd2330121019ae8a93d2ffb25da53.

## Runtime Verification

Real-database evidence is the CI run above on eda26e5e1e6fd2330121019ae8a93d2ffb25da53. No service was deployed or restarted, and neither staging nor production was read or changed.

## Merge SHA Binding

Merge SHA: `988e5d1a2f135f912e9094be01702f2bec6063cb`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1959
