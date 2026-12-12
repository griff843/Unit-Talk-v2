# PROOF: WORK-2026121113

MERGE_SHA: pending merge

Issue: WORK-2026121113
Tier: T1
result: pass
Verified source commit: adaa8ea15a25a2aa448e8d4e228384e74fde2521
Environment: WSL Ubuntu, Node v22.23.5 (`nvm use 22`), staging Supabase `xskgrzbteyqdufktjrjx` (asserted by `pnpm ci:assert-staging` before every DB-touching step). Production was not contacted.

## ASSERTIONS:

- [x] The Loki flush timer no longer keeps a process alive: `createLokiLogWriter flush timer does not keep the event loop alive` (`packages/observability/src/index.test.ts`).
- [x] Shutdown flushes logs once and never waits past its deadline on a hung transport: `createLokiLogWriter close flushes buffered entries once…`, `…close resolves by its deadline when the transport never answers`.
- [x] Any end of the cycle loop ends the process with a non-zero code, and Docker restarts it: runtime case 2 (`RestartCount` 8 in 40s, exit code 1).
- [x] A wedged loop with the process held open is force-exited by the loop watchdog and restarted: runtime case 3 (`worker.loop-watchdog-fired` at 61.3s and 61.5s against a 60s threshold, `RestartCount` 2); unit `loop watchdog fires once when no cycle starts within the threshold, and its timer is unref-ed`.
- [x] A healthy loop stays healthy and is not restarted: runtime case 1 (`RestartCount` 0, Docker health `healthy`, liveness file at cycle 8).
- [x] The container healthcheck checks loop liveness, not process existence, and the deployed probe matches the reference: `healthcheck.test.ts` (15 fixtures through `runHealthcheck`; the probe from each compose file executed against the same fixtures and required to agree; both files identical).
- [x] Repeated `worker.heartbeat` write failures are surfaced once and mark the worker degraded (unhealthy) without exiting it: `repeated heartbeat write failures mark the worker degraded and log once…`; `runWorkerCycles reports failed worker.heartbeat writes instead of swallowing them`.
- [x] The automated recovery sweep only touches the worker's own targets: `sweep scoped to targets resets only rows on those targets`, `…empty target list resets nothing`, `runWorkerCycles scopes the automated recovery sweep to its own targets`.
- [x] Invalid loop-watchdog settings refuse to start; the per-delivery `UNIT_TALK_WORKER_WATCHDOG_MS` is unaffected: `loop watchdog refuses unparseable or too-small values…`, `the per-delivery watchdog variable does not configure the loop watchdog`.
- [x] The test fault injection is refused under `NODE_ENV=production`: `worker test injection is off by default, validated, and refused in production` (unit + mutation; see the runtime limitation below).

## EVIDENCE:

### Runtime proof (Docker, real staging Supabase)

Script: each case runs `apps/worker/src/index.ts` from this worktree (mounted read-only) under `docker run --restart unless-stopped` with the compose probe from `deploy/production/docker-compose.yml` as `--health-cmd`. Settings: stub adapter, dry run, automated recovery off, target `proof:work-2026121113` (no row is ever enqueued for it, so nothing is claimed or delivered; it is not a `discord:` target, so no kill switch or delivery target is touched), poll 5s. The only staging writes are `worker.heartbeat` `system_runs` rows. Runtime image: the local `unit-talk-production-main-workers` image used only as a glibc Node runtime (Node v20.19.5; the production image is node:22-alpine), entrypoint overridden; no image was pulled.

```
[assert-staging] host=xskgrzbteyqdufktjrjx.supabase.co ref=xskgrzbteyqdufktjrjx expected=xskgrzbteyqdufktjrjx
[assert-staging] OK: target is the approved staging project xskgrzbteyqdufktjrjx
```

Case 1, healthy loop (45s): `RestartCount Status ExitCode Health`
```
healthy: 0 running 0 healthy
{"ts":1797078978040,"cycle":8,"pid":22,"heartbeatWriteFailures":0,"degraded":false}
{"event":"worker.liveness-configured","workerId":"w1113-proof-healthy","livenessFile":"/tmp/unit-talk-worker-liveness.json","loopWatchdogMs":600000}
{"event":"worker.heartbeat","workerId":"w1113-proof-healthy","cycle":1,"targets":["proof:work-2026121113"],"runId":"3ad7db54-fb57-4754-a88c-edc2e2809bea"}
{"event":"worker.heartbeat","workerId":"w1113-proof-healthy","cycle":2,"targets":["proof:work-2026121113"],"runId":"85dac4f8-6791-4020-9801-15371e06b7c4"}
{"event":"worker.heartbeat","workerId":"w1113-proof-healthy","cycle":3,"targets":["proof:work-2026121113"],"runId":"5a2b372b-00ec-4856-8887-d5d79ca2f446"}
```

Case 2, `UNIT_TALK_WORKER_TEST_INJECT=reject` (40s). Before this lane the same failure set `process.exitCode = 1` and the process stayed up with 0 restarts:
```
reject: 8 restarting 1 unhealthy
"error": "UNIT_TALK_WORKER_TEST_INJECT=reject: injected cycle-loop failure"
```

Case 3, `UNIT_TALK_WORKER_TEST_INJECT=hang`, `UNIT_TALK_WORKER_LOOP_WATCHDOG_MS=60000` (150s). The injected hang keeps a ref'd timer open, standing in for a hung socket:
```
hang: 2 running 0 healthy
{"event":"worker.loop-watchdog-fired","cycle":1,"stalledForMs":61331,"thresholdMs":60000}
{"event":"worker.loop-watchdog-fired","cycle":1,"stalledForMs":61535,"thresholdMs":60000}
```

Case 4 (not achieved at runtime): booting with `NODE_ENV=production` stops at the existing production startup guards (`RUNTIME_MODE_MUST_FAIL_CLOSED`, then missing `DISCORD_BOT_TOKEN` / `UNIT_TALK_DISCORD_TARGET_MAP`) before the injection guard is reached. Supplying production Discord secrets is out of scope, so the refusal is proven by unit test and mutation only.

### Mutation checks

Each guard was removed in turn, the named tests run, the file restored. 16/16 caught.

| Mutation | Caught by | Result |
|---|---|---|
| Loki flush timer not unref'd | observability index.test.ts | KILLED (1 fail) |
| Loki `close` has no deadline | observability index.test.ts | KILLED (hang; the test now carries a 5s timeout so it fails cleanly) |
| loop watchdog timer not unref'd | worker-liveness.test.ts | KILLED |
| loop watchdog never fires | worker-liveness.test.ts | KILLED |
| degraded treated as healthy | worker-liveness + healthcheck | KILLED (4) |
| future timestamp counted fresh | worker-liveness + healthcheck | KILLED (4) |
| watchdog value under 60000 accepted | worker-liveness.test.ts | KILLED |
| `exitAfterFlush` waits on a hung flush | worker-liveness.test.ts | KILLED |
| test injection allowed in production | worker-liveness.test.ts | KILLED |
| runner does not report cycle start | worker-runtime.test.ts | KILLED |
| runner swallows heartbeat failure | worker-runtime.test.ts | KILLED |
| runner does not scope recovery | worker-runtime.test.ts | KILLED |
| sweep ignores targets | worker-automated-recovery.test.ts | KILLED (2) |
| in-memory repo ignores targets | worker-automated-recovery.test.ts | KILLED (3) |
| prod compose probe window doubled | healthcheck.test.ts | KILLED (2) |
| deploy compose probe ignores degraded | healthcheck.test.ts | KILLED (2) |

The `index.ts` exit path has no unit test (it is the process entry point); runtime cases 2 and 3 prove it.

## Verification

Run on the tree committed as adaa8ea (the root `package.json` line was applied during the full `pnpm test` run, so `test:apps-rest` was re-run after it):

| Command | Result |
|---|---|
| `pnpm lint` | exit 0 |
| `pnpm type-check` | exit 0 |
| `pnpm build` | exit 0 |
| `pnpm test` | exit 0; 8522 tests, 8504 pass, 0 fail, rest skipped |
| `pnpm test:apps-rest` | exit 0; 1023 tests, 1020 pass, 0 fail; the four newly registered files run |
| `pnpm test:db` | exit 0; staging asserted; 9/9 |
| `cd apps/worker && pnpm test` | exit 0; 166/166 |
| `tsx --test packages/observability/src/index.test.ts` | 35/35 |

Scope: root `package.json` is outside the admitted file lock. Its single change (the `test:apps-rest` append) is under a PM-approved scope override taken to Griff on the final head, as with #1918; the file-scope lock flags it until that lands.

Owner follow-up, not in this lane: production runs the worker under `restart: unless-stopped`; the new healthcheck makes Docker mark a dead worker unhealthy, but plain Docker does not restart on unhealthy. Exit-on-death and the loop watchdog are what trigger the restart.

## Merge SHA Binding

Merge SHA: pending merge
PR: pending
