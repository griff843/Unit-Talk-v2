# PROOF: WORK-2026120302

MERGE_SHA: pending merge

Issue: WORK-2026120302
Tier: T1
result: PASS_STATIC_LIVE_DB_PENDING_CI

## ASSERTIONS:

- [x] The market-mismatch diagnostic requests only offers for this event, with `snapshot_at` in [event start - 30 days, event start]. Proven by `apps/api/src/clv-service.test.ts`, "market-mismatch diagnostic reads only the event-scoped, partition-prunable offer window" (ok).
- [x] `listByProvider` without a scope behaves as before. The interface change is additive and optional. Proven by `pnpm type-check` and the full `pnpm test` suite with 0 failures.
- [x] An event start that can't be parsed yields no candidates and no unbounded read (the guard in `clv-service.ts`).
- [ ] Live staging proof of the bounded query: pending CI job "Writable DB proof (staging only)" on this PR. The laptop run did not exercise the database (see below).

## EVIDENCE:

Lane worktree on WSL Ubuntu-24.04, Node 22.23.5, pnpm 10.29.3, HEAD a543d2d027caf11be8a023f8645002925eea951a (code commit 92c66141a):

```
ops:preflight            VERDICT: PASS (41 checks: 38 PASS, 3 SKIP PF1/PE2/PR8)
pnpm lint                exit 0
pnpm type-check          exit 0
pnpm test                tests 8262, pass 8248, fail 0, skipped 13, todo 1
npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
                         Verdict: PASS; Changed files: 9; Rules matched: (none)
pnpm ci:assert-staging   OK: target is the approved staging project xskgrzbteyqdufktjrjx
pnpm test:db             exit 0; tests 9, pass 0, skipped 9
                         (SKIP "SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY not configured":
                          the laptop local.env has SUPABASE_ANON_KEY empty; no credentials were added)
```

## Verification

`pnpm verify` at a543d2d02 exited 1:

- `verify:static`: PASS. Every stage passed: ci:db-client-boundary, ops:sync-check, ops:system-alignment-check, ops:automation-coverage-check, env:check, lint, type-check, build, test (including t1-proof:local), test:production-post-migration, smart-form verify and verify:commands. 8525 tests, 8511 pass, 0 fail, 13 skipped, 1 todo.
- `test:live-db`: ci:assert-staging OK (xskgrzbteyqdufktjrjx). test:db 9/9 skipped (empty anon key, as above). t1-proof:live: 145 tests, 129 pass, 1 fail, 15 skipped.
  - The one failure is the capper-attribution live proof, test 5, "repaired performance readers reconcile with exact live PostgREST counts". Its message is `population changed during proof` (38016 !== 38013). That is its concurrent-write guard firing while other lanes' CI writes to the shared staging project.
  - That test file is not in this diff. `git diff origin/main...HEAD` touches only the 9 files in diff-summary.md.
  - The same guard failed the same way on clean main in PR #1873's proof.
  - The test was not re-run and no assertion was weakened.

The database proof of record is the PR's CI job "Writable DB proof (staging only)", which has the staging-ci credentials.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1877
