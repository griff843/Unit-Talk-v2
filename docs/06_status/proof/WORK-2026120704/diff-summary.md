# Diff summary: WORK-2026120704

An advisory, isolated per-PR database proof that runs beside the existing gates. `ci.yml`, `verify`, the staging `Writable DB proof`, merge-gate inputs and required checks are unchanged (identical to `main`).

| File | Change |
|---|---|
| `.github/workflows/ephemeral-db-proof.yml` | New advisory workflow: `supabase start` on the runner (CLI 3.5.0, loopback only, no secrets, no `environment:`), per-PR concurrency. Jobs: fresh install + live suites, upgrade from the production schema + live suites, upgrade-leg mutation check, cancellation-recovery drill. Also callable (`workflow_call`) but no required check calls it. |
| `scripts/ci/ephemeral-db/target.ts` + test | Refuses any target but a literal loopback `SUPABASE_URL` carrying `UNIT_TALK_DB_PROOF_TARGET=ephemeral-loopback`, and any non-loopback direct Postgres URL. |
| `scripts/ci/ephemeral-db/ephemeral-proof.ts` + test | Harness: seed (reference fixtures, offer-history partitions, a namespaced result fixture), suite runner with per-suite pass/fail/skip and "pinned to staging" classification, regression gate against `baseline.json`, population assertion for the upgrade leg, cancellation-drill evaluation. |
| `scripts/ci/ephemeral-db/production-baseline.ts` + test | Resolves the upgrade baseline: head SHA of the latest `deploy.yml` run whose "Promote production" job and whole run succeeded. Fails closed when none qualifies. |
| `scripts/ci/ephemeral-db/baseline.json` | Gate: `must_pass` 22 (1886 settlement-batch promoted by this lane's seeded result fixture), `known_gaps` 12 (suites that assert the staging host), `populated_known_gaps` 1954 promotion-replay (upgrade leg only). |
| `scripts/ci/ephemeral-db/workflow.test.ts` | Pins: no `secrets.`, no `environment:`, loopback assertion before any seeding or suites, both suite legs gated. |
| `scripts/ci/ephemeral-db/start-stack.sh`, `write-local-env.sh` | Stack start with registry-rate-limit retries; local env writer for the loopback target. |
| `.ops/work/WORK-2026120704.md`, lane manifest, sync metadata, this proof | Governance records. |

Not in this diff: root `package.json` (`test:ops` registration of the harness tests). It is outside the admitted scope and follows separately.

## SHA Binding

Verified source SHA: 2c98e3239facebece5c1ef06a3d977e96158e426
Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1887
