/**
 * Picks whose game should be over but that still have no result (WORK-2026122921).
 *
 * The grader looks at every open pick every few minutes and records why it left each one
 * open, but nothing told anyone. A pick the feed never scores (a player who sat out, a
 * game typed in by hand, a postponed game) could stay open for good without a word.
 *
 * Reads only. The reasons come from the grader's own last run; the list of open picks is
 * read again here because the run keeps at most 100 reasons, and settled Track Only picks
 * use those up over time.
 */
import type { PickRecord, SettlementRecord } from '@unit-talk/db';

const HOUR_MS = 60 * 60 * 1000;

/** No game in a supported league lasts this long, results included. */
export const OVERDUE_AFTER_HOURS = 12;
/** After this, a pick is counted in every report but no longer raises the alert by itself. */
export const REMIND_FOR_DAYS = 7;
/** Keeps the message inside Discord's limit; the rest are counted. */
export const LISTED_LIMIT = 10;

export interface OpenPicksReader {
  picks: {
    listByLifecycleState(
      state: 'posted' | 'awaiting_approval',
      limit?: number,
      offset?: number,
    ): Promise<PickRecord[]>;
    listTrackOnlyByLifecycleState?(state: 'validated'): Promise<PickRecord[]>;
  };
  settlements: {
    findLatestForPicks(ids: readonly string[]): Promise<Map<string, SettlementRecord>>;
  };
}

export interface OverduePick {
  pickId: string;
  label: string;
  dueSince: Date;
  reason: string;
}

export interface OverduePicks {
  /** Overdue for at most REMIND_FOR_DAYS, oldest first. */
  recent: OverduePick[];
  /** Overdue for longer than that. */
  olderCount: number;
}

const PAGE = 1000;

/** The picks the grader works on: posted, awaiting approval, and Track Only. */
export async function loadOpenPicks(
  reader: OpenPicksReader,
): Promise<{ picks: PickRecord[]; settlements: Map<string, SettlementRecord> }> {
  if (!reader.picks.listTrackOnlyByLifecycleState) {
    throw new Error('Track Only picks cannot be listed, so open picks cannot be checked');
  }
  const picks: PickRecord[] = [];
  for (const state of ['posted', 'awaiting_approval'] as const) {
    for (let offset = 0; ; offset += PAGE) {
      const page = await reader.picks.listByLifecycleState(state, PAGE, offset);
      picks.push(...page);
      if (page.length < PAGE) break;
    }
  }
  picks.push(...(await reader.picks.listTrackOnlyByLifecycleState('validated')));
  const settlements = await reader.settlements.findLatestForPicks(picks.map((pick) => pick.id));
  return { picks, settlements };
}

export function findOverduePicks(input: {
  picks: readonly PickRecord[];
  settlements: ReadonlyMap<string, SettlementRecord>;
  /** `details` of the grader's most recent run. */
  latestRunDetails: Record<string, unknown> | null;
  now: Date;
}): OverduePicks {
  const reasons = readSkipReasons(input.latestRunDetails);
  const overdue: OverduePick[] = [];
  for (const pick of input.picks) {
    const settlement = input.settlements.get(pick.id);
    if (settlement && settlement.status !== 'manual_review') continue;
    const dueSince = new Date(gameStart(pick).getTime() + OVERDUE_AFTER_HOURS * HOUR_MS);
    if (dueSince.getTime() > input.now.getTime()) continue;
    overdue.push({
      pickId: pick.id,
      label: describePick(pick),
      dueSince,
      reason: settlement ? 'held for a person to review' : explain(reasons.get(pick.id), isPlayerPick(pick)),
    });
  }
  overdue.sort((a, b) => a.dueSince.getTime() - b.dueSince.getTime());
  const cutoff = input.now.getTime() - REMIND_FOR_DAYS * 24 * HOUR_MS;
  const recent = overdue.filter((pick) => pick.dueSince.getTime() >= cutoff);
  return { recent, olderCount: overdue.length - recent.length };
}

/** Names the picks. For the private ops channel only, never a log. */
export function describeOverduePicks(overdue: OverduePicks): string {
  const lines: string[] = [];
  if (overdue.recent.length > 0) {
    lines.push(
      `${overdue.recent.length} pick(s) still have no result more than ${OVERDUE_AFTER_HOURS} hours after the game started:`,
      ...overdue.recent
        .slice(0, LISTED_LIMIT)
        .map((pick) => `- ${pick.label} (${pick.pickId.slice(0, 8)}): ${pick.reason}`),
    );
    if (overdue.recent.length > LISTED_LIMIT) {
      lines.push(`- and ${overdue.recent.length - LISTED_LIMIT} more`);
    }
  }
  if (overdue.olderCount > 0) {
    lines.push(describeOlder(overdue.olderCount));
  }
  return lines.join('\n');
}

/**
 * The same facts with nothing that identifies a pick. The repository is public, and so are
 * its workflow logs; some of these picks are private (Track Only, awaiting approval).
 */
export function summarizeOverduePicks(overdue: OverduePicks): string {
  const lines: string[] = [];
  if (overdue.recent.length > 0) {
    lines.push(
      `${overdue.recent.length} pick(s) still have no result more than ${OVERDUE_AFTER_HOURS} hours after the game started. Names go to the ops channel only.`,
    );
    const counts = new Map<string, number>();
    for (const { reason } of overdue.recent) counts.set(reason, (counts.get(reason) ?? 0) + 1);
    for (const [reason, count] of counts) lines.push(`- ${count}: ${reason}`);
  }
  if (overdue.olderCount > 0) lines.push(describeOlder(overdue.olderCount));
  return lines.join('\n');
}

function describeOlder(count: number): string {
  return `${count} older pick(s) have been open for more than ${REMIND_FOR_DAYS} days.`;
}

/** Start time, else the end of the pick's (US Eastern) date, else when it was saved. */
function gameStart(pick: PickRecord): Date {
  const metadata = asRecord(pick.metadata);
  for (const key of ['eventStartTime', 'eventTime']) {
    const start = parseDate(metadata[key]);
    if (start) return start;
  }
  const day = metadata['date'];
  if (typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const midnightUtc = parseDate(`${day}T00:00:00Z`);
    // 05:00 UTC on the next day is midnight Eastern in winter and 1 AM in summer.
    if (midnightUtc) return new Date(midnightUtc.getTime() + 29 * HOUR_MS);
  }
  return new Date(pick.created_at);
}

function describePick(pick: PickRecord): string {
  const metadata = asRecord(pick.metadata);
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const game = [text(metadata['sport']), text(metadata['eventName'])].filter(Boolean).join(' ');
  const label = game ? `${pick.selection}, ${game}` : pick.selection;
  return label.replace(/\s+/g, ' ').slice(0, 160);
}

function readSkipReasons(details: Record<string, unknown> | null): Map<string, string> {
  const reasons = new Map<string, string>();
  const skipped = details?.['skipped_picks'];
  if (!Array.isArray(skipped)) return reasons;
  for (const entry of skipped) {
    const { pick_id: id, reason } = asRecord(entry);
    if (typeof id === 'string' && typeof reason === 'string') {
      // Only the name of the reason; anything after a colon can hold ids or values.
      reasons.set(id, reason.split(':')[0]!.trim());
    }
  }
  return reasons;
}

function isPlayerPick(pick: PickRecord): boolean {
  const player = asRecord(pick.metadata)['player'];
  return typeof player === 'string' && player.trim() !== '';
}

function explain(reason: string | undefined, isPlayer: boolean): string {
  switch (reason) {
    case undefined:
      return 'the last grading run gave no reason';
    case 'game_result_not_found':
    case 'game_result_retry_pending':
    case 'grade_skipped_final':
      return isPlayer
        ? 'the game is final but no score came for this player, who may not have played'
        : 'the game is final but no score that settles this pick is stored';
    case 'event_not_completed':
      return 'the feed has not marked the game final';
    case 'event_link_not_found':
    case 'event_name_mismatch':
    case 'event_date_mismatch':
      return 'no stored game matches this pick';
    default:
      return `grading left it open (${reason})`;
  }
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
