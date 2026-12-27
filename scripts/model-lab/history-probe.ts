import { buildSgoOddsRequestUrl } from '../../apps/ingestor/src/sgo-request-contract.js';

/**
 * Answers one question before any large download: does past data from our SGO
 * plan carry player-prop closing prices, closing lines and results?
 * Asks for one finished game per window and prints counts only, never prices.
 */
export const PROBE_WINDOWS = [
  { league: 'NBA', startsAfter: '2024-11-12T00:00:00.000Z', startsBefore: '2024-11-14T00:00:00.000Z' },
  { league: 'NBA', startsAfter: '2025-11-11T00:00:00.000Z', startsBefore: '2025-11-13T00:00:00.000Z' },
  { league: 'NBA', startsAfter: '2026-11-10T00:00:00.000Z', startsBefore: '2026-11-12T00:00:00.000Z' },
] as const;

export interface ProbeResult {
  league: string;
  startsAfter: string;
  httpStatus: number;
  games: number;
  playerSides: number;
  withResult: number;
  withClosingPrice: number;
  /** Closing price and closing line from the same book, the only kind a model may use. */
  withClosingPriceAndLine: number;
  withOpeningPriceAndLine: number;
  books: string[];
  minutesPlayed: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const present = (value: unknown) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));

export function summarizeEvents(events: readonly unknown[]): Omit<ProbeResult, 'league' | 'startsAfter' | 'httpStatus'> {
  const books = new Set<string>();
  const total = { playerSides: 0, withResult: 0, withClosingPrice: 0, withClosingPriceAndLine: 0, withOpeningPriceAndLine: 0 };
  let minutesPlayed = false;
  for (const event of events) {
    if (!isRecord(event)) continue;
    minutesPlayed ||= hasKey(event['results'], /minutes/i);
    for (const odd of Object.values(isRecord(event['odds']) ? event['odds'] : {})) {
      if (!isRecord(odd) || odd['betTypeID'] !== 'ou' || typeof odd['playerID'] !== 'string') continue;
      const quoted = Object.entries(isRecord(odd['byBookmaker']) ? odd['byBookmaker'] : {})
        .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]));
      const closed = quoted.filter(([, book]) => present(book['closeOdds']));
      const usable = closed.filter(([, book]) => present(book['closeOverUnder']));
      total.playerSides += 1;
      if (present(odd['score'])) total.withResult += 1;
      if (closed.length > 0) total.withClosingPrice += 1;
      if (usable.length > 0) total.withClosingPriceAndLine += 1;
      if (quoted.some(([, book]) => present(book['openOdds']) && present(book['openOverUnder']))) total.withOpeningPriceAndLine += 1;
      for (const [name] of usable) books.add(name);
    }
  }
  return { games: events.length, ...total, books: [...books].sort(), minutesPlayed };
}

function hasKey(value: unknown, pattern: RegExp): boolean {
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, child]) => pattern.test(key) || hasKey(child, pattern));
}

export async function runProbe(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  for (const window of PROBE_WINDOWS) {
    const url = buildSgoOddsRequestUrl({ apiKey, ...window, snapshotAt: window.startsBefore, historical: true });
    url.searchParams.set('limit', '1');
    url.searchParams.delete('apiKey'); // sent as a header, so it stays out of logs
    const response = await fetchImpl(url, { headers: { 'x-api-key': apiKey }, signal: AbortSignal.timeout(30_000) });
    const body: unknown = response.ok ? await response.json() : null;
    const events = isRecord(body) && Array.isArray(body['data']) ? body['data'] : [];
    results.push({ league: window.league, startsAfter: window.startsAfter, httpStatus: response.status, ...summarizeEvents(events) });
    if (!response.ok) break;
  }
  return results;
}
