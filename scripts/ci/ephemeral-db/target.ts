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
    if (!value) continue;
    if (!isLoopbackTarget(value)) {
      return { ok: false, reason: `${name} is set and is not a literal loopback address` };
    }
    const override = postgresTargetOverride(value);
    if (override) {
      return { ok: false, reason: `${name} carries a connection parameter that can redirect libpq (${override})` };
    }
  }
  // libpq reads these from the environment for any parameter the URL leaves unset, so
  // a loopback URL plus e.g. PGHOSTADDR would still connect to the PGHOSTADDR address.
  for (const name of LIBPQ_TARGET_ENV) {
    if (env[name]) {
      return { ok: false, reason: `${name} is set; it can redirect libpq away from the loopback database` };
    }
  }
  return { ok: true, reason: `target ${url} is a loopback ephemeral database` };
}

/**
 * libpq honours connection parameters in a URL's query string, and `host` /
 * `hostaddr` / `service` there override the URL's authority (libpq docs: when
 * both are present, "the value for hostaddr gives the server network address").
 * A loopback hostname is therefore not enough: only parameters that cannot change
 * where the connection goes are allowed.
 */
const ALLOWED_POSTGRES_URL_PARAMS = new Set(['sslmode', 'connect_timeout', 'application_name']);

/** Environment variables libpq uses to choose the server when the URL does not. */
export const LIBPQ_TARGET_ENV = ['PGHOST', 'PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE'] as const;

export function postgresTargetOverride(dbUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(dbUrl);
  } catch {
    return 'unparseable URL';
  }
  for (const key of parsed.searchParams.keys()) {
    if (!ALLOWED_POSTGRES_URL_PARAMS.has(key.toLowerCase())) return `query parameter "${key}"`;
  }
  return null;
}
