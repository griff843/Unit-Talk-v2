# PROOF: WORK-2026122405

MERGE_SHA: pending merge
ASSERTIONS: 7
EVIDENCE: docs/06_status/proof/WORK-2026122405/verification.md, docs/06_status/proof/WORK-2026122405/diff-summary.md, docs/06_status/proof/WORK-2026122405/evidence.json

Issue: WORK-2026122405
Tier: T1
result: pass for the offline tests and CI named below; no real-database run of this tool
Verified source commit: b7c3fb8aaae7c2fcba6ca22678e87c20fbdd321e
Roster tool against a real database: NOT RUN.
Production load: NOT RUN. Nothing here proves one.

## Summary

The tool reads full rosters from SGO, compares them with `participants`, and prints one plan to review. A separate run, started by hand, applies exactly that plan. An independent review of e4d254ea9 found that a team or league with an empty answer still counted as covered ([finding](https://github.com/griff843/Unit-Talk-v2/pull/2061#issuecomment-8121501627)). Commit e48ed7bf5 corrects that. The verified commit b7c3fb8aa is that code plus merges of main, the last at c62e02b4e; the tool, its workflow and `package.json` are the same in both.

## ASSERTIONS:

All tests named here are offline, in `scripts/ops/reference-catalog`. They use synthetic data.

- [x] An empty, missing, thin, swollen or unread team holds its whole league. Test: "an empty, missing, thin, swollen or unread team stops its league, and nobody in it is called gone".
- [x] A production import needs a full read of the four approved leagues with nothing held, and re-counts every team from the plan. Test: "only a full read of the four approved leagues, with nothing held, may be imported".
- [x] A 404 on any page is a failed read; a successful empty page is a normal end. Test: "a 404, a refusal or an ignored filter is a failed read, and a successful empty page is a normal end".
- [x] An incomplete read keeps existing players and marks their links unverified, never stale. Tests: "a half-read league waits, and older provider data cannot undo a newer link" and "a roster that was not read makes links unverified, never stale".
- [x] Only the reviewed plan is applied, and a repeat writes nothing. Test: "the reviewed plan is applied once, and a repeat writes nothing".
- [x] An undo restores details and never deletes a player. Test: "an undo restores imported details, keeps newer ones, and never deletes a player".
- [x] Production opens only from the hand-started workflow on main. Test: "production opens only from the hand-started workflow on main, for the one project".
- [ ] The same behavior on a real database. `pnpm test:reference-catalog-live` was not run by this lane or by CI: the lane's workstation has no working Docker, so it cannot start a disposable Supabase. The project coordinator reports one run in a cloud session, 10 of 10 passed, on tree 9522a7d29, where the tool, its workflow and `package.json` are the same as here. This lane did not see its log and does not claim it as proof.
- [ ] A production roster load. Not run and not claimed.

## EVIDENCE:

### Local checks (b7c3fb8aa, no database)

```text
reference-catalog, importer and production tests   # tests 38   # pass 38   # fail 0   # skipped 0
eslint scripts/ops/reference-catalog               rc=0
pnpm type-check                                    rc=0
```

They ran on the lane's workstation on 2026-12-28, after the merge of main.

### Earlier PR CI on b327da7c5, before the merge of main (run 52132349438)

```text
pr-static (job 161202116976):                                            success, includes the three offline roster test files
verify (job 161206468046):                                               success
Fresh install + live suites (job 161202117185):                          success, PASS: all 38 gated baseline suites pass on the disposable database.
Upgrade from production schema + live suites (job 161202117412):         success, PASS: all 38 gated baseline suites pass on the disposable database.
Cancellation-recovery drill (job 161202117298):                          success
Upgrade leg catches a breaking migration (mutation) (job 161202117332):  success
```

The database jobs ran the repository's general suites. Their logs do not show the roster tool's own live suite, so they do not prove this tool against a database.

### Production starting state

A read-only query run by the project coordinator, not by this lane, at 2026-12-27T16:00:39Z:

```sql
select sport, participant_type, count(*) from participants
where sport in ('NBA','NFL','NHL','MLB') group by 1,2
```

```text
sport  teams  players
NBA    30     430
NFL    32     0
NHL    32     318
MLB    30     951
```

This shows only the state before any load. No production load has run.

## Verification

Commands run on b7c3fb8aaae7c2fcba6ca22678e87c20fbdd321e, on the lane's workstation: the three offline test files, pnpm type-check, and eslint on `scripts/ops/reference-catalog`. All passed.

Command: pnpm verify, with pnpm test:db. Neither was run locally. This PR's CI decides them on the head that carries this proof. The last complete pass before the merges of main was run 52134424128, on 8f6a0c1fe1ccb9b0e30b55f9ef76eb6c2a8d949f. Run 52191151404, on the previous head 72603515a, failed; this merge brings in main's fix for the closing-price test that failed around midnight UTC.

## Runtime Verification

No runtime behavior of this tool is proven. The database evidence is limited to the general CI suites and the production starting state above. This lane made no staging, production or SGO run for this proof, and nothing was deployed.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2061
