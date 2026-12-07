/**
 * WORK-2026120704 — target guard for the disposable per-PR database.
 *
 * The ephemeral proof runs against a Supabase stack started on the GitHub runner
 * itself (`supabase start`). Its API is a literal loopback address, so it can
 * never be production or the shared staging project. This guard refuses
 * everything else BEFORE any client exists, and it also requires an explicit
 * opt-in so a stray loopback URL in some other context is not mistaken for an
 * ephemeral proof run.
 *
 * It does not widen any existing guard: `ci:assert-staging`, the seeder and the
 * staging suites still accept only the approved staging project.
 */
import { isLoopbackTarget } from '../isolated-proof-attestation.js';

export const EPHEMERAL_OPT_IN_VAR = 'UNIT_TALK_DB_PROOF_TARGET';
export const EPHEMERAL_OPT_IN_VALUE = 'ephemeral-loopback';

export interface EphemeralAssertion {
  ok: boolean;
  reason: string;
}

export function assertEphemeralTarget(env: Record<string, string | undefined>): EphemeralAssertion {
  if (env[EPHEMERAL_OPT_IN_VAR] !== EPHEMERAL_OPT_IN_VALUE) {
    return { ok: false, reason: `${EPHEMERAL_OPT_IN_VAR} must be ${EPHEMERAL_OPT_IN_VALUE}` };
  }
  const url = env['SUPABASE_URL'];
  if (!isLoopbackTarget(url)) {
    return { ok: false, reason: `SUPABASE_URL is not a literal loopback address (${url ?? 'unset'})` };
  }
  for (const name of ['SUPABASE_DB_URL', 'POSTGRES_URL']) {
    const value = env[name];
    if (value && !isLoopbackTarget(value)) {
      return { ok: false, reason: `${name} is set and is not a literal loopback address` };
    }
  }
  return { ok: true, reason: `target ${url} is a loopback ephemeral database` };
}
