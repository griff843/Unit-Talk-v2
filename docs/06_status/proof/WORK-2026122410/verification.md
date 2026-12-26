# PROOF: WORK-2026122410

MERGE_SHA: f5023d158d921aa2d9a892ace8a012a1dd7742e3
ASSERTIONS: 7
EVIDENCE: docs/06_status/proof/WORK-2026122410/verification.md, docs/06_status/proof/WORK-2026122410/diff-summary.md, docs/06_status/proof/WORK-2026122410/evidence.json

Issue: WORK-2026122410
Tier: T1
result: pass
Verified source commit: 29556ead5acf4391b16d3e963daadd38c85d7217
Hosted staging: NOT RUN by this PR. The staging proof runs on main after the merge.
Production: NOT READ OR CHANGED by this proof. Nothing was deployed.

## Summary

Team search and the catalog each read teams in one request. The database API returns at most 1,000 rows, so teams past that were missing without an error. Both now read until a page comes back empty.

## ASSERTIONS:

Unit tests are in `packages/db/src/canonical-reference-schema.test.ts`.

- [x] **AC1, search** A team at row 1,200 of 1,500 is found with a server cap of 1,000 and of 400. Test: "searchTeams finds a team past the first page when the server returns N rows at a time".
- [x] **AC1, catalog** The catalog lists all 1,500 teams with both caps. Test: "the catalog lists every team when the server returns N rows at a time".
- [x] **AC1, no progress** A page that does not move past the last id is an error, not an endless read. Test: "a page that does not move past the last team is an error, not an endless read".
- [x] **AC1, breaks** Each deliberate break fails the new tests. See the table under EVIDENCE.
- [x] **AC2, real database** On both disposable CI databases, teams stored past the first 1,000 rows are found through the search and the catalog, and the fixtures are removed. Live test in the fallback-event-gate suite, 16 of 16 on each. A control in the test first shows that one read does not return the target.
- [x] **AC2, lower cap** With the real API capped at 250 rows, the new test passes. The version that stopped at a short page fails it.
- [x] **AC3** `pnpm verify` and all four disposable-database jobs passed in this PR's CI on the verified source commit.
- [ ] **AC4, after merge:** the staging proof passes on main. Not shown yet. On 2026-12-25 leftover test teams were deleted from staging and that proof now passes without this fix, so a green run alone does not prove it. The new live test in that run does.

## EVIDENCE:

### Unit tests (cloud container, no database)

Run on a commit whose code and tests are identical to the verified source commit.

```text
packages/db/src/canonical-reference-schema.test.ts  # tests 39   # pass 37   # fail 0  # skipped 2
packages/db/src/provider-offer-readers.test.ts and the API's validation and server tests: 0 failed
npx eslint <the changed .ts files>                  rc=0
npx tsc --noEmit -p packages/db, -p apps/api        no errors
```

The two skipped tests are not from this change and need a database: the NCAAF and WNBA rollback tests.

### Deliberate breaks

```text
stop at the first short page (unit tests)                       # pass 33  # fail 4
return after one page (live test, real database)                # pass 0   # fail 1
catalog read in one request (live test, real database)          # pass 0   # fail 1
stop at the first short page (live test, API capped at 250)     # pass 0   # fail 1
this change (live test, API capped at 250)                      # pass 1   # fail 0
```

The second and third were run on the first catalog commit, before the read was changed to end at an empty page.

### Live suite on a full local Supabase stack (all migrations, loopback, seeded by the CI script)

```text
apps/api fallback-event-gate live suite  # tests 16  # pass 16  # fail 0  # skipped 0
```

### PR CI on 29556ead5 (run 51845344786)

```text
pr-static (job 160285562117):                                                  success
verify (job 160288218482):                                                     success
Fresh install + live suites (job 160285562360):                                success, fallback-event-gate 16/16, PASS: all 38 gated baseline suites pass on the disposable database.
Upgrade from production schema + live suites (job 160285562388):               success, fallback-event-gate 16/16, PASS: all 38 gated baseline suites pass on the disposable database.
Cancellation-recovery drill (job 160285562386):                                success
Upgrade leg catches a breaking migration (mutation) (job 160285562381):        success
```

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on 29556ead5acf4391b16d3e963daadd38c85d7217 (run 51845344786, job 160288218482), together with all four disposable-database jobs. It was not run locally end to end; the local steps are listed above. `npx tsx scripts/ci/r-level-check.ts --base origin/main`: Verdict: PASS, no rule matched.

## Runtime Verification

Runtime evidence is the CI disposable-database jobs on 29556ead5acf4391b16d3e963daadd38c85d7217 and the disposable local stack above, which use the real repository through PostgREST. Neither staging nor production was changed, and no service was deployed or restarted.

## Merge SHA Binding

Merge SHA: `f5023d158d921aa2d9a892ace8a012a1dd7742e3`
PR: https://github.com/griff843/Unit-Talk-v2/pull/2050
