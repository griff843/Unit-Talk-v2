import type { RepositoryBundle } from '@unit-talk/db';
import {
  DEFAULT_RECAP_CHANNEL,
  RECAP_DAILY_POST_HOUR_ET,
  RECAP_MONTHLY_POST_HOUR_ET,
  RECAP_WEEKLY_POST_HOUR_ET,
  RECAP_WINDOW_BOUNDARY_HOUR_ET,
  addEasternDays,
  buildRecapIdempotencyKey,
  describeRecapWindow,
  easternWallTimeToUtc,
  getEasternParts,
  getRecapWindow,
  isMonthlyPostDay,
  postRecapSummary,
  readRecapDryRun,
  type EasternCalendarDate,
  type RecapPeriod,
  type RecapWindow,
  computeRecapSummary,
  type RecapExclusions,
  type RecapLeftOut,
} from './recap-service.js';

const RECAP_INTERVAL_MS = 60_000;

/**
 * Post times, US Eastern (America/New_York, DST-aware). WORK-2026121254, owner
 * intent 2026-12-12. Each period posts at its own slot and none replaces
 * another: a Monday carries the daily at 11:00 and the weekly at 18:00; the
 * first Monday of a month carries the monthly at 20:00 as well.
 *
 * The weekly and monthly hours were confirmed by the owner on 2026-12-16, and
 * the first Monday on 2027-01-01.
 * Window boundaries are fixed separately (RECAP_WINDOW_BOUNDARY_HOUR_ET, 11:00
 * ET), so moving a post time never moves which settlements a recap counts.
 */
export { RECAP_DAILY_POST_HOUR_ET, RECAP_MONTHLY_POST_HOUR_ET, RECAP_WEEKLY_POST_HOUR_ET };

const RECAP_PERIODS: readonly RecapPeriod[] = ['daily', 'weekly', 'monthly'];

/**
 * How many recent `recap.post` system_runs rows the dedup reads. The per-pick
 * settlement recap (grading-service, `details.recapKind = 'settlement-pick'`)
 * records under the same run_type, one row per settled pick, so a short
 * lookback can hide the scheduled rows behind per-pick ones. The transition
 * rule also needs the previous window's row, up to one window (a month) old.
 */
const RECAP_RUN_LOOKBACK = 1_000;

/**
 * In-memory idempotency guard. Keyed by window `endsAt` ISO string.
 *
 * Fast-path optimization: avoids a DB query on every tick when the process has
 * already posted for the current window. The authoritative dedup guard is the
 * DB-backed check against system_runs (survives process restarts).
 */
const lastPostedAt: Partial<Record<RecapPeriod, string>> = {};
type RecapSchedulerLogger = Pick<Console, 'error'> & Partial<Pick<Console, 'info'>>;

type RecapRepositories = Pick<
  RepositoryBundle,
  'settlements' | 'picks' | 'runs' | 'outbox' | 'receipts' | 'audit' | 'gradeResults'
>;

/**
 * The recap periods whose post slot is the minute `now` falls in (ET), minus
 * any this process has already posted for the current window.
 */
export function shouldPostRecap(now: Date): RecapPeriod[] {
  return detectDueRecapPeriods(now).filter((period) => !hasAlreadyPosted(period, now));
}

/** Periods whose post slot is the ET minute `now` falls in. */
export function detectDueRecapPeriods(now: Date): RecapPeriod[] {
  const et = getEasternParts(now);
  if (et.minute !== 0) {
    return [];
  }
  return RECAP_PERIODS.filter(
    (period) => et.hour === postHourFor(period) && isPostDay(period, et),
  );
}

/**
 * The most recent post slot for `period` at or before `now`, as a UTC instant.
 * Used by the startup catch-up.
 */
export function findLatestTriggerForPeriod(period: RecapPeriod, now: Date): Date {
  const et = getEasternParts(now);
  const today: EasternCalendarDate = { year: et.year, month: et.month, day: et.day };
  const hour = postHourFor(period);

  for (let back = 0; back <= 62; back += 1) {
    const date = addEasternDays(today, -back);
    const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
    if (!isPostDay(period, { ...date, weekday })) {
      continue;
    }
    const trigger = easternWallTimeToUtc(date, hour);
    if (trigger.getTime() <= now.getTime()) {
      return trigger;
    }
  }

  // Unreachable: every period has a post day within 62 days.
  throw new Error(`no ${period} recap trigger found before ${now.toISOString()}`);
}

function postHourFor(period: RecapPeriod) {
  if (period === 'weekly') return RECAP_WEEKLY_POST_HOUR_ET;
  if (period === 'monthly') return RECAP_MONTHLY_POST_HOUR_ET;
  return RECAP_DAILY_POST_HOUR_ET;
}

function isPostDay(period: RecapPeriod, et: { day: number; weekday: number }) {
  if (period === 'weekly') return et.weekday === 1;
  if (period === 'monthly') return isMonthlyPostDay(et);
  return true;
}

/**
 * Starts the recap scheduler loop. Fires once per minute; posts recap embeds
 * at the US Eastern schedule (America/New_York, DST-aware):
 *
 *   Daily:    11:00 ET every day (Mondays and the 1st included)
 *   Weekly:   18:00 ET every Monday (RECAP_WEEKLY_POST_HOUR_ET)
 *   Monthly:  20:00 ET on the first Monday of the month (RECAP_MONTHLY_POST_HOUR_ET)
 *
 * Windows close at 11:00 ET (see getRecapWindow): daily = previous 11:00 ET to
 * this 11:00 ET; weekly = previous Monday 11:00 ET to this Monday 11:00 ET;
 * monthly = the 1st 11:00 ET to the next 1st 11:00 ET.
 *
 * Returns a cleanup function that stops the interval (called on SIGINT/SIGTERM).
 */
export function startRecapScheduler(
  repositories: RecapRepositories,
  logger: RecapSchedulerLogger = console,
  clock: () => Date = () => new Date(),
) {
  void checkForMissedRecaps(repositories, logger, clock).catch((err: unknown) => {
    logger.error(
      JSON.stringify({
        service: 'recap-scheduler',
        event: 'catchup.unhandled_error',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  });

  const interval = setInterval(() => {
    checkAndPostRecaps(repositories, logger, clock).catch((err: unknown) => {
      logger.error(
        JSON.stringify({
          service: 'recap-scheduler',
          event: 'tick.unhandled_error',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    });
  }, RECAP_INTERVAL_MS);

  return () => {
    clearInterval(interval);
  };
}

export function resetRecapSchedulerStateForTests() {
  delete lastPostedAt.daily;
  delete lastPostedAt.weekly;
  delete lastPostedAt.monthly;
}

export function markRecapPostedForTests(period: RecapPeriod, now: Date) {
  markPosted(period, now);
}

export async function checkAndPostRecapsForTests(
  repositories: RecapRepositories,
  logger: RecapSchedulerLogger,
  clock: () => Date,
) {
  return checkAndPostRecaps(repositories, logger, clock);
}

export async function checkForMissedRecapsForTests(
  repositories: RecapRepositories,
  logger: RecapSchedulerLogger,
  clock: () => Date,
) {
  return checkForMissedRecaps(repositories, logger, clock);
}

async function checkAndPostRecaps(
  repositories: RecapRepositories,
  logger: RecapSchedulerLogger,
  clock: () => Date,
) {
  const now = clock();
  for (const period of shouldPostRecap(now)) {
    await postScheduledRecap(repositories, logger, period, now, 'tick');
  }
}

async function checkForMissedRecaps(
  repositories: RecapRepositories,
  logger: RecapSchedulerLogger,
  clock: () => Date,
) {
  const now = clock();
  for (const period of RECAP_PERIODS) {
    const triggerTime = findLatestTriggerForPeriod(period, now);
    if (hasAlreadyPosted(period, triggerTime)) {
      continue;
    }
    await postScheduledRecap(repositories, logger, period, triggerTime, 'catchup');
  }
}

/**
 * One period, one trigger: resolve the window against what system_runs says
 * was already posted, then post (or dry-run) and record. Shared by the tick and
 * the startup catch-up so both apply the same dedup and transition rules.
 */
async function postScheduledRecap(
  repositories: RecapRepositories,
  logger: RecapSchedulerLogger,
  period: RecapPeriod,
  triggerTime: Date,
  source: 'tick' | 'catchup',
) {
  // Every failure names the period, the window, the step and the cause. A
  // failed recap is not retried until the next API start.
  let window = getRecapWindow(period, triggerTime);
  let stage: 'plan' | 'post' | 'record' = 'plan';
  try {
    const plan = await resolveRecapPostPlan(repositories, period, triggerTime);
    if (plan.kind === 'skip') {
      if (plan.reason === 'overlaps_utc_era_post') {
        await closeStoppedTransitionTail(repositories, logger, period, window, plan, source);
      }
      // Sync the in-memory guard so later ticks skip the DB query.
      markPosted(period, triggerTime);
      logger.info?.(
        JSON.stringify({
          service: 'recap-scheduler',
          event: `${source}.db_dedup_skip`,
          period,
          triggerTime: triggerTime.toISOString(),
          reason: plan.reason,
          ...(plan.postedWindowEndsAt ? { postedWindowEndsAt: plan.postedWindowEndsAt } : {}),
        }),
      );
      return;
    }

    if (plan.bridgedFrom) {
      logger.info?.(
        JSON.stringify({
          service: 'recap-scheduler',
          event: `${source}.transition_bridge`,
          period,
          triggerTime: triggerTime.toISOString(),
          nominalStartsAt: plan.bridgedFrom,
          startsAt: plan.window.startsAt,
          endsAt: plan.window.endsAt,
        }),
      );
    }

    window = plan.window;
    stage = 'post';
    const result = await postRecapSummary(period, repositories, {
      now: triggerTime,
      window: plan.window,
      dryRun: readRecapDryRun(),
    });

    const excludedByDeliveryStop = result.excludedByDeliveryStop ?? 0;
    if (excludedByDeliveryStop > 0) {
      // Say so plainly: an empty recap here is the stop working, not a quiet day.
      logger.info?.(
        JSON.stringify({
          service: 'recap-scheduler',
          event: `${source}.picks_excluded_by_delivery_stop`,
          period,
          triggerTime: triggerTime.toISOString(),
          windowStartsAt: plan.window.startsAt,
          windowEndsAt: plan.window.endsAt,
          excludedByDeliveryStop,
          leftOut: result.leftOut,
          message:
            'Settled picks were left out because the delivery stop was on. This window will not be posted later.',
        }),
      );
    }

    if (result.ok && result.dryRun) {
      logger.info?.(
        JSON.stringify({
          service: 'recap-scheduler',
          event: `${source}.dry_run`,
          period,
          triggerTime: triggerTime.toISOString(),
          summary: result.summary,
        }),
      );
      return;
    }

    if (result.ok || result.reason === 'no settled picks in window') {
      markPosted(period, triggerTime);
      const outcome: RecapRunOutcome = result.ok
        ? 'posted'
        : excludedByDeliveryStop > 0
          ? 'skipped_delivery_stop'
          : 'no_settled_picks';
      stage = 'record';
      await recordRecapRun(repositories, period, plan.window, outcome, excludedByDeliveryStop, result.leftOut);
      if (source === 'catchup') {
        logger.info?.(
          JSON.stringify({
            service: 'recap-scheduler',
            event: 'catchup.posted',
            period,
            triggerTime: triggerTime.toISOString(),
            outcome,
          }),
        );
      }
      return;
    }

    logger.error(
      JSON.stringify({
        service: 'recap-scheduler',
        event: `${source}.post_failed`,
        period,
        triggerTime: triggerTime.toISOString(),
        windowStartsAt: window.startsAt,
        windowEndsAt: window.endsAt,
        stage,
        reason: result.reason,
        cause: result.cause ?? result.reason,
      }),
    );
  } catch (err: unknown) {
    logger.error(
      JSON.stringify({
        service: 'recap-scheduler',
        event: `${source}.period_error`,
        period,
        triggerTime: triggerTime.toISOString(),
        windowStartsAt: window.startsAt,
        windowEndsAt: window.endsAt,
        stage,
        cause: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

/**
 * When a UTC-era post covers the first part of an ET window, the rest [L, E) is
 * normally carried by the next window. If the delivery stop is on when the
 * window comes due, its picks must not surface later, so the window is recorded
 * as skipped and the next one starts at E instead of bridging back to L.
 * Picks the stop does not cover are dropped with it: the window is all or
 * nothing, so the log counts them too.
 */
async function closeStoppedTransitionTail(
  repositories: RecapRepositories,
  logger: RecapSchedulerLogger,
  period: RecapPeriod,
  window: RecapWindow,
  plan: { postedWindowEndsAt?: string },
  source: 'tick' | 'catchup',
) {
  if (!plan.postedWindowEndsAt || readRecapDryRun()) {
    return;
  }
  const tail = describeRecapWindow(
    period,
    new Date(plan.postedWindowEndsAt),
    new Date(window.endsAt),
  );
  const exclusions: RecapExclusions = { deliveryStop: 0 };
  const eligible = await computeRecapSummary(
    period,
    repositories,
    new Date(tail.endsAt),
    tail,
    exclusions,
  );
  // Only the human-capper stop closes the window. A pick held by its own target's switch
  // must not take the others with it (WORK-2026121526).
  if (!exclusions.leftOut?.['human-capper-recap-stopped']) {
    return;
  }
  await recordRecapRun(
    repositories,
    period,
    tail,
    'skipped_delivery_stop',
    exclusions.deliveryStop,
    exclusions.leftOut,
  );
  logger.info?.(
    JSON.stringify({
      service: 'recap-scheduler',
      event: `${source}.changeover_window_dropped`,
      period,
      windowStartsAt: tail.startsAt,
      windowEndsAt: tail.endsAt,
      excludedByDeliveryStop: exclusions.deliveryStop,
      droppedPicks: exclusions.deliveryStop + (eligible?.totalPicks ?? 0),
      message:
        'The delivery stop was on when this changeover window came due, so later recaps for this period leave its settled picks out. A recap for another period can still include them.',
    }),
  );
}

export type RecapPostPlan =
  | { kind: 'post'; window: RecapWindow; bridgedFrom?: string }
  | {
      kind: 'skip';
      reason: 'already_posted' | 'covered_by_earlier_post' | 'overlaps_utc_era_post';
      postedWindowEndsAt?: string;
    };

/**
 * Decide what to post for `period` at `triggerTime`, given the recap.post runs
 * already recorded in system_runs (the authoritative dedup record).
 *
 * Steady state (every recorded window is ET-aligned): the window is posted
 * unless a run with the same `windowEndsAt` exists.
 *
 * UTC -> ET transition (WORK-2026121254). Before this change windows ended at
 * UTC midnight; those `windowEndsAt` keys never equal an ET key (11:00 ET is
 * 15:00Z or 16:00Z), so exact-key dedup alone would re-post settlements the
 * UTC-era recap already published. Using L, the latest recorded `windowEndsAt`
 * for the period, against the nominal ET window [S, E):
 *
 *   - L >= E:     already covered; skip.
 *   - S < L < E:  part of this window was already published under a UTC key;
 *                 skip it (no double counting). The remainder [L, E) is not
 *                 lost: it is carried by the next window (next rule).
 *   - L < S and L is a UTC-era key no more than one window length before S:
 *                 post [L, E) instead of [S, E), so the UTC-era tail
 *                 (UTC midnight = 7/8 PM ET onward) is not dropped.
 *   - otherwise:  post the nominal window.
 *
 * Once one ET window is recorded, L is ET-aligned and equals S, so the
 * transition rules never fire again.
 */
export async function resolveRecapPostPlan(
  repositories: Pick<RecapRepositories, 'runs' | 'outbox'>,
  period: RecapPeriod,
  triggerTime: Date,
): Promise<RecapPostPlan> {
  const nominal = getRecapWindow(period, triggerTime);
  const runs = await repositories.runs.listByType('recap.post', RECAP_RUN_LOOKBACK);
  const postedEnds = runs
    .filter((run) => run.status === 'succeeded')
    .map((run) => readRecordedWindowEnd(run.details, period))
    .filter((end): end is string => end !== null);

  if (postedEnds.includes(nominal.endsAt)) {
    return { kind: 'skip', reason: 'already_posted', postedWindowEndsAt: nominal.endsAt };
  }

  postedEnds.push(...(await findUtcEraOutboxEnds(repositories, period, nominal)));

  const latest = latestInstant(postedEnds);
  if (!latest) {
    return { kind: 'post', window: nominal };
  }

  const startMs = Date.parse(nominal.startsAt);
  const endMs = Date.parse(nominal.endsAt);
  const latestMs = latest.getTime();
  const latestIso = latest.toISOString();

  if (latestMs >= endMs) {
    return { kind: 'skip', reason: 'covered_by_earlier_post', postedWindowEndsAt: latestIso };
  }

  if (latestMs > startMs) {
    return { kind: 'skip', reason: 'overlaps_utc_era_post', postedWindowEndsAt: latestIso };
  }

  if (
    latestMs < startMs &&
    isUtcEraWindowEnd(latest) &&
    startMs - latestMs <= endMs - startMs
  ) {
    return {
      kind: 'post',
      window: describeRecapWindow(period, latest, new Date(endMs)),
      bridgedFrom: nominal.startsAt,
    };
  }

  return { kind: 'post', window: nominal };
}

/**
 * UTC-era window ends proven only by the recap outbox row. The UTC scheduler
 * posted to Discord first and wrote system_runs afterwards, so a crash between
 * the two leaves a published recap with no run row. Its outbox key carries the
 * UTC window end, which the ET key never matches, so without this lookup the
 * ET catch-up would publish the same period again.
 *
 * The only UTC-era ends that can touch [S, E) or its bridge are UTC midnight on
 * the window's own start and end dates. A `pending` row with a recorded error
 * or a `dead_letter` row is a known failed attempt and does not count; any
 * other state may already be in Discord, so it counts (fail closed).
 */
async function findUtcEraOutboxEnds(
  repositories: Pick<RecapRepositories, 'outbox'>,
  period: RecapPeriod,
  nominal: RecapWindow,
): Promise<string[]> {
  if (!repositories.outbox.findByIdempotencyKey) {
    return [];
  }
  const ends: string[] = [];
  for (const boundary of [nominal.startsAt, nominal.endsAt]) {
    const utcEnd = `${boundary.slice(0, 10)}T00:00:00.000Z`;
    const row = await repositories.outbox.findByIdempotencyKey(
      buildRecapIdempotencyKey(period, DEFAULT_RECAP_CHANNEL, utcEnd),
    );
    const knownFailure =
      row?.status === 'dead_letter' ||
      row?.status === 'failed' ||
      (row?.status === 'pending' && Boolean(row.last_error));
    if (row && !knownFailure) {
      ends.push(utcEnd);
    }
  }
  return ends;
}

/** UTC-era windows ended exactly at UTC midnight; ET-aligned ones never do. */
function isUtcEraWindowEnd(instant: Date) {
  return (
    instant.getUTCHours() === 0 &&
    instant.getUTCMinutes() === 0 &&
    instant.getUTCSeconds() === 0 &&
    instant.getUTCMilliseconds() === 0 &&
    getEasternParts(instant).hour !== RECAP_WINDOW_BOUNDARY_HOUR_ET
  );
}

function latestInstant(isoValues: string[]): Date | null {
  let latest: number | null = null;
  for (const iso of isoValues) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && (latest === null || ms > latest)) {
      latest = ms;
    }
  }
  return latest === null ? null : new Date(latest);
}

function readRecordedWindowEnd(details: unknown, period: RecapPeriod): string | null {
  if (details == null || typeof details !== 'object') {
    return null;
  }
  const d = details as Record<string, unknown>;
  if (d['period'] !== period || typeof d['windowEndsAt'] !== 'string') {
    return null;
  }
  return d['windowEndsAt'];
}

function hasAlreadyPosted(period: RecapPeriod, now: Date) {
  const lastPosted = lastPostedAt[period];
  if (!lastPosted) {
    return false;
  }

  const window = getRecapWindow(period, now);
  return lastPosted === window.endsAt;
}

function markPosted(period: RecapPeriod, now: Date) {
  lastPostedAt[period] = getRecapWindow(period, now).endsAt;
}

/**
 * What the window's one attempt did, kept in the run's free-form details. A
 * window recorded with any outcome is finished: releasing the delivery stop
 * later never publishes a window that was skipped while it was on.
 */
type RecapRunOutcome = 'posted' | 'no_settled_picks' | 'skipped_delivery_stop';

/**
 * Records a finished recap window in system_runs for DB-backed idempotency.
 * `windowEndsAt` is always the nominal ET window end (the dedup key);
 * `windowStartsAt` records the start actually used, which differs from the
 * nominal start only for the one transition-bridged window per period.
 */
async function recordRecapRun(
  repositories: RecapRepositories,
  period: RecapPeriod,
  window: RecapWindow,
  outcome: RecapRunOutcome,
  excludedByDeliveryStop: number,
  leftOut?: RecapLeftOut,
): Promise<void> {
  const details = {
    period,
    windowEndsAt: window.endsAt,
    windowStartsAt: window.startsAt,
    outcome,
    ...(excludedByDeliveryStop > 0 ? { excludedByDeliveryStop } : {}),
    // Every pick left out and why, so a missing one can be explained.
    ...(leftOut ? { leftOut } : {}),
  };
  const run = await repositories.runs.startRun({
    runType: 'recap.post',
    actor: 'recap-scheduler',
    details,
  });
  await repositories.runs.completeRun({
    runId: run.id,
    status: 'succeeded',
    details,
  });
}
