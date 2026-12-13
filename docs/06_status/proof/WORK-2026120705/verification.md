# PROOF: WORK-2026120705

MERGE_SHA: 8a03723b9d152cb1422f05a95d292df6e7a6a5cb

> Record each command actually executed and its real result before review.
> `post-merge-lane-close.yml` binds the merge SHA; never write one here by hand.

Issue: WORK-2026120705
Tier: T1
result: PASS

## ASSERTIONS:

- [x] Staging qualifies with or without the opt-in (privileged-client-boundary test 18).
- [x] Production never qualifies, even with the opt-in (test 19).
- [x] A literal loopback database qualifies only with the exact opt-in value (test 20).
- [x] The offline unit-suite placeholder `http://127.0.0.1:1` is not a proof target without the opt-in (test 21).
- [x] Other hosts, DNS aliases of loopback, empty and malformed values never qualify (test 22).
- [x] The staging Writable DB proof stays green on this PR, so staging behaviour is unchanged (the staging job never sets the opt-in).
- [x] The 12 re-pointed suites and 1954 pass on a disposable loopback database on both legs: evidence PR #1893 at 54e5d5a (never merge; #1887 seed plus this rule), run 47843374849, fresh 34/34 and upgrade 34/34.

## EVIDENCE:

Code under test: 123e7a7eacc5de5257fc3f97fb8607b8c8882352 (admitted head). Cloud container, Node 22, root.

`pnpm exec tsx --test packages/db/src/privileged-client-boundary.test.ts`:

```
# tests 22
# pass 22
# fail 0
```

Mutation checks on `isApprovedLiveProofTarget`, each reverted after:

```
M1 opt-in dropped (return isLoopbackTarget(supabaseUrl)):
not ok 20 - WORK-2026120705 live-proof target: a literal loopback database qualifies only with the explicit opt-in
not ok 21 - WORK-2026120705 live-proof target: the offline unit-suite placeholder is not a proof target without the opt-in
# pass 20
# fail 2

M2 loopback check dropped (opt-in && Boolean(supabaseUrl)):
not ok 19 - WORK-2026120705 live-proof target: production never qualifies, even with the opt-in
not ok 22 - WORK-2026120705 live-proof target: other hosts, DNS aliases of loopback, and empty values never qualify
# pass 20
# fail 2
```

Disposable database, both legs (evidence PR #1893 at 54e5d5a, run https://github.com/griff843/Unit-Talk-v2/actions/runs/47843374849): fresh 34/34, upgrade from the production schema 34/34, including `t1-proof-utv2-1954-promotion-replay` 5/5 on each leg (it was 0/5 on the upgrade leg before the run-scoped submitter). PM accepted these composite figures in #1887 comment 7487190249. They are not claimed for this PR alone; the exact integrated head is re-proved after merge.

Live staging on this head: CI job `Writable DB proof (staging only)`, run 47888654423, job 146872543401, head 123e7a7eacc5de5257fc3f97fb8607b8c8882352, success. `ci:assert-staging` passed, then `test:db` (database-smoke) 9/9, and across every live staging suite:

```
191 tests, 191 pass, 0 fail, 0 skipped
```

That includes all 12 re-pointed suites, sgo-journey, odds-api-scores and the 1954 promotion replay. The staging job never sets the opt-in, so this shows staging behaviour is unchanged.

## Verification

Run at 123e7a7eacc5de5257fc3f97fb8607b8c8882352:

```
pnpm lint                     exit 0
pnpm type-check               exit 0
pnpm build                    exit 0
pnpm test                     exit 1: 3,811 tests, 3,799 pass, 2 fail, 10 skipped. Both failures are scripts/ops/proof-check.test.ts
                              '...when no temp file can be allocated' (the fixture cannot make mktemp fail for root). Known
                              root-only environment failure; that file is not in this diff. CI verify on the head is authoritative.
pnpm ci:db-client-boundary    OK
privileged-client-boundary    22/22
npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD   Verdict: PASS (rule lifecycle-fsm matched, artifacts satisfied)
pnpm verify                   not run as a whole: env:check needs local.env, which this cloud session lacks; its stages are above.
```

Live-DB proof is the `Writable DB proof (staging only)` job on the PR head (serialized in `staging-ci-db`).

## Merge SHA Binding

Merge SHA: `8a03723b9d152cb1422f05a95d292df6e7a6a5cb`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1894
