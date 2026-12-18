# PROOF: WORK-2026121526

MERGE_SHA: b8e6b06a78428aebfae41d8c29cc9497287dc84f
ASSERTIONS: 43
EVIDENCE: docs/06_status/proof/WORK-2026121526/verification.md, docs/06_status/proof/WORK-2026121526/diff-summary.md, docs/06_status/proof/WORK-2026121526/runtime-health.json, docs/06_status/proof/WORK-2026121526/evidence.json

Issue: WORK-2026121526
Tier: T1
result: pass
Verified source commit: 21d4197d20622388ea9219e73528907c8eef6458
Tree: 2a709b6a34c8aaa4f2d698401699f32fe1ebc424
Hosted staging: NOT RUN
Production: NOT READ OR CHANGED. Nothing was deployed, no switch was changed, and results stay off.

## Summary

Four parts ship as one merge. No result notice or recap posts while the switch for the place the pick was delivered is off (Part 1). Grading settles a posted pick in one step, so a pick is never left settled without a result (Part 2). A result entered by hand after a manual review is saved (Part 3). NHL and NFL bets settle correctly (Part 4). There is no database change.

## Where each piece of evidence comes from

1. **CI at this head, run 50345402482:** `verify` (job 155311132954) and the database jobs, fresh install (job 155308543361) and upgrade from the production schema (job 155308544080).
2. **Local checks** in the lane worktree, Ubuntu on WSL, Node 22, on 2026-12-18.
3. **A breakage run** on `bd6a87ad9`, in a throwaway copy with no environment file. `bd6a87ad9` differs from this head by one line, in the recap card test only (`git diff bd6a87ad9 21d4197d2`: `apps/api/src/recap-card-cases.ts`, 1 insertion, 1 deletion), so every rule it breaks is the same code.
4. **Part 4's breakage run,** recorded before the lane, in `WORK-2026121526-ABC-nhl-nfl-handover.md` in the shared notes folder, on the base it names. B and C were then applied here with `--3way`, and the lines each commit changes hash the same as the approved patches (B `9d7ca8c247427a7e`, C `0b61a027af9a1a32`), so the rules are the same text.

## ASSERTIONS:

### Part 1 — every result notice and recap obeys the delivery switches

Tests named "WORK-2026121526 result notice: …" are in `apps/api/src/grading-service.test.ts` (215/215 in the breakage baseline); "WORK-2026121526 recap: …" are in `apps/api/src/recap-service.test.ts` (140/140 at this head). Breakage ids (G, N, R) refer to the table under Evidence.

- [x] **AC1** No result notice posts while the delivered target's switch is off; `discord:canary` is exempt. Cases "an old pick with every switch off", "only another target on", "its own target on" and "canary, with every switch off". Breakages G1, G2 and N1 were caught.
- [x] **AC2** `official-picks`, or a human-capper authorization, also needs `human-capper-recaps` on. Cases "official-picks on, recaps off, no authorization", "recaps on, official-picks off, no authorization" and "authorized, delivered elsewhere, recaps off". Breakage G3 was caught.
- [x] **AC3** No reader, no row, a failed read or an unnamed target means no post. Cases "no switch reader", "a target with no switch row", "a failed switch read" and "a target that is not a Discord one". Breakages G4, G5 and G6 were caught.
- [x] **AC4** A held notice is recorded with its reason and is not queued. Each case above checks the reason returned and the number of Discord calls; the notice is sent by direct call and never through the outbox.
- [x] **AC5** Settlement itself is unchanged: in each result-notice case the pick still settles with its result.
- [x] **AC5a** A recap's own row never counts as the pick's delivery. Cases "both on, authorized, already in a recap" and "an authorized pick already in a recap". Breakages G7 and N2 were caught.
- [x] **AC5b** A recap holds only picks whose newest sent delivery has its switch on; never delivered, canary only and Track Only are left out. Cases "a pick that was never delivered", "a pick only waiting to be delivered", "a newer delivery that was never sent", "a pick delivered only to the canary" and "a Track Only pick". Breakages G8, G9 and R8 were caught.
- [x] **AC5c** The rule never looks at the result, and each switch is read once. Tests "a held loss leaves the other losses and the numbers alone" and "each switch is read once, so one recap has one answer". Breakage G10 was caught.
- [x] **AC5d** An unreadable switch or delivery holds only its own picks; if every pick is held the run records `skipped_delivery_stop`. Test "one unreadable delivery or switch holds only its own pick". Breakages G11 and R1 were caught.
- [x] **AC5e** Each run records what it left out, by reason, in `leftOut`. Breakage R2 was caught by 16 tests.
- [x] **AC5f** A pick counts once per kind of recap, with its newest result. Tests "a corrected pick counts once, with its corrected result", "a correction after the daily posted is not a new pick; the weekly shows the newest result" and "whatever order a pick is corrected in, one daily shows it and no second one does". Breakages R3, R4, R5 and R6 were caught.
- [x] **AC5h** At the changeover, a pick held by its own switch doesn't drop the others. Test "at the changeover, a pick held by its own switch does not drop the others". Breakage R7 was caught.
- [x] **AC5g** An authorized pick delivered with its switches on appears as before, with the same numbers. Case "an authorized pick with both switches on", and the recap tests that predate this lane, which still pass (140/140).
- [x] **AC6** With the switches on, an authorized pick's notice posts as before. Cases "both on, authorized" and "both on, no authorization".
- [x] **AC7** Removing each rule behind AC1, AC2, AC3 and AC5a to AC5h makes a named test fail: 20 of 20 Part 1 breakages caught (G1 to G11, N1, N2, R1 to R8). "an old pick with every switch off" settles an old pick with no authorization through `runGradingPass` with all switches off and Discord faked, and checks no Discord call is made.
- [x] **AC8** Runtime proof on the disposable database, Discord faked: "WORK-2026121526 live: a result notice waits for the switch of the target the pick went to", added to `apps/api/src/t1-proof-utv2-1951-settlement-recap-provenance.test.ts`. It reads a real switch row for a target invented for the run. The file passed 2/2 in both database jobs of run 50345402482.

### Part 2 — grading never leaves a pick settled without a result (was WORK-2026121529)

Tests named "WORK-2026121529: …" are in `apps/api/src/grading-service.test.ts` and `apps/api/src/settlement-service.test.ts` (47/47 in the breakage baseline); "WORK-2026121529 live: …" are in `apps/api/src/t1-proof-utv2-1886-settlement-batch.test.ts`, which passed 13/13 in both database jobs of run 50345402482.

- [x] **1529-AC1** Grading settles a posted pick through `settle_pick_atomic`. Live: "a failed save leaves the pick posted, and the next pass settles it once" and "by hand and by grading at the same moment save one result".
- [x] **1529-AC2** If the write fails the pick stays `posted` and the next pass settles it once. Unit and live tests "a failed save leaves the pick posted, and the next pass settles it once".
- [x] **1529-AC3** A pick settled by hand first is never overwritten. Unit and live tests "a pick settled by hand first is never overwritten by grading". Breakage S9 was caught.
- [x] **1529-AC4** A repeated pass changes nothing and posts no second notice. Test "a repeat of a saved result returns it and posts no second notice". See the limit under Evidence: breakage S10 was not caught.
- [x] **1529-AC5** A failed closing-line lookup does not block the result. Test "a failed closing-line lookup does not block the result". Breakage S2 was caught.
- [x] **1529-AC6** A settled pick with no record can be given its result once, in one step. Unit test "a settled pick with no result can be given one by hand, once"; live test "a stuck pick is repaired once, even when two repairs run together". Breakage S3 was caught.
- [x] **1529-AC6a** The loser of a race is refused with `SETTLEMENT_ALREADY_RECORDED` and posts no notice. Tests "… save one result, and the loser is refused" and "a result that loses the race for the pick is refused, and saves nothing". Breakage S4 was caught.
- [x] **1529-AC7** Results, closing-line values and profit are unchanged for a normal pick. The grading tests that predate this lane still pass (`verify`, run 50345402482).
- [x] **1529-AC8** Removing the rule behind 1529-AC1 to 1529-AC6a makes a named test fail: S2, S3, S4 and S9 were caught. Not shown by a unit breakage: 1529-AC4 (S10) and 1529-AC1/AC2's one-step path (S11, not run). Both are covered by the live tests above. Details under Evidence.
- [x] **1529-AC9** Runtime proof on the disposable database: the four "WORK-2026121529 live" tests above passed in both database jobs.

### Part 3 — a result entered after a manual review is saved (was WORK-2026121535)

- [x] **1535-AC1** A result entered by hand after a manual review is saved, whoever recorded the review. Four cases of "WORK-2026121535: a result (…) entered after a manual review (…) is saved in one chain" in `settlement-service.test.ts`. Breakage S5 was caught.
- [x] **1535-AC2** The result points at the review. Same tests. Breakage S6 was caught.
- [x] **1535-AC3** A same-source review is answered under the other by-hand source, and `requestSource` keeps the real one. Same tests. Breakages S7 and S8 were caught.
- [x] **1535-AC4** Never reported saved unless result and status were both written; of two at once, one is saved. Live test "WORK-2026121535 live: a result entered after a manual review is saved once, with its status".
- [x] **1535-AC5** The performance read skips the review. Test "WORK-2026121535: a manual review before the result does not stop anyone reading performance" in `member-performance-service.test.ts` (36/36 in the breakage baseline). Breakage P1 was caught.
- [x] **1535-AC6** Removing the rule behind 1535-AC1 to 1535-AC5 makes a named test fail: S5, S6, S7, S8 and P1 were caught.
- [x] **1535-AC7** Runtime proof on the disposable database: the 1535 live test above passed in both database jobs.

### Part 4 — NHL and NFL bets settle correctly

- [x] **NHL-AC1** Test "NHL: only a game the feed shows was won in regulation is settled" in `apps/ingestor/src/results-resolver.test.ts`.
- [x] **NHL-AC2** Same test, and "WORK-2026121512: an NHL game without both scores is held". Player results of a held game are still saved.
- [x] **PROP-AC1** Test "${sport} ${market} from the Smart Form settles on SGO's result" in `grading-service.test.ts`, one case per prop.
- [x] **PROP-AC2** Tests "NFL and NHL form props find the closing price of their own market" and "NHL Points is compared with the goals + assists price, never the goals price" in `apps/api/src/clv-service.test.ts`.
- [x] **PROP-AC3** Test "props whose SGO stat may mean something else stay open".
- [x] **GOAL-AC1** Tests "NHL: SGO's points are saved as goals; other leagues keep points" and "NHL Goals is compared with the goals price".
- [x] **GOAL-AC2** Test "NHL goals: a result already saved, under the old name or the new one, is never changed".
- [x] **P4-AC1** All 11 Part 4 breakages were caught (`WORK-2026121526-ABC-nhl-nfl-handover.md`, "Rerun on the full base"), including the rule that leaves old results alone and the one for PROP-AC3.
- [x] **P4-AC2** No database change, no data row changed, no switch changed: the diff has no migration or SQL file (Files changed, in `diff-summary.md`).
- [x] **P4-AC3** Stated in the order as only partly true today: each list shows its 50 oldest picks and gives no reason. This order does not change that.

## EVIDENCE:

### CI at this head: run 50345402482

https://github.com/griff843/Unit-Talk-v2/actions/runs/50345402482

- `verify` (job 155311132954): passed. Its test groups add up to 10,544 tests: 10,524 pass, 0 fail, 19 skipped, 1 todo.
- `ephemeral-db-proof / Fresh install + live suites` (job 155308543361): passed, 38 of 38 suites. `fresh pass apps/api/src/t1-proof-utv2-1886-settlement-batch.test.ts (13/13, 3s)`; `fresh pass apps/api/src/t1-proof-utv2-1951-settlement-recap-provenance.test.ts (2/2, 1s)`.
- `ephemeral-db-proof / Upgrade from production schema + live suites` (job 155308544080): passed, 38 of 38. `upgrade pass … 1886 … (13/13, 3s)`; `upgrade pass … 1951 … (2/2, 1s)`.
- Cancellation-recovery drill and the breaking-migration check: passed.

### Earlier CI runs on this PR, failed and why

- **Run 50333929022, attempts 1 and 3** (verify jobs 155271061386 and 155296955463), head `26231bc81`: one test failed both times, "recap cards: text, receipts and rows are the same with cards on and off, except the edit and deletes" in `apps/api/src/recap-card-cases.ts`; the other 139 recap tests passed. The rows were identical but two came back in a different order: pick 7's delivery row and the daily recap's row, which is filed under the same pick. The in-memory `listByPickId` orders by `created_at`, then by row id, and the test failed in CI on that tie. It passed locally. All four database jobs passed in attempt 3.
- **Run 50333929022, attempt 2** (job 155273586377): only `verify` was rerun, and it stopped at "Artifact not found for name: ephemeral-db-proof-fresh-50333929022-2" before any test ran, because a failed-job-only rerun does not rerun the database job it reads from. It is not a test result.
- **Fix 1, `bd6a87ad9`** (PM-approved patch, sha256 `a8151df1629e351db03c5bc725e2d607cee717fdd9150f2f7aa3c3a33666d9c4`): the test sorts the rows by key before comparing. Every field of every row is still compared. Each side has 22 rows with 22 distinct keys (checked with a temporary assertion in a throwaway copy, not committed), so sorting by key cannot tie.
- **Run 50343081407** (verify job 155303220088), head `bd6a87ad9`: type-check failed, `recap-card-cases.ts(695,38): error TS18047: 'left.key' is possibly 'null'.` The key is `idempotency_key`, typed `string | null`. Fix 1 had been checked with the tests and ESLint, not with `pnpm type-check`. All four database jobs passed.
- **Fix 2, `21d4197d2`** (PM-approved patch, sha256 `007bbb8bd4c1bb98a33e718992646acbd822118cb4ad1b8ec4c9c7965f039096`): the same line with `(left.key ?? '')`. `pnpm -s type-check` passed in the lane worktree before it was pushed.

### Local checks

```text
at 26231bc81 (every approved patch applied):
  apps/api/src/recap-service.test.ts                 # tests 140 # pass 140 # fail 0
  apps/api/src/settlement-recap-observation.test.ts  # tests 5 # pass 5 # fail 0
  pnpm type-check rc=0
  eslint rc=0 on 24 files (every changed .ts file)
at 21d4197d2 (this head):
  pnpm -s type-check rc=0
  eslint apps/api/src/recap-card-cases.ts: ok
  apps/api/src/recap-service.test.ts                 # tests 140 # pass 140 # fail 0
```

### Breakage run on bd6a87ad9

Script `mut26.py` in the steward's scratchpad; raw output `~/ops-backup/2026-12-18/mut26.txt` and `mut26-extra.txt`. One rule was broken at a time, by a text change that had to match exactly one place. Each time it ran `recap-service.test.ts`, `grading-service.test.ts`, `settlement-service.test.ts`, `member-performance-service.test.ts` and `server.test.ts`, then put the file back. Baseline first: 140, 215, 47, 36 and the server tests, all passing. The copy was clean after the run.

| Id | Rule broken | Caught |
|---|---|---|
| G1 | the delivered target's switch | 9 tests |
| G2 | canary exemption | 1 |
| G3 | `official-picks` also needs recaps on | 3 |
| G4 | no switch reader means no post | 1 |
| G5 | a failed read means no post | 2 |
| G6 | an unnamed target means no post | 2 |
| G7 | a recap's row is not a delivery | 3 |
| G8 | never delivered is left out | 2 |
| G9 | canary only is left out | 1 |
| G10 | each switch read once | 1 |
| G11 | an unreadable delivery holds only its pick | 1 |
| N1 | the notice obeys the hold | 9 |
| N2 | the notice skips a recap's row | 1 |
| R1 | all held records `skipped_delivery_stop` | 7 |
| R2 | `leftOut` counts | 16 |
| R3 | a correction after a recap is not new | 2 |
| R4 | the newest result counts | 3 |
| R5 | void at the cutoff was not covered | 1 |
| R6 | unreadable history holds only its pick | 1 |
| R7 | changeover: own switch doesn't drop the rest | 1 |
| R8 | recap holds are applied | 17 |
| S2 | closing-line failure doesn't block | 1 |
| S3 | repair of a stuck pick | 2 |
| S4 | race loser refused | 1 |
| S5 | result after review saved | 4 |
| S6 | result points at the review | 4 |
| S7 | other by-hand source | 2 |
| S8 | `requestSource` kept | 4 |
| S9 | hand first, race path | 1 |
| P1 | performance skips the review | 1 |

30 caught. Not caught, stated as they are:

- **S1, survived.** It removed the early return for a pick that is already not `posted` when grading reaches it. Grading reads only posted picks, so no unit test reaches it; the race is handled by the one-step save refusing a non-posted pick and the recovery path that rereads it, which S9 broke and a test caught.
- **S10, survived.** It made a repeat save return a lifecycle event. The tests' stand-in for `settle_pick_atomic` already returns no lifecycle event on a repeat, so the change has no effect there. Whether the real function returns one on a repeat is not shown by a unit test; the live tests in the 1886 file passed.
- **S11, not run.** Its text matched two places, so it was skipped. The one-step path (1529-AC1, AC2) rests on the live tests.

## Verification

Command: pnpm verify

`pnpm verify` and `pnpm verify:static` were not run locally: the lane worktree holds `local.env` with live staging settings, and the standing rule is never to run them there. CI's required `verify` job runs `pnpm verify:static`, including the full test run, on this head, and it passed (run 50345402482, job 155311132954). Run locally: the focused tests, `pnpm type-check` and ESLint above.

## Runtime Verification

The runtime proof is the CI disposable database, as the order requires: run 50345402482, fresh install (job 155308543361) and upgrade from the production schema (job 155308544080), 38 of 38 suites each, including this lane's live tests in `t1-proof-utv2-1886-settlement-batch.test.ts` (13/13) and `t1-proof-utv2-1951-settlement-recap-provenance.test.ts` (2/2). Discord was faked. Commit 21d4197d20622388ea9219e73528907c8eef6458.

Part 4 changes no database call; its proof is its named tests and the breakage run.

### Containment

No SGO call, no staging or production read or write, no deploy, no migration, no switch changed, no secrets read or set.

## Merge SHA Binding

Verified source commit: 21d4197d20622388ea9219e73528907c8eef6458
Merge SHA: b8e6b06a78428aebfae41d8c29cc9497287dc84f
PR: https://github.com/griff843/Unit-Talk-v2/pull/1976
