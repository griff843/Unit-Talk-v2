import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseConnectionConfig } from '../../../packages/db/src/client.js';
import type { CatalogBaseline } from './types.js';

/**
 * A loopback address alone could be a tunnel to a real database, so the database itself carries a
 * marker. It is a table, because the API that receives the writes must be able to show it too.
 */
const MARKER_TABLE = 'unit_talk_disposable_catalog';
const EXPORT_SQL = fileURLToPath(new URL('./export-baseline.sql', import.meta.url));

export interface DisposableDatabase {
  connection: DatabaseConnectionConfig;
  psql: (sql: string) => string;
  exportBaseline: () => CatalogBaseline;
}

const isLoopback = (value: string, protocols: string[]) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return protocols.includes(url.protocol) && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) && !/[?&]host/i.test(url.search);
};

function loopbackAddresses(env: NodeJS.ProcessEnv) {
  const pg = env.REFERENCE_CATALOG_TEST_PG ?? '';
  const url = env.SUPABASE_URL ?? '';
  if (!isLoopback(pg, ['postgres:', 'postgresql:']) || !isLoopback(url, ['http:'])) {
    throw new Error('refused: REFERENCE_CATALOG_TEST_PG and SUPABASE_URL must both be loopback addresses of a disposable database');
  }
  return { pg, url };
}

const psqlRunner = (env: NodeJS.ProcessEnv, pg: string) => (args: string[], input?: string) =>
  execFileSync('psql', [pg, '-XAtq', '-v', 'ON_ERROR_STOP=1', ...args], {
    encoding: 'utf8',
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    // PGHOST and friends must not be able to redirect the connection.
    env: { PATH: env.PATH },
  });

/**
 * The explicit setup step for a new throwaway database. Nothing else ever adds the marker, so an
 * import or a rollback cannot approve its own target.
 */
export function markDisposableDatabase(env: NodeJS.ProcessEnv): void {
  const run = psqlRunner(env, loopbackAddresses(env).pg);
  // Fresh migrations leave seeded teams, but no player and no pick. Anything else might be real.
  run(
    ['-f', '-'],
    `BEGIN;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.participants WHERE participant_type = 'player') OR EXISTS (SELECT 1 FROM public.picks) THEN
    RAISE EXCEPTION 'refused: this database already holds players or picks';
  END IF;
END $$;
CREATE TABLE public.${MARKER_TABLE} (token uuid PRIMARY KEY DEFAULT gen_random_uuid());
ALTER TABLE public.${MARKER_TABLE} ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.${MARKER_TABLE} FROM anon, authenticated;
GRANT SELECT ON public.${MARKER_TABLE} TO service_role;
INSERT INTO public.${MARKER_TABLE} DEFAULT VALUES;
NOTIFY pgrst, 'reload schema';
COMMIT;`,
  );
}

/**
 * The only way this folder reaches a database it can write to. Refuses anything that is not
 * loopback, not marked disposable, or whose two addresses lead to different databases. It only reads.
 */
export async function openDisposableDatabase(env: NodeJS.ProcessEnv): Promise<DisposableDatabase> {
  const { pg, url } = loopbackAddresses(env);
  const run = psqlRunner(env, pg);
  const psql = (sql: string) => run(['-f', '-'], sql).trim();
  const key = env.SUPABASE_SERVICE_ROLE_KEY ?? '';
  const token = psql(`SELECT to_regclass('public.${MARKER_TABLE}') IS NOT NULL;`) === 't' ? psql(`SELECT token FROM public.${MARKER_TABLE};`) : '';
  if (!token) throw new Error('refused: this database is not marked disposable. For a new throwaway database, run mark-disposable once');
  // Imports write through this address, so it has to show the same marker as the checked database.
  if ((await markerThroughApi(url, key)) !== token) {
    throw new Error('refused: SUPABASE_URL does not lead to the disposable database that REFERENCE_CATALOG_TEST_PG points at');
  }
  return {
    connection: { url, key, role: 'service_role' },
    psql,
    exportBaseline: () => JSON.parse(run(['-f', EXPORT_SQL])) as CatalogBaseline,
  };
}

async function markerThroughApi(url: string, key: string): Promise<string | null> {
  const response = await fetch(`${url.replace(/\/$/, '')}/rest/v1/${MARKER_TABLE}?select=token`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!response?.ok) return null;
  const rows = (await response.json().catch(() => null)) as Array<{ token?: string }> | null;
  return Array.isArray(rows) && rows.length === 1 ? (rows[0]?.token ?? null) : null;
}

/**
 * Puts back the governed teams only. The WNBA and NCAAF teams come from current migrations; the
 * older leagues are in the archived migrations that seeded production.
 */
export function seedGovernedTeams(db: DisposableDatabase) {
  const archive = fileURLToPath(new URL('../../../supabase/migrations_archive', import.meta.url));
  const read = (name: string) => fs.readFileSync(path.join(archive, name), 'utf8');
  const inserts = (sql: string, table: string) =>
    (sql.match(new RegExp(`INSERT INTO public\\.${table} [\\s\\S]*?;`, 'g')) ?? []).join('\n');
  const foundation = read('202603200008_reference_data_foundation.sql');
  const rekey = fs.readdirSync(archive).find((name) => name.startsWith('202604230001_utv2_719')) as string;
  db.psql(
    [
      "DELETE FROM public.participants WHERE metadata ->> 'seedIssue' IS NULL;",
      inserts(foundation, 'sports').replace(/;$/, ' ON CONFLICT DO NOTHING;'),
      inserts(read('202604020001_canonical_reference_backbone.sql'), 'leagues'),
      inserts(foundation, 'participants'),
      read(rekey),
    ].join('\n'),
  );
}

export const tempDir = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
