# PROOF: WORK-2026120603

MERGE_SHA: df63e53d9ff95d5e68a85cd6a6820a0e63ad05cc

Issue: WORK-2026120603
Tier: T1
result: pass

Verified source SHA: 56298b8762143b6c135b7b53214eed721b2dd4a3. That is the code head after the three in-lane review fixes, on main `a03ee4152594edc0ca7c7d6640de1957aab3d245`. The proof commit on top of it changes only this proof directory.

Lane history on this branch:
- `747e7420dcb0b14f3184bd734a38854906550aa6`: the admitted squash of #1880.
- `94a388c17`: review fix 1, grading start row.
- `e71c4b375`: `pr_url` bound in the lane manifest.
- `afef9eb9b`: review fix 2, TOAST counters and floor message.
- `56298b8762143b6c135b7b53214eed721b2dd4a3`: review fix 3, results provenance.

## ASSERTIONS:

- [x] DB tripwire (#1847 port): none of these trip it any more:
  - a missing manual `last_vacuum`
  - idle tables with reset stats
  - a partitioned parent without stats
  - the TOAST share of an append-only table

  The 2026-06-22 bloat signature still trips critical. Each table-size threshold is asserted unchanged (`scripts/ops/workflow-hardening.test.ts`).
- [x] DB tripwire alert target: the workflow binds no Linear secret or variable. Alerts go to `vars.DB_TRIPWIRE_ALERT_ISSUE` using the job token with `issues: write`. A malformed value is a harness error, and unset is annotated (`workflow-hardening.test.ts`, "the alert target is a GitHub issue number").
- [x] Review fix 2 (TOAST): the TOAST query LEFT JOINs `pg_stat_all_tables`, so its counters can be NULL. Only a plain non-negative integer counts as an observation (`parseTupleCounter`).
  - A real `0` is still an observed pass.
  - A NULL, partly missing, negative or unparseable counter is `not_run` and `observed: false`. It is never a measured zero.
  - The gap is listed in the step summary.
  - `--assert-healthy` prints it beside the verdict as `[UNOBSERVED]` lines plus a `::warning` annotation, and reads "HEALTHY for the N executed check(s) only".

  Offline fixtures, including an offline `--assert-healthy` receipt run: `workflow-hardening.test.ts` "TOAST counters that are missing or unparseable are unobserved" and "--assert-healthy names unobserved checks".
- [x] Review fix 2 (floor message): a high ratio held under the minimum-dead-tuple floor (10 live / 30 dead) now reports the 75.0% ratio, the 20% ratio threshold, and the floor 52 = 50 + 0.2 x 10 live. It explains that the run is too small to trip. It no longer reads "75.0% is within 20%". The tripped and within-threshold wording is also asserted.
- [x] Posture declaration: with `PROVIDER_INGESTION_POSTURE` unset, every existing alarm is unchanged (fail closed). A value other than `parked` or `active` is refused. Tests: `ingestor-alert-check.test.ts`, `grading-alert-evaluate.test.ts`. On staging, main and this branch give identical verdicts with the posture unset (EVIDENCE).
- [x] Ingestor, parked:
  - Stale provider freshness is PARKED: annotated, not paged, never OK.
  - Fresh provider data is CRITICAL, as a containment contradiction.
  - Missing timestamps, recent cycle failures and alert-system faults stay CRITICAL.
- [x] Review fix 3 (results provenance): under `parked`, the results verdict rests only on rows whose `source` is `sgo` or `odds-api`. Those are what `results-resolver.ts` and `odds-api-scores-resolver.ts` write; the column defaults to `manual`. A second, source-filtered query reads them.
  - A fresh manual row is an OK "Observation only" line. It does not change the verdict and pages nobody.
  - A fresh `sgo` or `odds-api` result stays CRITICAL, as the real provider control, even when a newer manual row exists.
  - No provider result at all is CRITICAL.
  - With the posture unset, the results check is unchanged.
  - The source list is pinned to the resolvers and the column default.
- [x] Review fix 1 (grading start row): PARKED needs all of the following:
  - a finished run: `finished_at` set and status `succeeded` or `failed`
  - `outcome_class: 'degraded_stale_input'`
  - no errors
  - stale or missing input

  grading-service completes every `degraded_stale_input` run with status `failed`, so that status alone does not disqualify a run. The regression uses the grader's own start row, shaped as `buildGradingRunDetails` writes it: zero counts, `outcome_class: 'failed'`, `input_freshness: missing`, no `finished_at`. It is tested both running and after a process death. Other cases covered:
  - an explicit `failed` class
  - contradictory or absent freshness
  - other outcome classes
  - cancelled and running rows
  - a pin on grading-service's start and completion shapes

  A true completed parked run stays PARKED. "No grading run" stays CRITICAL.
- [x] Worktree cleanup: `worktree-cleanup.yml` invokes `ops:lane-clean --issue "$ISSUE" --dry-run --json`. It has no schedule, has `contents: read`, and binds no Linear secret (`workflow-hardening.test.ts`).
- [x] Touched test files pass: 158 of 158. `pnpm lint` and `pnpm type-check` exit 0.
- [ ] Not claimed: a live DB-tripwire run. `local.env` holds no direct Postgres URL for staging. The `db-health-tripwire.yml`, `ingestor-staleness-alert.yml` and `grading-staleness-check.yml` `workflow_dispatch` definitions bind production credentials, so none was dispatched. The tripwire is proven offline only, by fixtures and an offline `--assert-healthy` receipt.

## EVIDENCE:

```
Local, WSL laptop, node v22.23.5, at 56298b8762143b6c135b7b53214eed721b2dd4a3:
$ pnpm exec tsx --test scripts/ops/workflow-hardening.test.ts scripts/ingestor-alert-check.test.ts scripts/grading-alert-evaluate.test.ts
  tests 158, pass 158, fail 0, skipped 0
$ pnpm lint                → exit 0
$ pnpm type-check          → exit 0
$ pnpm build               → exit 0
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD → exit 0
$ pnpm ops:automation-coverage-check → exit 0
$ pnpm test                → exit 0; across 124 suite summaries: tests 8337, pass 8323, fail 0, cancelled 0, skipped 13

At d1bd81520c1d7360ddac252dd6b10e89dc153ea0 (56298b8 code plus the proof bundle only), with local.env (staging):
$ pnpm verify:static       → exit 0 (170s)
  = ci:db-client-boundary, ops:sync-check, ops:system-alignment-check, ops:automation-coverage-check,
    env:check, lint, type-check, build, test, test:production-post-migration, smart-form verify, verify:commands
  node:test totals: tests 8600, pass 8586, fail 0, cancelled 0, skipped 13

Staging monitor proof, read-only:
- Target: staging xskgrzbteyqdufktjrjx, never production.
- A NODE_OPTIONS fetch guard allowed only GET/HEAD to the staging host and blocked everything else. It recorded 0 blocks.
- No workflow was dispatched.

At 747e742 (2026-12-09T13:15Z), main a03ee41 vs lane, posture unset:
  ingestor: identical verdicts (cycle, offers, results CRITICAL; alert.detection, alert.notification CRITICAL)
  grading:  identical verdict (WARN, exit 1)
  lane, parked: ingestor results 511m old → PARKED with ::warning annotation; other checks stay CRITICAL
  lane, bogus:  both monitors refuse "bogus"

At 56298b8 (2026-12-09T13:29Z), staging was being written by this PR's own Writable DB proof:
  newest game_results: source=sgo, 13:29:11Z (5 newest all sgo)
  ingestor, unset/active: results OK (0m old), unchanged path
  ingestor, parked:       results CRITICAL "declared parked, but provider-sourced results (source in sgo, odds-api) moved 0m ago"
                          → the real provider-provenance control, live
  grading.run rows (last 24h), all finished, status succeeded, fresh input:
    no_op_nothing_gradeable graded 0 / succeeded_with_work graded 1 / no_op_nothing_gradeable graded 0
  grading, parked: WARN exit 1, "0 are explained by parked ingestion; 2 are not": fresh, non-degraded runs are never relabelled
  grading, unset/active: WARN exit 1 (unchanged)

CI at 56298b8762143b6c135b7b53214eed721b2dd4a3:
  success: Fresh install + live suites (148330529111), Upgrade from production schema + live suites (148330528560),
           Upgrade leg catches a breaking migration (148330529178), Cancellation-recovery drill (148330529130),
           File scope lock, Lane authority, Check issue references, WFR-v2 Validators, Sync tier label, P0 Protocol,
           R-Level Compliance Check, Readiness Regression Evaluation, Proof Auditor Gate, Housekeeping check
  failure, expected until this proof commit / executor result / owner verdict:
           Close eligibility preflight, Runtime Verifier Gate, Executor Result Validation, Merge Gate, Return review packet
  failure, known and reserved for Griff: Live Schema Parity (148330472389): "extensions changed vault.supabase_vault".
           Same failure as main's scheduled runs on 2026-12-06, 12-07 and 12-08. Outside this lane (work order "Out of scope").
```

## Verification

`pnpm verify` is `pnpm verify:static && pnpm test:live-db`.
- `pnpm verify:static` ran locally on this laptop with `local.env` at `d1bd815` and exited 0 (EVIDENCE).
- `pnpm test:live-db` writes to the staging database, so it was not run from the laptop. Two runs would race each other and CI's own staging run. Its binding run is CI `Writable DB proof (staging only)` on the PR head, against staging `xskgrzbteyqdufktjrjx` through the `staging-ci` environment.

The commands above ran on 56298b8762143b6c135b7b53214eed721b2dd4a3. Earlier runs on `afef9eb` and `e71c4b3` were stopped when the next review finding changed the code, so they are not counted. The binding gates are CI `verify` and `Writable DB proof (staging only)` on the PR head. This lane leaves both unchanged and required.

Runtime proof: none is claimed for application runtime. This lane changes monitor scripts and workflows only. It sets no repository variable, unparks nothing, writes nothing to any database, and does not touch any of these:
- production
- retention
- cron job 5
- merge-gate inputs
- required checks
- the live schema parity policy

#1871 (WORK-2026120303) still follows this lane, because both touch `scripts/ops/workflow-hardening.test.ts`.

## Merge SHA Binding

Merge SHA: `df63e53d9ff95d5e68a85cd6a6820a0e63ad05cc`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1880
