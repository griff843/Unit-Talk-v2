# PROOF: WORK-2026121579

MERGE_SHA: ac3012b20c389452e13ab3e813a19e32ea74f9ba
ASSERTIONS: 12
EVIDENCE: docs/06_status/proof/WORK-2026121579/verification.md, docs/06_status/proof/WORK-2026121579/diff-summary.md, docs/06_status/proof/WORK-2026121579/runtime-health.json, docs/06_status/proof/WORK-2026121579/evidence.json

Issue: WORK-2026121579
Tier: T1
result: pass
Verified source commit: 1868b2e2417439155b4ac05f965a0af16722a47a
Hosted staging: NOT RUN
Production: NOT READ OR CHANGED. Nothing was deployed, nothing was posted, and no switch was changed.

## Summary

The approved patch `WORK-2026121579-v2.patch` (sha256 `7203fa4b43e48ca056136a79e9d0c52445cade1f4f119baec4ee6f005a6bd2f3`), applied unchanged as commit `1868b2e24` on main `db2b8165a`. `/recap` works. The monthly posts at 8 PM ET. Voids count and add 0 units. Corrections are labelled. An official pick posts or appears in a recap only when it is authorized and both switches are on. A result notice shows no closing-line value. There is no database change.

Evidence comes from two places: CI run 50367924810 on this commit, and the focused local checks in the lane worktree (Ubuntu on WSL, Node 22, 2026-12-18). Every test named below is new in this patch, in the file named.

## ASSERTIONS:

- [x] **AC1** `/recap` returns the capper's own settled official picks, 400 for a missing capper or a bad limit, and 503 when a read fails.
  - `member-performance-routes.test.ts`: "the capper recap route has the same access rule, and answers the path Discord /recap calls" and "the capper recap route refuses a missing capper and a limit outside 1 to 20".
  - `member-performance-service.test.ts`: "/recap data: a delivered settled pick by capper name or id, with real prices and public fields only" and "/recap data: an open, Track Only or undelivered pick never appears, whatever name is asked for".
  - The 503 is the route's existing response, covered by "repository failure returns generic 503 without operational errors or partial aggregates" in the same routes file, which still passes.
- [x] **AC2** A missing price or stake shows no profit; nothing is assumed. "/recap data: a missing price on a win gives no profit figure instead of an assumed one" (`member-performance-service.test.ts`), and "/recap labels corrections and voids, and shows no profit figure it was not given" (`apps/discord-bot/src/discord-bot-foundation.test.ts`).
- [x] **AC3** The monthly posts once, at 8 PM ET, for the same window as before. All in `recap-service.test.ts`:
  - "post-time constants: daily 11:00 ET, weekly Monday 18:00 ET, monthly 20:00 ET";
  - "first Monday of a month: daily at 11:00, weekly at 18:00 and monthly at 20:00 ET, no combined post";
  - "DST end (Sun 2026-11-01, also the 1st): the daily fires at 11:00 EST (16:00Z), the monthly at 20:00 EST; the daily window is 25 hours";
  - "the monthly recap posts once at 20:00 ET on the 1st, and a restart that day never posts it twice".
- [x] **AC4** A void or cancelled pick is counted, listed and adds 0 units, and is never the Top Play.
  - `recap-service.test.ts`: "a ${voidResult} pick is counted and listed, with no units won, lost or risked" (one case per void result) and "a window with only a void still gets a recap, without a top play or an ROI".
  - `grading-service.test.ts`: "a voided pick gets a notice with no units won or lost".
- [x] **AC5** A corrected pick counts once, at its newest result, and is labelled in all four places (recaps, the result notice, `/results`, `/recap`).
  - Recaps, in `recap-service.test.ts`: "a pick corrected inside the window counts once, at its corrected result, and is labelled", "two corrections in a row leave one result, labelled with the one it replaced", "a correction made after the daily posted is labelled in the weekly, and is not a new pick in the next daily", "a result corrected between the window closing and the post is published corrected" and "the correction label names the result a settled row replaced, or says nothing was replaced".
  - Result notice, in `grading-service.test.ts`: "a corrected result is labelled a correction, with the old and the new result" and "a correction is still labelled when the old result cannot be read".
  - `/results`: "/results labels a corrected result and names the one it replaced", plus "/api/settlements/recent gives one row per pick: the correction, with the result it replaced" (`member-picks.test.ts`).
  - `/recap`: "/recap data: a correction replaces the old result and names it; a void wins and loses nothing".
- [x] **AC6** The first result after a manual review is not labelled. "the first result after a manual review is not labelled corrected, even when the review is older than the window" (`recap-service.test.ts`), and "the first result after a manual review is a plain result, not a correction" (`grading-service.test.ts`).
- [x] **AC7** An official pick appears in the daily, weekly and monthly, and posts its notice, only when it is authorized and both switches are on, for automatic and by-hand settling.
  - "the daily, weekly and monthly show an official pick only when it is authorized and both switches are on" (`recap-service.test.ts`).
  - "settled by hand, an official pick posts its result only when it is authorized and both switches are on" (`grading-service.test.ts`).
  - Automatic settling keeps the WORK-2026121526 rules, whose tests in `recap-service.test.ts` and `grading-service.test.ts` still pass (153 and 221).
- [x] **AC8** Runtime proof on the CI database: "WORK-2026121579 live staging: a void and a correction in a recap and in /recap", in `apps/api/src/t1-proof-work-2026103007-human-capper-delivery-live.test.ts`. The file passed 2/2 on fresh install and on upgrade in run 50367924810. The CI runner records a suite as passed only when no test in it was skipped (`scripts/ci/ephemeral-db/ephemeral-proof.ts`, the `outcome` rule), so the new test ran. Nothing is posted and no switch changes.
- [x] **AC9** A result notice shows no closing-line value when one is saved, and the saved value is unchanged. "runGradingPass posts a result notice without the closing-line value, which stays saved" (`grading-service.test.ts`), and "/recap data: a saved closing-line value is never shown" (`member-performance-service.test.ts`).
- [x] **AC10** A settlement with no final result posts nothing. "a settlement with no final result posts nothing" (`grading-service.test.ts`).
- [x] **AC11** A recap without a void or a correction is unchanged. "a recap without a void or a correction says nothing about either" (`recap-service.test.ts`).
- [x] **AC12** The patch is applied unchanged: sha256 checked before applying, and the commit's changed lines hash the same as the patch (`8219ebd35f442fa4` both).

## EVIDENCE:

### CI at this commit: run 50367924810

https://github.com/griff843/Unit-Talk-v2/actions/runs/50367924810

- `verify`: passed. Its test groups add up to 10,573 tests: 10,553 pass, 0 fail, 19 skipped, 1 todo.
- `ephemeral-db-proof / Fresh install + live suites`: passed, 38 of 38 suites. Logged as `fresh pass apps/api/src/t1-proof-work-2026103007-human-capper-delivery-live.test.ts (2/2, 1s)`; also `t1-proof-utv2-1886-settlement-batch.test.ts (13/13)` and `t1-proof-utv2-1951-settlement-recap-provenance.test.ts (2/2)`.
- `ephemeral-db-proof / Upgrade from production schema + live suites`: passed, 38 of 38. The api live file 2/2, and `apps/worker/src/t1-proof-work-2026103007-human-capper-delivery-live.test.ts (1/1)`.
- Cancellation-recovery drill and the breaking-migration check: passed.

### Checks that failed on this PR, and why

- **Check issue references** (run 50367924762) failed. The PR description named the live test file, whose name contains another order number, and the check refused it ("All PR issue references must match branch issue WORK-2026121579"). The description was reworded to name only this order, and the check passed. No commit changed.
- **R-Level Compliance Check** (run 50367924532) and **Shadow Parity Check** (run 50367924634) failed on a GitHub API error, "No server is currently available to service your request", while posting PR comments. Both whole runs were rerun and passed.

### Local checks, in the lane worktree at 1868b2e24

```text
pnpm type-check rc=0
eslint (every changed .ts file) rc=0
apps/api/src/recap-service.test.ts                   # tests 153 # pass 153 # fail 0
apps/api/src/grading-service.test.ts                 # tests 221 # pass 221 # fail 0
apps/api/src/member-performance-service.test.ts      # tests 41 # pass 41 # fail 0
apps/api/src/member-performance-routes.test.ts       # tests 8 # pass 8 # fail 0
apps/api/src/member-picks.test.ts                    # tests 31 # pass 31 # fail 0
apps/api/src/settlement-recap-observation.test.ts    # tests 5 # pass 5 # fail 0
apps/discord-bot/src/discord-bot-foundation.test.ts  # tests 117 # pass 117 # fail 0
```

### Not done

- No breakage run was made for this lane. Each criterion rests on its named tests.
- `pnpm verify` and `pnpm verify:static` were not run locally, because the lane worktree holds `local.env` with live staging settings and the standing rule is never to run them there. CI's required `verify` job ran on this commit and passed.
- The live test was not run against hosted staging.

## Verification

Command: pnpm verify

Run by CI's required `verify` job on 1868b2e2417439155b4ac05f965a0af16722a47a (run 50367924810): passed, 10,573 tests, 0 failing. Run locally: type-check, ESLint and the focused tests above.

## Runtime Verification

The runtime proof is the CI disposable database, as the order requires: run 50367924810, fresh install and upgrade from the production schema, 38 of 38 suites each. That includes the new live test in `t1-proof-work-2026103007-human-capper-delivery-live.test.ts`, at commit 1868b2e2417439155b4ac05f965a0af16722a47a. Discord was not called.

### Containment

No SGO call, no staging or production read or write, no deploy, no migration, no switch changed, nothing posted, no secrets read or set.

## Merge SHA Binding

Verified source commit: 1868b2e2417439155b4ac05f965a0af16722a47a
Merge SHA: ac3012b20c389452e13ab3e813a19e32ea74f9ba
PR: https://github.com/griff843/Unit-Talk-v2/pull/1980
