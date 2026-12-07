# PROOF: WORK-2026120302

MERGE_SHA: ddc05b23338db5a127de4960fdbf149dd113e372

Issue: WORK-2026120302
Tier: T1
result: PASS_LIVE_STAGING_ON_PRIOR_HEAD_RECONFIRM_ON_NEW_HEAD

## ASSERTIONS:

- [x] The market-mismatch diagnostic (`logMarketMismatchIfNeeded`) requests only this event's offers, with `snapshot_at` in [event start - 30 days, event start]. Both bounds are normalized ISO instants. Proven by `apps/api/src/clv-service.test.ts`, "market-mismatch diagnostic reads only the event-scoped, partition-prunable offer window". The test includes a same-event offer 31 days before start, which only the lower bound excludes.
- [x] In-memory `listByProvider` with a scope keeps both bounds inclusive and excludes rows outside the window, other events and null `snapshot_at`. It compares `-04:00` offset bounds as instants. Proven by the two in-memory scope tests in `clv-service.test.ts`.
- [x] `listByProvider` without a scope behaves as before. The interface change is additive and optional. Proven by `pnpm type-check` and the full `pnpm test` suite with 0 failures.
- [x] An event start that can't be parsed yields no candidates and no unbounded read.
- [x] Live staging: the scoped read prunes to 31 of 365 partitions, with planning 72.9 ms vs 662.9 ms for the old unscoped read. CI "Writable DB proof (staging only)" passed 180/180 on c69853ba5b7dc0ed9e831bb5744eb25920c91226. It re-runs on the new head and should be re-confirmed there.
- [x] Live-DB proof case for the scoped read, in the provider-offer reader live proof file: "WORK-2026120302 staging: listByProvider with an event scope reads only that event inside the inclusive snapshot_at window". It is read-only and uses the file's existing staging gate (CI only, hostname xskgrzbteyqdufktjrjx, skipped without the CI fixture run id) and the real database repository bundle. It finds a recent real sgo event with a partition-pruned discovery read (snapshot_at window ending now: 3, then 30, then 180 days). It calls `listByProvider('sgo', { providerEventId, snapshotAtOrAfter: anchor - 30 d, snapshotAtOrBefore: anchor })` and asserts the result is non-empty, every row is that sgo event with snapshot_at inside the inclusive bounds, and the call takes under 4 s (half the 8 s statement timeout). No writes and no population counts. The file's existing case and its assertions are unchanged. It runs in CI "Writable DB proof (staging only)" through `pnpm test:t1-proof:live`, and its result on the new head is pending that run.

## EVIDENCE:

Lane worktree on WSL Ubuntu-24.04, Node 22.23.5, pnpm 10.29.3.

Full runs at a543d2d02 (code identical to the final commit except the upper-bound normalization and the tests/docs added since):

```
ops:preflight            VERDICT: PASS (41 checks: 38 PASS, 3 SKIP PF1/PE2/PR8)
pnpm lint                exit 0
pnpm type-check          exit 0
pnpm test                tests 8262, pass 8248, fail 0, skipped 13, todo 1
npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
                         Verdict: PASS; Changed files: 9; Rules matched: (none)
pnpm ci:assert-staging   OK: target is the approved staging project xskgrzbteyqdufktjrjx
pnpm test:db             exit 0; tests 9, pass 0, skipped 9
                         (laptop local.env has SUPABASE_ANON_KEY empty; no credentials were added)
```

At the final commit (normalization, new tests and docs):

```
pnpm lint                                     exit 0
pnpm type-check                               exit 0
npx tsx --test apps/api/src/clv-service.test.ts   tests 51, pass 51, fail 0
```

With the live-DB proof case added. The laptop has no staging-ci credentials, so the provider-offer reader live proof file skips locally by its gate, and the case runs in CI:

```
npx tsx --test <provider-offer reader live proof file>   tests 2, pass 0, fail 0, skipped 2 (local gate)
```

Live staging, read-only `EXPLAIN (ANALYZE, SUMMARY, FORMAT TEXT)` on xskgrzbteyqdufktjrjx, 2026-12-05 15:10:10Z / 15:10:11Z:

```
Q1 scoped   provider_key='sgo' AND provider_event_id='utv2-1898-evt-affb736f'
            AND snapshot_at BETWEEN '2026-11-04T04:17:33Z' AND '2026-12-04T04:17:33Z'
            ORDER BY snapshot_at DESC LIMIT 1000
            -> 4 rows; planning 72.9 ms; execution 43.6 ms; 31 of 365 partitions
Q2 unscoped provider_key='sgo' ORDER BY snapshot_at DESC LIMIT 1000   (old path)
            -> 1000 rows (max_rows cap); planning 662.9 ms; execution 66.0 ms; all 365 partitions
```

CI "Writable DB proof (staging only)", run 47534503672, job 145718968716, head c69853ba5b7dc0ed9e831bb5744eb25920c91226, 15:09:32Z to 15:24:51Z: success. 180 tests, 180 pass, 0 fail, 0 skipped. That covers test:db 9/9 plus the t1-proof:live suites, including the Track Only staging grading proof that failed on PR #1875.

## Verification

`pnpm verify` at a543d2d02 exited 1:

- `verify:static`: PASS. Every stage passed: ci:db-client-boundary, ops:sync-check, ops:system-alignment-check, ops:automation-coverage-check, env:check, lint, type-check, build, test (including t1-proof:local), test:production-post-migration, smart-form verify and verify:commands. 8525 tests, 8511 pass, 0 fail, 13 skipped, 1 todo.
- `test:live-db` on the laptop: ci:assert-staging OK. test:db 9/9 skipped (empty anon key). t1-proof:live: 145 tests, 129 pass, 1 fail, 15 skipped.
  - The one failure is the capper-attribution live proof, test 5, "repaired performance readers reconcile with exact live PostgREST counts". Its message is `population changed during proof` (38016 !== 38013). That is its concurrent-write guard firing while other lanes' CI writes to the shared staging project.
  - That test file is not in this diff.
  - The same guard failed the same way on clean main in PR #1873's proof.
  - It was not re-run and no assertion was weakened.
  - The CI run of the same live suites on c69853ba5b7dc0ed9e831bb5744eb25920c91226 passed 180/180.

## Merge SHA Binding

Merge SHA: `ddc05b23338db5a127de4960fdbf149dd113e372`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1877
