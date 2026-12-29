# PROOF: WORK-2026122402

MERGE_SHA: c79301ff53efab6e8fe15fcd64e41ff77d0355d7
ASSERTIONS: 12
EVIDENCE: docs/06_status/proof/WORK-2026122402/verification.md, docs/06_status/proof/WORK-2026122402/diff-summary.md, docs/06_status/proof/WORK-2026122402/evidence.json

Issue: WORK-2026122402
Tier: T1
result: pass
Verified source commit: d71fdbda734e29528f7eb639ad44649da0f5f810
Hosted staging: NOT RUN
Production: NOT READ OR CHANGED. No roster was loaded, no provider was called, nothing was deployed.

## Summary

An ordinary game import erased a player's stored injury status, position, jersey and team, because the upsert rebuilt `metadata` from the caller's keys only. It now keeps every key the caller did not send. The import sends only what the feed says. A name made from a provider id no longer replaces a stored real name. Two writers of the same player no longer undo each other: a changed row is saved only at the version it was merged from, and is otherwise read and merged again.

## ASSERTIONS:

Tests named here are in `apps/ingestor/src/availability-feed.test.ts` unless another file is named. "Probe" is the disposable Postgres run under EVIDENCE.

- [x] **AC1** A same-team import keeps injury status, headshot, position, jersey, team and `proofIssue`. Test: "a game import on the same team keeps every stored key". Probe: same case.
- [x] **AC2** An import with a new team moves the link, keeps the rest and clears the old jersey. Test: "a game import with a new team moves the link, keeps the rest, and clears the old jersey". Probe: same case.
- [x] **AC3** An import that names no team keeps the stored team and jersey. Test: "a game import that names no team keeps the stored team link". Probe: same case.
- [x] **AC4** Explicit values replace, an explicit null clears position, jersey and team, a null headshot keeps the stored one, and a transfer that sends a jersey keeps it. Tests: "explicit values from another writer still replace, and an explicit null still clears", "a transfer that sends its jersey keeps that jersey".
- [x] **AC5** A new injury report replaces the stored one. Test: "a new availability report still replaces the stored one".
- [x] **AC6** Each deliberate break fails at least one test. See the table under EVIDENCE.
- [x] **AC7** The database repository gives the same results on a disposable Postgres: 7 of 7 cases, against 0 of 7 with main's code.
- [x] **AC8** An odds-only sighting keeps the stored name and team, a new odds-only player gets a name, and a later real name replaces it. Tests: "v5: a player seen only in odds keeps a stored real name", "v5: a new odds-only player still gets a name, and a real name still replaces".
- [x] **Two writers** A transfer and an injury report that overlap both survive, in either order; a player another writer creates first is merged; a row that never stops changing is reported and never overwritten; a repeat writes nothing. Four tests in `packages/db/src/canonical-reference-schema.test.ts`. Race on a disposable Postgres: 0 of 2,000 checks lost an update, against 1,950 with main's code.
- [x] **Real database, in CI** The real `resolveSgoEntities` with the real repositories keeps ten players' details on a same-team import, an odds-only sighting and a transfer, and five rounds of overlapping import, injury and photo writes all survive. Test in `apps/ingestor/src/t1-proof-work-2026121528-skipped-prices-live.test.ts`: "WORK-2026122402, real database: a game import keeps a player's stored details, and overlapping writers do not undo each other". It is in the gated list, so it ran on both CI databases.
- [x] **Request shape** New rows go in one POST, and a stored row is changed with a PATCH filtered on its id and `xmin`. Test in `packages/db/src/grade-result-repository.test.ts`: "new players are saved in one request, and a stored player only at the version that was read".
- [x] **Full checks** `pnpm verify` and all four disposable-database jobs passed in this PR's CI on the verified source commit.
- [ ] **Not shown:** a run against staging, production or a live provider feed. A player the feed reports with no team keeps the old team link; the feed cannot tell that apart from "not named" (open point in the work order).

## EVIDENCE:

### Focused tests, run at 6a8a59e55 (cloud container, no database, no env file)

These files and the code they test are unchanged at d71fdbda7. `npx tsx --test <file>`, one run per file:

```text
apps/ingestor/src/availability-feed.test.ts         # tests 10  # pass 10  # fail 0  # skipped 0
apps/ingestor/src/entity-resolver.test.ts           # tests 13  # pass 13  # fail 0  # skipped 0
packages/db/src/canonical-reference-schema.test.ts  # tests 34  # pass 32  # fail 0  # skipped 2
packages/db/src/grade-result-repository.test.ts     # tests 9   # pass 9   # fail 0  # skipped 0
npx eslint <the seven changed .ts files>            rc=0
npx eslint <the live test file>                     rc=0
```

The two skipped tests are not from this change and need a database: "NCAAF rollback serializes concurrent references and refuses committed downstream use" and "WNBA rollback restores baselines and refuses every discovered downstream reference". A local `tsc -b` stops on a missing `sharp` package in this container, so type-check is taken from CI only.

### Deliberate breaks (each applied to the source, run on the four files, then restored)

```text
unchanged                                      # tests 66  # pass 64  # fail 0  # skipped 2
metadata replaced                              # pass 55  # fail 9
stored values win                              # pass 57  # fail 7
jersey rule off                                # pass 63  # fail 1
rule ignores sent jersey                       # pass 62  # fail 2
placeholder name replaces                      # pass 63  # fail 1
no version check                               # pass 61  # fail 3
resolver sends nulls                           # pass 59  # fail 5
resolver no placeholder flag                   # pass 63  # fail 1
```

### Database repository on a disposable Postgres 16 with PostgREST

Loopback only, a scratch database with the `participants` table, its keys and its `updated_at` trigger. "new" is this branch, "old" is `runtime-repositories.ts` from main at ec7824431.

```text
ok   same team keeps every stored key
ok   new team moves the link and clears the jersey
ok   no team named keeps team and jersey
ok   explicit null clears position, null headshot is kept
ok   a transfer that sends a jersey keeps it
ok   a new availability report replaces the stored one
ok   a placeholder name keeps the stored name
new 7/7
old 0/7
```

Two writers at once: 50 players, 40 rounds, each round one roster batch against one injury and one headshot write per player.

```text
new  checks: 2000  lost: 0     errors: 0  sameIds: true  avgMs: 376
old  checks: 2000  lost: 1950  errors: 0  sameIds: true  avgMs: 180
```

A round where every row is contested takes about twice as long as before. With no other writer, a batch of 50 unchanged players took 6 ms (12 ms before) and a batch of 50 changed players 64 ms (14 ms before).

### Live test on a full local Supabase stack (all migrations, loopback, seeded by the CI script)

`CI_FIXTURE_RUN_ID=<id> npx tsx --test apps/ingestor/src/t1-proof-work-2026121528-skipped-prices-live.test.ts`. The two existing tests in the file passed in all three runs.

```text
this branch                 # tests 3  # pass 3  # fail 0  # skipped 0
version check removed       # tests 3  # pass 2  # fail 1  error: overlapping writers, round 1
main's code (two files)     # tests 3  # pass 2  # fail 1  error: the same team
```

The new test alone then passed 6 of 6 repeated runs, and left no participant or event behind.

This file was added after the lane started, because the "Require live-DB proof for runtime changes" check asks for it. It is outside the lane's declared files, so the "File scope lock" check stays red until the owner posts a `scope-override/v1` comment.

### PR CI on d71fdbda7 (run 51819041957)

```text
pr-static (job 160201607868):                                                  success
verify (job 160205699542):                                                     success
Fresh install + live suites (job 160201607804):                                success, PASS: all 38 gated baseline suites pass on the disposable database.
Upgrade from production schema + live suites (job 160201607726):               success, PASS: all 38 gated baseline suites pass on the disposable database.
Cancellation-recovery drill (job 160201607342):                                success
Upgrade leg catches a breaking migration (mutation) (job 160201608088):        success
```

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on d71fdbda734e29528f7eb639ad44649da0f5f810 (run 51819041957, job 160205699542), together with all four disposable-database jobs. It was not run locally end to end; the local steps are listed above.

## Runtime Verification

Runtime evidence is the CI disposable-database jobs on d71fdbda734e29528f7eb639ad44649da0f5f810 and the disposable-database runs above, which use the real database repository through PostgREST. Neither staging nor production was read or changed, and no service was deployed or restarted.

## Merge SHA Binding

Merge SHA: `c79301ff53efab6e8fe15fcd64e41ff77d0355d7`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2036
