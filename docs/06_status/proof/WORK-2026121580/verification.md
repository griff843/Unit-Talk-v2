# PROOF: WORK-2026121580

MERGE_SHA: a46be2f46b923d692118186f60d3ae84278e78e0
ASSERTIONS: 10
EVIDENCE: docs/06_status/proof/WORK-2026121580/verification.md, docs/06_status/proof/WORK-2026121580/diff-summary.md, docs/06_status/proof/WORK-2026121580/runtime-health.json, docs/06_status/proof/WORK-2026121580/evidence.json

Issue: WORK-2026121580
Tier: T1
result: pass
Verified source commit: cdab973b6e2522e061383af2f3a09d2cc1d69d36
Hosted staging: NOT RUN
Production: NOT READ OR CHANGED

## Summary

A pick a person submits can be 1 to 5 units in steps of 0.5. One rule in `packages/contracts` (`isValidPickUnits`, `PICK_UNITS_RULE`) is used by the API, Smart Form and Discord `/pick`. The API checks every source except `alert-agent`, `board-construction`, `model-driven` and `system-pick-scanner`. Saved picks keep their own size. The code is the patch aos-workforce approved (sha256 `453965d9d4757c62fb5097062e97aa257821241a40cb4a38ac3fa2a65b574ceb`), applied unchanged in commit `cdab973b6`. Griff approved the start, naming the two protected files `packages/contracts/src/submission.ts` and `packages/contracts/src/submission.test.ts`.

## ASSERTIONS:

- [x] **The rule** accepts 1 to 5 in half steps and refuses other sizes: `packages/contracts/src/submission.test.ts`, 12/12.
- [x] **The API refuses other sizes from every source but the four automated ones,** with a message naming the range and step, and `stake_units` is checked like `stakeUnits`: `apps/api/src/submission-service.test.ts` 115/115 and `apps/api/src/http-integration.test.ts` 28/28.
- [x] **Smart Form uses the same rule,** with no quick choice below 1: `apps/api/src/smart-form-validation.test.ts` 183/183 and `apps/smart-form/test/form-schema.test.ts` 74/74.
- [x] **`/pick` offers 1 to 5** and refuses another size before calling the API: `apps/discord-bot/src/discord-bot-foundation.test.ts` 115/115.
- [x] **On the CI database, a 1.5 unit pick is saved and other sizes are refused without a saved pick:** the new live test "WORK-2026121580 live: a 1.5 unit pick is saved, and other sizes are refused without a saved pick".
- [x] **On the CI database, a saved 0.5 unit pick settles at its own size:** the new live test "WORK-2026121580 live: a saved 0.5 unit pick settles at its own size".
- [x] **Every existing live suite still passes,** on a fresh install and on an upgrade from production's schema: 37 suites, 307/307 tests each.
- [x] **Type-check, lint and the PR's `verify` pass.**
- [ ] **Breakages make a named test fail:** not rerun in this lane. The order's author reports twelve deliberate breakages, each caught by a test, and aos-workforce's final review reports that returning to a short source list fails a test. Those results are theirs.
- [ ] **Not shown:** the Smart Form browser flow and real Discord. QA Fast tried the Smart Form flow in this PR's CI and stopped before it began: `Missing Playwright storage state for unit-talk/operator` (run 50055431045). It is not a required check, and a rerun cannot pass without that saved login, which only `pnpm qa:auth` with real credentials creates.

## EVIDENCE:

### Local, in the lane's worktree (WSL Ubuntu 24.04, commit cdab973b6e2522e061383af2f3a09d2cc1d69d36)

No database. `local.env` is in the worktree but gitignored; these runs need no connection.

```text
packages/contracts/src/submission.test.ts            # tests 12 # pass 12 # fail 0 # skipped 0
apps/api/src/smart-form-validation.test.ts           # tests 183 # pass 183 # fail 0 # skipped 0
apps/api/src/submission-service.test.ts              # tests 115 # pass 115 # fail 0 # skipped 0
apps/api/src/http-integration.test.ts                # tests 28 # pass 28 # fail 0 # skipped 0
apps/discord-bot/src/discord-bot-foundation.test.ts  # tests 115 # pass 115 # fail 0 # skipped 0
apps/smart-form/test/form-schema.test.ts             # tests 74 # pass 74 # fail 0 # skipped 0
$ npx eslint <the 15 changed .ts and .tsx files>
eslint ok (15 files)
$ pnpm type-check
type-check rc=0
```

### PR CI on cdab973b6 (run 50055431028)

```text
verify:                                                        success
Fresh install + live suites (job 154312321519):                success, PASS: all 37 gated baseline suites, 307/307 tests
Upgrade from production schema + live suites (job 154312321232): success, 37 suites, 307/307 tests
Cancellation-recovery drill:                                   success
Upgrade leg catches a breaking migration (mutation):           success
[ephemeral-proof] fresh pass    apps/api/src/t1-proof-work-2026092802-track-only-intent-live.test.ts (9/9, 2s)
[ephemeral-proof] upgrade pass  apps/api/src/t1-proof-work-2026092802-track-only-intent-live.test.ts (9/9, 2s)
[ephemeral-proof] fresh pass    apps/api/src/t1-proof-work-2026103007-human-capper-delivery-live.test.ts (1/1, 1s)
[ephemeral-proof] upgrade pass  apps/api/src/t1-proof-work-2026103007-human-capper-delivery-live.test.ts (1/1, 1s)
```

The counts are pass/tests. The pick size suite has 9 tests here: the 7 on main plus the two new ones, all passing, none skipped. The database is the temporary one at 127.0.0.1 on the runner, not staging or production.

**About the upgrade leg's setup step:** it fills the database by running the live suites on production's release code, not on this PR's code. The pick size suite did not pass there ("did not pass on production code", 7 of 7 failing). The job does not count those runs; the 307 of 307 above are this PR's code.

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on cdab973b6e2522e061383af2f3a09d2cc1d69d36 (run 50055431028), with all four database jobs. It was not run locally. The local commands above ran on the same commit.

## Runtime Verification

Database evidence is the CI run above on cdab973b6e2522e061383af2f3a09d2cc1d69d36. No service was deployed or restarted, no Discord commands were registered, and neither staging nor production was read or changed. Discord shows the new limits only after a deploy registers the commands again.

## Merge SHA Binding

Merge SHA: `a46be2f46b923d692118186f60d3ae84278e78e0`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1963
