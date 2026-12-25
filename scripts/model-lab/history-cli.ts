import { downloadHistory, readHistory, summarizeHistory } from './history-download.js';

/**
 * history-cli.ts download <private folder> <from> <to> --confirm   (needs SGO_API_KEY, sends SGO requests)
 * history-cli.ts summary <private folder> <from> <to>              (reads saved files, prints counts only)
 */
const [mode, outDir, from, to] = process.argv.slice(2).filter((arg) => arg !== '--confirm');
const apiKey = process.env['SGO_API_KEY'];

async function main(): Promise<void> {
  if (outDir && from && to && mode === 'summary') {
    console.log(JSON.stringify(summarizeHistory(readHistory(outDir, from, to)), null, 2));
  } else if (outDir && from && to && mode === 'download' && apiKey && process.argv.includes('--confirm')) {
    const report = await downloadHistory({ apiKey, outDir, from, to });
    console.log(JSON.stringify(report));
    if (report.stoppedBecause !== 'finished') process.exitCode = 1;
  } else {
    console.error('Usage: history-cli.ts download|summary <private folder> <from> <to>. Download also needs SGO_API_KEY and --confirm.');
    process.exitCode = 2;
  }
}

main().catch((error: unknown) => {
  // A request error can carry the address, so only our own messages are printed.
  console.error(`failed: ${error instanceof Error ? (error.constructor === Error ? error.message : error.name) : 'unknown error'}`);
  process.exitCode = 1;
});
