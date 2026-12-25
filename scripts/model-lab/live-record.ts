import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { constants, gunzipSync, gzipSync } from 'node:zlib';
import { buildSgoOddsRequestUrl, SGO_PLAYER_PROP_ODD_ID_PATTERNS } from '../../apps/ingestor/src/sgo-request-contract.js';
import { assertPrivateFolder } from './history-download.js';

/**
 * Saves live NBA player prop prices to a private folder, all books at the same
 * moment, before the game starts. Only changes are written, plus one line per
 * look, so the full board at any look can be put back together.
 */
export interface RecordOptions {
  apiKey: string;
  outDir: string;
  /** Stop at this time (epoch ms). */
  until: number;
  everyMs?: number;
  maxRequests?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

export interface RecordReport {
  stoppedBecause: 'end date' | 'request limit' | 'folder size' | 'refused';
  httpStatus: number | null;
  requests: number;
  looks: number;
  failedLooks: number;
  changes: number;
}

/** One price as seen at a look. `odds` null means the book took it down. */
export interface Change {
  event: string;
  player: string;
  market: string;
  side: 'over' | 'under';
  book: string;
  line: number | null;
  odds: number | null;
  /** The provider's own update time, epoch ms. */
  updated: number | null;
}

type Look = { t: number; starts: Record<string, number>; changes: Change[] };
type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const number = (value: unknown): number | null =>
  value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;

const LOOK_AHEAD_MS = 36 * 3600_000;
const MAX_PAGES = 5;
const MAX_WAIT_MS = 15 * 60_000;

export async function recordLive(options: RecordOptions): Promise<RecordReport> {
  const {
    apiKey, outDir, until, everyMs = 60_000, maxRequests = 60_000, maxBytes = 5e9,
    fetchImpl = fetch, now = Date.now, wait = (ms) => new Promise((done) => setTimeout(done, ms)),
  } = options;
  assertPrivateFolder(outDir);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const report: RecordReport = { stoppedBecause: 'end date', httpStatus: null, requests: 0, looks: 0, failedLooks: 0, changes: 0 };
  let bytes = readdirSync(outDir).reduce((sum, name) => sum + statSync(join(outDir, name)).size, 0);
  let board = new Map<string, Change>();
  let file = '';
  let failures = 0;

  while (now() < until) {
    const t = now();
    if (bytes >= maxBytes) return { ...report, stoppedBecause: 'folder size' };
    const events: Json[] = [];
    let cursor: string | null = null;
    let complete = false;
    for (let page = 0; page < MAX_PAGES && !complete; page += 1) {
      if (report.requests >= maxRequests) return { ...report, stoppedBecause: 'request limit' };
      const url = buildSgoOddsRequestUrl({
        apiKey, league: 'NBA', snapshotAt: new Date(t).toISOString(),
        startsAfter: new Date(t).toISOString(), startsBefore: new Date(t + LOOK_AHEAD_MS).toISOString(),
        playerPropOddIdPatterns: [...SGO_PLAYER_PROP_ODD_ID_PATTERNS.NBA],
      });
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
      complete = cursor === null;
    }
    if (!complete) {
      // A look with a page missing would read as prices taken down, so none of it is kept.
      report.failedLooks += 1;
      failures += 1;
      await wait(Math.min(MAX_WAIT_MS, everyMs * 2 ** failures));
      continue;
    }
    failures = 0;
    const day = new Date(t).toISOString().slice(0, 10);
    if (!file.startsWith(`live-${day}`)) {
      // Every file starts from an empty board, so it can be read alone and a torn one spoils nothing else.
      file = `live-${new Date(t).toISOString().replace(/[:.]/g, '')}.jsonl.gz`;
      board = new Map();
    }
    const { look, next } = compare(t, events, board);
    board = next;
    const line = gzipSync(`${JSON.stringify(look)}\n`);
    appendFileSync(join(outDir, file), line, { mode: 0o600 });
    bytes += line.length;
    report.looks += 1;
    report.changes += look.changes.length;
    await wait(Math.max(0, Math.min(t + everyMs, until) - now()));
  }
  return report;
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
    for (const odd of Object.values(isRecord(event['odds']) ? event['odds'] : {})) {
      if (!isRecord(odd) || odd['betTypeID'] !== 'ou' || odd['periodID'] !== 'game') continue;
      const { playerID: player, statID: market, sideID: side } = odd;
      if (typeof player !== 'string' || typeof market !== 'string' || (side !== 'over' && side !== 'under')) continue;
      for (const [book, price] of Object.entries(isRecord(odd['byBookmaker']) ? odd['byBookmaker'] : {})) {
        if (!isRecord(price) || price['available'] === false) continue;
        const odds = number(price['odds']);
        const line = number(price['overUnder']);
        if (odds === null || line === null) continue;
        const updated = Date.parse(String(price['lastUpdatedAt']));
        next.set([id, player, market, side, book].join('|'), { event: id, player, market, side, book, line, odds, updated: Number.isFinite(updated) ? updated : null });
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

/** Every look in time order, with the full board as it stood. The board is reused, so read it before asking for the next look. */
export function* readLive(outDir: string): Generator<{ t: number; starts: Record<string, number>; board: ReadonlyMap<string, Change> }> {
  if (!existsSync(outDir)) return;
  for (const name of readdirSync(outDir).filter((entry) => /^live-.*\.jsonl\.gz$/.test(entry)).sort()) {
    const board = new Map<string, Change>();
    for (const line of unzip(readFileSync(join(outDir, name)))) {
      const look = JSON.parse(line) as Look;
      for (const [key, price] of board) if (!(price.event in look.starts)) board.delete(key);
      for (const change of look.changes) {
        const key = [change.event, change.player, change.market, change.side, change.book].join('|');
        if (change.odds === null) board.delete(key);
        else board.set(key, change);
      }
      yield { t: look.t, starts: look.starts, board };
    }
  }
}

/** A run cut off while writing leaves a half line at the end, which is dropped. */
function unzip(data: Buffer): string[] {
  return gunzipSync(data, { finishFlush: constants.Z_SYNC_FLUSH }).toString('utf8').split('\n').slice(0, -1);
}
