import { readFileSync } from 'node:fs';
import { DEFAULT_OPTIONS, runLab } from './evaluate.js';
import { createMarketAdjustedModel, createPlayerRateModel, marketModel } from './models.js';
import type { Observation, PastResult } from './types.js';

/**
 * Offline only: reads two local JSON-lines files and prints totals.
 *   tsx scripts/model-lab/cli.ts <observations.jsonl> <results.jsonl> [--keep-line-mismatches]
 * Keep those files out of git: they hold provider data.
 */
function readLines<T>(path: string): T[] {
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as T);
}

const [observationsPath, resultsPath, ...flags] = process.argv.slice(2);
if (!observationsPath || !resultsPath) {
  console.error('usage: tsx scripts/model-lab/cli.ts <observations.jsonl> <results.jsonl> [--keep-line-mismatches]');
  process.exit(2);
}
const report = runLab(
  readLines<Observation>(observationsPath),
  readLines<PastResult>(resultsPath),
  [marketModel, createPlayerRateModel(), createMarketAdjustedModel('market-corrected', null), createMarketAdjustedModel('market-plus-player', 'player-rate')],
  { ...DEFAULT_OPTIONS, dropLineMismatches: !flags.includes('--keep-line-mismatches') },
);
console.log(JSON.stringify(report, null, 2));
