import { runProbe } from './history-probe.js';

/** Sends at most three SGO requests, one game each, and stores nothing. Needs --confirm. */
const apiKey = process.env['SGO_API_KEY'];
if (!process.argv.includes('--confirm') || !apiKey) {
  console.error('Needs SGO_API_KEY and --confirm. Sends at most 3 requests.');
  process.exit(2);
}
runProbe(apiKey).then(
  (results) => console.log(JSON.stringify(results, null, 2)),
  (error: unknown) => {
    // Only the error's name: request details stay out of logs.
    console.error(`probe failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    process.exitCode = 1;
  },
);
