# PROOF: WORK-2026121527

MERGE_SHA: 6fc5acada3efef9530f7a5a728ea2eab0aba49cd
ASSERTIONS: 22
EVIDENCE: docs/06_status/proof/WORK-2026121527/verification.md, docs/06_status/proof/WORK-2026121527/diff-summary.md, docs/06_status/proof/WORK-2026121527/runtime-health.json, docs/06_status/proof/WORK-2026121527/evidence.json

Issue: WORK-2026121527
Tier: T1
result: pass
Verified source commit: f75cb083bda00be067cbc0e6e2854e67a219a9b6
Tree: c753d28c56500009207c8613c9ccc1f9d1c6498e
Hosted staging: NOT RUN
Production: NOT READ OR CHANGED. Nothing was deployed. The 512 MB limit takes effect only at a deploy, which needs Griff.

## Summary

The ingestor no longer runs out of memory on a full slate, and every cycle finishes inside its limit. One cycle runs per league, and a person is alerted if one does not stop. Odds history is saved less often for games far from their start, without losing opening, closing or last-before-start prices. If a game's skipped prices cannot be copied, its current offers are kept (not overwritten), it is tried again next poll, and the cycle is recorded as a partial failure until the copy works. The collector's limit is 512 MB in both deploy files.

## Where each piece of evidence comes from

Three kinds, each named per criterion below.

1. **This head, `f75cb083b`:** CI run 50136179855 and local checks run on 2026-12-17 in the lane worktree.
2. **The combined rehearsal (C-AC1),** on tree `13da4e941c614297f60170b14cb2882265efc65f`, which is this head without the warning-text commit. That commit changes one log string in `apps/ingestor/src/odds-history-schedule.ts` (`git diff 871655cc7 f75cb083b --stat`: 1 file, 1 insertion, 1 deletion), so memory and timing are the same. The PM ruled that the run counts with this difference stated.
3. **Evidence from before the lane started,** on earlier trees of the same patches, in the shared notes folder: `WORK-2026121527-RESULTS.md`, `WORK-2026121527-README.md`, `WORK-2026121527-breakages-669cc5cb.txt`, `WORK-2026121527-final-checks-4fc78810.txt`, `WORK-2026121528-slot2-RESULT.md` and `WORK-2026121528-real-db-result.txt`.

## ASSERTIONS:

- [x] **AC1** A corrected score on a fully stored game is recorded once, and the stored result is kept. Test "WORK-2026121512: a changed score keeps the stored result and is recorded once" in `apps/ingestor/src/results-resolver.test.ts`, which passes 32/32 at this head. The breakage "corrected score not compared" is caught by it (`WORK-2026121527-breakages-669cc5cb.txt`).
- [x] **AC2** A partly saved game is finished, and a cancelled game or one with an unknown team or player is never skipped. Test "WORK-2026121527: an unknown player, an unfinished row or a cancelled game is never skipped" in `results-resolver.test.ts`. It catches the breakages "skip ignores missing rows", "skip ignores unknown players" and "skip ignores cancelled" (`WORK-2026121527-breakages-669cc5cb.txt`).
- [x] **AC3** One duplicate or refused result does not cost the rest of its game, and more than 1,000 results are read in full. `packages/db/src/grade-result-repository.test.ts` 9/9 at this head. Breakages caught by named tests, including "a game with more than 1000 results is read in full" and "WORK-2026121527: a refused result does not cost the results after it, in its chunk or a later one" (`WORK-2026121527-breakages-669cc5cb.txt`).
- [x] **AC4** The archive record is the same as before, and in fail-closed mode no price is saved before it. Tests "the archive record is the same whether pages are kept or measured one by one" and "no price is saved when the archive record cannot be stored" in `apps/ingestor/src/raw-payload-collector.test.ts` (12/12 at this head), and `apps/ingestor/src/raw-provider-payload-archive.test.ts` (15/15). Breakages "pages kept over the cap", "body separator lost", "json separator lost", "unarchived disk copy left" and "archive failure ignored" are caught (`WORK-2026121527-breakages-669cc5cb.txt`).
- [x] **AC5** Two cycles for one league never run at once, including the results retry. Tests "WORK-2026121527: the results retry of a league waits for its timed-out cycle" and "WORK-2026121527: a results retry that times out holds its league until it stops"; `apps/ingestor/src/ingestor-loop-resilience.test.ts` 13/13 and `apps/ingestor/src/ingestor-cycle-singleton.test.ts` 4/4 at this head. Breakages "league released while still running" and "repoll overlaps" were caught (`WORK-2026121527-final-checks-4fc78810.txt`, 14 of 14).
- [x] **AC6** A cycle that does not stop alerts a person after twice the limit, and again after each further wait. Breakages "stuck league never alerts", "stuck league alerts once only" and "stuck league not reported while the budget skips cycles" were caught (`WORK-2026121527-final-checks-4fc78810.txt`).
- [x] **AC7** Stored rows match the old code on a slate small enough for it to finish. Every row of every kind matched, apart from the opening flag on 2 of 8,544 price rows. That is an existing fault in `findExistingCombinations`, the same on main (`WORK-2026121527-RESULTS.md`, "Repeated saves and identical rows").
- [x] **AC8** All 16 memory cases passed: four slates, slow and fast database, swap off and on, 512 MB, a quarter core. No failed run, timeout, out-of-memory stop or swap use. The highest peak was 309 MB (MLB, fast database). Source: `WORK-2026121527-RESULTS.md`, image `fix1527g` (tree `85ac0a0f…`).
- [x] **AC9** Breaking the rules behind AC1 to AC6 and AC11 to AC14 makes a named test fail. 62 of 62 on `669cc5cb…`, then the 14 nearest the last changes, 14 of 14, on `4fc78810…`. Four of the 62 hang instead of failing, because each removes a deadline, and are judged by hand. The run's own note explains them.
- [x] **AC10** Runtime proof of AC3 on the disposable database, with no SGO call. The test "WORK-2026121527, real database: one duplicate or refused result does not cost the rest of its game" is in `apps/ingestor/src/t1-proof-work-2026121528-skipped-prices-live.test.ts`, which is in the live suite list. It passed 2/2 in both database jobs of run 50136179855 (fresh install, job 154596222914; upgrade from the production schema, job 154596222898).
- [x] **AC11** If the database stops answering, the cycle is skipped and nothing is counted as an unreadable SGO answer. Test "gate(): a stalled database is cancelled and the cycle is skipped" and its neighbours in `apps/ingestor/src/sgo-usage-budget.test.ts` catch the breakage "unknown write taken as done"; the four deadline breakages hang their tests and were judged by hand (`WORK-2026121527-breakages-669cc5cb.txt`). That file reads the environment, so it was not run locally at this head. CI's verify job ran it: run 50136179855, job 154598433705, passed.
- [x] **AC12** The limit on saved reply files holds for replies written a page at a time, and crash leftovers are deleted. `apps/ingestor/src/raw-payload-collector.test.ts` 12/12 at this head. Breakages "replies being written not counted", "finished reply still reserves space" and "unsaved reply is silent" were caught (`WORK-2026121527-breakages-669cc5cb.txt`).
- [x] **AC13** The team check holds, and a skipped game still reports its teams as known. Tests "WORK-2026121527: a game held for its teams is never skipped, and saves once the link is right" in `results-resolver.test.ts` and "WORK-2026121527: a finished game skipped as already stored still reports its teams as known, and a new unknown team is reported" in `apps/ingestor/src/ingestor.test.ts` (129/129 at this head). Breakages "game held for its teams skipped" and "skipped game does not report its teams" are caught.
- [x] **AC14** A finished cycle records `succeeded`, `eventsCount` and `normalizedCount` (every price), and a timed-out cycle never records `succeeded`. `ingestor-loop-resilience.test.ts` 13/13 at this head. Breakages "timed-out cycle records success", "finished cycle omits its game count", "finished cycle omits its price count" and "only new prices counted" were caught. In the rehearsal, each restarted cycle logged `counts succeeded games=… prices=…`.
- [x] **1528-AC1** A moved start time changes the schedule, and a restart neither loses nor doubles history. Tests "a moved start time changes the schedule from the next poll", "a process restarted before every poll writes exactly the same history" and "after a restart each game is read back from its own last save, so no save is read twice" in `apps/ingestor/src/odds-history-schedule.test.ts` (40/40 at this head). In the rehearsal, after both restarts, "history rows per league (0 = every line recognised): NBA=0 NHL=0 NFL=0" for both rounds.
- [x] **1528-AC2** Thinned and full history give the same closing price. Tests "thinned history gives the same closing price as full history, with opening prices on every poll" and "in 100 random games, thinned and full history give the same closing price" in `odds-history-schedule.test.ts`.
- [x] **1528-AC8b** Breaking the rules behind 1528-AC1, 1528-AC2 and 1528-AC9 makes a named test fail: 70 of 70 (`WORK-2026121528-slot2-RESULT.md`). For the copy-failure fix added in this lane (`a9b281a04`): 8 of 8 breakages caught, run on 2026-12-17 on the v2 code (log `~/ops-backup/2026-12-17/checks-1527/fix/mut3.txt`, script `mut27.py`).
- [x] **1528-AC9** The last price before the start reaches history when a poll fails, brings no offers, or the game leaves the feed early, and one game that cannot be copied never stops the poll. `odds-history-schedule.test.ts` 40/40, including "one game whose skipped prices cannot be copied does not stop the poll, and is tried again", "ingestLeague leaves a game's current offers alone while its skipped prices cannot be copied" and "ingestLeague raises a held game as a partial failure in the cycle status, and clears it once the copy works".
- [x] **1528-AC11b** Runtime proof on the disposable database, with no SGO call: "real database: skipped prices are copied, except from days that are gone, and a refused copy is tried again" passed in both database jobs of run 50136179855. Timings on a local real database (`WORK-2026121528-real-db-result.txt`, tree `88fa033e…`): 15 games reaching the 3-hour mark took 11.5 s; reading known lines of 15 games after a restart took 6.9 s.
- [x] **1528-AC12** A good cycle records `succeeded`, `eventsCount` and `normalizedCount`, counting every price. Same tests as AC14.
- [x] **C-AC1** One rehearsal pass on the combined code at 512 MB with no swap: both cases passed. See Runtime Verification.
- [x] **C-AC2** The ingestor's limit is 512 MB in both deploy files, and the spec's version goes from 3 to 4. `git diff a2e83080d f75cb083b -- deploy/production` changes exactly three lines: `memory: 256m` to `memory: 512m` in `docker-compose.yml`, and `version: 3` to `version: 4` and `memory: 256m` to `memory: 512m` in `topology-spec.yml`. The ingestor's `cpus` stays `'0.25'`, and no other service changes. The highest measured peak is 309 MB (AC8).

## EVIDENCE:

### Local checks at this head, 2026-12-17

Lane worktree at `f75cb083b`, Ubuntu on WSL, Node 22. Only tests that do not read the environment were run here.

```text
rc=0 # tests 24 # pass 24 # fail 0  apps/api/src/market-universe-materializer.test.ts
rc=0 # tests 18 # pass 18 # fail 0  apps/api/src/pick-asset-resolver.test.ts
rc=0 # tests 13 # pass 13 # fail 0  apps/ingestor/src/entity-resolver.test.ts
rc=0 # tests 13 # pass 13 # fail 0  apps/ingestor/src/ingestor-loop-resilience.test.ts
rc=0 # tests 129 # pass 129 # fail 0  apps/ingestor/src/ingestor.test.ts
rc=0 # tests 38 # pass 37 # fail 0 # todo 1  apps/ingestor/src/odds-api-scores-resolver.test.ts
rc=0 # tests 40 # pass 40 # fail 0  apps/ingestor/src/odds-history-schedule.test.ts
rc=0 # tests 12 # pass 12 # fail 0  apps/ingestor/src/raw-payload-collector.test.ts
rc=0 # tests 32 # pass 32 # fail 0  apps/ingestor/src/results-resolver.test.ts
rc=0 # tests 9 # pass 9 # fail 0  packages/db/src/grade-result-repository.test.ts
rc=0 # tests 22 # pass 22 # fail 0  packages/db/src/provider-offer-repository.test.ts
rc=0 # tests 5 # pass 5 # fail 0  apps/ingestor/src/ingest-league-timeout.test.ts
rc=0 # tests 6 # pass 6 # fail 0  apps/ingestor/src/ingest-fail-closed.test.ts
rc=0 # tests 4 # pass 4 # fail 0  apps/ingestor/src/ingestor-cycle-singleton.test.ts
rc=0 # tests 15 # pass 15 # fail 0  apps/ingestor/src/raw-provider-payload-archive.test.ts
rc=0 # tests 8 # pass 8 # fail 0  scripts/ci/temp-workspace-cleanup-guard.test.ts
eslint rc=0 on 29 files (every changed .ts file)
type-check rc=0 (pnpm type-check)
```

Not run locally, because they read the environment: `apps/ingestor/src/sgo-usage-budget.test.ts` and `apps/api/src/t1-proof-utv2-1886-settlement-batch.test.ts`. CI runs them.

### CI at this head: run 50136179855

https://github.com/griff843/Unit-Talk-v2/actions/runs/50136179855. CI tested `f75cb083b` merged into main `a2e83080d`.

- `verify` (job 154598433705): passed. Its test groups add up to 10,427 tests: 10,407 pass, 0 fail, 19 skipped, 1 todo. The step that exits 1 inside it is the advisory `pnpm audit` step, which does not fail the job.
- `ephemeral-db-proof / Fresh install + live suites` (job 154596222914): passed. "PASS: all 38 gated baseline suites pass on the disposable database." The 1527/1528 live file: `fresh pass apps/ingestor/src/t1-proof-work-2026121528-skipped-prices-live.test.ts (2/2, 1s)`.
- `ephemeral-db-proof / Upgrade from production schema + live suites` (job 154596222898): passed. 38 of 38. The live file: `upgrade pass … (2/2, 1s)`.
- `P0 Protocol`: passed.

The earlier head `871655cc7` failed both database jobs on one assertion: the live test checks the copy warning's text, which `a9b281a04` had reworded. `f75cb083b` puts the original text back.

## Verification

Command: pnpm verify

`pnpm verify` was not run on this laptop: the lane worktree holds `local.env` with live staging settings, and the standing rule is never to run it there. CI's required `verify` job runs `pnpm verify:static`, including the full test run, on this head. It passed (above). Run locally: the focused tests, `pnpm type-check` and eslint above.

## Runtime Verification

### C-AC1: combined rehearsal, 2026-12-17

- **Setup:** local Supabase stack, stand-in SGO server (no SGO call), three leagues (NBA, NHL, NFL), a quarter core, 2,000 saved replies at the start, image `pf1517-ingestor:fix1527t`, `sha256:d0779e005d395f6d957c4432751168fbae51e86b740feabe52c3961dba34c0b7`, built from tree `13da4e941c614297f60170b14cb2882265efc65f`.
- **Procedure:** each case saves history with 2 GB, then restarts at **512 MB with no swap**, reads its known lines back, and runs two polls.

| | Distant (every full game about 30 h away) | Normal (closer games saved twice, 16 minutes apart; later games 30 h and more away) |
|---|---|---|
| Ran | 19:10 to 19:27 UTC | 20:55 to 21:25 UTC |
| Power | mains throughout | mains throughout |
| Known lines read back | 82,834; 97,024 rows in 99 requests | 82,834; 97,024 rows in 100 requests |
| History rows per league on the restarted polls | all 0 | all 0 |
| Own memory peak (without file cache) | 271 MB | 278 MB |
| To spare under 512 MB (30 MB needed) | 241 MB | 234 MB |
| Peak with file cache, cgroup | 450,662,400 bytes | 535,670,784 bytes, file cache dropped, `max 0 oom 0 oom_kill 0` |
| Out-of-memory, swap | none, 0 | none, 0 |
| Cycles after the restart, NBA, NHL, NFL | 149, 90, 44 s, then 178, 83, 50 s | 97, 68, 42 s, then 87, 63, 33 s |
| Timeouts (240 s limit) | 0 | 0 |

- **Fill check:** in the normal case, the second save kept 74,289 of 97,024 rows (`poll 21:12:41 rows=74289`), so thinning was active before the restart.
- **Restart timing:** both restarts came within 30 minutes of the first full save (distant 0.8 min, normal 17.2 min), so no game was due for another full save.
- **A discarded run:** a first normal run, 19:28 to 20:03 UTC, was discarded by the harness because the laptop left mains power during it (battery 77%). Its figures (own peak 255 MB, all lines recognised) are not used. The rerun above is the one that counts.
- **Raw output:** `S/r27/pass3.txt` (distant case, and the discarded normal run) and `S/r27/pass3b.txt` (normal rerun), in the steward's scratchpad.

### At the deploy (not checked here)

The PM's fit rule: the server's available memory must cover the added 256 MB plus 512 MB, so at least **768 MB**. Otherwise stop and go back to the PM. The server's total memory is unknown. This has to be checked at deploy time, from an earlier deploy's figure or another check Griff approves. This PR merges only after the art deploy.

### Containment

No SGO call (stand-in server only), no staging or production read or write, no deploy, no migration, no secrets read or set.

## Merge SHA Binding

Verified source commit: f75cb083bda00be067cbc0e6e2854e67a219a9b6
Merge SHA: 6fc5acada3efef9530f7a5a728ea2eab0aba49cd
PR: https://github.com/griff843/Unit-Talk-v2/pull/1966
