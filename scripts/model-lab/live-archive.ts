import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDuckDb, quote } from '../warehouse/duckdb.js';
import { dataObjectKey } from '../warehouse/object-layout.js';
import { sha256Hex, type ObjectStore } from '../warehouse/object-store.js';
import { fileStart, LIVE_FILE, readLooks } from './live-record.js';

/**
 * Moves finished recordings into the private archive as Parquet, under
 * raw/sgo-live/<league>/<year>/<day>/. The local file is deleted only after the
 * archived copy was read back and has the same bytes and rows.
 *
 * One row per price change. A look with no change still leaves one row per
 * listed game with no market, so gaps in the recording stay visible.
 */
export interface ArchiveReport { archived: number; rows: number; bytes: number }

export async function archiveLive(outDir: string, store: ObjectStore, now = Date.now()): Promise<ArchiveReport> {
  const report: ArchiveReport = { archived: 0, rows: 0, bytes: 0 };
  // The recorder may still be writing to the block an hour ago fell in.
  const open = fileStart(now - 3600_000);
  for (const name of readdirSync(outDir).sort()) {
    const match = LIVE_FILE.exec(name);
    if (!match || match[2]! >= open) continue;
    const [, league, block] = match as unknown as [string, string, string];
    const date = `${block.slice(0, 4)}-${block.slice(4, 6)}-${block.slice(6, 8)}`;
    const firstLook = name.split('-')[3]!.split('.')[0]!;
    const key = dataObjectKey(
      { kind: 'raw', provider: 'sgo-live', sport: league.toLowerCase(), season: date.slice(0, 4), date },
      `h${block.slice(9)}-${firstLook}`,
    );
    const work = mkdtempSync(join(tmpdir(), 'sgo-live-'));
    try {
      const { body, rows } = await toParquet(join(outDir, name), work);
      await store.put(key, body, 'application/vnd.apache.parquet');
      const saved = await store.get(key);
      if (saved === null || sha256Hex(saved) !== sha256Hex(body)) throw new Error('The archived copy does not match. The local file was kept.');
      unlinkSync(join(outDir, name));
      report.archived += 1;
      report.rows += rows;
      report.bytes += body.byteLength;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return report;
}

const COLUMNS = {
  look_at: 'BIGINT', event_id: 'VARCHAR', starts_at: 'BIGINT', odd_id: 'VARCHAR', book: 'VARCHAR',
  line: 'DOUBLE', odds: 'INTEGER', updated_at: 'BIGINT', full_board: 'BOOLEAN',
};

async function toParquet(source: string, work: string): Promise<{ body: Buffer; rows: number }> {
  const json = join(work, 'rows.jsonl');
  const parquet = join(work, 'rows.parquet');
  const file = openSync(json, 'w', 0o600);
  let rows = 0;
  try {
    for await (const look of readLooks(source)) {
      const base = { look_at: look.t, full_board: rows === 0 };
      const lines: object[] = Object.entries(look.starts).map(([event_id, starts_at]) => ({ ...base, event_id, starts_at }));
      if (lines.length === 0) lines.push(base);
      for (const { event, odd, book, line, odds, updated } of look.changes) {
        lines.push({ ...base, event_id: event, starts_at: look.starts[event], odd_id: odd, book, line, odds, updated_at: updated });
      }
      writeSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
      rows += lines.length;
    }
  } finally {
    closeSync(file);
  }
  const db = await openDuckDb();
  try {
    const columns = Object.entries(COLUMNS).map(([name, type]) => `${name}: ${quote(type)}`).join(', ');
    await db.run(`COPY (SELECT * REPLACE (epoch_ms(look_at) AS look_at, epoch_ms(starts_at) AS starts_at, epoch_ms(updated_at) AS updated_at)
      FROM read_json(${quote(json)}, format = 'newline_delimited', columns = {${columns}})) TO ${quote(parquet)} (FORMAT parquet, COMPRESSION zstd)`);
    const [count] = await db.all(`SELECT count(*) AS n FROM read_parquet(${quote(parquet)})`);
    if (Number(count?.['n']) !== rows) throw new Error('The Parquet file is missing rows. The local file was kept.');
  } finally {
    await db.close();
  }
  return { body: readFileSync(parquet), rows };
}
