# Diff summary: WORK-2026121113

The worker could die and look healthy. On 2026-12-07 its cycle loop ended, but
the process stayed up: the Loki flush `setInterval` was never unref'd, so it held
the event loop open; `index.ts` set `process.exitCode = 1` without exiting; and
the container healthcheck was `pgrep -f node`. Docker reported a healthy
container with 0 restarts while no cycle ran. Separately, 2026-11-05..07
heartbeat writes failed silently (an empty `catch {}`) while the loop was alive.
This lane gives the worker the liveness defences the ingestor got in UTV2-1284.

| File | Change |
|---|---|
| `packages/observability/src/index.ts` | Loki flush timer is `unref()`ed; new `close(deadlineMs)` stops the timer and flushes once, resolving at the deadline if the transport never answers. `stop()` unchanged in behaviour. |
| `packages/observability/src/index.test.ts` | Timer does not hold the event loop (`process.getActiveResourcesInfo`); `close` flushes once; `close` honours its deadline on a hung transport. |
| `apps/worker/src/worker-liveness.ts` (new) | Per-cycle liveness file; `evaluateLiveness` (fresh / stale / missing / degraded, future timestamps stale); loop watchdog (`UNIT_TALK_WORKER_LOOP_WATCHDOG_MS`, default `max(10 min, 3 x poll, 2 x stale-claim)`, `0` disables, anything else under 60000 or unparseable refuses to start), unref'd; heartbeat-write failure counter that logs `worker.heartbeat-write-failing` once at 3 consecutive failures and marks the file degraded; `exitAfterFlush` with a hard deadline; `UNIT_TALK_WORKER_TEST_INJECT=reject|hang` for the runtime proof, refused when `NODE_ENV=production`. The existing per-delivery `UNIT_TALK_WORKER_WATCHDOG_MS` is untouched. |
| `apps/worker/src/runner.ts` | Optional `liveness` hooks: `cycleStarted(cycle)` at the top of every cycle before any I/O; `heartbeatWriteResult(ok, error)` once each `worker.heartbeat` run is completed (a failed start or completion reports false) (the catch no longer swallows silently). Passes `options.targets` to the recovery sweep. |
| `apps/worker/src/index.ts` | Builds the liveness monitor; any loop end (rejection, or reaching max cycles) goes through `exitAfterFlush` and `process.exit`; the watchdog's stall does the same with code 1. Logs `worker.liveness-configured`. |
| `apps/worker/src/automated-recovery.ts` | `runAutoRecoverySweep(..., targets?)` scopes the sweep; omitted keeps the old unscoped behaviour for other callers. |
| `packages/db/src/repositories.ts`, `runtime-repositories.ts` | `listForAutoRecovery(max, limit, targets?)`: in-memory filters before the limit; Supabase adds `.in('target', targets)`; an empty list returns nothing without a query. |
| `apps/worker/src/healthcheck.ts` (new) | Reference implementation of the container check over the liveness file, including the stale-worker kill. |
| Blocked-loop kill (`worker-liveness.ts`, `healthcheck.ts`, both compose files) | A loop blocked by synchronous code starves every in-process timer, so it is ended from outside. The worker records its own `/proc/self/stat` start time (`procStart`) in the liveness file and writes the file at startup. With `UNIT_TALK_WORKER_HEALTHCHECK_KILL_STALE=true` (set on the worker service only), the probe SIGKILLs the recorded pid when the file is stale, the pid is above 1, and that pid's current start time equals `procStart`. A reused pid, no recorded identity, a missing, degraded or future-dated file, or no opt-in kills nothing. The kill also requires staleness on the shared uptime clock (`up`, from `/proc/uptime`), so a wall-clock step cannot kill a healthy worker. Liveness writes are atomic, and a failed write removes the record (missing: unhealthy, never killed). Test injection gains `block` and `empty`. Production changes only on a separately authorized deploy. |
| Emptied event loop (`index.ts`) | An await that never settles and holds no handle would let Node exit 0; `beforeExit` now logs `worker.loop-ended-unexpectedly` and exits 1. |
| `deploy/production/docker-compose.yml`, `docker-compose.prod.yml` | Worker healthcheck: `pgrep node` replaced by a plain `node -e` probe with the same rule (no tsx: 256m limit); `start_period` 20s → 60s. The prod override gains the stanza (the base had none). |
| `apps/worker/src/healthcheck.test.ts` (new) | 15 fixtures through `runHealthcheck`; the compose probe from each file is executed against the same fixtures and must agree; both files carry the identical probe. |
| `apps/worker/src/worker-liveness.test.ts` (new) | Tests over the module above, including the monotonic clock, the exit deadline, startup write, `procStart` and `shouldKillStaleWorker`. |
| `apps/worker/src/t1-proof-work-2026121113-recovery-targets.test.ts` (new) | Staging live proof that `listForAutoRecovery` and the sweep touch only the given targets; cleans up its outbox rows. |
| `docs/05_operations/db-writer-classification.json` | One entry classifying the new live proof (owner worker, `pnpm test:t1-proof:live`). Owner-approved. |
| `scripts/ci/ephemeral-db/baseline.json`, `ephemeral-proof.test.ts` | The new live suite in `must_pass`; the pinned suite count 34 to 35 (test literal and comment). Owner-approved. |
| `apps/worker/src/worker-runtime.test.ts`, `worker-automated-recovery.test.ts` | Runner hook ordering and heartbeat-failure reporting; recovery scoped by target, empty list, unscoped default, filter-before-limit. |
| `apps/worker/package.json` | `test` script also runs `worker-automated-recovery`, `worker-liveness` and `healthcheck` tests. |
| `package.json` | One change: the `test:apps-rest` line also runs `worker-automated-recovery`, `worker-liveness`, `healthcheck` and `packages/observability/src/index.test.ts`, none of which CI ran before (CI runs only the root lists); and `test:t1-proof:live` also runs the new live proof. Outside the admitted lock; owner-approved scope override. |

## SHA Binding

Merge SHA: 0d90f5e9859f4c0eee52b9c37008473532f5a589
PR: https://github.com/griff843/Unit-Talk-v2/pull/1920
