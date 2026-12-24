import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseConnectionConfig } from '../../../packages/db/src/client.js';
import type { CatalogBaseline } from './types.js';

/** Set on the database itself. A loopback address alone could be a tunnel to a real one. */
const MARKER = 'unit-talk disposable catalog';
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

/**
 * The only way this folder reaches a database it can write to. Refuses anything that is not
 * loopback, not marked disposable, or whose two addresses lead to different databases.
 */
export function openDisposableDatabase(env: NodeJS.ProcessEnv): DisposableDatabase {
  const pg = env.REFERENCE_CATALOG_TEST_PG ?? '';
  const url = env.SUPABASE_URL ?? '';
  if (!isLoopback(pg, ['postgres:', 'postgresql:']) || !isLoopback(url, ['http:'])) {
    throw new Error('refused: REFERENCE_CATALOG_TEST_PG and SUPABASE_URL must both be loopback addresses of a disposable database');
  }
  const run = (args: string[], input?: string) =>
    execFileSync('psql', [pg, '-XAtq', '-v', 'ON_ERROR_STOP=1', ...args], {
      encoding: 'utf8',
      input,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
      // PGHOST and friends must not be able to redirect the connection.
      env: { PATH: env.PATH },
    });
  const psql = (sql: string) => run(['-f', '-'], sql).trim();
  if (psql("SELECT coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname = current_database();") !== MARKER) {
    // Fresh migrations leave seeded teams, but no player and no pick. Anything else might be real.
    const rows = psql("SELECT (SELECT count(*) FROM public.participants WHERE participant_type = 'player') + (SELECT count(*) FROM public.picks);");
    if (rows !== '0') throw new Error('refused: this database is not marked disposable and already holds players or picks');
    psql(`DO $$ BEGIN EXECUTE format('COMMENT ON DATABASE %I IS %L', current_database(), '${MARKER}'); END $$;`);
  }
  return {
    connection: { url, key: env.SUPABASE_SERVICE_ROLE_KEY ?? '', role: 'service_role' },
    psql,
    exportBaseline: () => JSON.parse(run(['-f', EXPORT_SQL])) as CatalogBaseline,
  };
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
