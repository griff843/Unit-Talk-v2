# PROOF: WORK-2026122921

MERGE_SHA: ece481700bd0d31ffe7e9b4370aae47cc2d0a06f

Issue: WORK-2026122921
Tier: T2
result: pass

Verified source 02fc346651f8131b24814af5d928b0439ae1ab91 against main 79a1e97535330486f444a554d009434a5f0d2479. [Draft PR #2074](https://github.com/griff843/Unit-Talk-v2/pull/2074). Later commits change only the lane, sync and proof records.

## ASSERTIONS:

- [x] A pick whose game is final but has no score is named with that reason, and one alert is sent per check. Unit test, and a test that runs the real script.
- [x] A settled pick, and a pick whose game started less than 12 hours ago, are never named. Unit tests.
- [x] Posted, awaiting-approval and Track Only picks are all read, past 1,000 rows. Unit test with a stand-in reader.
- [x] No grading run, a stopped grader, a failed run and an unreadable database still alert. Unit tests, and the real script for the unreadable database.
- [x] The script prints no selection, game or pick id, whether or not the message could be sent. Test that runs the real script against a stand-in database and channel.
- [x] A quiet day passes, and `parked` posture is unchanged. Unit tests.
- [ ] **After merge:** the daily check reads the real open picks and the ops channel receives the message. Not checked, and not claimed.

## EVIDENCE:

CI on the verified source, job [pr-static](https://github.com/griff843/Unit-Talk-v2/actions/runs/52425869011/job/162173087683):

```text
scripts/grading-alert-evaluate.test.ts   28 tests, 28 pass
every other test in the job              0 fail
verify                                   pass
disposable database jobs                 4 of 4 pass
```

On the owner's PC:

```text
eslint on the four scripts               exit 0
R-level verdict: PASS (no rule matched)
```

## Verification

- `pnpm test`, `pnpm type-check` and `pnpm lint` ran in CI on the verified source, and `verify` passed.
- `pnpm verify` was not run in full on the owner's PC for this change.
- `pnpm exec eslint` on the four scripts passed locally.
- `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` passed locally.

Not done:

- The test file was not run on the owner's PC. It starts the real check script, whose settings loader can fill an empty value from the local settings file.
- The work order's disposable-database pass (a grading run that leaves picks open, then this check) was not run by this lane. The CI database jobs do not cover it.
- No run against staging, production or the real ops channel.

## Merge SHA Binding

Merge SHA: `ece481700bd0d31ffe7e9b4370aae47cc2d0a06f`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2074
