# PROOF: WORK-2026121113

MERGE_SHA: 0d90f5e9859f4c0eee52b9c37008473532f5a589

Issue: WORK-2026121113
Tier: T1
result: pass
Verified source commit: 0001eda96e1cc6ed9a544b32a1165bad53bf67c3
Environment: WSL Ubuntu, Node v22.23.5 (`nvm use 22`), staging Supabase `xskgrzbteyqdufktjrjx` (asserted by `pnpm ci:assert-staging` before every DB-touching step). Production was not contacted.

## ASSERTIONS:

- [x] The Loki flush timer no longer keeps a process alive, and `close` waits for pushes already in flight and stops the interval: `packages/observability/src/index.test.ts`.
- [x] Shutdown flushes logs once and never waits past its deadline on a hung transport; the deadline timer is ref-ed and cleared, and `process.exitCode` is set first, so Node cannot exit 0 before `exit(1)`.
- [x] Any end of the cycle loop ends the process with a non-zero code, and Docker restarts it: runtime case 2.
- [x] A wedged loop with the process held open is force-exited by the in-process loop watchdog (monotonic clock) and restarted: runtime case 3.
- [x] A loop blocked by synchronous code, where no in-process timer can run, is ended from outside: the container probe SIGKILLs the worker pid in a stale liveness file and Docker restarts it: runtime case 5.
- [x] The kill can never hit the wrong process: the probe kills only when `UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE=true`, the file is stale (not missing, degraded or future-dated), the pid is an integer above 1, and the pid's current `/proc/<pid>/stat` start time equals the `procStart` the worker recorded. A reused pid, a file with no recorded identity, or no opt-in: nothing is killed (`healthcheck.test.ts` with real spawned processes, for each compose file; `worker-liveness.test.ts` `shouldKillStaleWorker`).
- [x] The kill also requires staleness on the shared uptime clock (`/proc/uptime`, recorded as `up`), so a wall-clock step can never kill a healthy worker. Residual, accepted by PM: the identity read and the signal are two steps (Node has no pidfd).
- [x] Liveness writes are atomic (temp file and rename); a failed write removes the record, so it reads missing (unhealthy, never killed) instead of ageing into a kill; failures are logged once.
- [x] An emptied event loop (an await that never settles, holding no handle) exits 1 via `beforeExit`, not 0: runtime case 6.
- [x] An explicit loop watchdog shorter than two poll intervals refuses to start, in the worker and the probes; and shorter than one full cycle (poll + targets x per-delivery watchdog), at startup.
- [x] The test injection is also refused when the loaded configuration (env files included) is production-like.
- [x] The worker writes its liveness file at startup, so a file left by the previous process (pids repeat across a container restart) never reads as stale.
- [x] A healthy loop stays healthy and is not restarted: runtime case 1.
- [x] The container healthcheck checks loop liveness, not process existence, and the deployed probe matches the reference: `healthcheck.test.ts` (fixtures through `runHealthcheck`; the probe from each compose file executed against the same fixtures and required to agree; both files identical).
- [x] A `worker.heartbeat` counts as written only once its run is completed; repeated failures are surfaced once and mark the worker degraded without exiting it.
- [x] The automated recovery sweep only touches the worker's own targets, in memory and on real Postgres: `apps/worker/src/t1-proof-work-2026121113-recovery-targets.test.ts` on staging, and the unit tests.
- [x] Invalid loop-watchdog settings refuse to start; the per-delivery `UNIT_TALK_WORKER_WATCHDOG_MS` is unaffected.
- [x] The test fault injection (`reject`, `hang`, `block`) is refused under `NODE_ENV=production` (unit + mutation; see the runtime limitation below).

## EVIDENCE:

### Live-DB proof (staging)

`pnpm test:t1-proof:live` now also runs `apps/worker/src/t1-proof-work-2026121113-recovery-targets.test.ts`. It seeds dead-letter rows on two run-unique targets, then on real Postgres: `listForAutoRecovery(..., [A])` returns exactly A's rows, `[A, B]` returns all three, `[]` returns none; `runAutoRecoverySweep(..., [A])` resets A's two rows to `pending` and leaves B's `dead_letter`. The sweep runs on a bundle that refuses to reset or audit any row this run did not create, and its errors must be empty, so a regression cannot touch unrelated staging rows. Keys are run-unique (it passes twice in a row). It deletes the outbox rows it created and asserts they are gone. Mutations: the Supabase `.in('target', ...)` filter removed fails it; the sweep dropping its targets fails it (3 rows reset, not 2).

### Runtime proof (Docker, real staging Supabase)

Each case runs `apps/worker/src/index.ts` from this worktree under `docker run --restart unless-stopped` with the compose probe from `deploy/production/docker-compose.yml` as `--health-cmd` (interval 5s, retries 2) and `UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE=true` as in compose. Settings: stub adapter, dry run, automated recovery off, target `proof:work-2026121113` (never enqueued, so nothing is claimed or delivered; not a `discord:` target, so no kill switch or delivery target is touched), poll 5s. The only staging writes are `worker.heartbeat` `system_runs` rows. Runtime image: the local `unit-talk-production-main-workers` image used only as a glibc Node runtime (Node v20.19.5; production is node:22-alpine), entrypoint overridden; nothing was pulled. Inside the container the worker's own config loader resolves project `xskgrzbteyqdufktjrjx`.

```
[assert-staging] OK: target is the approved staging project xskgrzbteyqdufktjrjx
```

`RestartCount Status ExitCode Health` after each case:

| Case | Setting | Result |
|---|---|---|
| 1 healthy loop (45s) | — | `0 running 0 healthy`; liveness file `{"cycle":8,"pid":22,"heartbeatWriteFailures":0,"degraded":false,"procStart":"10768660","up":107728680}` |
| 2 loop rejects (40s) | `UNIT_TALK_WORKER_TEST_INJECT=reject` | `8 restarting 1 unhealthy`: exits 1 each time, Docker restarts it (before this lane: exitCode only, 0 restarts) |
| 3 loop hangs, process held open (150s) | `…=hang`, `UNIT_TALK_WORKER_LOOP_WATCHDOG_MS=60000` | `2 running 0 healthy`: `worker.loop-watchdog-fired` each time |
| 5 event loop blocked by `for(;;){}` (150s) | `…=block`, watchdog 60000 | `2 running 0 healthy`: no `worker.loop-watchdog-fired` (a blocked loop cannot run it); the restarts are the probe's SIGKILL of the identity-verified worker (pid 22, a child of the tsx launcher at PID 1), stale on both the wall clock and uptime |
| 6 an await that never settles, no handle (40s) | `…=empty` | `9 restarting 1 unhealthy`: `worker.loop-ended-unexpectedly` ("event loop emptied") and exit 1 each time |
| 4 injection under `NODE_ENV=production` | — | not reached at runtime: the existing production startup guards (`RUNTIME_MODE_MUST_FAIL_CLOSED`, then missing `DISCORD_BOT_TOKEN` / `UNIT_TALK_DISCORD_TARGET_MAP`) stop the boot first. Production secrets are out of scope; proven by unit test and mutation. |

Heartbeat rows (read right after case 1, select only): `select count(*) from system_runs where run_type = 'worker.heartbeat' and actor like 'w1113-proof-%'` = 15, of which `status = 'succeeded'` = 15: 8 from this run (its liveness file shows cycle 8) and 7 from the previous run on 87ec9b03f, all completed; `distribution_outbox` rows for `proof:work-2026121113` = 0 and for `work-2026121113-proof-%` = 0.

Note: staging's `system_runs` and `distribution_outbox` are cleared by other live suites, so heartbeat rows from earlier runs are not durable there; the counts above were read immediately after the case.

### Mutation checks

Each guard was removed in turn, the named tests run, the file restored. 51/51 caught.

| Group | Mutations | Result |
|---|---|---|
| First pass (Loki timer and deadline, watchdog unref and firing, degraded and future-dated handling, watchdog floor, `exitAfterFlush`, production injection refusal, runner cycle hook, heartbeat reporting and recovery scoping, sweep and in-memory target filters, both compose probes) | 16 | 16 KILLED |
| Review round 1 (heartbeat reported only after completion, never before; wall clock for the watchdog; exit deadline unref'd or not cleared; `close` ignoring in-flight pushes or leaving the interval running) | 7 | 7 KILLED |
| Blocked-loop kill (each probe without the identity check; never killing; ignoring the opt-in; killing a fresh worker; worker service without the opt-in; TS kill without identity, allowing pid 1, or on a fresh file; no startup write; `procStart` not recorded; `runHealthcheck` never killing) | 12 | 12 KILLED |
| Review round 2 (each probe and the TS kill ignoring the uptime clock or a missing `up`; `readLiveness` dropping `up`; the monitor not recording it; a failed write keeping the old record; write failures not logged; a watchdog under two polls accepted; the probe ignoring that floor) | 9 | 9 KILLED |
| Review round 3 (both probes dropping the two-poll floor; a direct write instead of temp and rename; the cycle-cover check removed or ignoring targets; production-like configuration ignored) | 5 | 5 KILLED |
| Live proof on staging: Supabase `listForAutoRecovery` without the target filter; the sweep dropping its targets | 2 | 2 KILLED |

The `index.ts` exit path has no unit test (it is the process entry point); runtime cases 2, 3, 5 and 6 prove it.

## Verification

`pnpm verify` stages, run individually (WSL, Node 22) on the final source 0001eda96:

| Command | Result |
|---|---|
| `pnpm build` | exit 0 |
| `pnpm lint` | exit 0 |
| `pnpm type-check` | exit 0 |
| `pnpm verify:static` (full, incl. the executable-wiring check) | exit 0 on 7e36499a9; 8814 tests, 8796 pass, 0 fail. The first CI run at fe1d49321 failed it (`WIRING_BASELINE_TEST_ENTRY_STALE` for `worker-automated-recovery.test.ts`, now wired by `test:apps-rest`); the stage-by-stage runs above had missed it. 7e36499a9 removes only that baseline entry |
| `pnpm test` | exit 0; 8551 tests, 8533 pass, 0 fail, rest skipped |
| `pnpm test:apps-rest` | exit 0; 1050 tests, 1047 pass, 0 fail; the newly registered files run |
| `pnpm test:db` | exit 0; staging asserted; 9/9 |
| `tsx --test apps/worker/src/t1-proof-work-2026121113-recovery-targets.test.ts` | staging asserted; 1/1 (and twice in a row) |
| `tsx --test scripts/ci/ephemeral-db/ephemeral-proof.test.ts` | 36/36 |
| `pnpm test:t1-proof:live` (whole chain) | runs in CI: locally the chain stops at suites that refuse to run outside CI (`CI_FIXTURE_RUN_ID is required`, `writable proof runs through CI only`) |
| `pnpm env:check` | not run separately; the environment was asserted by `pnpm ci:assert-staging` |

Branch rebuild (owner-approved): rebuilt on origin/main 54fd9fd69 from this lane's own commits only, so no commit names another lane. Before the round-2 fixes the rebuilt head e11133f1d is identical to the previous head 7d26beb2c in all 26 lane files (`git diff --quiet`). Backups: `backup/work-2026121113-7d26beb2c`, `backup/work-2026121113-pre-rebuild`.

Scope: root `package.json` (the `test:apps-rest` and `test:t1-proof:live` appends), `docs/05_operations/db-writer-classification.json` (one entry), `scripts/ci/ephemeral-db/baseline.json` (one `must_pass` entry and the count in its comment), `scripts/ci/ephemeral-db/ephemeral-proof.test.ts` (the count 34 to 35) and the new live-proof file are outside the admitted lock: owner-approved, under a PM scope override posted on the final head.

Accepted residuals (PM, documented): (1) the identity read and SIGKILL are two steps (Node has no pidfd); (2) if `/tmp` turns read-only after a good write, the old record cannot be removed and ages into one kill, bounded because the restarted worker cannot write either, so its file reads missing and it is never killed; (3) a liveness write failure followed by a blocked loop leaves nothing to kill: two independent faults, and the container still reports unhealthy. P2s from the final review go to a follow-up work order.

Production: the kill takes effect only through a separately authorized deploy. Until then production keeps its current healthcheck.

## Merge SHA Binding

Merge SHA: `0d90f5e9859f4c0eee52b9c37008473532f5a589`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1920
