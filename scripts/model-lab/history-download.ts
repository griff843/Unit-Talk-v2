import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { buildSgoOddsRequestUrl } from '../../apps/ingestor/src/sgo-request-contract.js';

/**
 * Saves one league's finished games, with opening and closing prices, to a private folder.
 * One folder per week, one compressed file per page. A finished week is never
 * requested again, so a stopped run continues where it left off.
 */
const DAY = 86_400_000;
/** Player props counted in the summary. A league not listed here is refused. */
export const HISTORY_MARKETS: Record<string, readonly string[]> = {
  NBA: ['points', 'rebounds', 'assists', 'threePointersMade'],
  NHL: ['shots_onGoal', 'goalie_saves', 'points'],
  NFL: ['receiving_receptions', 'receiving_yards', 'rushing_yards', 'passing_yards'],
};

export interface DownloadOptions {
  apiKey: string;
  outDir: string;
  /** NBA when left out. */
  league?: string;
  /** First and last start date, YYYY-MM-DD. The last day is included. */
  from: string;
  to: string;
  maxRequests?: number;
  pauseMs?: number;
  fetchImpl?: typeof fetch;
}

export interface DownloadReport {
  stoppedBecause: 'finished' | 'request limit' | 'refused' | 'repeated page';
  httpStatus: number | null;
  requests: number;
  weeksSaved: number;
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const records = (value: unknown) => Object.entries(isRecord(value) ? value : {}).filter((entry): entry is [string, Json] => isRecord(entry[1]));
const present = (value: unknown) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));

/** Provider data must be findable for deletion and must never land in a repository. */
export function assertPrivateFolder(outDir: string): void {
  if (!/sgo/i.test(basename(resolve(outDir)))) throw new Error('The folder name must contain "sgo", so the data can be found and deleted.');
  for (let dir = resolve(outDir); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) throw new Error('The folder must be outside any git repository.');
    if (dirname(dir) === dir) return;
  }
}

export function weeks(from: string, to: string): { start: string; end: string }[] {
  const last = Date.parse(`${to}T00:00:00.000Z`) + DAY;
  const result = [];
  for (let start = Date.parse(`${from}T00:00:00.000Z`); start < last; start += 7 * DAY) {
    result.push({ start: new Date(start).toISOString(), end: new Date(Math.min(start + 7 * DAY, last)).toISOString() });
  }
  if (!result.length) throw new Error('Nothing to download: check the dates.');
  return result;
}

export async function downloadHistory(options: DownloadOptions): Promise<DownloadReport> {
  const { apiKey, outDir, league = 'NBA', from, to, maxRequests = 250, pauseMs = 3_000, fetchImpl = fetch } = options;
  if (!(league in HISTORY_MARKETS)) throw new Error(`Use one of ${Object.keys(HISTORY_MARKETS).join(', ')}.`);
  assertPrivateFolder(outDir);
  // One folder a league: a saved week says nothing about which league it holds.
  if (!basename(resolve(outDir)).toLowerCase().includes(league.toLowerCase())) throw new Error(`The folder name must contain "${league.toLowerCase()}".`);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const report: DownloadReport = { stoppedBecause: 'finished', httpStatus: null, requests: 0, weeksSaved: 0 };
  for (const { start, end } of weeks(from, to)) {
    const name = `${start.slice(0, 10)}_${end.slice(0, 10)}`;
    if (existsSync(join(outDir, name))) continue;
    const pages: Buffer[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      if (report.requests >= maxRequests) return { ...report, stoppedBecause: 'request limit' };
      if (report.requests > 0) await new Promise((done) => setTimeout(done, pauseMs));
      const url = buildSgoOddsRequestUrl({ apiKey, league, snapshotAt: end, startsAfter: start, startsBefore: end, historical: true });
      url.searchParams.set('limit', '10');
      url.searchParams.delete('apiKey'); // sent as a header, so it stays out of logs
      if (cursor) url.searchParams.set('cursor', cursor);
      report.requests += 1;
      const response = await fetchImpl(url, { headers: { 'x-api-key': apiKey }, signal: AbortSignal.timeout(120_000) });
      report.httpStatus = response.status;
      // SGO answers 404 when a period has no games.
      if (response.status === 404 && !cursor) break;
      if (!response.ok) return { ...report, stoppedBecause: 'refused' };
      const body: unknown = await response.json();
      if (!isRecord(body) || !Array.isArray(body['data'])) return { ...report, stoppedBecause: 'refused' };
      pages.push(gzipSync(JSON.stringify(body['data'])));
      cursor = typeof body['nextCursor'] === 'string' && body['nextCursor'] ? body['nextCursor'] : null;
      if (cursor && seen.has(cursor)) return { ...report, stoppedBecause: 'repeated page' };
      if (cursor) seen.add(cursor);
    } while (cursor);
    // The week appears under its final name only when every page is in it.
    const partial = join(outDir, `${name}.partial`);
    mkdirSync(partial, { recursive: true, mode: 0o700 });
    pages.forEach((page, i) => writeFileSync(join(partial, `page-${String(i + 1).padStart(3, '0')}.json.gz`), page, { mode: 0o600 }));
    writeFileSync(join(partial, 'pages.json'), JSON.stringify({ pages: pages.length }), { mode: 0o600 });
    renameSync(partial, join(outDir, name));
    report.weeksSaved += 1;
  }
  return report;
}

/** Every saved game that starts in the period once, oldest week first. */
export function* readHistory(outDir: string, from: string, to: string): Generator<Json> {
  const seen = new Set<string>();
  // Saved weeks are named by the download's own dates, so they are found by overlap, not by rebuilding the name.
  const start = new Date(`${from}T00:00:00.000Z`).toISOString();
  const end = new Date(Date.parse(`${to}T00:00:00.000Z`) + DAY).toISOString();
  const saved = existsSync(outDir) ? readdirSync(outDir).filter((name) => /^\d{4}-\d\d-\d\d_\d{4}-\d\d-\d\d$/.test(name)).sort() : [];
  for (const name of saved) {
    if (name.slice(11) <= start.slice(0, 10) || name.slice(0, 10) >= end.slice(0, 10)) continue;
    const dir = join(outDir, name);
    const { pages } = JSON.parse(readFileSync(join(dir, 'pages.json'), 'utf8')) as { pages: number };
    for (let i = 1; i <= pages; i += 1) {
      const games = JSON.parse(gunzipSync(readFileSync(join(dir, `page-${String(i).padStart(3, '0')}.json.gz`))).toString('utf8')) as unknown[];
      for (const game of games) {
        if (!isRecord(game) || typeof game['eventID'] !== 'string' || seen.has(game['eventID'])) continue;
        const startsAt = Date.parse(String(isRecord(game['status']) ? game['status']['startsAt'] : ''));
        if (startsAt < Date.parse(start) || startsAt >= Date.parse(end)) continue;
        seen.add(game['eventID']);
        yield game;
      }
    }
  }
}

interface Coverage {
  games: number;
  gamesWithMinutes: number;
  /** Full-game over/under player markets from HISTORY_MARKETS, counted per side. */
  sides: number;
  withResult: number;
  /** Result, plus closing price and closing line from one book. */
  usable: number;
  usableAtThreeBooks: number;
}

/** Counts and field names only. No price, line, name or score leaves this function. */
export function summarizeHistory(games: Iterable<Json>, league = 'NBA') {
  const months: Record<string, Coverage> = {};
  const fields = { event: new Set<string>(), status: new Set<string>(), odd: new Set<string>(), book: new Set<string>(), playerResult: new Set<string>() };
  const add = (set: Set<string>, value: unknown) => { for (const key of Object.keys(isRecord(value) ? value : {})) set.add(key); };
  for (const game of games) {
    const status = isRecord(game['status']) ? game['status'] : {};
    add(fields.event, game);
    add(fields.status, status);
    const month = typeof status['startsAt'] === 'string' ? status['startsAt'].slice(0, 7) : 'unknown';
    const total = months[month] ??= { games: 0, gamesWithMinutes: 0, sides: 0, withResult: 0, usable: 0, usableAtThreeBooks: 0 };
    total.games += 1;
    const players = isRecord(game['players']) ? game['players'] : {};
    const results = isRecord(game['results']) && isRecord(game['results']['game']) ? game['results']['game'] : {};
    let minutes = false;
    for (const [id, line] of records(results)) {
      if (!(id in players)) continue;
      add(fields.playerResult, line);
      minutes ||= Object.keys(line).some((key) => /minutes/i.test(key));
    }
    if (minutes) total.gamesWithMinutes += 1;
    for (const [, odd] of records(game['odds'])) {
      if (odd['betTypeID'] !== 'ou' || odd['periodID'] !== 'game' || typeof odd['playerID'] !== 'string' || !HISTORY_MARKETS[league]!.includes(String(odd['statID']))) continue;
      add(fields.odd, odd);
      const books = records(odd['byBookmaker']);
      for (const [, book] of books) add(fields.book, book);
      const closed = books.filter(([, book]) => present(book['closeOdds']) && present(book['closeOverUnder'])).length;
      total.sides += 1;
      if (!present(odd['score'])) continue;
      total.withResult += 1;
      if (closed >= 1) total.usable += 1;
      if (closed >= 3) total.usableAtThreeBooks += 1;
    }
  }
  return { months, fields: Object.fromEntries(Object.entries(fields).map(([key, set]) => [key, [...set].sort()])) };
}
