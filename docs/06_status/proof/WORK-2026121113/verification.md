# PROOF: WORK-2026121113

MERGE_SHA: pending merge

Issue: WORK-2026121113
Tier: T1
result: pass
Verified source commit: c3ee91b8ce0519bfbeb46f4caa6953466088d2f9
Environment: WSL Ubuntu, Node v22.23.5 (`nvm use 22`), staging Supabase `xskgrzbteyqdufktjrjx` (asserted by `pnpm ci:assert-staging` before every DB-touching step). Production was not contacted.

## ASSERTIONS:

- [x] The Loki flush timer no longer keeps a process alive, and `close` waits for pushes already in flight and stops the interval: `packages/observability/src/index.test.ts`.
- [x] Shutdown flushes logs once and never waits past its deadline on a hung transport; the deadline timer is ref-ed and cleared, and `process.exitCode` is set first, so Node cannot exit 0 before `exit(1)`.
- [x] Any end of the cycle loop ends the process with a non-zero code, and Docker restarts it: runtime case 2.
- [x] A wedged loop with the process held open is force-exited by the in-process loop watchdog (monotonic clock) and restarted: runtime case 3.
- [x] A loop blocked by synchronous code, where no in-process timer can run, is ended from outside: the container probe SIGKILLs the worker pid in a stale liveness file and Docker restarts it: runtime case 5.
- [x] The kill can never hit the wrong process: the probe kills only when `UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE=true`, the file is stale (not missing, degraded or future-dated), the pid is an integer above 1, and the pid's current `/proc/<pid>/stat` start time equals the `procStart` the worker recorded. A reused pid, a file with no recorded identity, or no opt-in: nothing is killed (`healthcheck.test.ts` with real spawned processes, for each compose file; `worker-liveness.test.ts` `shouldKillStaleWorker`).
- [x] The worker writes its liveness file at startup, so a file left by the previous process (pids repeat across a container restart) never reads as stale.
- [x] A healthy loop stays healthy and is not restarted: runtime case 1.
- [x] The container healthcheck checks loop liveness, not process existence, and the deployed probe matches the reference: `healthcheck.test.ts` (fixtures through `runHealthcheck`; the probe from each compose file executed against the same fixtures and required to agree; both files identical).
- [x] A `worker.heartbeat` counts as written only once its run is completed; repeated failures are surfaced once and mark the worker degraded without exiting it.
- [x] The automated recovery sweep only touches the worker's own targets, in memory and on real Postgres: `apps/worker/src/t1-proof-work-2026121113-recovery-targets.test.ts` on staging, and the unit tests.
- [x] Invalid loop-watchdog settings refuse to start; the per-delivery `UNIT_TALK_WORKER_WATCHDOG_MS` is unaffected.
- [x] The test fault injection (`reject`, `hang`, `block`) is refused under `NODE_ENV=production` (unit + mutation; see the runtime limitation below).

## EVIDENCE:

### Live-DB proof (staging)

`pnpm test:t1-proof:live` now also runs `apps/worker/src/t1-proof-work-2026121113-recovery-targets.test.ts`. It seeds dead-letter rows on two run-unique targets, then on real Postgres: `listForAutoRecovery(..., [A])` returns exactly A's rows, `[A, B]` returns all three, `[]` returns none; `runAutoRecoverySweep(..., [A])` resets A's two rows to `pending` and leaves B's `dead_letter`. It deletes the outbox rows it created and asserts they are gone. Mutation: with the Supabase `.in('target', ...)` filter removed, the suite fails.

### Runtime proof (Docker, real staging Supabase)

Each case runs `apps/worker/src/index.ts` from this worktree under `docker run --restart unless-stopped` with the compose probe from `deploy/production/docker-compose.yml` as `--health-cmd` (interval 5s, retries 2) and `UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE=true` as in compose. Settings: stub adapter, dry run, automated recovery off, target `proof:work-2026121113` (never enqueued, so nothing is claimed or delivered; not a `discord:` target, so no kill switch or delivery target is touched), poll 5s. The only staging writes are `worker.heartbeat` `system_runs` rows. Runtime image: the local `unit-talk-production-main-workers` image used only as a glibc Node runtime (Node v20.19.5; production is node:22-alpine), entrypoint overridden; nothing was pulled. Inside the container the worker's own config loader resolves project `xskgrzbteyqdufktjrjx`.

```
[assert-staging] OK: target is the approved staging project xskgrzbteyqdufktjrjx
```

`RestartCount Status ExitCode Health` after each case:

| Case | Setting | Result |
|---|---|---|
| 1 healthy loop (45s) | — | `0 running 0 healthy`; liveness file `{"cycle":4,"pid":22,"heartbeatWriteFailures":0,"degraded":false,"procStart":"9927310"}` |
| 2 loop rejects (40s) | `UNIT_TALK_WORKER_TEST_INJECT=reject` | `6 running 0 starting`: exits 1 each time, Docker restarts it (before this lane: exitCode only, 0 restarts) |
| 3 loop hangs, process held open (150s) | `…=hang`, `UNIT_TALK_WORKER_LOOP_WATCHDOG_MS=60000` | `2 running 0 healthy`: `worker.loop-watchdog-fired` each time |
| 5 event loop blocked by `for(;;){}` (150s) | `…=block`, watchdog 60000 | `2 running 0 healthy`: three starts (`worker.liveness-configured` x3) and no `worker.loop-watchdog-fired`, since a blocked loop cannot run it. The restarts are the probe's SIGKILL of the identified worker (pid 22, a child of the tsx launcher at PID 1). |
| 4 injection under `NODE_ENV=production` | — | not reached at runtime: the existing production startup guards (`RUNTIME_MODE_MUST_FAIL_CLOSED`, then missing `DISCORD_BOT_TOKEN` / `UNIT_TALK_DISCORD_TARGET_MAP`) stop the boot first. Production secrets are out of scope; proven by unit test and mutation. |

Heartbeat rows (healthy case re-run alone on the final source, read back at once, select only): worker `w1113-proof-healthy` logged 7 `worker.heartbeat` events in 45s; `select count(*) from system_runs where run_type = 'worker.heartbeat' and actor like 'w1113-proof-%'` = 7, of which `status = 'succeeded'` = 7 (each run completed); `distribution_outbox` rows for `proof:work-2026121113` = 0 and for `work-2026121113-proof-%` = 0 (the live proof cleaned up).

Note: staging's `system_runs` and `distribution_outbox` are cleared by other live suites, so heartbeat rows from earlier runs are not durable there; the counts above were read immediately after the case.

### Mutation checks

Each guard was removed in turn, the named tests run, the file restored. 36/36 caught.

| Group | Mutations | Result |
|---|---|---|
| First pass (Loki timer and deadline, watchdog unref and firing, degraded and future-dated handling, watchdog floor, `exitAfterFlush`, production injection refusal, runner cycle hook, heartbeat reporting and recovery scoping, sweep and in-memory target filters, both compose probes) | 16 | 16 KILLED |
| Review round 1 (heartbeat reported only after completion, never before; wall clock for the watchdog; exit deadline unref'd or not cleared; `close` ignoring in-flight pushes or leaving the interval running) | 7 | 7 KILLED |
| Blocked-loop kill (each probe without the identity check; never killing; ignoring the opt-in; killing a fresh worker; worker service without the opt-in; TS kill without identity, allowing pid 1, or on a fresh file; no startup write; `procStart` not recorded; `runHealthcheck` never killing) | 12 | 12 KILLED |
| Live proof: Supabase `listForAutoRecovery` without the target filter | 1 | KILLED on staging |

The `index.ts` exit path has no unit test (it is the process entry point); runtime cases 2, 3 and 5 prove it.

## Verification

`pnpm verify` stages, run individually on commit c3ee91b8ce0519bfbeb46f4caa6953466088d2f9 (WSL, Node 22):

| Command | Result |
|---|---|
| `pnpm build` | exit 0 |
| `pnpm lint` | exit 0 |
| `pnpm type-check` | exit 0 |
| `pnpm test` | exit 0; 8542 tests, 8524 pass, 0 fail, rest skipped |
| `pnpm test:apps-rest` | exit 0; 1043 tests, 1040 pass, 0 fail; the newly registered files run |
| `pnpm test:db` | exit 0; staging asserted; 9/9 |
| `tsx --test apps/worker/src/t1-proof-work-2026121113-recovery-targets.test.ts` | staging asserted; 1/1 pass; fails with the Supabase target filter removed |
| `pnpm test:t1-proof:live` (whole chain, locally) | not completed locally: the chain stops at suites that refuse to run outside CI (`CI_FIXTURE_RUN_ID is required`, `writable proof runs through CI only`) and once at a transient `fetch failed`; 155 to 157 tests passed before each stop, 0 attributable to this change. The full chain runs in CI on this head. |
| `pnpm env:check` | not run separately; the environment was asserted by `pnpm ci:assert-staging` |

Scope: root `package.json` (the `test:apps-rest` and `test:t1-proof:live` appends), `docs/05_operations/db-writer-classification.json` (one entry) and the new live-proof file are outside the admitted lock, under a PM-approved scope override posted on the final head.

Production: the kill takes effect only through a separately authorized deploy. Until then production keeps its current healthcheck.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1920
