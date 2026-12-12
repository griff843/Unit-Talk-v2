/**
 * Container healthcheck for the worker (WORK-2026121113).
 *
 * Replaces `pgrep -f 'node'`, which only proved a node process existed. The
 * worker's cycle loop ended on 2026-12-07 while the process lingered, and
 * Docker reported it healthy for days. This checks the per-cycle liveness file
 * instead: exit 0 when the loop advanced within the window and heartbeat writes
 * are not failing, 1 when the file is missing, stale or degraded.
 *
 * This file is the tested reference implementation. The deployed probe in
 * `deploy/production/docker-compose.yml` is a plain `node -e` one-liner with the
 * same rule, because a tsx probe (~190 MB peak) does not fit beside the worker
 * in its 256m limit. `healthcheck.test.ts` runs that one-liner against the same
 * fixtures and requires both to agree.
 */

import { evaluateLiveness, readLiveness, resolveLivenessFile, resolveLivenessMaxAgeMs } from './worker-liveness.js';

export function runHealthcheck(
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): { code: 0 | 1; message: string } {
  const filePath = resolveLivenessFile(env);
  const maxAgeMs = resolveLivenessMaxAgeMs(env);
  const liveness = evaluateLiveness(readLiveness(filePath), maxAgeMs, now);
  return {
    code: liveness.healthy ? 0 : 1,
    message: `worker healthcheck: ${liveness.healthy ? 'OK' : 'UNHEALTHY'} (${liveness.state}) — ${liveness.reason} (file=${filePath})`,
  };
}

// Run when executed directly (tsx entry), not when imported by tests.
if (process.argv[1] && process.argv[1].endsWith('healthcheck.ts')) {
  const result = runHealthcheck();
  console.log(result.message);
  process.exit(result.code);
}
