# PROOF: WORK-2026121992

MERGE_SHA: pending merge

Issue: WORK-2026121992
Tier: T1
result: blocked

## ASSERTIONS:

- [x] Synthetic success, independent rollback and sign-in recovery use only the pinned Command Center image. Tests intercept HTTP, Compose and the release transport.
- [x] Invalid authorization, unsafe activity, stale telemetry, lock conflicts, failed restoration and lost host state fail closed in the fixtures.
- [x] Competing stack operations refuse a pending or split release in the guarded paths. The first regression run caught the cleanup step order. Writer release now follows smoke.
- [ ] T1 staging database proof is deferred. No live compatibility or deployment claim.

## EVIDENCE:

Source commit `e2252a6fd25969924158eaacc3f14590d0cf9dbe`. Final isolated run on 2026-12-19.

```text
# tests 270
# suites 0
# pass 270
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

## Verification

- PASS ? `pnpm exec tsx --test scripts/ci/{cc-discord-off,deploy-config-rollback,deploy-discord-commands,deploy-parked-mode,nextjs-deploy-wiring,workflow-production-credential-guard}.test.ts` in Bash. This includes 43 CC-specific tests and 227 existing regressions.
- PASS ? `pnpm exec eslint scripts/ci/cc-discord-off.test.ts` and `git diff --check origin/main...HEAD`.
- PASS ? `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`. No matched rules.
- BLOCKED ? `pnpm verify` passed its entire static stage, including type-check, build, tests and local command manifest validation. The subsequent `pnpm test:db` and the standalone attempt both stopped at `ci:assert-staging`. The loopback placeholder 127.0.0.1 is not an approved writable staging target. The T1 admission receipt defers this proof to CI. No DB smoke or T1 live suite ran.

## Isolation and release boundaries

- Reviewed baseline `24f1d87215e092510cd48cda24f7776e70042c13`. No changes to WORK-2026121514, the application, live targets, schemas, data, auth, edge or credentials. No remote workflow run, service mutation or live probe.
- Manual dispatch defaults to hold. The proposed request is bound to the main SHA, operation, prior digest, target digest and unique run/attempt. The workflow contains no push trigger. A separate isolated rehearsal precedes the restricted runner. The host accepts a pre-staged image only and invokes Compose for Command Center with no dependencies, builds or pulls. The global stack tag is unchanged.
- The full workflow and restricted workflow share production concurrency. On the host the full writer holds a run/attempt claim through smoke. Cancellation leaves a claim for manual reconciliation. A split release or unresolved journal blocks standard release, cleanup and rollback. The alternate local script rejects a governed host.
- A failed mutation can restore only the already pinned prior digest and only with separate preauthorization, unchanged inventory, valid ownership and an intact independent deny. An unverified restoration remains unresolved. An independent rollback request requires recorded history. No failover to full-stack scripts.

## Evidence contract and remaining limits

All inputs below are deployment prerequisites, unprovisioned and unverified in this lane. Never substitute synthetic observations for real evidence.

1. The isolated runner group must be restricted to protected main and the reviewed workflow. It needs independent network enforcement, observation, protected approval, pinned host identity and a forced-command-only SSH identity. No such credentials were created. The reviewed helper pair must be independently installed under a trusted path with a fixed project working directory. All writers must see the same lock inode and release state. A missed, abandoned or conflicting writer requires manual reconciliation before reuse.
2. The host expects independently maintained root-owned files in `/run/unit-talk-cc`. The request ID and helper hash must match the reviewed SHA and both pre-staged digests. `approval.json` must bind request, helper, stack, project root, inventory, build provenance, CC-only fit, actual API/schema compatibility for both images, expiry, longest observation interval and recovery permission.
3. `platform.json` fingerprints network and volume definitions, schema, API, edge and auth. `isolation.json` independently attests deny, live lease and job. `activity.json` must cover every switch and route plus cumulative runner, host and container activity. A gateway connection, any attempt, missing coverage or enabled human-capper mode blocks release. The minimum window is five minutes on each side, extended for longer retries. The helper consumes those attestations. It cannot create or independently validate the external sensor infrastructure.
4. `smoke.json` must attest a read-only page, sign-in, API and schema probe for the live digest. CC liveness is read directly from loopback by the host adapter. The tests substitute an HTTP fixture. No claim of live compatibility, Discord shutdown, egress prevention, settlement behavior in production, or operational readiness.
5. Before any future release decision, require actual environmental proof, staging gate, reviewed image provenance, actor and model reconciliation as applicable, and independent owner approval. Existing deployment and rollback paths remain on hold. This change does not authorize disabling an existing service or changing delivery settings.

## Merge SHA Binding

Merge SHA: pending merge
PR: pending
