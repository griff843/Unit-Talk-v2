/**
 * Reads BALLDONTLIE's injury lists and turns what changed between two readings into dated reports for
 * `decideAvailabilityChange`. Pure: the caller fetches and stores. Nothing calls it in production yet.
 */
import type { InjuryStatus } from './injury-types.js';
import type { AvailabilityReport } from './pick-availability.js';

const MINUTE_MS = 60_000;
/** Two readings further apart than this cannot say when a status changed. */
export const MAX_READING_GAP_MS = 30 * MINUTE_MS;
/** A new list this much shorter than the last one is a broken answer, not a day of recoveries. */
const MIN_KEPT_SHARE = 0.5;

/** To add a league, add its path and the field that holds the report's own time, if it has one. */
export const INJURY_LEAGUES = {
  nba: { path: '/nba/v1', timeField: null, noteField: 'description' },
  nfl: { path: '/nfl/v1', timeField: 'date', noteField: 'comment' },
  nhl: { path: '/nhl/v1', timeField: null, noteField: 'injury_type' },
} as const;
export type InjuryLeague = keyof typeof INJURY_LEAGUES;

export interface ListedInjury {
  playerId: number;
  status: InjuryStatus;
  statusText: string;
  note: string | null;
  /** The report's own time, when the league gives one. */
  reportedAt: string | null;
}

/** Everyone on the list at one moment. */
export interface InjuryReading {
  observedAt: string;
  players: ReadonlyMap<number, ListedInjury>;
}

const STATUS: Record<string, InjuryStatus> = {
  out: 'out', 'out for season': 'out', 'injured reserve': 'out', ir: 'out', suspension: 'out', suspended: 'out',
  'physically unable to perform': 'out', 'non-football injury': 'out', inactive: 'out',
  doubtful: 'doubtful', questionable: 'questionable', 'game time decision': 'questionable', 'day-to-day': 'questionable',
  probable: 'probable', available: 'available', active: 'available',
};

const SEVERITY: readonly InjuryStatus[] = ['out', 'doubtful', 'questionable', 'unknown', 'probable', 'confirmed', 'available'];

/** A status we have not seen before is `unknown`, which never becomes a message. */
export function readInjuryStatus(text: unknown): InjuryStatus {
  const key = typeof text === 'string' ? text.trim().toLowerCase().replace(/[\s_]+/g, ' ') : '';
  return STATUS[key] ?? STATUS[key.replace(/ /g, '-')] ?? 'unknown';
}

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const time = (value: unknown) => (typeof value === 'string' && /T\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/.test(value) ? Date.parse(value) : NaN);

/** One row of `player_injuries` or `injury_snapshots`, or null when it names no player. */
export function readListedInjury(league: InjuryLeague, row: unknown): ListedInjury | null {
  if (!isRow(row)) return null;
  const { timeField, noteField } = INJURY_LEAGUES[league];
  const playerId = isRow(row['player']) ? row['player']['id'] : row['player_id'];
  if (typeof playerId !== 'number') return null;
  const at = timeField ? time(row[timeField]) : NaN;
  return {
    playerId,
    status: readInjuryStatus(row['status']),
    statusText: text(row['status']) ?? '',
    note: text(row[noteField]),
    reportedAt: Number.isFinite(at) ? new Date(at).toISOString() : null,
  };
}

/** The list as one reading. When a player has two injuries, the newer report counts, or else the worse one. */
export function readInjuryList(league: InjuryLeague, rows: readonly unknown[], observedAt: string): InjuryReading {
  const players = new Map<number, ListedInjury>();
  for (const row of rows) {
    const injury = readListedInjury(league, row);
    if (!injury) continue;
    const other = players.get(injury.playerId);
    const newer = Date.parse(injury.reportedAt ?? '') - Date.parse(other?.reportedAt ?? '');
    if (!other || newer > 0 || (!(newer < 0) && SEVERITY.indexOf(injury.status) < SEVERITY.indexOf(other.status))) players.set(injury.playerId, injury);
  }
  return { observedAt: new Date(Date.parse(observedAt)).toISOString(), players };
}

/** Rows of `injury_snapshots`, from any number of pages, as readings in time order. */
export function readInjurySnapshots(league: InjuryLeague, rows: readonly unknown[]): InjuryReading[] {
  const snapshots = new Map<string, { observedAt: string; rows: unknown[] }>();
  for (const row of rows) {
    if (!isRow(row)) continue;
    const observedAt = text(row['captured_at']);
    if (!observedAt || !Number.isFinite(time(observedAt))) continue;
    const id = String(row['snapshot_id'] ?? observedAt);
    const snapshot = snapshots.get(id) ?? { observedAt, rows: [] };
    snapshot.rows.push(row);
    snapshots.set(id, snapshot);
  }
  return [...snapshots.values()]
    .map((snapshot) => readInjuryList(league, snapshot.rows, snapshot.observedAt))
    .sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt));
}

/**
 * What changed between two readings. A change is dated by the report's own time when that falls
 * between them, or else by the later reading. A first reading, a long gap or a broken list says nothing.
 * A player who leaves the list becomes `unknown`: the source stopped listing them and did not say they will play.
 */
export function compareInjuryReadings(
  previous: InjuryReading | null,
  current: InjuryReading,
  participantOf: (playerId: number) => { id: string; name: string } | null,
): AvailabilityReport[] {
  if (!previous) return [];
  const [from, to] = [Date.parse(previous.observedAt), Date.parse(current.observedAt)];
  if (!(to > from && to - from <= MAX_READING_GAP_MS)) return [];
  if (current.players.size < previous.players.size * MIN_KEPT_SHARE) return [];
  const reports: AvailabilityReport[] = [];
  for (const playerId of new Set([...previous.players.keys(), ...current.players.keys()])) {
    const [before, after] = [previous.players.get(playerId), current.players.get(playerId)];
    const [previousStatus, currentStatus] = [before?.status ?? null, after?.status ?? 'unknown'];
    if (previousStatus === currentStatus) continue;
    const participant = participantOf(playerId);
    if (!participant) continue;
    const own = Date.parse(after?.reportedAt ?? '');
    reports.push({
      kind: 'injury', participantId: participant.id, playerName: participant.name, previousStatus, currentStatus,
      reportedAt: own > from && own <= to ? new Date(own).toISOString() : current.observedAt,
    });
  }
  return reports;
}
