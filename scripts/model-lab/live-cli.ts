import { readLive, recordLive } from './live-record.js';

/**
 * live-cli.ts record <private folder> <last day> --confirm   (needs SGO_API_KEY, sends one SGO request a minute)
 * live-cli.ts summary <private folder>                       (reads saved files, prints counts only)
 */
const [mode, outDir, lastDay] = process.argv.slice(2).filter((arg) => arg !== '--confirm');
const apiKey = process.env['SGO_API_KEY'];
const DAY = 86_400_000;

async function main(): Promise<void> {
  if (mode === 'summary' && outDir) {
    let looks = 0;
    let first = 0;
    let last = 0;
    let longestGap = 0;
    const games = new Set<string>();
    const books = new Set<string>();
    for (const { t, starts, board } of readLive(outDir)) {
      looks += 1;
      first ||= t;
      if (last) longestGap = Math.max(longestGap, t - last);
      last = t;
      for (const id of Object.keys(starts)) games.add(id);
      for (const price of board.values()) books.add(price.book);
    }
    console.log(JSON.stringify({
      looks, games: games.size, books: books.size, longestGapMinutes: Math.round(longestGap / 60_000),
      from: first ? new Date(first).toISOString() : null, to: last ? new Date(last).toISOString() : null,
    }));
  } else if (mode === 'record' && outDir && lastDay && apiKey && process.argv.includes('--confirm')) {
    const until = Date.parse(`${lastDay}T00:00:00Z`) + DAY;
    if (!(until > Date.now()) || until > Date.now() + 31 * DAY) throw new Error('The last day must be within the next 30 days.');
    const report = await recordLive({ apiKey, outDir, until });
    console.log(JSON.stringify(report));
    if (report.stoppedBecause !== 'end date') process.exitCode = 1;
  } else {
    console.error('Usage: live-cli.ts record <private folder> <last day> --confirm | summary <private folder>. Recording also needs SGO_API_KEY.');
    process.exitCode = 2;
  }
}

main().catch((error: unknown) => {
  // A request error can carry the address, so only our own messages are printed.
  console.error(`failed: ${error instanceof Error ? (error.constructor === Error ? error.message : error.name) : 'unknown error'}`);
  process.exitCode = 1;
});
