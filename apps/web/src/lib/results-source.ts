import { createResultsReader } from './results';

/**
 * Off until the server sets UNIT_TALK_RESULTS_API_URL, for example
 * `http://api:4000/api/public/results`. Turning it on is Griff's decision.
 */
const url = process.env['UNIT_TALK_RESULTS_API_URL']?.trim() || undefined;

export const resultsEnabled = url !== undefined;

export const readResults = createResultsReader({
  url,
  fetch: (address, init) => fetch(address, init),
  now: () => Date.now(),
  report: (error) => console.error('Results could not be read', error),
});
