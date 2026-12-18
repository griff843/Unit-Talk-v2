# PROOF: WORK-2026121566

MERGE_SHA: a0a1c2d0f0af5dbe80d128a30e3d9db2fe353fcd
ASSERTIONS: 12
EVIDENCE: docs/06_status/proof/WORK-2026121566/verification.md, docs/06_status/proof/WORK-2026121566/diff-summary.md, docs/06_status/proof/WORK-2026121566/evidence.json

Issue: WORK-2026121566
Tier: T1
result: pass
Verified source commit: 99b6a6db14dae8fd3229de46fbb63ab17ec8e5d0
Hosted staging: NOT RUN
Production: NOT READ OR CHANGED

## Summary

The production deploy now writes the worker's pick card and game thread switches, both off unless Griff turns one on. `UNIT_TALK_PICK_CARDS_ENABLED` is `true` only when its GitHub variable is exactly `true`. `UNIT_TALK_GAME_THREADS_ENABLED` also needs a valid `UNIT_TALK_GAME_THREADS_CHANNEL_ID` secret, which is never printed or handed between jobs. Parked mode turns both off. The production check reads all three settings from the worker twice, and every rollback turns both switches off. No GitHub variable or secret was created, and nothing was deployed.

## ASSERTIONS:

- [x] **AC1, off unless exactly true:** unset, empty, `false`, `TRUE`, ` true`, `1` and `yes` keep the switch off; the last four warn by name. "WORK-2026121566: verify turns each switch on only for exactly true, and warns on an odd value by name", and in both write steps "only the exact words turn a switch on, and only its own lines change".
- [x] **AC2, on:** exactly `true` changes only that switch's line, in both jobs and in every mode but parked. Same write-step test.
- [x] **AC3, parked:** with both variables `true` and a valid channel, both switches are off. "verify turns each switch on alone, hands on no true or false, and parked turns both off", and the write-step test.
- [x] **AC4, threads need a channel:** missing, too short, too long, starting with zero, above the 64-bit limit or not a number all keep threads off with a warning; the limit itself is valid. "verify keeps threads off without a valid channel id, with a warning".
- [x] **AC5, the handover:** a missing, unknown or blanked word means off, and a job whose own channel id is invalid writes threads `false` and channel `0`. "threads stay off and the channel is 0 when this job's own channel id is not valid" (both jobs) and "the switch words are handed from verify to canary to promote, and the channel id only through secrets".
- [x] **AC6, the check after a deploy:** in all four modes, each of the three settings wrongly on, wrongly off, different or missing fails the deploy by either reading alone, and no log line holds the channel id. "the production check passes when the worker has exactly what was asked, in every mode", "the production check fails on each setting wrong, by either reading alone, and never prints the channel id", and "a worker restart during the switch reads is read once more, and a second one fails".
- [x] **AC7, rollback:** duplicate and `export` lines are turned off, missing lines are added, every other line is kept, the file stays mode 600, and the message about the variables is printed. "rollback turns pick cards and game threads off with …" (two cases) and "missing switch lines are added off, after a line with no newline too".
- [x] **AC8, the rollback edit fails:** the file stays whole, every service starts, the rollback completes and the warning is printed, also when the ingestion edit fails too. "when the switch edit fails alone / together with the ingestion edit …" and "the ingestion edit still happens when the switch edit fails, and the other way round".
- [x] **AC9, nothing else changes:** with no variable or secret set, the written file is main's plus exactly three lines, in all four modes and both jobs. Compared once against main `a93c23ace` (below), and pinned by "with nothing set, every mode writes the same file plus exactly three lines, all off".
- [x] **AC10, submission to worker:** "WORK-2026121566: a submitted player prop reaches the worker with participantResolution unchanged".
- [x] **AC11, breakages:** 28 of 28 deliberate breakages made a named test fail (below).
- [x] **`pnpm type-check`, `pnpm verify` and the four database jobs pass**, the last two in this PR's CI.

## EVIDENCE:

### Local, in the lane's worktree (WSL Ubuntu 24.04, commit 99b6a6db14dae8fd3229de46fbb63ab17ec8e5d0)

No database. `local.env` is in the worktree but gitignored, and these tests use stand-ins for `ssh`, `docker` and `curl`.

```text
scripts/ci/deploy-parked-mode.test.ts         # tests 93 # pass 93 # fail 0
scripts/ci/deploy-config-rollback.test.ts     # tests 36 # pass 36 # fail 0
scripts/deploy-check.test.ts                  # tests 8 # pass 8 # fail 0
scripts/ci/staging-path-enforcement.test.ts   # tests 65 # pass 65 # fail 0
scripts/ci/nextjs-deploy-wiring.test.ts       # tests 54 # pass 54 # fail 0
$ npx eslint scripts/ci/deploy-parked-mode.test.ts scripts/ci/deploy-config-rollback.test.ts
eslint rc=0
$ pnpm type-check
type-check rc=0
```

### AC9, once, against real main

Main's and this branch's "Write .env.production to server" steps were each run with stand-ins and no variable or secret set, from `git show a93c23ace:.github/workflows/deploy.yml` and the branch's copy at `dd5b8bc77`. The written file is the same from `dd5b8bc77` to `99b6a6db1`; the second commit only changes a test.

```text
canary   parked             main=50 lines branch=53 lines removed=[] order_kept=True duplicate_names=False -> OK
canary   human-capper       main=50 lines branch=53 lines removed=[] order_kept=True duplicate_names=False -> OK
canary   human-capper-data  main=64 lines branch=67 lines removed=[] order_kept=True duplicate_names=False -> OK
canary   active             main=50 lines branch=53 lines removed=[] order_kept=True duplicate_names=False -> OK
promote  parked             main=50 lines branch=53 lines removed=[] order_kept=True duplicate_names=False -> OK
promote  human-capper       main=50 lines branch=53 lines removed=[] order_kept=True duplicate_names=False -> OK
promote  human-capper-data  main=64 lines branch=67 lines removed=[] order_kept=True duplicate_names=False -> OK
promote  active             main=50 lines branch=53 lines removed=[] order_kept=True duplicate_names=False -> OK
added in every row: UNIT_TALK_PICK_CARDS_ENABLED=false, UNIT_TALK_GAME_THREADS_ENABLED=false, UNIT_TALK_GAME_THREADS_CHANNEL_ID=0
AC9 PASS
```

### AC11, deliberate breakages

Each breakage changed one rule, ran the named test with `npx tsx --test --test-name-pattern`, and restored the file, checked by sha256. 28 of 28 made the named test fail:

- verify: accepting `TRUE` or `1`; no warning for an odd value; parked not turning switches off; the channel rule accepting 16 digits or numbers above the 64-bit limit.
- write steps: accepting any word but `hide`; the cards line always `false`; parked not turning switches off; the channel not checked again, or an invalid one written; a duplicate cards line; an extra unrelated line.
- handover and secrets: `promote` reading the word from `verify` instead of `canary`; the confirm step reading the channel id from a variable.
- production check: cards dropped from the `docker inspect` reading or from the `compose exec` reading; the channel comparison skipped; the channel value printed in an error; parked not expecting both switches off.
- rollback: `export` lines missed; a missing line not added; mode 644; the message about the variables left out; stopping on a failed edit; the edit tied to the ingestion edit; the word WARNING dropped.
- submission to worker: the in-memory outbox dropping `participantResolution`, or changing the player's name (a temporary change in `packages/db/src/runtime-repositories.ts`, restored).

The extra-line breakage was missed by the first version of the test. The line count was then pinned in commit `99b6a6db1`, and that breakage and the duplicate-line one were rerun: both caught. The one-restart rule itself comes from an earlier order, with its own breakages.

### PR CI on 99b6a6db14dae8fd3229de46fbb63ab17ec8e5d0 (run 50125373737)

```text
verify (job 154560456901):                                        success, no "# fail" line above 0
Fresh install + live suites (job 154558187332):                  success, PASS: all 37 gated baseline suites pass on the disposable database
Upgrade from production schema + live suites (job 154558186848): success, PASS: all 37 gated baseline suites pass on the disposable database
Cancellation-recovery drill:                                      success
Upgrade leg catches a breaking migration (mutation):              success
```

In verify's log, 20 tests named "WORK-2026121566: …" report `ok`, including "ok 208 - WORK-2026121566: a submitted player prop reaches the worker with participantResolution unchanged", and none reports `not ok`. The databases are the temporary ones on the runner, not staging or production.

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on 99b6a6db14dae8fd3229de46fbb63ab17ec8e5d0 (run 50125373737), with all four database jobs. It was not run locally. The local commands above ran on the same commit.

## Runtime Verification

This lane changes the deploy workflow, the rollback script and tests. Their behaviour is shown by running the real workflow steps and the real rollback script against stand-ins for `ssh`, `docker` and `curl` on 99b6a6db14dae8fd3229de46fbb63ab17ec8e5d0, and by the submission-to-worker test, which runs the API and worker code in memory. Database evidence is CI run 50125373737 on the same commit. No deploy was dispatched, no GitHub variable or secret was created or read, neither switch was turned on, and neither staging nor production was read or changed.

## Merge SHA Binding

Merge SHA: `a0a1c2d0f0af5dbe80d128a30e3d9db2fe353fcd`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1965
