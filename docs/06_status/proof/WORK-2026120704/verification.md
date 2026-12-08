# PROOF: WORK-2026120704

MERGE_SHA: a333d8b0b5b80f0c47d30d9b65793b88aac557fb

Issue: WORK-2026120704
Tier: T1
result: pass

Verified source SHA: 98b0d73b4c91f560721b2369f630f06657b31743. It is rebuilt on main after #1894 (WORK-2026120705) merged as 8a03723b9d152cb1422f05a95d292df6e7a6a5cb, which is an ancestor. Earlier evidence at 2c98e32 is kept below as history. The proof commit on top changes only this proof directory.

## ASSERTIONS:

- [x] The workflow is advisory and changes no merge input. `ci.yml` is byte-identical to `main`. No required check calls `ephemeral-db-proof.yml`. It has no `secrets.` reference and no `environment:` (`workflow.test.ts`).
- [x] Every job that touches a database asserts the loopback target before seeding or running suites (`workflow.test.ts` "every job that touches a database asserts the loopback target..."). `target.ts` refuses non-loopback and unmarked targets. After the Codex review of f722b70 it also refuses a loopback Postgres URL whose query string can redirect libpq (`host`, `hostaddr`, `service`, anything outside `sslmode`/`connect_timeout`/`application_name`), and it refuses the `PGHOST`/`PGHOSTADDR`/`PGSERVICE`/`PGSERVICEFILE` environment variables (`target.test.ts`).
- [x] Fresh leg at 98b0d73: empty database → all migrations → reference fixtures → every suite in `test:db` + `test:t1-proof:live`. All 34 suites are `must_pass` and all 34 pass with no skipped test (run 47920926926, job 146983380076; e.g. bounded-dedup 4/4). `known_gaps` and `populated_known_gaps` are empty.
- [x] Upgrade leg at 98b0d73: production schema at `a6c561b5` (deploy run 47457680698, "Promote production"), populated by `a6c561b5`'s own code (picks 91, submissions 89, settlement_records 42, audit_log 168; all floors met). All 34 gated suites then pass from the PR head with no excusal (job 146983379579).
- [x] A suite counts as a pass only if it ran at least one test and every test passed. Partly skipped is `skipped-some`, zero tests is `error`, and the gate fails on both (Codex P2 4832116820, unit-tested). Population records a pass only on exit 0 with tests > 0 and no skipped, failed or cancelled test (Codex P2 4832116840, pinned by `workflow.test.ts`).
- [x] Population-only exemption, stated as a limitation: the 12 suites #1894 re-pointed still carry the staging-only target guard in their copies at `a6c561b5`, so those copies cannot seed a loopback database. `baseline.population_exempt` lists them. It removes only the requirement that the production copy pass while seeding. Those 12 production copies are NOT counted as executed. Their PR-head copies are gated on both legs, and the exemption cannot widen the gate (must be a subset of `must_pass`; unit-tested). A stale exemption is reported once production includes 8a03723.
- [x] Mutation: the upgrade leg rejects a `NOT NULL` column without default on a populated table while the fresh leg accepts it (both runs, "Upgrade leg catches a breaking migration (mutation)": success).
- [x] Cancellation drill: a writing proof is SIGKILLed mid-run and the next run passes with no manual cleanup. The bounded-cleanup negative control exits non-zero (both runs, "Cancellation-recovery drill": success; at 98b0d73 job 146983379993 shows `exit_signal: SIGKILL`, `interrupted_by_drill: true`). Bounded run-scoped cleanup reports PENDING, never PASS, until `EPHEMERAL_RUN_CLEANUP_CMD` exists. Since the Codex review of 40f5eda, recovery counts only if the first suite had written rows, was still running when the drill sent SIGKILL, and died of that SIGKILL. A suite that finished on its own is not cancellation evidence (`cancellationEvidence`, unit-tested).
- [x] Concurrency, two unrelated PRs, separate runner-local databases, no secrets: runs 47738481968 and 47738482806. Seeded regression fails the gate: run 47738482017.
- [x] `t1-proof-utv2-1954-promotion-replay` passes on both legs with no excusal. Its fix (run-scoped submitter) landed in #1894. Its production copy also passed during population.
- [x] Redirect negatives: `target.test.ts` (loopback-only target, libpq `host`/`hostaddr`/`service` URL overrides and `PG*` overrides refused) runs as the first step of the fresh job at 98b0d73. `isApprovedLiveProofTarget` negatives (production never qualifies, loopback only with the explicit opt-in) run in `verify` on main since 8a03723.
- [ ] Open (not claimed): `test:ops` registration of the four harness test files. Root `package.json` is outside the admitted scope. The tests run as the first step of the fresh job (44/44 locally at 98b0d73).

## EVIDENCE:

```
At 98b0d73 (cloud session, root):
$ pnpm lint → exit 0    $ pnpm type-check → exit 0    $ pnpm build → exit 0
$ pnpm exec tsx --test scripts/ci/ephemeral-db/*.test.ts → tests 44, pass 44, fail 0
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD → Verdict: PASS, 17 files, no rules
CI at 98b0d73 (ephemeral-db-proof.yml run 47920926926):
  fresh 146983380076: PASS, all 34 gated suites pass
  upgrade 146983379579: population PASS (12 exempt from population only), PASS, all 34 gated suites pass
  mutation 146983380190 success, cancellation drill 146983379993 success (SIGKILL mid-run, recovery passes)

Earlier, at 2c98e32:
$ pnpm lint                                   → exit 0   (2c98e32)
$ pnpm type-check                             → exit 0
$ pnpm build                                  → exit 0
$ pnpm exec tsx --test scripts/ci/ephemeral-db/*.test.ts
  tests 36, pass 36, fail 0                   (also after the baseline.json change)
  tests 38, pass 38, fail 0                   (after the libpq target-override fix)
  tests 39, pass 39, fail 0                   (after the cancellation-evidence fix)
  tests 40, pass 40, fail 0                   (after the drill latency injection)
$ pnpm test   (cloud session, root)
  tests 3811, pass 3799, fail 2, skipped 10
  both failures: scripts/ops/proof-check.test.ts "...when no temp file can be allocated":
  'fixture is vacuous unless mktemp genuinely fails under this TMPDIR' — the fixture
  cannot make mktemp fail for root (known root-only environment failure; file not in this diff)
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
  Verdict: PASS  Changed files: 16  Rules matched: (none)
$ pnpm ops:automation-coverage-check
  [automation-coverage] verdict=PASS fail=0   [executable-wiring] verdict=PASS

CI at 2c98e32 (ephemeral-db-proof.yml):
  pull_request run 47843673333: fresh PASS (21/21 gated; 22/34 overall), mutation PASS, cancel drill PASS
  push run 47843656231: upgrade PASS (20/20 gated; 21/34 overall), mutation PASS, cancel drill PASS;
    its fresh job failed once on t1-proof-atomicity 'Unable to deserialize cloned data due to
    invalid or unsupported version' (node:test worker IPC, not a DB result; the same suite passed
    in the pull_request run). Failed job re-run: attempt 2 fresh PASS (job 146715418651).
```

## Verification

The current commands above ran on 98b0d73b4c91f560721b2369f630f06657b31743; the earlier block ran on 2c98e3239facebece5c1ef06a3d977e96158e426. `pnpm verify` as a whole needs `local.env` (env:check), which this cloud session lacks. Its stages are recorded above. The binding gates are CI `verify` and `Writable DB proof (staging only)` on the PR head. They are unchanged by this lane and still required.

Runtime proof: the ephemeral legs run the real live suites against a real Postgres/PostgREST (Supabase CLI stack) on the runner, not in-memory repositories. This lane changes no application runtime, schema, production, deployment or delivery path. Coverage at 98b0d73, on main that includes #1894: fresh 34/34 and upgrade 34/34, all gated, none excused. (At 2c98e32, before #1894, standalone coverage was fresh 22/34 and upgrade 21/34.)

## Merge SHA Binding

Merge SHA: `a333d8b0b5b80f0c47d30d9b65793b88aac557fb`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1887
