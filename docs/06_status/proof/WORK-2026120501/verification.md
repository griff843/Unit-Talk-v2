# PROOF: WORK-2026120501

MERGE_SHA: 661bfbef13471ed488ffc00137d383ed70d3b427

> Scaffolded by `ops:lane-start`. Record each command actually executed and its
> real result before review. `post-merge-lane-close.yml` binds the merge SHA;
> never write one here by hand.

Issue: WORK-2026120501
Tier: T2
result: PASS

## ASSERTIONS:

- [x] A foreign write that moves the shared population during the read (the CI 37,743 → 37,741 case) is discarded, and the proof passes on the next stable window (test: an unrelated write during the read is discarded, and the proof passes on the next stable window).
- [x] The reader's own fail-closed `population membership changed while paging` error is re-observed, not reported as a reader defect (test: the reader's own fail-closed paging drift is retried).
- [x] A truncating reader still fails on a stable population after exactly one read, and still fails after a drift-forced retry (two truncation tests).
- [x] A duplicating reader still fails on a stable population.
- [x] A non-drift error (statement timeout) propagates on the first attempt.
- [x] Drift that never settles, or a reader that always reports drift, fails closed with `PersistentPopulationDriftError` and never passes.
- [x] WORK0307 (settled-voided, track-only-validated, validated) and WORK-2026101401 (full read plus both slices) use the helper. Every completeness, ordering, slice, fixture, settlement-history and zero-outbox assertion is unchanged.
- [x] Scope addition (Griff, 2026-12-07): the provider-offer reader proof's cleanup delete and leftover count are bounded to the fixture's one-day `snapshot_at` window, so they prune to one partition instead of 365.
- [x] Scope addition: the bounded-dedup proof chooses its event only from rows at or before now, so another proof's future-dated fixture can no longer stand in for "the most recent real event". Its performance assertion and stale-data skip are unchanged.

## EVIDENCE:

Code under test: commit 9dbe166fa8d817bbffde5ca360d13b14a8e2f063 (the last commit touching `apps/`). Cloud container, Node 22, run as a non-root user.

`tsx --test apps/api/src/t1-proof-work-2026110307-keyset-paging-live.test.ts` (the live test skips without staging-ci credentials; the helper tests need none):

```
ok 1 - WORK0307 staging: complete readers and duplicate timestamp boundary mutations # SKIP requires staging-ci CI_SUPABASE_* credentials and CI_FIXTURE_RUN_ID; writable proof deferred locally
ok 2 - an unrelated write during the read is discarded, and the proof passes on the next stable window
ok 3 - the reader's own fail-closed paging drift is retried, not reported as a reader defect
ok 4 - a truncating reader still fails on a stable population (regression is not retried away)
ok 5 - a truncating reader still fails even when unrelated writes force a retry first
ok 6 - a reader that duplicates rows across pages still fails on a stable population
ok 7 - a non-drift reader error propagates immediately (a statement timeout is not drift)
ok 8 - drift that never settles fails closed after maxAttempts, never passes
ok 9 - a reader that always reports paging drift fails closed rather than passing
ok 10 - isPagingDriftError matches only the reader drift messages
ok 11 - maxAttempts must be a positive integer
# tests 11
# pass 10
# fail 0
# skipped 1
```

Mutation checks on `stable-population-observation.ts`, each reverted after:

```
M1 every observation treated as stable (if (after === before) -> if (true)):
not ok 2 - an unrelated write during the read is discarded, and the proof passes on the next stable window
not ok 5 - a truncating reader still fails even when unrelated writes force a retry first
not ok 8 - drift that never settles fails closed after maxAttempts, never passes
# pass 7
# fail 3

M2 every reader error treated as drift (non-drift rethrow removed):
not ok 7 - a non-drift reader error propagates immediately (a statement timeout is not drift)
# pass 9
# fail 1
```

Live staging, earlier content head 4a16b62 (PR #1878, job 145721174648). Both changed proofs passed. The only failure in that job was the CLV offer-lookup statement timeout in `odds-api-scores-staging.t1-proof`, since fixed on main by WORK-2026120302 (#1877):

```
# {"label":"settled-voided","exactCount":31693,"rows":31693,"elapsedMs":21151.338603,"statementTimeoutMs":8000,"attempts":1,"discardedDrift":[]}
# {"label":"track-only-validated","exactCount":13660,"rows":13660,"elapsedMs":8113.031838999999,"statementTimeoutMs":8000,"attempts":1,"discardedDrift":[]}
# {"label":"validated","exactCount":38143,"rows":38143,"elapsedMs":26984.874593,"statementTimeoutMs":8000,"attempts":1,"discardedDrift":[]}
ok 5 - WORK-2026101401: repaired performance readers reconcile with exact live PostgREST counts
ok 11 - WORK0307 staging: complete readers and duplicate timestamp boundary mutations
```

Scope addition, code commit 448c12a084eca5d4754df24f9382c0d738a3ca75. Read-only checks against staging (2026-12-07 ~01:25 UTC):

```
EXPLAIN select id from provider_offer_history where provider_event_id='x';
  -> 365 partitions in plan, Planning Time: 450.725 ms (idle)
EXPLAIN ... and snapshot_at >= '2026-12-08' and snapshot_at < '2026-12-09';
  -> Seq Scan on provider_offer_history_p20261208 only, Planning Time: 20.727 ms
Newest rows by snapshot_at before the fix (earlier the same night): provider_event_id 'work0705-utv2-1630-47723147013-1-6fbc782e-hist', snapshot_at 2026-12-08 12:02:00+00
Newest row with snapshot_at <= now(): 'utv2-1898-evt-410c5374-fresh' at 2026-12-07 01:11:57, 2 rows inside [now-72h, now]
```

Local, no credentials: `tsx --test apps/ingestor/src/t1-proof-utv2-1282-bounded-dedup.test.ts` 4 tests, 3 pass, 0 fail, 1 skipped (live). The provider-offer reader file skips both live tests locally. `pnpm lint` and `pnpm type-check` exit 0 on the changed files.

## Verification

Run at 9dbe166fa8d817bbffde5ca360d13b14a8e2f063:

```
pnpm lint          exit 0  (inside verify:static)
pnpm type-check    exit 0  (inside verify:static)
pnpm build         exit 0  (inside verify:static)
pnpm test          exit 0  (inside verify:static; 8,567 tests: 8,513 pass, 0 fail, 33 skipped)
pnpm verify        exit 1: verify:static passed (sync-check, system-alignment PASS, automation-coverage PASS, executable-wiring PASS, env:check, lint, type-check, build, pnpm test 8,567 tests: 8,513 pass, 0 fail, 33 skipped). test:live-db then failed with "SUPABASE_SERVICE_ROLE_KEY required": run deliberately without staging credentials, so this cloud session doesn't become one more unserialized staging writer.
npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD   Verdict: PASS, no rules matched
```

Live-DB proof is the `Writable DB proof (staging only)` job on the PR head (serialized in `staging-ci-db`).

## Merge SHA Binding

Merge SHA: `661bfbef13471ed488ffc00137d383ed70d3b427`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1882
