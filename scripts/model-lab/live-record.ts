import { appendFileSync, createReadStream, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { constants, createGunzip, gzipSync } from 'node:zlib';
import { buildSgoOddsRequestUrl } from '../../apps/ingestor/src/sgo-request-contract.js';
import { assertPrivateFolder } from './history-download.js';

/**
 * Saves live prices before the start, for several leagues and every market, all
 * books at the same moment. Only changes are written, plus one line per look, so
 * the full board at any look can be put back together.
 */
export interface RecordOptions {
  apiKey: string;
  outDir: string;
  /** SGO league ids, such as NBA or NCAAF. */
  leagues: readonly string[];
  /** Stop at this time (epoch ms). */
  until: number;
  everyMs?: number;
  /** Wait this long before asking again about a league with no upcoming game. */
  idleMs?: number;
  maxRequests?: number;
  /** Stop when the folder reaches this size. */
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

export interface RecordReport {
  stoppedBecause: 'end date' | 'request limit' | 'folder size' | 'refused';
  httpStatus: number | null;
  requests: number;
  leagues: Record<string, { looks: number; failedLooks: number; changes: number }>;
}

/** One price as seen at a look. `odds` null means the book took it down. */
export interface Change {
  event: string;
  /** SGO's market id, such as points-PLAYER_ID-game-ou-over. It names the stat, player or team, period and side. */
  odd: string;
  book: string;
  /** Total or spread. Null for a moneyline. */
  line: number | null;
  odds: number | null;
  /** The provider's own update time, epoch ms. */
  updated: number | null;
}

export interface Look { t: number; starts: Record<string, number>; changes: Change[] }
type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const number = (value: unknown): number | null =>
  value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;

const LOOK_AHEAD_MS = 36 * 3600_000;
const PAGE_SIZE = '25'; // a full page of 100 games can pass 50 MB
const MAX_PAGES = 20;
const FILE_HOURS = 6;
const MAX_WAIT_MS = 15 * 60_000;

interface LeagueState { board: Map<string, Change>; file: string; failures: number; nextAt: number }

export async function recordLive(options: RecordOptions): Promise<RecordReport> {
  const {
    apiKey, outDir, leagues, until, everyMs = 60_000, idleMs = 15 * 60_000, maxRequests = 250_000, maxBytes = 5e9,
    fetchImpl = fetch, now = Date.now, wait = (ms) => new Promise((done) => setTimeout(done, ms)),
  } = options;
  if (!leagues.length || leagues.some((league) => !/^[A-Z][A-Z_]*$/.test(league))) throw new Error('Name at least one league, in capitals.');
  assertPrivateFolder(outDir);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const report: RecordReport = { stoppedBecause: 'end date', httpStatus: null, requests: 0, leagues: {} };
  const states = new Map<string, LeagueState>();
  for (const league of new Set(leagues)) {
    states.set(league, { board: new Map(), file: '', failures: 0, nextAt: 0 });
    report.leagues[league] = { looks: 0, failedLooks: 0, changes: 0 };
  }

  while (now() < until) {
    for (const [league, state] of states) {
      const t = now();
      if (t >= until) break;
      if (state.nextAt > t) continue;
      if (folderBytes(outDir) >= maxBytes) return { ...report, stoppedBecause: 'folder size' };
      const events: Json[] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      let complete = false;
      for (let page = 0; page < MAX_PAGES && !complete; page += 1) {
        if (report.requests >= maxRequests) return { ...report, stoppedBecause: 'request limit' };
        const url = buildSgoOddsRequestUrl({
          apiKey, league, snapshotAt: new Date(t).toISOString(),
          startsAfter: new Date(t).toISOString(), startsBefore: new Date(t + LOOK_AHEAD_MS).toISOString(),
        });
        url.searchParams.set('limit', PAGE_SIZE);
        url.searchParams.delete('apiKey'); // sent as a header, so it stays out of logs
        if (cursor) url.searchParams.set('cursor', cursor);
        report.requests += 1;
        let body: unknown;
        try {
          const response = await fetchImpl(url, { headers: { 'x-api-key': apiKey }, signal: AbortSignal.timeout(30_000) });
          report.httpStatus = response.status;
          // A refused key stays refused, and asking again could count against the account.
          if (response.status === 401 || response.status === 403) return { ...report, stoppedBecause: 'refused' };
          // SGO answers 404 when no game matches.
          if (response.status === 404 && page === 0) { complete = true; break; }
          if (!response.ok) break;
          body = await response.json();
        } catch {
          break;
        }
        if (!isRecord(body) || !Array.isArray(body['data'])) break;
        events.push(...body['data'].filter(isRecord));
        cursor = typeof body['nextCursor'] === 'string' && body['nextCursor'] ? body['nextCursor'] : null;
        if (cursor && seen.has(cursor)) break;
        if (cursor) seen.add(cursor);
        complete = cursor === null;
      }
      const counts = report.leagues[league]!;
      if (!complete) {
        // A look with a page missing would read as prices taken down, so none of it is kept.
        counts.failedLooks += 1;
        state.failures += 1;
        state.nextAt = t + Math.min(MAX_WAIT_MS, everyMs * 2 ** state.failures);
        continue;
      }
      state.failures = 0;
      const file = `live-${league}-${fileStart(t)}`;
      if (!state.file.startsWith(file)) {
        // Every file starts from an empty board, so it can be read alone and a torn one spoils nothing else.
        state.file = `${file}-${t}.jsonl.gz`;
        state.board = new Map();
      }
      const { look, next } = compare(t, events, state.board);
      state.board = next;
      appendFileSync(join(outDir, state.file), gzipSync(`${JSON.stringify(look)}\n`), { mode: 0o600 });
      counts.looks += 1;
      counts.changes += look.changes.length;
      state.nextAt = t + (Object.keys(look.starts).length ? everyMs : Math.max(everyMs, idleMs));
    }
    const nextAt = Math.min(until, ...[...states.values()].map((state) => state.nextAt));
    if (nextAt > now()) await wait(nextAt - now());
  }
  return report;
}

const folderBytes = (dir: string) => readdirSync(dir).reduce((sum, name) => sum + (statSync(join(dir, name), { throwIfNoEntry: false })?.size ?? 0), 0);

/** Start of the six-hour block a time falls in, as 20261226T18. */
export function fileStart(t: number): string {
  const block = FILE_HOURS * 3600_000;
  return new Date(Math.floor(t / block) * block).toISOString().slice(0, 13).replaceAll('-', '');
}

function compare(t: number, events: readonly Json[], board: ReadonlyMap<string, Change>): { look: Look; next: Map<string, Change> } {
  const next = new Map<string, Change>();
  const starts: Record<string, number> = {};
  for (const event of events) {
    const id = event['eventID'];
    const status = isRecord(event['status']) ? event['status'] : {};
    const startsAt = Date.parse(String(status['startsAt']));
    if (typeof id !== 'string' || !Number.isFinite(startsAt) || startsAt <= t || status['started'] === true) continue;
    starts[id] = startsAt;
    for (const [odd, market] of Object.entries(isRecord(event['odds']) ? event['odds'] : {})) {
      if (!isRecord(market)) continue;
      for (const [book, price] of Object.entries(isRecord(market['byBookmaker']) ? market['byBookmaker'] : {})) {
        if (!isRecord(price) || price['available'] === false) continue;
        const odds = number(price['odds']);
        if (odds === null) continue;
        const updated = Date.parse(String(price['lastUpdatedAt']));
        next.set(keyOf(id, odd, book), {
          event: id, odd, book, odds,
          line: number(price['overUnder']) ?? number(price['spread']),
          updated: Number.isFinite(updated) ? updated : null,
        });
      }
    }
  }
  const changes: Change[] = [];
  for (const [key, price] of next) {
    const before = board.get(key);
    if (!before || before.line !== price.line || before.odds !== price.odds) changes.push(price);
  }
  for (const [key, before] of board) {
    if (!next.has(key) && before.event in starts) changes.push({ ...before, line: null, odds: null, updated: null });
  }
  return { look: { t, starts, changes }, next };
}

const keyOf = (event: string, odd: string, book: string) => `${event}|${odd}|${book}`;

/** One league's looks in time order, with the full board as it stood. The board is reused, so read it before asking for the next look. */
export async function* readLive(outDir: string, league: string): AsyncGenerator<{ t: number; starts: Record<string, number>; board: ReadonlyMap<string, Change> }> {
  if (!existsSync(outDir)) return;
  for (const name of readdirSync(outDir).filter((entry) => LIVE_FILE.exec(entry)?.[1] === league).sort()) {
    const board = new Map<string, Change>();
    for await (const look of readLooks(join(outDir, name))) {
      for (const [key, price] of board) if (!(price.event in look.starts)) board.delete(key);
      for (const change of look.changes) {
        const key = keyOf(change.event, change.odd, change.book);
        if (change.odds === null) board.delete(key);
        else board.set(key, change);
      }
      yield { t: look.t, starts: look.starts, board };
    }
  }
}

/** live-LEAGUE-20261226T18-<first look>.jsonl.gz */
export const LIVE_FILE = /^live-([A-Z_]+)-(\d{8}T\d{2})-\d+\.jsonl\.gz$/;

/** Looks in one file, read a line at a time. A run cut off while writing leaves a half line at the end, which is dropped. */
export async function* readLooks(path: string): AsyncGenerator<Look> {
  const unzipped = createReadStream(path).pipe(createGunzip({ finishFlush: constants.Z_SYNC_FLUSH }));
  let held: string | null = null;
  for await (const line of createInterface({ input: unzipped, crlfDelay: Infinity })) {
    if (held !== null) yield JSON.parse(held) as Look;
    held = line;
  }
  if (held === null) return;
  let last: Look;
  try {
    last = JSON.parse(held) as Look;
  } catch {
    return;
  }
  yield last;
}
