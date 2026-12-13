# Diff summary: WORK-2026120705

Live-DB proofs accept an opted-in disposable loopback database as well as the approved staging project. Nothing that blocks a merge changes: `verify` still needs the shared-staging Writable DB proof, and the staging job never sets the opt-in.

| File | Change |
|---|---|
| `packages/db/src/target-identity.ts` | New `isApprovedLiveProofTarget(url, env)`: true for exactly the approved staging project, or a literal loopback `SUPABASE_URL` plus `UNIT_TALK_DB_PROOF_TARGET=ephemeral-loopback`. Production never qualifies. |
| `packages/db/src/privileged-client-boundary.test.ts` | Four tests for the rule: staging with or without opt-in, production never (even with opt-in), loopback only with the exact opt-in, the `127.0.0.1:1` placeholder and other hosts, DNS loopback aliases and empty values never. |
| `scripts/ops/odds-api-scores-sync.ts` | `--apply` target guard uses the shared rule. The production refusal message is unchanged. |
| 10 `apps/api/src/*live*/t1-proof*` suites, `apps/api/src/database-smoke.test.ts`, `apps/worker/src/t1-proof-work-2026103007-human-capper-delivery-live.test.ts` | Staging-host guard re-pointed to the shared rule. Each still refuses any other target before constructing a client, and still fails rather than skips when `CI_FIXTURE_RUN_ID` is set. |
| `scripts/ops/track-only/odds-api-scores-staging.t1-proof.test.ts`, `scripts/ops/track-only/sgo-journey-staging.t1-proof.test.ts` | Same re-pointing, including the second staging-only guard these two hit. |
| `apps/api/src/t1-proof-utv2-1954-promotion-replay.test.ts` | Submits under a run-scoped `submittedBy` (`system:t1-proof-utv2-1954-<run>`) so populated `api` picks can't spend its exposure budget; asserts no history row is exposure-gated. All replay assertions unchanged. |
| `.ops/work/WORK-2026120705.md`, `.ops/sync/WORK-2026120705.yml`, `docs/06_status/lanes/WORK-2026120705.json` | Work order, sync record and lane manifest. |

## SHA Binding

Verified source: 123e7a7eacc5de5257fc3f97fb8607b8c8882352
Merge SHA: 8a03723b9d152cb1422f05a95d292df6e7a6a5cb
PR: https://github.com/griff843/Unit-Talk-v2/pull/1894
