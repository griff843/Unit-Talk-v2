# PROOF: WORK-2026121992

MERGE_SHA: 6eeb28dee5f7d11407242567375990e1f3c0bd7c

Issue: WORK-2026121992
Tier: T1
result: CI and staging passed on the source below. Merge remains on hold.

## ASSERTIONS:

- [x] Synthetic success, independent rollback and sign-in recovery use only the pinned Command Center image. Tests intercept HTTP, Compose and the release transport.
- [x] Invalid authorization, unsafe activity, stale telemetry, lock conflicts, failed restoration and lost host state fail closed in the fixtures.
- [x] Competing stack operations refuse a pending or split release in the guarded paths. The first regression run caught the cleanup step order. Writer release now follows smoke.
- [x] T1 staging database receipt passed independent verification. No live compatibility or deployment claim.

## EVIDENCE:

Source commit `967aad332e4d2ca8e2678e5a6e351bb48986446e`. Final isolated run on 2026-12-19.

```text
# tests 278
# suites 0
# pass 278
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

## Verification

- Verified source `cc127e4be214d78ad547194b292cc59e11f7e28f` passed [CI](https://github.com/griff843/Unit-Talk-v2/actions/runs/50535512983) and [staging](https://github.com/griff843/Unit-Talk-v2/actions/runs/50535506244), including `pnpm verify`, `pnpm test:db`, operator browser 1/1 and independent database receipt 9/9. All ten source hashes match. Each subsequent proof commit needs its own PR checks and staging run.
- [Routing reconciliation](https://github.com/griff843/Unit-Talk-v2/pull/1986#issuecomment-7880852336) records the Codex Desktop observation of gpt-6.3-astra / medium. Historical execution remains independently unverified. Scope and T1 merge approval remain separate.

- PASS - `pnpm exec tsx --test scripts/ci/{cc-discord-off,deploy-config-rollback,deploy-discord-commands,deploy-parked-mode,nextjs-deploy-wiring,workflow-production-credential-guard}.test.ts` in Bash. This includes 51 CC-specific tests and 227 existing regressions.
- PASS - `pnpm exec eslint scripts/ci/cc-discord-off.test.ts` and `git diff --check origin/main...HEAD`.
- PASS - `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`. Matched operator-ui.
- Previous local baseline only. `pnpm verify` passed its entire static stage, including type-check, build, tests and local command manifest validation. The subsequent `pnpm test:db` and the standalone attempt both stopped at `ci:assert-staging`. The loopback placeholder 127.0.0.1 is not an approved writable staging target. The T1 admission receipt defers this proof to CI. No local DB smoke or T1 live suite ran.

## Isolation and release boundaries

- Reviewed baseline `24f1d87215e092510cd48cda24f7776e70042c13`. No changes to WORK-2026121514, the application, live targets, schemas, data, auth, edge or credentials. No production workflow, mutation or live probe.
- Manual dispatch defaults to hold. The proposed request is bound to the main SHA, operation, prior digest, target digest and unique run/attempt. The workflow contains no push trigger. A separate isolated rehearsal precedes the restricted runner. The host accepts a pre-staged image only and invokes Compose for Command Center with no dependencies, builds or pulls. The global stack tag is unchanged.
- The full workflow and restricted workflow share production concurrency. On the host the full writer holds a run/attempt claim through smoke. Cancellation leaves a claim for manual reconciliation. A split release or unresolved journal blocks standard release, cleanup and rollback. The alternate local script rejects a governed host.
- A failed mutation can restore only the already pinned prior digest and only with separate preauthorization, unchanged inventory, valid ownership and an intact independent deny. An unverified restoration remains unresolved. An independent rollback request requires recorded history. No failover to full-stack scripts.

## Recovery boundaries

- Full deployment cancellation retains an atomic claim. After confirming no remote process remains, a separately authorized operator can use the recovery-only mode of deploy/rollback.sh with --reconcile-writer RUN-ATTEMPT and --confirmed-idle. The command checks GitHub completion for that Deploy attempt and matches the host claim under flock. It preserves the in-flight marker and snapshots. Retry from canary or request a separate rollback. Never infer idle from time.
- Only one split is allowed. An independently approved CC rollback must restore the exact recorded stack image under matching inventory and complete observation. That is the normal path to retire current.json. Receipts stay private. An uncertain journal remains on hold.
- A failed final gate before replacement clears its own pending marker only with unchanged ownership, prior digest and inventory. Other writers can inspect marker existence under private umask without reading receipts.
- Separate staging-only commit 20c80bf05 scopes the existing operator assertion to visible identities and preserves strict matching. Earlier staging failed before writes. See PR #1986 for CI evidence on the revised head.

### Degraded recovery

- An unhealthy outgoing image does not have to pass smoke before an authorized rollback. The destination must pass. A rollback never automatically reinstalls a broken split. A definite Compose rejection clears pending only when the same running container, start time, digest, inventory, isolation and lock are confirmed. Timeouts are uncertain.
- For an interrupted deployment or rollback, a separate reconcile request uses the split digest as prior and the stack digest as target. Independent approval must bind the fresh request, name the interrupted ID in retire_attempt, bind the expected running digest in reconcile_actual and attest writer_quiescent. The helper checks stack image alignment, a stable running CC instance and continuous Discord-off evidence over the full interval. It only reconciles metadata and records health_verified=false. A confirmed stack digest permits release of the split fence. A confirmed split digest retains the fence and pinned history for a separately approved rollback. Unknown images, moving containers and missing quiescence proof require a hold. It never starts a stack rollback.
- A new rollback or reconciliation approval can explicitly set allow_restarts with an inventory hash omitting non-CC start times and dynamic Docker endpoint lease fields. Container IDs, images, configuration, network membership, network IDs, aliases, IPAM configuration, API, schema, edge and auth remain bound. Unknown state stays fenced. Provisioning must separately demonstrate access to the required private configuration fingerprints without exposing credentials.

## Evidence contract and remaining limits

All inputs below are deployment prerequisites, unprovisioned and unverified in this lane. Never substitute synthetic observations for real evidence.

1. The isolated runner group must be restricted to protected main and the reviewed workflow. It needs independent network enforcement, observation, protected approval, pinned host identity and a forced-command-only SSH identity. No such credentials were created. The reviewed helper pair must be independently installed under a trusted path with a fixed project working directory. All writers must see the same lock inode and release state. A missed, abandoned or conflicting writer requires manual reconciliation before reuse.
2. The host expects independently maintained root-owned files in `/run/unit-talk-cc`. The request ID and helper hash must match the reviewed SHA and both pre-staged digests. `approval.json` must bind request, helper, stack, project root, inventory, build provenance, CC-only fit, actual API/schema compatibility for both images, expiry, longest observation interval and recovery permission.
3. `platform.json` fingerprints network and volume definitions, schema, API, edge and auth. `isolation.json` independently attests deny, live lease and job. `activity.json` must cover every switch and route plus cumulative runner, host and container activity. A gateway connection, any attempt, missing coverage or enabled human-capper mode blocks release. The minimum window is five minutes on each side, extended for longer retries. The helper consumes those attestations. It cannot create or independently validate the external sensor infrastructure.
4. `smoke.json` must attest a read-only page, sign-in, API and schema probe for the live digest. CC liveness is read directly from loopback by the host adapter. The tests substitute an HTTP fixture. No claim of live compatibility, Discord shutdown, egress prevention, settlement behavior in production, or operational readiness.
5. Before any future release decision, require actual environmental proof, staging gate, reviewed image provenance, actor and model reconciliation as applicable, and independent owner approval. Existing deployment and rollback paths remain on hold. This change does not authorize disabling an existing service or changing delivery settings.

## Merge SHA Binding

Merge SHA: `6eeb28dee5f7d11407242567375990e1f3c0bd7c`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1986
