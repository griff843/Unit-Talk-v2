# PROOF: WORK-2026122995

MERGE_SHA: pending merge
ASSERTIONS: 9
EVIDENCE: docs/06_status/proof/WORK-2026122995/verification.md, docs/06_status/proof/WORK-2026122995/diff-summary.md, docs/06_status/proof/WORK-2026122995/evidence.json

Issue: WORK-2026122995
Tier: T1
result: pass
Verified source commit: 360bccaa23c802dfde02312963f0e16126475f51
Applied to production: NO. Merging does not apply it.
Hosted staging: an earlier version of this migration, with its two changed functions replaced in place. See "Hosted staging" below.

## ASSERTIONS:

- [x] With the defaults, a settlement saves nothing here and the direct message keeps it.
- [x] One result gives one message, with two graders or eight workers at once.
- [x] A correction names both results and never goes ahead of a result another worker is still sending.
- [x] A correction is compared with what members saw last, including a result sent while the module was off.
- [x] A waiting result is dropped when the direct message has since sent a newer one.
- [x] Track Only, undelivered, unauthorized and dry-run picks tell nobody.
- [x] A request that may have reached Discord is left for a person, not retried.
- [x] The migration applies, undoes to an identical schema and applies again. It refuses if its tables already exist.
- [x] The browser roles can read and call nothing in this module.
- [ ] **Not shown here:** production, a real Discord message, and the complete current file on hosted staging.

## EVIDENCE:

### Module tests on PostgreSQL

Local throwaway PostgreSQL 16 built from every migration, at the verified source commit. CI skips these tests, because they need a local database.

```text
ok 1 - off by default: a settlement saves nothing and the direct request keeps it
ok 2 - a result waits for every switch, then posts once in the pick's own channel
ok 3 - a correction is compared with what members saw last, even if the module was off then
ok 4 - a result still waiting is dropped once the direct request has sent a newer one
ok 5 - Track Only, undelivered, unauthorized and dry-run picks tell nobody
ok 6 - a correction names itself, repeats stay quiet, and history is kept
ok 7 - a repeated result is still owned, so the direct request cannot send it
ok 8 - a pick settled before the module took over gets only its correction
ok 9 - settled and corrected in one transaction: both, in order
ok 10 - two graders at once save one result
ok 11 - a correction never overtakes a result another worker is still sending
ok 12 - a correction waits ten minutes behind a result that may still arrive
ok 13 - an update still waiting when the pick settles is never sent
ok 14 - eight workers send forty results once each
ok 15 - a sender that stops after claiming is left for a person, and its late answer still counts
ok 16 - a rate limit is tried again later and gives up after eight tries
ok 17 - an update is saved once per key, expires instead of posting late, and stops at settlement
ok 18 - updates do not wait on the results switch
ok 19 - the browser roles can read and call nothing
# tests 19
# pass 19
# fail 0
# skipped 0
```

### Drills in PR CI

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/52629296019. Round trip, job 162863286997:

```text
=== Drilling: 20261229213000_work_2026122995_pick_notices ===
  pre-up hash: ae73e7b5cc2b224676d5262dc3310c460b92754cd4137d892976c86db3762810
  post-up hash: 83e040db5a8dbe0795dac680cff5fc321dbee2af5c2844d8210be0c86e267e2c
  post-down hash: ae73e7b5cc2b224676d5262dc3310c460b92754cd4137d892976c86db3762810
  post-reup hash: 83e040db5a8dbe0795dac680cff5fc321dbee2af5c2844d8210be0c86e267e2c
PASS: All new migrations passed the schema round-trip drill.
```

Refusal drill, job 162863286604: `migration-precondition-drill: PASS`, 1 migration drilled.

That run's "Down-script presence check" failed because this evidence file did not exist yet. It stays red until there is a Live Schema Parity run to cite: that workflow has been disabled since 2026-12-23. The undo-script part of the check passes.

### Disposable databases with the complete migration

Run https://github.com/griff843/Unit-Talk-v2/actions/runs/52629296145. Fresh install (job 162863513324) and upgrade from the production schema (job 162863513175) each report:

```text
PASS: all 38 gated baseline suites pass on the disposable database.
```

`verify` passed in the same run, job 162869207650.

### Hosted staging

Project `xskgrzbteyqdufktjrjx`. An earlier version of this file was applied on 2026-12-29 (staging history version 20261229222002). The review then changed two functions, `pick_notice_on_settlement` and `claim_pick_notice`. Those two were replaced in place instead of reloading the whole file. Afterwards all seven function bodies matched a database built from the current file (md5 of each body). Staging's history still names the earlier version, so staging does not prove the complete current file. The disposable databases above do.

This check ran on staging in one transaction that always ends in an error, so nothing was kept. The same check gave the same output on the local database.

```text
ROLLED BACK case1 facts=result:->win,correction:win>loss sent=result@001 sent=correction@001 statuses=sent,sent; case2 facts=result:->win,correction:loss>win sent=correction@001 statuses=expired,sent; case3 facts=result:->win claims_after_reopen=0 statuses=expired;
```

Case 1 is a plain correction. In case 2 a loss was recorded while the module was off, so the next correction says loss to win and the waiting first result is dropped. In case 3 that loss is the last word, so the waiting win is never sent. "Sent" means recorded as sent in the database; nothing called Discord. Afterwards staging held 0 facts and 0 notices, and the module was off.

Staging DB Proof, run https://github.com/griff843/Unit-Talk-v2/actions/runs/52633835769, job 162878574308, started by hand on the verified source commit: pass. Across the job's test runs: 10506 tests, 10468 passed, 0 failed, 37 skipped, 1 marked todo.

### Independent review

Codex reviewed the verified source commit and found no major issues. Its earlier rounds on this PR found three faults, all fixed: a correction compared with a stale result, a waiting result sent after a newer one, and messages refused by archived threads.

## Verification

| Check | Result |
|---|---|
| `pnpm verify`, PR CI | pass, run 52629296145, job 162869207650 |
| `pnpm test:db`, hosted staging | pass, in the Staging DB Proof job above |
| Module database tests, local | 19 of 19 |
| Round-trip and refusal drills | pass |

## Owner decisions

- 2026-12-29: take this through to production, switched off.
- 2026-12-29: open this lane with its shared database and worker files (`--singleton-approved`).
- Still the owner's: the merge approval, and turning messages on.

## Production apply, after the merge

Apply this one file, then check: the three tables exist and are empty, `owns_results` is false, row security is on, and `pick-updates` has no switch row, which counts as stopped. Read production's migration history first, because it can be ahead of main.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2085
