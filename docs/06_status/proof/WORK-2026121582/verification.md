# PROOF: WORK-2026121582

MERGE_SHA: 32fff15d45b9f32b57e66e3230a53748f395637f
ASSERTIONS: 7
EVIDENCE: docs/06_status/proof/WORK-2026121582/verification.md, docs/06_status/proof/WORK-2026121582/diff-summary.md, docs/06_status/proof/WORK-2026121582/evidence.json

Issue: WORK-2026121582
Tier: T1
result: pass
Verified source commit: 1907cae9026b8b5bdfde0dffdfc12f07add6908f
Hosted staging: NOT RUN
Production: NOT READ OR CHANGED. No settlement was recalculated, no service was deployed or restarted, and no switch was changed.

## Summary

When the same two teams meet again, a pick on the later game could get the earlier game's closing price, saved as a normal one. A closing price now comes from the pick's own game, chosen by grading's own rule, or there is none (`missing_event_context`). The code is one reviewed patch (sha256 `44a0fae4e70f3a83e2556ade47230842e26c597a9fd8b90bdd906919dae5d006`) applied unchanged. No file in scope is a singleton. See `diff-summary.md`.

## ASSERTIONS:

Test names are in `apps/api/src/clv-service.test.ts` unless another file is named. Each passed in the CI `verify` log on 1907cae90.

- [x] **Teams that meet again: each pick gets its own game's price, or none.** 13 cases: "WORK-2026121582: when teams meet again, the closing price is the pick's own or none (…)", for the name and date of the first meeting; the only game that day, whose start has moved; the exact start of a later meeting; the exact start of the second game that day; a saved game id; a saved game id and its date; two games that day and no start time; two games that day and a start time neither has; a day without a game; no date; a saved game id on another day than the pick's; an id filled in from the name, with two games that day; and with the exact start.
- [x] **A game total uses the feed's game id before the name.** 4 cases: "WORK-2026121582: a game total uses the feed's game id before the name (…)", stored under another name; not stored, with and without a start time; stored, with another game's id filled in from the name.
- [x] **A pick whose own game has no feed id never takes another game's price.** Test: "WORK-2026121582: a pick whose own game has no feed id never takes the price of another game that day".
- [x] **Automatic grading gives the same results as before.** `apps/api/src/grading-service.test.ts` passes 185 of 185 with the change; the only grading change is the `export` keyword.
- [x] **Type-check, lint, the full tests and the database jobs pass in PR CI** on 1907cae90 (run 50318682705): `verify` (job 155218481592) and all four ephemeral-db-proof jobs.
- [x] **Each new test fails when its part of the change is taken out.** Shown before the lane, in a clean copy without `local.env` on 2026-12-16: with today's code put back, 15 tests fail, and eight smaller breakages each fail at least one (recorded in the work order, "Checked so far"). Not rerun on 1907cae90.
- [ ] **Not shown:** a run against staging or production data. Saved closing prices from before this change are not recalculated; WORK-2026121554 rule 12 marks them untrusted.

## EVIDENCE:

### Focused tests, lane worktree, 1907cae90's code before commit

```text
apps/api/src/clv-service.test.ts      ℹ tests 75  ℹ pass 75  ℹ fail 0
apps/api/src/grading-service.test.ts  ℹ tests 185 ℹ pass 185 ℹ fail 0
```

Disclosed: these two files ran with `npx tsx --test` in the lane worktree, which `ops:lane-start` gives a copy of `local.env`. They are unit tests with in-memory data; neither reads the env file or opens a connection. No full suite, `pnpm verify`, `pnpm test` or live-DB suite ran locally apart from what `ops:preflight` itself runs.

### PR CI on 1907cae90 (run 50318682705)

```text
verify (job 155218481592):                                              success
Fresh install + live suites (job 155215449025):                         success, PASS: all 38 gated baseline suites pass on the disposable database.
Upgrade from production schema + live suites (job 155215448812):        success, PASS: all 38 gated baseline suites pass on the disposable database.
Cancellation-recovery drill (job 155215448503):                         success
Upgrade leg catches a breaking migration (mutation) (job 155215448980): success
```

From the `verify` log:

```text
ok 11 - WORK-2026121582: when teams meet again, the closing price is the pick's own or none (the name and date of the first meeting)
ok 14 - WORK-2026121582: when teams meet again, the closing price is the pick's own or none (the exact start of the second game that day)
ok 21 - WORK-2026121582: when teams meet again, the closing price is the pick's own or none (a saved game id on another day than the pick's)
ok 24 - WORK-2026121582: a game total uses the feed's game id before the name (stored under another name)
ok 28 - WORK-2026121582: a pick whose own game has no feed id never takes the price of another game that day
```

The database is the temporary one on the runner. This lane adds no migration and no database test.

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on 1907cae9026b8b5bdfde0dffdfc12f07add6908f (run 50318682705, job 155218481592), together with all four database jobs. It was not run locally.

## Runtime Verification

Runtime evidence is the CI database jobs on 1907cae9026b8b5bdfde0dffdfc12f07add6908f, plus the CLV and grading tests against in-memory data. No service was deployed or restarted, and neither staging nor production was read or changed.

## Merge SHA Binding

Merge SHA: `32fff15d45b9f32b57e66e3230a53748f395637f`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1973
