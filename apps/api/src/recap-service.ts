import {
  buildPresentationPages,
  marketLabel,
  type PresentationEmbed,
} from '@unit-talk/domain';
import type { PickRecord, RepositoryBundle, SettlementRecord } from '@unit-talk/db';
import { isTrackOnlyPickMetadata, readSettledOdds } from '@unit-talk/contracts';
import { recordDistributionReceipt } from './distribution-receipt-service.js';
import {
  readRecapHolds,
  recapDeliveryStops,
  type RecapLeftOutReason,
} from './human-capper-recap-gate.js';
import { openScoreReview, type DisputeReader } from './score-dispute.js';
import { readReplacedResult } from './settlement-correction.js';

export type RecapPeriod = 'daily' | 'weekly' | 'monthly';

export interface RecapWindow {
  startsAt: string;
  endsAt: string;
  label: string;
}

/** A result a recap can publish. A cancelled bet is shown as a void. */
export type RecapResult = 'win' | 'loss' | 'push' | 'void';

/** Set when this result replaced an earlier one. */
interface RecapCorrection {
  corrected?: boolean;
  /** The result it replaced, when that was a result too. */
  previousResult?: RecapResult | null;
}

export interface RecapTopPlay extends RecapCorrection {
  pickId: string;
  market: string;
  selection: string;
  submittedBy: string;
  stakeUnits: number | null;
  odds: number | null;
  result: RecapResult;
  profitLossUnits: number;
  confidence: number | null;
  sport: string | null;
}

export interface RecapPickLine extends RecapCorrection {
  stakeUnits?: number | null;
  odds?: number | null;
  selection: string;
  market: string;
  result: RecapResult;
  profitLossUnits: number | null;
  confidence: number | null;
  sport: string | null;
  submittedBy: string;
}

export interface RecapSummary {
  period: RecapPeriod;
  window: RecapWindow;
  settledCount: number;
  knownStakeCount: number;
  unknownStakeCount: number;
  wins: number;
  losses: number;
  pushes: number;
  voids: number;
  /** Wins-losses-pushes. Voids are counted separately in `voids`. */
  record: string;
  netUnits: number;
  roiPercent: number;
  totalRiskedUnits: number;
  totalPicks: number;
  windowDescription: string;
  sampleContext: string;
  /** The best result, which can be a loss: the recap is filed under this pick. Shown only when it won. */
  topPlay: RecapTopPlay;
  picks: RecapPickLine[];
}

export interface PostRecapOptions {
  channel?: string;
  now?: Date;
  /**
   * Window to summarize. Defaults to `getRecapWindow(period, now)`. The
   * scheduler passes one only for the UTC-to-ET transition window
   * (WORK-2026121254); its `endsAt` is always the nominal ET window end.
   */
  window?: RecapWindow;
  fetchImpl?: typeof fetch;
  dryRun?: boolean;
}

type RecapDeliveryRepositories = Pick<
  RepositoryBundle,
  | 'settlements'
  | 'picks'
  | 'outbox'
  | 'receipts'
  | 'audit'
  | 'killSwitch'
  | 'runs'
  | 'gradeResults'
>;

type RecapComputeRepositories = Pick<
  RepositoryBundle,
  'settlements' | 'picks' | 'killSwitch' | 'outbox' | 'runs' | 'gradeResults'
>;

/** How many settled picks a recap left out, by reason. */
export type RecapLeftOut = Partial<Record<RecapLeftOutReason, number>>;

/** Settled picks left out of a recap. */
export interface RecapExclusions {
  /** Those left out because a delivery switch was off or could not be checked. */
  deliveryStop: number;
  /** All of them, by reason (WORK-2026121526). */
  leftOut?: RecapLeftOut;
}

export type PostRecapResult =
  | {
      ok: true;
      /** Picks left out because the delivery stop was on; absent when none. */
      excludedByDeliveryStop?: number;
      /** Every pick left out, by reason; absent when none. */
      leftOut?: RecapLeftOut;
      postsCount: number;
      channel: string;
      summary: RecapSummary;
      dryRun: boolean;
    }
  | {
      ok: false;
      /** What went wrong, for logs: HTTP status or network error. Never the bot token. */
      cause?: string;
      /** Picks left out because the delivery stop was on; absent when none. */
      excludedByDeliveryStop?: number;
      /** Every pick left out, by reason; absent when none. */
      leftOut?: RecapLeftOut;
      reason:
        | 'no settled picks in window'
        | 'DISCORD_BOT_TOKEN not configured'
        | 'channel target could not be resolved'
        | 'discord post failed'
        | 'recap send claim unavailable'
        | 'recap send in doubt';
    };

const UTC_DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_SETTLEMENT_LIMIT = 5_000;

/** Default recap delivery target; also part of every recap outbox key. */
export const DEFAULT_RECAP_CHANNEL = 'discord:recaps';

/**
 * Recap time zone. Every recap trigger and window boundary is evaluated in US
 * Eastern time, DST-aware (WORK-2026121254, owner intent 2026-12-12). A fixed
 * UTC hour drifts by an hour across DST, and a UTC-midnight boundary (7 PM ET)
 * pushed evening settlements into the next day's recap.
 */
export const RECAP_TIME_ZONE = 'America/New_York';

/**
 * Hour (ET) at which every recap window opens and closes. It equals the daily
 * post time, so a daily recap covers exactly the settlements recorded since the
 * previous daily post, and weekly / monthly windows are exact unions of dailies.
 */
export const RECAP_WINDOW_BOUNDARY_HOUR_ET = 11;

export interface EasternCalendarDate {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
}

export interface EasternDateTimeParts extends EasternCalendarDate {
  hour: number;
  minute: number;
  /** 0 = Sunday ... 6 = Saturday */
  weekday: number;
}

const EASTERN_PARTS_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: RECAP_TIME_ZONE,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  hourCycle: 'h23',
});

/** Wall-clock parts of `instant` in America/New_York. */
export function getEasternParts(instant: Date): EasternDateTimeParts {
  const parts: Record<string, number> = {};
  for (const part of EASTERN_PARTS_FORMAT.formatToParts(instant)) {
    if (part.type !== 'literal') {
      parts[part.type] = Number(part.value);
    }
  }
  const year = parts['year']!;
  const month = parts['month']!;
  const day = parts['day']!;
  return {
    year,
    month,
    day,
    hour: parts['hour']! % 24,
    minute: parts['minute']!,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

/** Calendar arithmetic on an ET date (no time zone involved). */
export function addEasternDays(date: EasternCalendarDate, days: number): EasternCalendarDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

/**
 * The UTC instant at which America/New_York reads `hour:minute` on `date`.
 * Exact for every hour this module uses (DST changes happen at 02:00 ET, never
 * at a recap hour).
 */
export function easternWallTimeToUtc(
  date: EasternCalendarDate,
  hour: number,
  minute = 0,
): Date {
  const wallAsUtc = Date.UTC(date.year, date.month - 1, date.day, hour, minute, 0, 0);
  let instant = wallAsUtc - easternOffsetMs(new Date(wallAsUtc));
  // Re-evaluate the offset at the candidate instant: on a DST change day the
  // offset at the naive guess can differ from the offset at the real instant.
  instant = wallAsUtc - easternOffsetMs(new Date(instant));
  return new Date(instant);
}

/** ET wall clock minus UTC, in ms (-5h under EST, -4h under EDT). */
function easternOffsetMs(instant: Date): number {
  const p = getEasternParts(instant);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
  const instantToMinute = Math.floor(instant.getTime() / 60_000) * 60_000;
  return wallAsUtc - instantToMinute;
}

/**
 * The recap window that closed most recently at or before `now`, in ET.
 *
 *   daily:   [previous day 11:00 ET, today 11:00 ET)
 *   weekly:  [previous Monday 11:00 ET, this Monday 11:00 ET), exactly the
 *            union of that week's seven daily windows
 *   monthly: [1st of the previous ET month 11:00 ET, 1st of this month 11:00 ET)
 *
 * Settlements are included by `created_at` in [startsAt, endsAt). A game that
 * settles at 23:30 ET lands in the next morning's daily recap.
 */
export function getRecapWindow(
  period: RecapPeriod,
  now: Date = new Date(),
): RecapWindow {
  const endDate = latestWindowBoundaryDate(period, now);
  let startDate: EasternCalendarDate;
  if (period === 'daily') {
    startDate = addEasternDays(endDate, -1);
  } else if (period === 'weekly') {
    startDate = addEasternDays(endDate, -7);
  } else {
    startDate = previousMonthFirst(endDate);
  }

  return describeRecapWindow(
    period,
    easternWallTimeToUtc(startDate, RECAP_WINDOW_BOUNDARY_HOUR_ET),
    easternWallTimeToUtc(endDate, RECAP_WINDOW_BOUNDARY_HOUR_ET),
  );
}

/**
 * Builds a RecapWindow for explicit bounds, labelled with ET dates. A nominal
 * window's label names the day (daily), the Monday-Sunday range (weekly) or
 * the month (monthly) it covers. A transition-bridged window, whose start is
 * pulled earlier, also names the extra day.
 */
export function describeRecapWindow(
  period: RecapPeriod,
  startsAt: Date,
  endsAt: Date,
): RecapWindow {
  const firstDay = easternCalendarDateAsUtc(startsAt);
  const lastDay = easternCalendarDateAsUtc(new Date(endsAt.getTime() - UTC_DAY_MS));

  let label: string;
  if (period === 'daily') {
    label =
      firstDay.getTime() === lastDay.getTime()
        ? `Daily Recap - ${formatMonthDay(firstDay)}`
        : `Daily Recap - ${formatWeekRange(firstDay, lastDay)}`;
  } else if (period === 'weekly') {
    label = `Weekly Recap - ${formatWeekRange(firstDay, lastDay)}`;
  } else {
    label = `Monthly Recap - ${formatMonthYear(lastDay)}`;
  }

  return {
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    label,
  };
}

function latestWindowBoundaryDate(period: RecapPeriod, now: Date): EasternCalendarDate {
  const et = getEasternParts(now);
  const today: EasternCalendarDate = { year: et.year, month: et.month, day: et.day };
  const boundaryReachedToday = et.hour >= RECAP_WINDOW_BOUNDARY_HOUR_ET;

  if (period === 'daily') {
    return boundaryReachedToday ? today : addEasternDays(today, -1);
  }

  if (period === 'weekly') {
    const daysSinceMonday = (et.weekday + 6) % 7;
    const monday = addEasternDays(today, -daysSinceMonday);
    return daysSinceMonday === 0 && !boundaryReachedToday
      ? addEasternDays(monday, -7)
      : monday;
  }

  const firstOfMonth: EasternCalendarDate = { year: et.year, month: et.month, day: 1 };
  return et.day === 1 && !boundaryReachedToday
    ? previousMonthFirst(firstOfMonth)
    : firstOfMonth;
}

function previousMonthFirst(date: EasternCalendarDate): EasternCalendarDate {
  return date.month === 1
    ? { year: date.year - 1, month: 12, day: 1 }
    : { year: date.year, month: date.month - 1, day: 1 };
}

/** The ET calendar date of `instant`, as a UTC-midnight Date for formatting. */
function easternCalendarDateAsUtc(instant: Date) {
  const et = getEasternParts(instant);
  return createUtcDate(et.year, et.month - 1, et.day);
}

function toRecapResult(result: string | null): RecapResult | null {
  if (result === 'cancelled') return 'void';
  return result === 'win' ||
    result === 'loss' ||
    result === 'push' ||
    result === 'void'
    ? result
    : null;
}

function hasRecapResult(row: SettlementRecord): boolean {
  return toRecapResult(row.result) !== null;
}

/** Post times, US Eastern. `recap-scheduler.ts` posts by these. */
export const RECAP_DAILY_POST_HOUR_ET = 11;
export const RECAP_WEEKLY_POST_HOUR_ET = 18;
export const RECAP_MONTHLY_POST_HOUR_ET = 20;

/** The monthly posts on the first Monday of the month (owner, 2027-01-01). */
export function isMonthlyPostDay(date: { day: number; weekday: number }): boolean {
  return date.weekday === 1 && date.day <= 7;
}

/** Monthly recaps of windows that closed before this posted on the 1st. */
const FIRST_MONDAY_SINCE = Date.parse('2027-02-01T00:00:00.000Z');

/**
 * When the recap whose window closed at `cutoff` posted: 11:00, 18:00 and 20:00 ET. A score
 * change between the two holds a pick out of that recap.
 */
export function recapPostedAt(period: RecapPeriod, cutoff: number): number {
  if (period === 'daily') return cutoff;
  const et = getEasternParts(new Date(cutoff));
  let date: EasternCalendarDate = { year: et.year, month: et.month, day: et.day };
  if (period === 'weekly') {
    return easternWallTimeToUtc(date, RECAP_WEEKLY_POST_HOUR_ET).getTime();
  }
  if (cutoff >= FIRST_MONDAY_SINCE) date = addEasternDays(date, (8 - et.weekday) % 7);
  return easternWallTimeToUtc(date, RECAP_MONTHLY_POST_HOUR_ET).getTime();
}

/**
 * Whether a recap of this period that ended before this window covered the pick: at that
 * recap's cutoff, its newest settled row was a result. A void is a result too. A pick whose
 * score was in dispute when that recap posted was left out of it (WORK-2026122611).
 */
function shownInEarlierRecap(
  period: RecapPeriod,
  window: RecapWindow,
  history: readonly SettlementRecord[],
  disputeAt: DisputeReader,
): boolean {
  const settled = history
    .filter((row) => row.status === 'settled')
    .map((row) => ({ row, at: Date.parse(row.created_at) }))
    .sort((left, right) => right.at - left.at);
  const oldest = settled.at(-1)?.at ?? Infinity;
  for (
    let cutoff = Date.parse(window.startsAt);
    cutoff > oldest;
    cutoff = Date.parse(getRecapWindow(period, new Date(cutoff - 1)).endsAt)
  ) {
    const newest = settled.find((entry) => entry.at < cutoff);
    if (
      newest &&
      hasRecapResult(newest.row) &&
      !disputeAt(recapPostedAt(period, cutoff))
    ) {
      return true;
    }
  }
  return false;
}

export async function computeRecapSummary(
  period: RecapPeriod,
  repositories: RecapComputeRepositories,
  now: Date = new Date(),
  window: RecapWindow = getRecapWindow(period, now),
  exclusions?: RecapExclusions,
): Promise<RecapSummary | null> {
  return (
    (await computeRecapDetail(period, repositories, now, window, exclusions))
      ?.summary ?? null
  );
}

/** WORK-2026121592: one shown pick, with its result in unrounded units. */
export interface RecapDetailRow {
  pick: PickRecord;
  result: RecapResult;
  stakeUnits: number | null;
  profitLossUnits: number | null;
}
/** The summary, plus what the recap cards need to check it and draw it. */
export interface RecapDetail {
  summary: RecapSummary;
  rows: RecapDetailRow[];
  /** Every settlement read for the window, so the cards can find what the text leaves out. */
  windowSettlements: SettlementRecord[];
  /** True when the read hit its limit, so a settlement may be missing. */
  limitReached: boolean;
}

export async function computeRecapDetail(
  period: RecapPeriod,
  repositories: RecapComputeRepositories,
  now: Date = new Date(),
  window: RecapWindow = getRecapWindow(period, now),
  exclusions?: RecapExclusions,
): Promise<RecapDetail | null> {
  // Pass window.startsAt as the since lower bound to avoid full-table ORDER BY scan (UTV2-1355)
  const settlements = await repositories.settlements.listRecent(
    RECENT_SETTLEMENT_LIMIT,
    window.startsAt,
  );
  const leftOut = new Map<string, RecapLeftOutReason>();
  // A correction is a new row beside the one it replaces. A pick belongs to the window of
  // its first result, and always shows its newest one. So a correction made after a recap
  // posted is not a new pick in the next one. Rows come newest first.
  const rowsByPick = new Map<string, SettlementRecord[]>();
  for (const settlement of settlements) {
    if (settlement.created_at < window.startsAt) continue;
    const rows = rowsByPick.get(settlement.pick_id);
    if (rows) rows.push(settlement);
    else rowsByPick.set(settlement.pick_id, [settlement]);
  }
  const relevantSettlements: SettlementRecord[] = [];
  const corrections = new Map<string, RecapCorrection>();
  const scoreReview = openScoreReview(repositories);
  for (const [pickId, rows] of rowsByPick) {
    if (!rows.some((row) => row.created_at < window.endsAt)) continue;
    const settled = rows.filter((row) => row.status === 'settled');
    const latest = settled[0];
    const first = settled.filter(hasRecapResult).at(-1);
    if (!latest || !first || !hasRecapResult(latest) || first.created_at >= window.endsAt) {
      leftOut.set(pickId, 'no-final-result');
      continue;
    }
    if (isEvidencePlaneSettlement(latest.payload)) {
      leftOut.set(pickId, 'evidence-only');
      continue;
    }
    let history = rows;
    if (settled.at(-1)?.corrects_id) {
      try {
        history = await repositories.settlements.listByPick(pickId);
      } catch {
        leftOut.set(pickId, 'settlement-history-unreadable');
        continue;
      }
    }
    // A failed read of the score changes fails the recap, and the scheduler tries again.
    const disputeAt = await scoreReview.forPick(pickId, history);
    if (history !== rows && shownInEarlierRecap(period, window, history, disputeAt)) {
      leftOut.set(pickId, 'earlier-recap');
      continue;
    }
    const dispute = disputeAt();
    if (dispute) {
      leftOut.set(pickId, dispute.reason);
      continue;
    }
    const replaced = readReplacedResult(latest, history);
    if (replaced.corrected) {
      corrections.set(pickId, {
        corrected: true,
        previousResult: toRecapResult(replaced.previousResult),
      });
    }
    relevantSettlements.push(latest);
  }

  const pickIds = [...new Set(relevantSettlements.map((s) => s.pick_id))];
  const picksMap = await repositories.picks.findPicksByIds(pickIds);
  const holds = await readRecapHolds([...picksMap.values()], repositories);

  const joinedRows = relevantSettlements
    .map((settlement) => {
      const pick = picksMap.get(settlement.pick_id);
      if (!pick) {
        return null;
      }

      // Read once, outside both exclusion guards. Each guard below is removable
      // on its own by a mutation control, and a shared binding declared inside
      // one of them would make removing that one a compile error in the other
      // -- which reads as a killed mutant without the behaviour ever differing.
      const pickMetadata =
        pick.metadata &&
        typeof pick.metadata === 'object' &&
        !Array.isArray(pick.metadata)
          ? (pick.metadata as Record<string, unknown>)
          : null;

      // UTV2-1672 RECAP_TRACK_ONLY_EXCLUSION_GUARD_START
      // A Track Only pick is internal tracking. It must not appear in a
      // member-facing recap, and it must never become `topPlay`: postRecapSummary
      // enqueues the top play by pick id, and the outbox chokepoint refuses
      // delivery work for a Track Only pick by throwing -- outside that
      // function's try block, so the whole recap would fail rather than skip
      // one pick. Excluding it here also keeps Track Only results out of the
      // member-facing W/L and ROI totals, which is the product answer anyway.
      if (isTrackOnlyPickMetadata(pickMetadata)) {
        leftOut.set(pick.id, 'track-only');
        return null;
      }
      // UTV2-1672 RECAP_TRACK_ONLY_EXCLUSION_GUARD_END

      // UTV2-1923 RECAP_HUMAN_DELIVERY_STOP_GUARD_START
      // The result notice waits on the switch of the place the pick was delivered.
      // A recap publishes the same result a day later, so it waits on the same
      // switch (WORK-2026121526), for every pick and not only authorized ones.
      // A pick that was never delivered has nothing to recap.
      const hold = holds.get(pick.id);
      if (hold) {
        leftOut.set(pick.id, hold);
        return null;
      }
      // UTV2-1923 RECAP_HUMAN_DELIVERY_STOP_GUARD_END

      const result = toRecapResult(settlement.result);
      if (result === null) return null;
      const stakeUnits = readStakeUnits(pick);
      // A parlay with a dropped leg was paid at a smaller price than it was posted at.
      const odds = readSettledOdds(settlement.payload, pick.odds);
      return {
        pick: odds === pick.odds ? pick : { ...pick, odds },
        result,
        correction: corrections.get(pick.id) ?? {},
        stakeUnits,
        profitLossUnits: computeProfitLossUnits(result, stakeUnits, odds),
      };
    })
    .filter(
      (
        row,
      ): row is {
        pick: PickRecord;
        result: RecapResult;
        correction: RecapCorrection;
        stakeUnits: number | null;
        profitLossUnits: number | null;
      } => row !== null,
    );

  if (exclusions) {
    // Counted by pick, so one settled twice in the window counts once.
    const included = new Set(joinedRows.map((row) => row.pick.id));
    for (const [pickId, reason] of leftOut) {
      if (included.has(pickId)) continue;
      exclusions.leftOut ??= {};
      exclusions.leftOut[reason] = (exclusions.leftOut[reason] ?? 0) + 1;
      if ((recapDeliveryStops as readonly string[]).includes(reason)) {
        exclusions.deliveryStop += 1;
      }
    }
  }

  if (joinedRows.length === 0) {
    return null;
  }

  const wins = joinedRows.filter((row) => row.result === 'win').length;
  const losses = joinedRows.filter((row) => row.result === 'loss').length;
  const pushes = joinedRows.filter((row) => row.result === 'push').length;
  const voids = joinedRows.filter((row) => row.result === 'void').length;
  const knownStakeRows = joinedRows.filter(
    (
      row,
    ): row is typeof row & { stakeUnits: number; profitLossUnits: number } =>
      row.stakeUnits !== null && row.profitLossUnits !== null,
  );
  const unknownStakeCount = joinedRows.length - knownStakeRows.length;
  // WORK-2026121592: added up unrounded and rounded once, so the text and the
  // recap cards show the same ROI.
  const exactNetUnits = knownStakeRows.reduce(
    (sum, row) => sum + row.profitLossUnits,
    0,
  );
  // A voided bet is refunded, so its stake was never at risk.
  const exactRiskedUnits = knownStakeRows.reduce(
    (sum, row) => sum + (row.result === 'void' ? 0 : row.stakeUnits),
    0,
  );
  const netUnits = roundToTwoDecimals(exactNetUnits);
  const totalRiskedUnits = roundToTwoDecimals(exactRiskedUnits);
  const roiPercent =
    exactRiskedUnits > 0
      ? roundToTwoDecimals((exactNetUnits / exactRiskedUnits) * 100)
      : 0;
  const topPlayRow =
    [...knownStakeRows].sort((left, right) => {
      // A refunded bet is the top play only when there is nothing else.
      const voidCompare =
        Number(left.result === 'void') - Number(right.result === 'void');
      if (voidCompare !== 0) {
        return voidCompare;
      }

      const profitCompare = right.profitLossUnits - left.profitLossUnits;
      if (profitCompare !== 0) {
        return profitCompare;
      }

      const stakeCompare = right.stakeUnits - left.stakeUnits;
      if (stakeCompare !== 0) {
        return stakeCompare;
      }

      return right.pick.created_at.localeCompare(left.pick.created_at);
    })[0] ?? null;

  if (!topPlayRow) {
    return null;
  }

  const totalPicks = joinedRows.length;
  const windowDescription = buildWindowDescription(period, window);
  const sampleContext = buildSampleContext(totalPicks, period, window);

  const summary: RecapSummary = {
    period,
    window,
    settledCount: joinedRows.length,
    knownStakeCount: knownStakeRows.length,
    unknownStakeCount,
    wins,
    losses,
    pushes,
    voids,
    record: `${wins}-${losses}-${pushes}`,
    netUnits,
    roiPercent,
    totalRiskedUnits,
    totalPicks,
    windowDescription,
    sampleContext,
    topPlay: {
      pickId: topPlayRow.pick.id,
      market: topPlayRow.pick.market,
      selection: topPlayRow.pick.selection,
      submittedBy: readSubmittedBy(topPlayRow.pick),
      stakeUnits: readStakeUnits(topPlayRow.pick),
      odds: topPlayRow.pick.odds,
      result: topPlayRow.result,
      ...topPlayRow.correction,
      profitLossUnits: roundToTwoDecimals(topPlayRow.profitLossUnits),
      confidence: readConfidence(topPlayRow.pick),
      sport: readSport(topPlayRow.pick),
    },
    picks: joinedRows.map((row) => ({
      stakeUnits: readStakeUnits(row.pick),
      odds: row.pick.odds,
      selection: row.pick.selection,
      market: row.pick.market,
      result: row.result,
      ...row.correction,
      profitLossUnits:
        row.profitLossUnits === null
          ? null
          : roundToTwoDecimals(row.profitLossUnits),
      confidence: readConfidence(row.pick),
      sport: readSport(row.pick),
      submittedBy: readSubmittedBy(row.pick),
    })),
  };
  return {
    summary,
    rows: joinedRows,
    windowSettlements: settlements.filter(
      (settlement) =>
        settlement.created_at >= window.startsAt &&
        settlement.created_at < window.endsAt,
    ),
    limitReached: settlements.length >= RECENT_SETTLEMENT_LIMIT,
  };
}

export async function postRecapSummary(
  period: RecapPeriod,
  repositories: RecapDeliveryRepositories,
  options: PostRecapOptions = {},
): Promise<PostRecapResult> {
  const dryRun = options.dryRun ?? readRecapDryRun();
  const read = async (window?: RecapWindow) => {
    const exclusions: RecapExclusions = { deliveryStop: 0 };
    const detail = await computeRecapDetail(
      period,
      repositories,
      options.now,
      window ?? options.window,
      exclusions,
    );
    return { detail, exclusions };
  };
  let { detail, exclusions } = await read();
  let art: RecapArt | null = null;
  if (detail && !dryRun) {
    const before = detail.summary;
    const drawn = await drawRecapArt(detail, repositories, options);
    if (drawn.tried) {
      // Drawing takes a while. What is posted is what holds now: a result or a
      // stop that changed meanwhile is in the text, and the cards are dropped.
      ({ detail, exclusions } = await read(before.window));
      const same = detail && JSON.stringify(detail.summary) === JSON.stringify(before);
      // The switch is read last, so turning it off holds up to the post itself.
      if (same && drawn.art && (await recapCardsReleased(repositories))) art = drawn.art;
    }
  }
  const summary = detail?.summary ?? null;
  const excluded = {
    ...(exclusions.deliveryStop > 0
      ? { excludedByDeliveryStop: exclusions.deliveryStop }
      : {}),
    ...(exclusions.leftOut ? { leftOut: exclusions.leftOut } : {}),
  };
  if (!summary) {
    return { ok: false, reason: 'no settled picks in window', ...excluded };
  }

  let postsCount = 0;
  for (const [pageIndex, embed] of buildRecapEmbeds(summary).entries()) {
    const result = await postRecapPage(
      summary,
      repositories,
      options,
      embed,
      pageIndex,
      pageIndex === 0 ? art : null,
    );
    if (!result.ok) return { ...result, ...excluded };
    postsCount += result.postsCount;
    // The cards hold the whole recap, so there are no later pages.
    if (pageIndex === 0 && result.asCards) break;
  }
  return {
    ok: true,
    postsCount,
    channel: options.channel?.trim() || DEFAULT_RECAP_CHANNEL,
    summary,
    dryRun,
    ...excluded,
  };
}

/** The recap as its cards, ready to post: one message in place of every text page. */
export interface RecapArt {
  form: FormData;
}

/**
 * WORK-2026121592: draws the cards before the recap is posted, so the post is
 * never edited and Discord never marks it "(edited)". `art: null` means text.
 * Drawings run one after another in this process. No card code loads while the
 * switch is off, or when this window has been posted or may have been.
 */
async function drawRecapArt(
  detail: RecapDetail,
  repositories: RecapDeliveryRepositories,
  options: PostRecapOptions,
): Promise<{ tried: boolean; art: RecapArt | null }> {
  const { period, window } = detail.summary;
  const channel = options.channel?.trim() || DEFAULT_RECAP_CHANNEL;
  const unsent = async (): Promise<boolean> => {
    const row = await findRecapOutboxByIdempotencyKey(
      repositories.outbox,
      buildRecapIdempotencyKey(period, channel, window.endsAt),
    );
    return !row || row.status === 'pending';
  };
  if (!(await recapCardsReleased(repositories)) || !(await unsent())) return { tried: false, art: null };
  // One limit for waiting its turn and drawing, so recaps that come together don't add up.
  const deadline = performance.now() + (recapCardsTestHooks.limits?.makeMs ?? RECAP_CARDS_MAKE_MS);
  const turn = recapCardsQueue.then(async () => {
    const makeMs = deadline - performance.now();
    if (makeMs <= 0) {
      console.log(JSON.stringify({ service: 'recap-cards', event: 'recap-cards.skipped', period, reason: 'no-turn' }));
      return null;
    }
    recapCardStepLoads += 1;
    const { drawRecapCards } = await import('./recap-card-step.js');
    return drawRecapCards({
      detail,
      repositories,
      ...recapCardsTestHooks,
      limits: { ...recapCardsTestHooks.limits, makeMs },
    });
  });
  recapCardsQueue = turn.then(
    () => undefined,
    () => undefined,
  );
  return { tried: true, art: await turn.catch(() => null) };
}

/**
 * WORK-2026121592: the recap cards switch, a row in the live switch table.
 * Cards run only when the row exists and says not killed: a missing row, a
 * failed or slow read or no switch repository all mean text only.
 */
export const RECAP_CARDS_CONTROL = 'recap-cards' as const;

export async function recapCardsReleased(
  repositories: Partial<Pick<RepositoryBundle, 'killSwitch'>>,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const killed = await Promise.race([
      repositories.killSwitch?.isKilled(RECAP_CARDS_CONTROL),
      // The recap itself waits for this answer, so a read that hangs means text.
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), recapCardsTestHooks.limits?.switchMs ?? 5_000);
      }),
    ]);
    return killed === false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** The longest a recap waits for its cards: its turn, every read and every drawing together. */
export const RECAP_CARDS_MAKE_MS = 45_000;
let recapCardsQueue: Promise<void> = Promise.resolve();
/** How often the card step was loaded. For tests: it stays 0 while the switch is off. */
export let recapCardStepLoads = 0;
/** For tests only: a card loader and time limits passed to the card step. */
export const recapCardsTestHooks: {
  loadCards?: () => Promise<typeof import('@unit-talk/presentation-cards')>;
  limits?: Partial<Record<'makeMs' | 'photoMs' | 'photosMs' | 'movingMs' | 'switchMs', number>>;
  photoFetchImpl?: typeof fetch;
  photoCacheDir?: string;
} = {};

async function postRecapPage(
  summary: RecapSummary,
  repositories: RecapDeliveryRepositories,
  options: PostRecapOptions,
  embed: PresentationEmbed,
  pageIndex: number,
  art: RecapArt | null,
): Promise<PostRecapResult & { asCards?: boolean }> {
  const period = summary.period;
  const dryRun = options.dryRun ?? readRecapDryRun();
  const channel = options.channel?.trim() || DEFAULT_RECAP_CHANNEL;
  const channelId = resolveDiscordChannelId(channel);
  if (!channelId) {
    return { ok: false, reason: 'channel target could not be resolved' };
  }

  const idempotencyKey =
    buildRecapIdempotencyKey(period, channel, summary.window.endsAt) +
    (pageIndex ? `:page:${pageIndex + 1}` : '');
  const existingOutbox = await findRecapOutboxByIdempotencyKey(
    repositories.outbox,
    idempotencyKey,
  );

  if (dryRun) {
    return {
      ok: true,
      postsCount: 0,
      channel,
      summary,
      dryRun: true,
    };
  }

  const botToken = process.env.DISCORD_BOT_TOKEN?.trim();
  if (!botToken) {
    return { ok: false, reason: 'DISCORD_BOT_TOKEN not configured' };
  }

  if (existingOutbox?.status === 'sent') {
    const receipt =
      pageIndex === 0
        ? await repositories.receipts.findLatestByOutboxId(existingOutbox.id, 'discord.message')
        : null;
    return {
      ok: true,
      postsCount: 0,
      channel,
      summary,
      dryRun: false,
      asCards: wasPostedAsCards(receipt),
    };
  }

  // RECAP_SEND_ONCE_GUARD_START
  // A processing row means a send for this window is under way or stopped
  // after Discord may have accepted it. It is never sent again from here.
  if (existingOutbox?.status === 'processing') {
    return resolveRecapSendInDoubt(repositories, existingOutbox.id, channel, summary);
  }

  // A pending row that has been tried before is sent again only when this
  // service recorded that Discord refused it. Anything else put it back
  // (a stale-claim sweep, a manual reset), and the earlier post may have landed.
  if (
    existingOutbox?.status === 'pending' &&
    existingOutbox.attempt_count > 0 &&
    !existingOutbox.last_error?.startsWith(RECAP_REJECTED_PREFIX)
  ) {
    return resolveRecapSendInDoubt(repositories, existingOutbox.id, channel, summary);
  }

  const pendingOutbox =
    existingOutbox?.status === 'pending'
      ? existingOutbox
      : await repositories.outbox.enqueue({
          pickId: summary.topPlay.pickId,
          target: channel,
          idempotencyKey,
          payload: buildRecapOutboxPayload(summary, channel, channelId, embed),
        });

  // Take the row before the send, in one conditional write, so that two
  // senders cannot both post it and a stop after the post leaves a mark.
  if (!repositories.outbox.claimForSend) {
    return { ok: false, reason: 'recap send claim unavailable' };
  }
  const outbox = await repositories.outbox.claimForSend(
    pendingOutbox.id,
    RECAP_SENDER_ID,
    pendingOutbox.attempt_count,
  );
  if (!outbox) {
    return resolveRecapSendInDoubt(repositories, pendingOutbox.id, channel, summary);
  }
  // RECAP_SEND_ONCE_GUARD_END

  let response: Response;
  try {
    const send = (form?: FormData): Promise<Response> =>
      (options.fetchImpl ?? fetch)(
        `https://discord.com/api/v10/channels/${channelId}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bot ${botToken}`,
            // A form sets its own content type, with its boundary.
            ...(form ? {} : { 'Content-Type': 'application/json' }),
          },
          body: form ?? JSON.stringify({ embeds: [embed] }),
        },
      );
    response = await send(art?.form);
    if (
      art &&
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408 &&
      response.status !== 429
    ) {
      // Discord refused the cards, so nothing was posted: the recap goes out as text.
      console.log(
        JSON.stringify({
          service: 'recap-cards',
          event: 'recap-cards.refused',
          period,
          windowEndsAt: summary.window.endsAt,
          status: response.status,
        }),
      );
      void response.body?.cancel().catch(() => undefined);
      art = null;
      response = await send();
    }

    if (!response.ok) {
      // A gateway can fail after Discord accepted the post. Reuse the
      // lost-response path, preserving the claim and the HTTP cause.
      if (response.status >= 500 || response.status === 408 || response.status < 400) {
        throw new Error(`HTTP ${response.status}`);
      }
      const terminalFailure =
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 429;
      await recordRecapDeliveryFailure({
        repositories,
        outbox,
        summary,
        channel,
        channelId,
        errorMessage: `HTTP ${response.status}`,
        terminalFailure,
      });
      return { ok: false, reason: 'discord post failed', cause: `HTTP ${response.status}` };
    }
  } catch (error) {
    const errorMessage = describeDeliveryError(error, botToken);
    // RECAP_TRANSPORT_DOUBT_GUARD_START
    // No response is not a refusal. Unless the connection was never made,
    // Discord may have taken the post, so the row keeps its claim.
    if (!neverReachedDiscord(error)) {
      await repositories.audit.record({
        entityType: 'distribution_outbox',
        entityId: outbox.id,
        entityRef: summary.topPlay.pickId,
        action: 'distribution.send_in_doubt',
        actor: 'recap-service',
        payload: {
          outboxId: outbox.id,
          target: channel,
          channelId,
          recapPeriod: summary.period,
          windowEndsAt: summary.window.endsAt,
          error: errorMessage,
        },
      });
      return {
        ok: false,
        reason: RECAP_SEND_IN_DOUBT_REASON,
        cause: errorMessage,
      };
    }
    // RECAP_TRANSPORT_DOUBT_GUARD_END
    await recordRecapDeliveryFailure({
      repositories,
      outbox,
      summary,
      channel,
      channelId,
      errorMessage,
      terminalFailure: false,
    });
    return { ok: false, reason: 'discord post failed', cause: errorMessage };
  }

  const body = (await response.json().catch(() => null)) as {
    id?: string;
  } | null;
  const receipt = await recordDistributionReceipt(repositories.receipts, {
    outboxId: outbox.id,
    receiptType: 'discord.message',
    status: 'sent',
    channel: `discord:${channelId}`,
    externalId: typeof body?.id === 'string' ? body.id : undefined,
    idempotencyKey: `${outbox.id}:discord:${channelId}:receipt`,
    payload: {
      target: channel,
      channelId,
      outboxId: outbox.id,
      recapPeriod: summary.period,
      windowEndsAt: summary.window.endsAt,
      ...(art ? { recapCards: true } : {}),
    },
  });
  await repositories.audit.record({
    entityType: 'distribution_outbox',
    entityId: outbox.id,
    entityRef: summary.topPlay.pickId,
    action: 'distribution.sent',
    actor: 'recap-service',
    payload: {
      outboxId: outbox.id,
      target: channel,
      pickId: summary.topPlay.pickId,
      receiptId: receipt.receipt.id,
      channelId,
    },
  });
  await repositories.outbox.markSent(outbox.id);

  return {
    ok: true,
    postsCount: 1,
    channel,
    summary,
    dryRun: false,
    asCards: art !== null,
  };
}

/** Saved with the receipt, so that a later run never adds text pages under the cards. */
function wasPostedAsCards(receipt: { payload: unknown } | null): boolean {
  const payload = receipt?.payload;
  return typeof payload === 'object' && payload !== null && 'recapCards' in payload && payload.recapCards === true;
}

/** Starts `last_error` on a recap row that Discord refused, which makes it safe to send again. */
export const RECAP_REJECTED_PREFIX = 'recap post rejected: ';

/** Connect-phase faults: the request never left, so nothing can have been posted. */
const NEVER_CONNECTED_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function neverReachedDiscord(error: unknown): boolean {
  const codeOf = (value: unknown) =>
    typeof value === 'object' && value !== null && 'code' in value
      ? String((value as { code: unknown }).code)
      : '';
  const cause = error instanceof Error ? error.cause : undefined;
  return NEVER_CONNECTED_CODES.has(codeOf(error)) || NEVER_CONNECTED_CODES.has(codeOf(cause));
}

/** The claimed_by value on a recap row this service is sending. */
export const RECAP_SENDER_ID = 'recap-service';
export const RECAP_SEND_IN_DOUBT_REASON = 'recap send in doubt' as const;

/**
 * Another sender holds this window's row, or an earlier send stopped after the
 * post. With a recorded Discord receipt the post is known to have landed, so
 * the row is finished. Without one nothing is posted: a second post cannot be
 * taken back, and an operator can reset the row once Discord has been checked.
 */
async function resolveRecapSendInDoubt(
  repositories: RecapDeliveryRepositories,
  outboxId: string,
  channel: string,
  summary: RecapSummary,
): Promise<PostRecapResult & { asCards?: boolean }> {
  const receipt = await repositories.receipts.findLatestByOutboxId(
    outboxId,
    'discord.message',
  );
  if (receipt) {
    await repositories.outbox.markSent(outboxId);
    return {
      ok: true,
      postsCount: 0,
      channel,
      summary,
      dryRun: false,
      asCards: wasPostedAsCards(receipt),
    };
  }
  return {
    ok: false,
    reason: RECAP_SEND_IN_DOUBT_REASON,
    cause: `outbox row ${outboxId} is already claimed for this window; it may have reached Discord, so it was not posted again`,
  };
}

/** fetch reports network faults as "fetch failed" with the real code on `cause`. */
function describeDeliveryError(error: unknown, botToken: string): string {
  if (!(error instanceof Error)) return 'unknown delivery error';
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  const message = typeof code === 'string' ? `${error.message} (${code})` : error.message;
  // An invalid-header error quotes the Authorization value.
  return message.replaceAll(botToken, '[redacted]');
}

/** Compatibility accessor for a single page. Runtime always delivers buildRecapEmbeds. */
export function buildRecapEmbed(summary: RecapSummary) {
  return buildRecapEmbeds(summary)[0]!;
}
export function buildRecapEmbeds(summary: RecapSummary): PresentationEmbed[] {
  const sample =
    summary.totalPicks < 20
      ? `${summary.sampleContext}\n_Small sample — interpret with caution_`
      : summary.sampleContext;
  const pickLines = summary.picks.map((pick) =>
    [
      `${capitalize(pick.result)}${formatCorrection(pick)} · **${pick.selection}** (${marketLabel(pick.market)})`,
      pick.odds != null ? `Odds: ${pick.odds > 0 ? '+' : ''}${pick.odds}` : '',
      pick.stakeUnits != null ? `Stake: ${pick.stakeUnits}u` : '',
      pick.profitLossUnits != null
        ? `P/L: ${formatUnits(pick.profitLossUnits)}`
        : '',
      pick.submittedBy ? `Capper: ${pick.submittedBy}` : '',
    ]
      .filter(Boolean)
      .join(' | '),
  );
  return buildPresentationPages(`${summary.period}-recap`, {
    title: summary.window.label,
    fields: [
      {
        // In the same field, so a void never pushes the recap onto a second post.
        name: 'Record',
        value:
          summary.voids > 0
            ? `${summary.record} (${summary.voids} ${summary.voids === 1 ? 'void' : 'voids'})`
            : summary.record,
        inline: true,
      },
      {
        name: 'Net Units',
        value:
          summary.knownStakeCount > 0
            ? formatUnits(summary.netUnits)
            : undefined,
        inline: true,
      },
      {
        name: 'ROI',
        value:
          summary.totalRiskedUnits > 0
            ? formatPercent(summary.roiPercent)
            : undefined,
        inline: true,
      },
      { name: 'Sample', value: sample, inline: false },
      {
        name: 'Stake Integrity',
        value:
          summary.unknownStakeCount > 0
            ? `${summary.unknownStakeCount} historical pick(s) excluded from ROI because stake_units was missing.`
            : undefined,
      },
      {
        // Only a win is a top play. On a day without one, the results below say it all.
        name: 'Top Play',
        value:
          summary.topPlay.result !== 'win'
            ? undefined
            : [
                `**${summary.topPlay.selection}** (${marketLabel(summary.topPlay.market)})`,
                `Result: ${capitalize(summary.topPlay.result)}${formatCorrection(summary.topPlay)} · P/L: ${formatUnits(summary.topPlay.profitLossUnits)}`,
                summary.topPlay.submittedBy
                  ? `Capper: ${summary.topPlay.submittedBy}`
                  : '',
              ]
                .filter(Boolean)
                .join('\n'),
      },
      { name: 'Settled Picks', value: pickLines.join('\n') },
    ],
  });
}

export { marketLabel as recapMarketLabel };

function formatCorrection(pick: RecapCorrection): string {
  if (!pick.corrected) return '';
  return pick.previousResult
    ? ` (corrected, was ${capitalize(pick.previousResult)})`
    : ' (corrected)';
}

function buildRecapOutboxPayload(
  summary: RecapSummary,
  channel: string,
  channelId: string,
  embed: PresentationEmbed,
) {
  return {
    type: 'recap.post',
    channel,
    channelId,
    period: summary.period,
    window: summary.window,
    summary,
    embeds: [embed],
  };
}

function buildWindowDescription(
  period: RecapPeriod,
  window: RecapWindow,
): string {
  if (period === 'daily') {
    return `Daily (last 24h)`;
  }

  // ET calendar dates, matching the window label (WORK-2026121254).
  const firstDay = easternCalendarDateAsUtc(new Date(window.startsAt));
  const lastDay = easternCalendarDateAsUtc(
    new Date(Date.parse(window.endsAt) - UTC_DAY_MS),
  );

  if (period === 'weekly') {
    return `Weekly (${formatMonthDay(firstDay)}-${formatMonthDay(lastDay)})`;
  }

  return `Monthly (${formatMonthYear(lastDay)})`;
}

function buildSampleContext(
  totalPicks: number,
  period: RecapPeriod,
  window: RecapWindow,
): string {
  const startsAt = new Date(window.startsAt);
  const endsAt = new Date(window.endsAt);
  const daysSpan = Math.round(
    (endsAt.getTime() - startsAt.getTime()) / UTC_DAY_MS,
  );
  const pickLabel = totalPicks === 1 ? 'pick' : 'picks';
  const dayLabel = daysSpan === 1 ? 'day' : 'days';
  return `${totalPicks} ${pickLabel} over ${daysSpan} ${dayLabel}`;
}

function createUtcDate(year: number, month: number, date: number) {
  return new Date(Date.UTC(year, month, date, 0, 0, 0, 0));
}

function formatMonthDay(date: Date) {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

function formatWeekRange(startsAt: Date, endsAt: Date) {
  const sameMonth = startsAt.getUTCMonth() === endsAt.getUTCMonth();
  const start = sameMonth
    ? formatMonthDay(startsAt)
    : formatMonthDayWithYear(startsAt);
  const end = formatMonthDayWithYear(endsAt, sameMonth);
  return `${start}-${end}`;
}

function formatMonthDayWithYear(date: Date, omitYear = true) {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    ...(omitYear ? {} : { year: 'numeric' as const }),
    timeZone: 'UTC',
  }).format(date);
}

function formatMonthYear(date: Date) {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

function resolveDiscordChannelId(value: string) {
  const direct = value.replace(/^discord:/, '').trim();
  if (/^\d+$/.test(direct)) {
    return direct;
  }

  const raw = process.env.UNIT_TALK_DISCORD_TARGET_MAP?.trim();
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    const mapped = parsed[value];
    return mapped && /^\d+$/.test(mapped) ? mapped : null;
  } catch {
    return null;
  }
}

export function readRecapDryRun() {
  return process.env.RECAP_DRY_RUN?.trim().toLowerCase() === 'true';
}

function readStakeUnits(pick: PickRecord) {
  return typeof pick.stake_units === 'number' &&
    Number.isFinite(pick.stake_units)
    ? pick.stake_units
    : null;
}

function readSubmittedBy(pick: PickRecord) {
  const pickRecord = pick as PickRecord & { submitted_by?: string | null };
  const metadata = asRecord(pick.metadata);
  const rawSubmittedBy =
    typeof pickRecord.submitted_by === 'string'
      ? pickRecord.submitted_by
      : typeof metadata?.submittedBy === 'string'
        ? metadata.submittedBy
        : typeof metadata?.capper === 'string'
          ? metadata.capper
          : null;

  return rawSubmittedBy?.trim() || '';
}

function computeProfitLossUnits(
  result: RecapResult,
  stakeUnits: number | null,
  odds: number | null,
) {
  if (stakeUnits === null) {
    return null;
  }
  const stake = stakeUnits;

  if (result === 'push' || result === 'void') {
    return 0;
  }

  if (result === 'loss') {
    return -stake;
  }

  if (typeof odds !== 'number' || !Number.isFinite(odds) || odds === 0) {
    return stake;
  }

  return odds > 0 ? stake * (odds / 100) : stake * (100 / Math.abs(odds));
}

function formatUnits(value: number) {
  const rounded = roundToTwoDecimals(value);
  const normalized = Number.isInteger(rounded)
    ? rounded.toFixed(1)
    : rounded.toString();
  return `${rounded >= 0 ? '+' : ''}${normalized}u`;
}

function formatPercent(value: number) {
  const rounded = roundToTwoDecimals(value);
  const normalized = Number.isInteger(rounded)
    ? rounded.toFixed(1)
    : rounded.toString();
  return `${rounded >= 0 ? '+' : ''}${normalized}%`;
}

function roundToTwoDecimals(value: number) {
  return Math.round(value * 100) / 100;
}

export function buildRecapIdempotencyKey(
  period: RecapPeriod,
  channel: string,
  windowEndsAt: string,
) {
  return `recap:${period}:${channel}:${windowEndsAt}`;
}

async function findRecapOutboxByIdempotencyKey(
  outboxRepository: RecapDeliveryRepositories['outbox'],
  idempotencyKey: string,
) {
  if (!outboxRepository.findByIdempotencyKey) {
    return null;
  }

  return outboxRepository.findByIdempotencyKey(idempotencyKey);
}

async function recordRecapDeliveryFailure(input: {
  repositories: RecapDeliveryRepositories;
  outbox: { id: string; attempt_count: number };
  summary: RecapSummary;
  channel: string;
  channelId: string;
  errorMessage: string;
  terminalFailure: boolean;
}) {
  if (input.terminalFailure) {
    await input.repositories.outbox.markDeadLetter(
      input.outbox.id,
      input.errorMessage,
    );
    await input.repositories.audit.record({
      entityType: 'distribution_outbox',
      entityId: input.outbox.id,
      entityRef: input.summary.topPlay.pickId,
      action: 'distribution.dead_lettered',
      actor: 'recap-service',
      payload: {
        outboxId: input.outbox.id,
        target: input.channel,
        pickId: input.summary.topPlay.pickId,
        channelId: input.channelId,
        error: input.errorMessage,
        deadLettered: true,
      },
    });
    return;
  }

  const attemptCount = (input.outbox.attempt_count ?? 0) + 1;
  const nextAttemptAt = new Date(
    Date.now() + 5_000 * Math.pow(2, attemptCount),
  ).toISOString();

  await input.repositories.outbox.markFailed(
    input.outbox.id,
    `${RECAP_REJECTED_PREFIX}${input.errorMessage}`,
    nextAttemptAt,
  );
  await input.repositories.audit.record({
    entityType: 'distribution_outbox',
    entityId: input.outbox.id,
    entityRef: input.summary.topPlay.pickId,
    action: 'distribution.retry_scheduled',
    actor: 'recap-service',
    payload: {
      outboxId: input.outbox.id,
      target: input.channel,
      pickId: input.summary.topPlay.pickId,
      channelId: input.channelId,
      error: input.errorMessage,
      nextAttemptAt,
    },
  });
}

function capitalize(value: string) {
  return value.length > 0
    ? `${value[0]?.toUpperCase() ?? ''}${value.slice(1)}`
    : value;
}

function readConfidence(pick: PickRecord): number | null {
  return typeof pick.confidence === 'number' && Number.isFinite(pick.confidence)
    ? pick.confidence
    : null;
}

function readSport(pick: PickRecord): string | null {
  const metadata = asRecord(pick.metadata);
  return typeof metadata?.sport === 'string' ? metadata.sport : null;
}

function isEvidencePlaneSettlement(payload: unknown) {
  return asRecord(payload)?.evidencePlane === true;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
