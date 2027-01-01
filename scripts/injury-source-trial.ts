/**
 * Tries BALLDONTLIE's injury lists against who actually played. It reads one outside service, writes
 * files under `out/injury-source-trial/`, and never opens our database or posts anything.
 *
 *   tsx scripts/injury-source-trial.ts fetch nba 2026-12-14 2026-12-30   past lists, games and players (GOAT or its trial)
 *   tsx scripts/injury-source-trial.ts poll nba                          today's list, once (the $9.99 plan is enough)
 *   tsx scripts/injury-source-trial.ts watch nba 9                       today's list every minute, for 9 minutes
 *   tsx scripts/injury-source-trial.ts played nba 2026-12-20 2027-01-01  games and who played, without past lists
 *   tsx scripts/injury-source-trial.ts measure nba 2026-12-21            the result, for games from that day on
 *
 * This script never holds the key. The cloud environment keeps it as a network secret for the host below and
 * puts it in the `Authorization` header on the way out, so run with NODE_USE_ENV_PROXY=1. Anywhere else the
 * service answers 401. Fetching can be stopped and started again.
 *
 * INJURY_PLAN=all-star is the paid $9.99 plan: 60 requests a minute, no past lists, so it is judged on `watch`.
 * INJURY_FOLDER says where the files go.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  INJURY_LEAGUES, readInjuryList, readInjurySnapshots, type InjuryLeague, type InjuryReading,
} from '../packages/alert-runtime/src/balldontlie-injuries.js';
import {
  measureInjurySource, type TrialAppearance, type TrialGame, type TrialResult, type TrialRules,
} from '../packages/alert-runtime/src/injury-source-trial.js';

const HOST = 'https://api.balldontlie.io';
const LIVE_PLAN = process.env['INJURY_PLAN'] === 'all-star';
/** The trial allows five requests a minute, the paid plan sixty. */
const PAUSE_MS = LIVE_PLAN ? 1_200 : 12_500;
const WATCH_EVERY_MS = 60_000;
/** An unchanged list is still saved this often, to show that we were reading. */
const SAVE_UNCHANGED_AFTER_MS = 10 * 60_000;
type Row = Record<string, unknown>;
type TrialLeague = 'nba' | 'nfl' | 'nhl';

export const TRIAL_RULES: Record<TrialLeague, TrialRules & { regularMinutes: number }> = {
  nba: { cutoffMinutes: 30, recentGames: 5, minAppearances: 4, maxReadingAgeMinutes: 60, regularMinutes: 15 },
  nfl: { cutoffMinutes: 60, recentGames: 4, minAppearances: 3, maxReadingAgeMinutes: 60, regularMinutes: 0 },
  // A fourth-line skater plays about eight minutes.
  nhl: { cutoffMinutes: 30, recentGames: 5, minAppearances: 4, maxReadingAgeMinutes: 60, regularMinutes: 8 },
};
/** With our own readings: one at most 12 minutes before the cutoff, and no guess about how long a player had been out. */
export const LIVE_RULES = { maxReadingAgeMinutes: 12, minWatchedLeadMinutes: 60 };
/** Where each league lists who played. */
const PLAYED_PATH: Record<TrialLeague, string> = { nba: 'stats', nfl: 'stats', nhl: 'box_scores' };
/** Set before any data was seen. Change it only with a written reason. */
export const PASS_MARK = { minMissed: 30, minListedOutShare: 0.9, maxFalseOutShare: 0.02, minMedianLeadMinutes: 60 };

export function judge(result: TrialResult): { verdict: 'pass' | 'fail' | 'not enough games'; listedOutShare: number; falseOutShare: number; medianLead: number } {
  const lead = [...result.leadMinutes].sort((left, right) => left - right);
  const medianLead = lead.length ? lead[Math.floor((lead.length - 1) / 2)]! : 0;
  const listedOutShare = result.missed ? result.missedListedOut / result.missed : 0;
  const falseOutShare = result.listedOut ? result.listedOutButPlayed / result.listedOut : 0;
  const passed = listedOutShare >= PASS_MARK.minListedOutShare && falseOutShare <= PASS_MARK.maxFalseOutShare
    && medianLead >= PASS_MARK.minMedianLeadMinutes;
  const verdict = result.missed < PASS_MARK.minMissed ? 'not enough games' : passed ? 'pass' : 'fail';
  return { verdict, listedOutShare, falseOutShare, medianLead };
}

/** Twelve hours after the UTC day ends, a game that started in its last minute is over and its players are listed. */
export const isDaySettled = (dayStart: number, now: number) => now >= dayStart + 36 * 3_600_000;

const idOf = (value: unknown) => (typeof value === 'object' && value !== null ? (value as Row)['id'] : undefined);
const minutes = (value: unknown) => Number.parseInt(String(value ?? '').split(':')[0] || '0', 10) || 0;

export function readTrialGame(row: Row): TrialGame | null {
  const startsAt = [row['datetime'], row['start_time_utc'], row['date']].find((value) => typeof value === 'string' && value.includes('T'));
  const teamIds = [idOf(row['home_team']), idOf(row['visitor_team'] ?? row['away_team'])].filter((id): id is number => typeof id === 'number');
  return typeof row['id'] === 'number' && typeof startsAt === 'string' && teamIds.length === 2 ? { id: row['id'], startsAt, teamIds } : null;
}

export function readTrialAppearance(league: TrialLeague, row: Row): TrialAppearance | null {
  const [gameId, teamId, playerId] = [idOf(row['game']), idOf(row['team']), idOf(row['player'])];
  if (typeof gameId !== 'number' || typeof teamId !== 'number' || typeof playerId !== 'number') return null;
  // The NBA and NHL can list players who never came on, with no minutes. The NFL lists only players with a statistic.
  const clock = league === 'nhl' ? row['time_on_ice'] : row['min'];
  const played = league === 'nfl' ? 1 : minutes(clock) || (/[1-9]/.test(String(clock ?? '')) ? 1 : 0);
  if (played === 0) return null;
  const goalie = league === 'nhl' && (row['position'] ?? (row['player'] as Row)['position_code']) === 'G';
  return { gameId, teamId, playerId, regular: played >= TRIAL_RULES[league].regularMinutes, ...(goalie ? { goalie } : {}) };
}

const folder = (league: string) => join(process.env['INJURY_FOLDER'] ?? join('out', 'injury-source-trial'), league);
function save(file: string, value: unknown) {
  writeFileSync(`${file}.part`, JSON.stringify(value));
  renameSync(`${file}.part`, file);
}

let lastRequest = 0;
async function get(path: string, query: string[][]): Promise<{ data: Row[]; meta?: { next_cursor?: unknown } }> {
  for (let attempt = 1; ; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, lastRequest + PAUSE_MS - Date.now())));
    lastRequest = Date.now();
    const response = await fetch(`${HOST}${path}?${new URLSearchParams(query)}`, { headers: { Authorization: 'added-by-the-environment' }, signal: AbortSignal.timeout(30_000) });
    if (response.ok) return await response.json() as { data: Row[]; meta?: { next_cursor?: unknown } };
    if (response.status === 401) throw new Error('The key was not accepted. Is it saved as a network secret, and is this plan allowed to read it?');
    if ((response.status !== 429 && response.status < 500) || attempt === 5) throw new Error(`${path} answered ${response.status}`);
    lastRequest = Date.now() + attempt * 30_000;
  }
}

/** With `progress`, each page is saved, so a long day of lists carries on where it stopped. */
async function getAll(path: string, query: string[][], progress?: string): Promise<Row[]> {
  const saved = progress && existsSync(progress) ? JSON.parse(readFileSync(progress, 'utf8')) as { rows: Row[]; cursor: unknown } : null;
  const rows: Row[] = saved?.rows ?? [];
  for (let cursor: unknown = saved?.cursor ?? null; ;) {
    const page = await get(path, cursor === null ? query : [...query, ['cursor', String(cursor)]]);
    rows.push(...page.data);
    const next = page.meta?.next_cursor ?? null;
    if (next === null || next === cursor) return rows;
    cursor = next;
    if (progress) save(progress, { rows, cursor });
  }
}

async function fetchDays(league: TrialLeague, from: string, to: string, pastLists: boolean) {
  const { path } = INJURY_LEAGUES[league];
  for (let day = Date.parse(`${from}T00:00:00Z`); day <= Date.parse(`${to}T00:00:00Z`); day += 86_400_000) {
    // Saved days are never read again, so wait until the day's last game has long finished.
    if (!isDaySettled(day, Date.now())) break;
    const date = new Date(day).toISOString().slice(0, 10);
    const file = (kind: string) => join(folder(league), `${kind}-${date}.json`);
    if (!existsSync(file('games'))) save(file('games'), await getAll(`${path}/games`, [['dates[]', date], ['per_page', '100']]));
    const games = (JSON.parse(readFileSync(file('games'), 'utf8')) as Row[]).map(readTrialGame).filter((game) => game !== null);
    if (games.length && !existsSync(file('stats'))) {
      save(file('stats'), await getAll(`${path}/${PLAYED_PATH[league]}`, [...games.map((game) => ['game_ids[]', String(game.id)]), ['per_page', '100']]));
    }
    if (pastLists && !existsSync(file('snapshots'))) save(file('snapshots'), await getAll(`${path}/injury_snapshots`, [['date', date]], join(folder(league), `progress-${date}.json`)));
    console.log(`${date}: ${games.length} games saved`);
  }
}

async function poll(league: InjuryLeague) {
  const rows = await getAll(`${INJURY_LEAGUES[league].path}/player_injuries`, [['per_page', '100']]);
  const observedAt = new Date().toISOString();
  save(join(folder(league), `poll-${observedAt.replace(/[:.]/g, '-')}.json`), { observedAt, rows });
  console.log(`${rows.length} players listed at ${observedAt}`);
}

export interface WatchedList { observedAt: string; /** When the list before this one was read. */ previousAt: string | null; rows: Row[] }
/** Whether a new reading is worth a line: the list changed, or the last line is old. */
export function shouldSaveReading(last: WatchedList | null, rows: readonly Row[], now: number): boolean {
  if (!last || now - Date.parse(last.observedAt) >= SAVE_UNCHANGED_AFTER_MS) return true;
  // The service may return the same list in another order.
  const content = (list: readonly Row[]) => list.map((row) => JSON.stringify(row)).sort().join('\n');
  return content(last.rows) !== content(rows);
}

const readLines = (file: string) => readFileSync(file, 'utf8').split('\n').flatMap((line) => {
  // A run that was stopped while writing can leave half a line.
  try { return line ? [JSON.parse(line) as WatchedList] : []; } catch { return []; }
});

async function watch(league: InjuryLeague, forMinutes: number) {
  const end = Date.now() + forMinutes * 60_000;
  let last: WatchedList | null = null;
  let previousAt: string | null = null;
  let [readings, saved, failed] = [0, 0, 0];
  for (let next = Date.now(); next < end; next += WATCH_EVERY_MS) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, next - Date.now())));
    try {
      const rows = await getAll(`${INJURY_LEAGUES[league].path}/player_injuries`, [['per_page', '100']]);
      const observedAt = new Date().toISOString();
      readings += 1;
      if (shouldSaveReading(last, rows, Date.parse(observedAt))) {
        last = { observedAt, previousAt, rows };
        appendFileSync(join(folder(league), `watch-${observedAt.slice(0, 10)}.jsonl`), `${JSON.stringify(last)}\n`);
        saved += 1;
      }
      previousAt = observedAt;
    } catch (error) {
      failed += 1;
      console.error(error instanceof Error ? error.message : 'A reading failed');
    }
  }
  console.log(`${readings} readings, ${saved} saved, ${failed} failed, ${last?.rows.length ?? 0} players listed`);
  if (readings === 0) process.exitCode = 1;
}

function measure(league: TrialLeague, from: string) {
  const read = <T>(kind: string) => readdirSync(folder(league)).filter((name) => name.startsWith(`${kind}-`) && name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(join(folder(league), name), 'utf8')) as T);
  const games = read<Row[]>('games').flat().map(readTrialGame).filter((game) => game !== null);
  const appearances = read<Row[]>('stats').flat().map((row) => readTrialAppearance(league, row)).filter((row) => row !== null);
  const readings: InjuryReading[] = [
    ...readInjurySnapshots(league, read<Row[]>('snapshots').flat()),
    ...[
      ...read<{ observedAt: string; rows: Row[] }>('poll'),
      ...readdirSync(folder(league)).filter((name) => /^watch-.*\.jsonl$/.test(name)).flatMap((name) => readLines(join(folder(league), name))),
    ].map((one) => readInjuryList(league, one.rows, one.observedAt)),
  ].sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt));
  const unread = new Set(readings.flatMap((one) => [...one.players.values()].filter((player) => player.status === 'unknown').map((player) => player.statusText)));
  const result = measureInjurySource(games, appearances, readings, `${from}T00:00:00Z`, { ...TRIAL_RULES[league], ...(LIVE_PLAN ? LIVE_RULES : {}) });
  console.log(JSON.stringify({ ...judge(result), readings: readings.length, statusesWeDoNotKnow: [...unread], ...result }, null, 2));
}

async function main([command, league, from, to]: string[]) {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (league !== 'nba' && league !== 'nfl' && league !== 'nhl') throw new Error('Name a league: nba, nfl or nhl');
  mkdirSync(folder(league), { recursive: true });
  if (command === 'fetch' && day.test(from ?? '') && day.test(to ?? '')) await fetchDays(league, from!, to!, true);
  else if (command === 'played' && day.test(from ?? '') && day.test(to ?? '')) await fetchDays(league, from!, to!, false);
  else if (command === 'watch' && Number(from) > 0) await watch(league, Number(from));
  else if (command === 'poll') await poll(league);
  else if (command === 'measure' && day.test(from ?? '')) measure(league, from!);
  else throw new Error('Use fetch or played <league> <from> <to>, poll <league>, watch <league> <minutes> or measure <league> <from>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'The trial stopped');
    process.exitCode = 1;
  });
}
