/**
 * Writes before.sql and after.sql: the invented roster as stored, and after a real refresh.
 *   REFERENCE_CATALOG_TEST_PG=... SUPABASE_URL=... npx tsx make-fixture.ts <out dir>
 */
import fs from 'node:fs';
import path from 'node:path';
import { openDisposableDatabase, tempDir, type DisposableDatabase } from './disposable-db.js';
import { startRefresh } from './disposable-run.js';

const TABLES = {
  sports: ['id', 'id, display_name, sort_order, active'],
  leagues: ['id', 'id, sport_id, display_name, sort_order'],
  participants: ['external_id', 'id, external_id, participant_type, sport, league, display_name, metadata'],
} as const;

function dump(db: DisposableDatabase): string {
  const inserts = Object.entries(TABLES).map(([table, [key, columns]]) => {
    const updates = columns.split(', ').filter((column) => column !== 'id' && column !== key).map((column) => `${column} = excluded.${column}`);
    const rows = db.psql(`SELECT coalesce(jsonb_agg(r ORDER BY r.id), '[]') FROM (SELECT ${columns} FROM public.${table}) r;`).replaceAll("'", "''");
    return [
      `CREATE TEMP TABLE f_${table} ON COMMIT DROP AS SELECT ${columns} FROM jsonb_populate_recordset(null::public.${table}, '${rows}');`,
      table === 'participants'
        ? `DO $$ BEGIN IF EXISTS (SELECT 1 FROM public.participants p WHERE NOT EXISTS (SELECT 1 FROM f_participants f WHERE f.external_id = p.external_id)
      AND NOT (p.metadata ? 'reference_catalog')) THEN RAISE EXCEPTION 'refused: this database holds participants that are not from this fixture'; END IF; END $$;
DELETE FROM public.participants p WHERE NOT EXISTS (SELECT 1 FROM f_participants f WHERE f.external_id = p.external_id);`
        : '',
      `INSERT INTO public.${table} (${columns}) SELECT ${columns} FROM f_${table} ON CONFLICT (${key}) DO UPDATE SET ${updates.join(', ')};`,
    ].join('\n');
  });
  return `-- Invented people on real teams. For a disposable database only.\n\\set ON_ERROR_STOP on\nBEGIN;\n${inserts.join('\n')}\nCOMMIT;\n`;
}

async function main() {
  const out = process.argv[2];
  if (!out) throw new Error('usage: make-fixture.ts <out dir>');
  const db = await openDisposableDatabase(process.env);
  const refresh = await startRefresh(db, tempDir('reference-fixture'));
  try {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'before.sql'), dump(db));
    const pulled = await refresh.pull();
    if (pulled.code !== 0) throw new Error(pulled.output);
    const plan = await refresh.plan('plan');
    const imported = await refresh.import('plan');
    if (imported.code !== 0) throw new Error(imported.output);
    fs.writeFileSync(path.join(out, 'after.sql'), dump(db));
    console.log(`${plan.changes.length} changes imported, ${(await refresh.plan('again')).changes.length} left on a second run`);
  } finally {
    await refresh.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
