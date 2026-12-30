# PROOF: WORK-2026122991

MERGE_SHA: c9a90ed449a5220acd69bf75aa5a35380b2210c2
ASSERTIONS: 7
EVIDENCE: docs/06_status/proof/WORK-2026122991/verification.md, docs/06_status/proof/WORK-2026122991/diff-summary.md, docs/06_status/proof/WORK-2026122991/evidence.json

Issue: WORK-2026122991
Tier: T1
result: pass
Verified source commit: a57ff119c903478e0aefc667fb24838824ea0e45
Hosted staging: NOT RUN by this lane.
Production: this code has not run there. One read-only login was created for it with the owner's approval.

## Summary

A daily job copies Unit Talk's business records to storage outside Supabase. It uploads a copy only after restoring it and finding that it matches.

## ASSERTIONS:

- [x] **AC1** A restored copy matches the source on structure, permissions, row counts and contents, or nothing is uploaded. Shown on made-up data.
- [x] **AC2** An altered, incomplete or damaged file is refused.
- [x] **AC3** The backup login can't change a table, and the backup refuses a login that can.
- [x] **AC4** No row, connection string or key appears in the public log. Checked by the drill's refusal cases and by reading the change.
- [ ] **AC5** One backup downloaded from R2 is decrypted and restored. Not shown yet, and not claimed. It follows the merge, because the secrets are limited to main.
- [x] **AC6** A missed daily backup alerts without GitHub having to run anything. Tested against a stand-in GitHub and Discord. Not installed on the server yet.
- [x] **Review** An independent Claude reviewer approved this exact commit after four rounds. The reviewer read the code and ran no tests.

## EVIDENCE:

### Backup and restore drill, throwaway PostgreSQL 17 container

Run on 581210cf08b7ec61dd71e2210fad1028a3dc41be. The backup, restore, login and drill scripts are identical on the verified source commit. "Production" in the output is the drill's own made-up database.

```text
replayed 141 migrations
ok   backup and restore on made-up data: Restore matches production: 126 tables, 3436 checks, 1 seconds.
ok   restore into a separate empty database
ok   only referenced run history is saved (7 of 5,000)
ok   a correction's price snapshots are saved, following earlier versions
ok   no password in the file
ok   role memberships are saved
ok   a target that already has tables
ok   the production project
ok   a cut-off file
ok   one changed value
ok   a missing row
ok   a missing index
ok   a missing trigger
ok   a lost permission change
ok   a role that inherits when it should not
ok   a lost role membership
ok   lost default grants
ok   row security left off
ok   an administrator login
ok   a login that can write
ok   a login that would miss rows
ok   a schema it does not know
ok   sign-in accounts it does not cover
ok   default grants it can't restore
ok   an unreachable database, without printing the login
ok   the backup login can't delete, even with its read-only setting off
ok   backup while rows change
27 checks passed
```

### Tests and static checks on the verified source commit

```text
scripts/backup/restore-drill.test.ts      # tests 13  # pass 13  # fail 0   (6 are the new cases)
pnpm type-check                           rc=0
eslint scripts/backup/*.ts                rc=0
pnpm ops:automation-coverage-check        verdict=PASS fail=0
pnpm ci:db-client-boundary                OK
```

### PR CI on the verified source commit (run 52624835912)

```text
pr-static (job 162848197620):                                                   success
Fresh install + live suites (job 162848198671):                                 success
Upgrade from production schema + live suites (job 162848198708):                success
Cancellation-recovery drill (job 162848198254):                                 success
Upgrade leg catches a breaking migration (mutation) (job 162848198680):         success
```

An earlier commit, 581210cf08b7ec61dd71e2210fad1028a3dc41be, failed pr-static: the two new test files weren't reachable from a test command. The verified source commit fixes that.

## Verification

Command: pnpm verify. It was not run in full outside CI. This PR's CI on the head that carries this proof decides it.

## Runtime Verification

Runtime evidence is the drill above. It covers the real scripts on every migration with made-up data. It doesn't cover Supabase's pooler, production-sized data or real R2. The first production run and a restore of its uploaded file cover those, after the merge. The backup isn't operational until both pass.

## Merge SHA Binding

Merge SHA: `c9a90ed449a5220acd69bf75aa5a35380b2210c2`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2084
