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
| `apps/worker/src/runner.ts` | Optional `liveness` hooks: `cycleStarted(cycle)` at the top of every cycle before any I/O; `heartbeatWriteResult(ok, error)` after each `worker.heartbeat` write (the catch no longer swallows silently). Passes `options.targets` to the recovery sweep. |
| `apps/worker/src/index.ts` | Builds the liveness monitor; any loop end (rejection, or reaching max cycles) goes through `exitAfterFlush` and `process.exit`; the watchdog's stall does the same with code 1. Logs `worker.liveness-configured`. |
| `apps/worker/src/automated-recovery.ts` | `runAutoRecoverySweep(..., targets?)` scopes the sweep; omitted keeps the old unscoped behaviour for other callers. |
| `packages/db/src/repositories.ts`, `runtime-repositories.ts` | `listForAutoRecovery(max, limit, targets?)`: in-memory filters before the limit; Supabase adds `.in('target', targets)`; an empty list returns nothing without a query. |
| `apps/worker/src/healthcheck.ts` (new) | Reference implementation of the container check over the liveness file. |
| `deploy/production/docker-compose.yml`, `docker-compose.prod.yml` | Worker healthcheck: `pgrep node` replaced by a plain `node -e` probe with the same rule (no tsx: 256m limit); `start_period` 20s → 60s. The prod override gains the stanza (the base had none). |
| `apps/worker/src/healthcheck.test.ts` (new) | 15 fixtures through `runHealthcheck`; the compose probe from each file is executed against the same fixtures and must agree; both files carry the identical probe. |
| `apps/worker/src/worker-liveness.test.ts` (new) | 17 tests over the module above. |
| `apps/worker/src/worker-runtime.test.ts`, `worker-automated-recovery.test.ts` | Runner hook ordering and heartbeat-failure reporting; recovery scoped by target, empty list, unscoped default, filter-before-limit. |
| `apps/worker/package.json` | `test` script also runs `worker-automated-recovery`, `worker-liveness` and `healthcheck` tests. |
| `package.json` | One change: the `test:apps-rest` line also runs `worker-automated-recovery`, `worker-liveness`, `healthcheck` and `packages/observability/src/index.test.ts`, none of which CI ran before (CI runs only the root lists). Outside the admitted lock; PM-approved scope override, as with #1918. |

## SHA Binding

Merge SHA: pending merge
PR: pending
