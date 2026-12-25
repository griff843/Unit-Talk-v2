import { readLive, recordLive } from './live-record.js';

/**
 * live-cli.ts record <private folder> <last day> <NBA,NHL,...> --confirm   (needs SGO_API_KEY, sends SGO requests)
 * live-cli.ts archive <private folder> --confirm                           (needs the warehouse writer settings, then deletes local copies)
 * live-cli.ts summary <private folder> <NBA,NHL,...>                       (reads saved files, prints counts only)
 */
const [mode, outDir, ...rest] = process.argv.slice(2).filter((arg) => arg !== '--confirm');
const confirmed = process.argv.includes('--confirm');
const apiKey = process.env['SGO_API_KEY'];
const DAY = 86_400_000;
const list = (value: string | undefined) => (value ?? '').split(',').filter(Boolean);

async function summary(folder: string, leagues: readonly string[]): Promise<void> {
  for (const league of leagues) {
    let looks = 0;
    let first = 0;
    let last = 0;
    let longestGap = 0;
    const games = new Set<string>();
    for await (const { t, starts } of readLive(folder, league)) {
      looks += 1;
      first ||= t;
      if (last) longestGap = Math.max(longestGap, t - last);
      last = t;
      for (const id of Object.keys(starts)) games.add(id);
    }
    console.log(JSON.stringify({
      league, looks, games: games.size, longestGapMinutes: Math.round(longestGap / 60_000),
      from: first ? new Date(first).toISOString() : null, to: last ? new Date(last).toISOString() : null,
    }));
  }
}

async function main(): Promise<void> {
  if (mode === 'summary' && outDir && rest[0]) {
    await summary(outDir, list(rest[0]));
  } else if (mode === 'archive' && outDir && confirmed) {
    // Loaded only here, so the recorder can be shipped as one small file without the archive's libraries.
    const { archiveLive } = await import('./live-archive.js');
    const { resolveObjectStoreConfig } = await import('../warehouse/config.js');
    const { S3ObjectStore } = await import('../warehouse/object-store.js');
    const resolved = resolveObjectStoreConfig();
    if (!resolved.ok) throw new Error(resolved.message);
    console.log(JSON.stringify(await archiveLive(outDir, new S3ObjectStore(resolved.config))));
  } else if (mode === 'record' && outDir && rest[0] && rest[1] && apiKey && confirmed) {
    const until = Date.parse(`${rest[0]}T00:00:00Z`) + DAY;
    if (!(until > Date.now()) || until > Date.now() + 31 * DAY) throw new Error('The last day must be within the next 30 days.');
    const report = await recordLive({ apiKey, outDir, until, leagues: list(rest[1]) });
    console.log(JSON.stringify(report));
    if (report.stoppedBecause !== 'end date') process.exitCode = 1;
  } else {
    console.error('Usage: live-cli.ts record <private folder> <last day> <leagues> --confirm | archive <private folder> --confirm | summary <private folder> <leagues>');
    process.exitCode = 2;
  }
}

main().catch((error: unknown) => {
  // A request error can carry an address, so only our own messages are printed.
  console.error(`failed: ${error instanceof Error ? (error.constructor === Error ? error.message : error.name) : 'unknown error'}`);
  process.exitCode = 1;
});
