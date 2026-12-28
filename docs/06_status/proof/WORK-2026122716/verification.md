# PROOF: WORK-2026122716

MERGE_SHA: b86226cd548edaca6eaa1f152ff47953d88fb8a4
ASSERTIONS: 7
EVIDENCE: docs/06_status/proof/WORK-2026122716/verification.md, docs/06_status/proof/WORK-2026122716/diff-summary.md, docs/06_status/proof/WORK-2026122716/evidence.json

Issue: WORK-2026122716
Tier: T1
result: pass
Verified source commit: 45eb2163e9586212d172cfd2b778dab3daac57cf
Hosted staging: NOT RUN by this lane.
Production: NOT CHANGED by this proof. Nothing was deployed.

## Summary

On 2026-12-27 nine NFL games linked 827 participants. Every id went into one URL, the request was refused as "Bad Request", and Smart Form's Browse offers listed no NFL games. Listing games now reads only the two sides, and longer id lists are split to fit a URL.

## ASSERTIONS:

Unit tests are in `packages/db/src/canonical-reference-schema.test.ts`. AC1 to AC4 also have live evidence: one test on a real database with thirteen NFL games of 90 players each lists every game with both teams, finds a player of the last game, and opens that game with its 90 players. The 450-player page in AC4 is unit-tested only.

- [x] **AC1** Nine NFL games with 90 players each list every game with both teams.
- [x] **AC2** Sixteen NFL games linking more than 1,000 participants lose no team in the list, and search still finds a player of the last game.
- [x] **AC3** The browse search finds a player of the last game on such a day.
- [x] **AC4** One game's page loads with 450 players.
- [x] **AC5** Twelve NBA games list and search correctly, on main's code and on this code.
- [x] **AC6** A failed request still raises an error and is not shown as "no games". Checked by reading the change: every split read throws on an error. No new test covers it.
- [x] **Breaks** Each deliberate break fails at least one test. See the table under EVIDENCE.
- [ ] **After deploy:** today's NFL games list in Smart Form with prices. Not shown yet, and not claimed.

## EVIDENCE:

### Production, read only, before the fix (17:47Z and 17:58Z, 2026-12-27)

```text
GET matchups, NFL, 2026-12-27     400 "Failed to load participants: Bad Request"
GET matchups, NBA, 2026-12-27     200
GET search "Chiefs", NFL          400 "Failed to load participants: Bad Request"
event links, NFL, 2026-12-27      9 games, 827 links, 18 home or away, every game has both
event links, NBA, 2026-12-27      12 games, 206 links, 24 home or away, every game has both
```

### Local tests (no database credentials)

The boundary check, type-check and lint ran on the verified source commit. The database package tests ran on 6781d41d8, and those files have not changed since. The API and Smart Form suites and the deliberate breaks ran just before the two-line test client change, on the same `runtime-repositories.ts`.

```text
canonical-reference-schema.test.ts                  # tests 46   # pass 44   # fail 0   # skipped 2
pnpm ci:db-client-boundary                          OK
packages/db/src/*.test.ts, all 23 files             # fail 0
six API suites named in the PR                      # tests 408  # pass 408  # fail 0
pnpm test:smart-form                                # tests 190  # pass 190  # fail 0
pnpm type-check, pnpm lint                          rc=0
```

### Deliberate breaks (same 46 tests, 2 skipped)

```text
main's code with these tests                        # pass 39  # fail 5
players read when listing games                     # pass 43  # fail 1
id lists not split                                  # pass 41  # fail 3
only the first page of game links read              # pass 43  # fail 1
```

### Live test with an NFL-sized day (cloud session)

Run by the reviewing cloud session on a disposable local Supabase stack, not on the lane workstation, which has no live database. The results are as that session reported them. This PR's CI on the head that carries this proof runs the same test again on two disposable databases.

```text
apps/api/src/t1-proof-utv2-1842-fallback-event-gate.test.ts
this branch's code                                  # pass 17  # fail 0  # skipped 0
main's runtime-repositories.ts put back             # pass 16  # fail 1  "Failed to load participants: URI too long"
```

### PR CI before the live test was added (run 52152936812)

This run is on 69cbf0d2d2610a836a581b2c197fa627ea1b31ee, which has the same `runtime-repositories.ts` and unit tests, without the new live test.

```text
pr-static (job 161267858490):                                                   success
verify (job 161271974858):                                                      success
Fresh install + live suites (job 161267858880):                                 success, PASS: all 38 gated baseline suites pass on the disposable database.
Upgrade from production schema + live suites (job 161267858564):                success, PASS: all 38 gated baseline suites pass on the disposable database.
Cancellation-recovery drill (job 161267858808):                                 success
Upgrade leg catches a breaking migration (mutation) (job 161267858626):         success
```

### PR CI on the first commit (run 52151555289)

This run is on the first commit, 88a3b27e222ba45d4d3d4a67170a50c1c4808dd4. `runtime-repositories.ts` is identical on the verified source commit; after it, two lines of the unit test file changed and the live test was added.

```text
pr-static (job 161263424631):                                                   FAILURE: the new test built a database client outside the approved wrapper (ci:db-client-boundary). Fixed in 6781d41d8.
verify (job 161265447425):                                                      FAILURE, because pr-static failed
Fresh install + live suites (job 161263425206):                                 success, PASS: all 38 gated baseline suites pass on the disposable database.
Upgrade from production schema + live suites (job 161263425651):                success, PASS: all 38 gated baseline suites pass on the disposable database.
Cancellation-recovery drill (job 161263425407):                                 success
Upgrade leg catches a breaking migration (mutation) (job 161263425636):         success
```

The provider-offer-reader live suite (4 of 4 on both databases) lists a day's NBA games and opens a game page through the changed code. The fallback-event-gate suite (16 of 16 on both) also opens a game page. Neither had an NFL-sized day at that point; the live test above was added for that.

## Verification

Command: pnpm verify. It was not run in full on this PC. It failed on the first commit at the client boundary check and passed in CI on 69cbf0d2d2610a836a581b2c197fa627ea1b31ee. This PR's CI on the head that carries this proof decides `pnpm verify`.

## Runtime Verification

Runtime evidence is the live test above and the CI disposable-database jobs in run 52152936812, which use the real repository through PostgREST. Neither staging nor production was changed, and no service was deployed or restarted. The production reads above were made before the fix and only show the fault.

## Merge SHA Binding

Merge SHA: `b86226cd548edaca6eaa1f152ff47953d88fb8a4`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2063
