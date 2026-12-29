# PROOF: WORK-2026121590

MERGE_SHA: fa81e9fbf40b6c1a9734e0a5b96bf479d742892c
ASSERTIONS: 9
EVIDENCE: docs/06_status/proof/WORK-2026121590/verification.md, docs/06_status/proof/WORK-2026121590/diff-summary.md, docs/06_status/proof/WORK-2026121590/runtime-health.json, docs/06_status/proof/WORK-2026121590/evidence.json

Issue: WORK-2026121590
Tier: T1
result: pass
Verified source commit: 0d387f2ee096cd756cdfb9e089c1eb0bb353e545
Hosted staging: NOT RUN
Production: NOT READ OR CHANGED

## Summary

The pick cards switch `UNIT_TALK_PICK_CARDS_ENABLED` is read through `loadEnvironment()` in `@unit-talk/config`, so a value in `local.env` or `.env` now counts, and `.env.example` lists it as `false`. Cards are still on only for exactly `true`. The change also fixes the flaky worker test "pick cards: the text post, receipt and row are the same with cards on and off" by giving the test rig longer limits for tests that set none of their own. The code is the two approved patches, applied unchanged in commit `0d387f2ee`. Griff approved the start, naming the protected files `apps/worker/src/index.ts`, `apps/worker/src/runner.ts` and `apps/worker/src/pick-card-cases.ts`.

## ASSERTIONS:

- [x] **`true` in `local.env` alone, `.env` alone or the process alone turns cards on:** "loadEnvironment reads the pick cards switch from local.env, .env or the process".
- [x] **A process `false` wins over files, and `local.env` over `.env`:** "the pick cards switch: process wins over files, and local.env over .env".
- [x] **Unset, empty, `false`, `TRUE`, `1` and `yes` mean off:** "the pick cards switch is not corrected to true" and 'pick cards: on only for exactly "true"'.
- [x] **The real `.env.example` alone means off:** "the real .env.example has pick cards off".
- [x] **With cards off, the worker never loads the card step, the card package or `sharp`:** "pick cards: a worker with cards off never loads the card package or sharp".
- [x] **Breaking the rule makes a named test fail.** Each breakage was made, run and restored in the lane's worktree: reading the process only (4 config tests fail), lowercasing in the configuration ("the pick cards switch is not corrected to true" fails), `pickCardsEnabled` accepting `TRUE` ('pick cards: on only for exactly "true"' fails), `true` in `.env.example` ("the real .env.example has pick cards off" fails).
- [x] **Negative control for the test fix:** with the rig's limits removed and the drawing slowed to 2.5 s by a stand-in, the fixed test fails and its log shows `not-drawn`. With the rig's limits kept and the same slowed drawing, it passes.
- [x] **Type-check, lint, `pnpm verify` and all four database jobs pass** in this PR's CI.
- [ ] **20 runs in a row on Linux CI: not done in CI.** They ran locally on Linux (WSL), which the PM accepted. The fixed test passed all 20. In run 13 a different test, "pick cards: work that fails after its time-out never ends the process", failed once (expected `stop-check-too-slow`, got `too-slow`). This PR does not touch that test. It has also failed on main under load, and the PM has given it its own order.

## EVIDENCE:

### Local, in the lane's worktree (WSL Ubuntu 24.04, commit 0d387f2ee096cd756cdfb9e089c1eb0bb353e545)

No database. `local.env` is in the worktree but gitignored, and the configuration tests use temporary folders with made-up files.

```text
packages/config/src/env.test.ts           # tests 17 # pass 17 # fail 0 # skipped 0
apps/worker/src/worker-runtime.test.ts    # tests 139 # pass 139 # fail 0 # skipped 0
$ npx eslint <the 5 changed .ts files>
eslint ok (5 files)
$ pnpm type-check
type-check rc=0
20 runs of apps/worker/src/worker-runtime.test.ts: 19 at 139/139; run 13 at 138/139 (the time-out test above)
```

### PR CI on 0d387f2ee (run 50073074837)

```text
verify (job 154376315039):                                       success, # fail 0 over all suites in the job
Fresh install + live suites (job 154373446310):                 success, PASS: all 37 gated baseline suites, 307/307 tests
Upgrade from production schema + live suites (job 154373445048): success, 37 suites, 307/307 tests
Cancellation-recovery drill:                                     success
Upgrade leg catches a breaking migration (mutation):             success
```

In verify's log: "ok 13 - pick cards: the text post, receipt and row are the same with cards on and off", "ok 22 - pick cards: work that fails after its time-out never ends the process", and the four configuration tests "ok 5" to "ok 8". The databases are the temporary ones at 127.0.0.1 on the runner, not staging or production. The upgrade leg's setup step runs the live suites on production's release code first; its "did not pass on production code" lines are not counted.

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on 0d387f2ee096cd756cdfb9e089c1eb0bb353e545 (run 50073074837), with all four database jobs. It was not run locally. The local commands above ran on the same commit.

## Runtime Verification

The worker behaviour is shown by the worker tests on 0d387f2ee096cd756cdfb9e089c1eb0bb353e545, which run the worker cycle with in-memory repositories and a stand-in for Discord. Database evidence is CI run 50073074837 on the same commit. No service was deployed or restarted, no switch was turned on, and neither staging nor production was read or changed.

## Merge SHA Binding

Merge SHA: `fa81e9fbf40b6c1a9734e0a5b96bf479d742892c`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1964
