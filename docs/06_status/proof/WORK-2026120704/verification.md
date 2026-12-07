# PROOF: WORK-2026120704

MERGE_SHA: pending merge

Issue: WORK-2026120704
Tier: T1
result: pass

Verified source SHA: 2c98e3239facebece5c1ef06a3d977e96158e426 (lane-admitted squash). The proof commit on top changes only governance and proof files plus `baseline.json` (1886 promoted to `must_pass`, below).

## ASSERTIONS:

- [x] The workflow is advisory and changes no merge input. `ci.yml` is byte-identical to `main`. No required check calls `ephemeral-db-proof.yml`. It has no `secrets.` reference and no `environment:` (`workflow.test.ts`).
- [x] Every job that touches a database asserts the loopback target before seeding or running suites (`workflow.test.ts` "every job that touches a database asserts the loopback target..."). `target.ts` refuses non-loopback and unmarked targets. After the Codex review of f722b70 it also refuses a loopback Postgres URL whose query string can redirect libpq (`host`, `hostaddr`, `service`, anything outside `sslmode`/`connect_timeout`/`application_name`), and it refuses the `PGHOST`/`PGHOSTADDR`/`PGSERVICE`/`PGSERVICEFILE` environment variables (`target.test.ts`).
- [x] Fresh leg: empty database → all migrations → reference fixtures → every suite in `test:db` + `test:t1-proof:live`. All 21 gated suites pass at 2c98e32 (run 47843673333, job 146713656964). 1886 settlement-batch also passes there and during production-code population, so this proof commit moves it to `must_pass` (22). The other 12 failures are the `known_gaps`, each pinned to the staging host.
- [x] Upgrade leg: production schema at `a6c561b5` (deploy run 47457680698, "Promote production"), populated by `a6c561b5`'s own code. The population floors are met. All 20 gated suites pass after upgrade (run 47843656231 attempt 2, job 146715501192). The production DB's newest applied migration `20261010170100_wnba_participant_catalog` is the newest migration file at `a6c561b5`, and `main` adds none.
- [x] Mutation: the upgrade leg rejects a `NOT NULL` column without default on a populated table while the fresh leg accepts it (both runs, "Upgrade leg catches a breaking migration (mutation)": success).
- [x] Cancellation drill: a writing proof is SIGKILLed mid-run and the next run passes with no manual cleanup. The bounded-cleanup negative control exits non-zero (both runs, "Cancellation-recovery drill": success). Bounded run-scoped cleanup reports PENDING, never PASS, until `EPHEMERAL_RUN_CLEANUP_CMD` exists. Since the Codex review of 40f5eda, recovery counts only if the first suite had written rows, was still running when the drill sent SIGKILL, and died of that SIGKILL. A suite that finished on its own is not cancellation evidence (`cancellationEvidence`, unit-tested).
- [x] Concurrency, two unrelated PRs, separate runner-local databases, no secrets: runs 47738481968 and 47738482806. Seeded regression fails the gate: run 47738482017.
- [ ] Open (not claimed): `t1-proof-utv2-1954-promotion-replay` fails 0/5 on the upgrade leg and is excused only there (`populated_known_gaps`). That is not a pass and not a waiver. Leading hypothesis: production-populated `api` picks spend the exposure gate's per-submitter daily cap, so the proof's picks are exposure-suppressed at score 0. The fix is being proven on evidence PR #1893. It edits an `apps/api` test, which is runtime scope and outside this governance lane.
- [ ] Open (not claimed): `test:ops` registration of the four harness test files. Root `package.json` is outside the admitted scope. The tests run as the first step of the fresh job (36/36 locally).

## EVIDENCE:

```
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

Commands above ran on 2c98e3239facebece5c1ef06a3d977e96158e426. `pnpm verify` as a whole needs `local.env` (env:check), which this cloud session lacks. Its stages are recorded above. The binding gates are CI `verify` and `Writable DB proof (staging only)` on the PR head. They are unchanged by this lane and still required.

Runtime proof: the ephemeral legs run the real live suites against a real Postgres/PostgREST (Supabase CLI stack) on the runner, not in-memory repositories. This lane changes no application runtime, schema, production, deployment or delivery path. Standalone coverage at 2c98e32 is fresh 22/34 and upgrade 21/34. The 34/34 and 33/34 figures from evidence PR #1893 are composite (#1887 plus #1894) and are not claimed here.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1887
