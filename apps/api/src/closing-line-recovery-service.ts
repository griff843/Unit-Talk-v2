/**
 * Closing-line recovery (WORK-2026121554).
 *
 * The only writer of closing marks and of `market_universe` closing values. It runs in the API
 * every 5 minutes, and the late pass (`runClosingPriceRebuild`) runs the same code for past days.
 *
 * For each game that has started it reads the prices saved in the 30 minutes before the game's
 * own start, and leaves exactly one mark per market, player and book: on the trusted close
 * (`packages/db/src/closing-price.ts`), or none. It never touches SGO's own closing rows.
 *
 * Every start it uses is saved first, one `system_runs` row per game, so a mark can always be
 * found again: when a start moves, the marks in the 30 minutes before the old start are cleared.
 */

import {
  closingDaysForStart,
  closingIdentityKey,
  closingUniverseKey,
  isProviderClosingPrice,
  MAX_TRUSTED_PRICE_AGE_MS,
  planClearedMarks,
  planClosingMarks,
  type ClosingDayRecord,
  type ClosingHistoryRow,
  type ClosingMarkPlan,
  type ClosingPriceGame,
  type ClosingPriceRepository,
  type ClosingPriceUniverseRow,
  type SavedClosingStarts,
} from '@unit-talk/db';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Each game is read at the first run after its start, again after 15 minutes and after 3 hours. */
export const CLOSING_CHECK_AGES_MS = [0, 15 * MINUTE, 3 * HOUR] as const;
/** Recovery looks at games that started this long ago or less. */
export const RECOVERY_WINDOW_MS = 4 * HOUR;
/** A saved start is dropped only this long after its last use, so a slow run cannot lose a mark. */
export const DROP_SAVED_START_AFTER_MS = 15 * MINUTE;
/** Saved prices are kept this long, so older saved starts have nothing left to clear. */
export const SAVED_START_LOOKBACK_MS = 45 * DAY;
/** A day is finished no sooner than this after its end: SGO looks back 12 and 48 hours. */
export const DAY_SETTLE_MS = 3 * DAY;
/** How many past days each recovery run tries to finish. */
const DAYS_TO_FINISH_PER_RUN = 7;
const WRITE_ATTEMPTS = 5;

export interface ClosingLineRecoveryResult {
  gamesChecked: number;
  marksSet: number;
  marksCleared: number;
  universeRowsChanged: number;
  marketsWithoutUniverseRow: number;
  startsMoved: number;
  daysFinished: string[];
  /** Games, saved-start entries and days that failed this run; each is tried again on a later run. */
  gamesFailed: number;
  durationMs: number;
}

export interface ClosingLineRecoveryOptions {
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
  /** The time decisions are made for. Defaults to now. */
  now?: () => Date;
  /**
   * The clock timestamps are written from, read at the moment of writing. Defaults to `now` when
   * that is given (so a test is repeatable), else the real clock.
   */
  clock?: () => Date;
}

/** One run: the store, a timestamp read when it is written, and the logger. */
interface Run extends ClosingLineRecoveryDeps {
  stamp(): string;
  logger?: Pick<Console, 'info' | 'warn' | 'error'> | undefined;
}

function startRun(deps: ClosingLineRecoveryDeps, options: ClosingLineRecoveryOptions): Run {
  const clock = options.clock ?? options.now ?? (() => new Date());
  return { closingPrices: deps.closingPrices, stamp: () => clock().toISOString(), logger: options.logger };
}

/** Runs one unit of work; a failure is logged and counted, and the run carries on (WORK-2026121554 R1). */
async function guarded(run: Run, result: ClosingLineRecoveryResult, what: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (err) {
    result.gamesFailed += 1;
    run.logger?.error?.(
      JSON.stringify({
        service: 'closing-line-recovery',
        event: 'unit.failed',
        unit: what,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
}

export interface ClosingLineRecoveryDeps {
  closingPrices: ClosingPriceRepository;
}

interface GameOutcome {
  hasClose: boolean;
  changed: boolean;
  marksSet: number;
  marksCleared: number;
  universeRowsChanged: number;
  marketsWithoutUniverseRow: number;
}

function emptyResult(): ClosingLineRecoveryResult {
  return {
    gamesChecked: 0,
    marksSet: 0,
    marksCleared: 0,
    universeRowsChanged: 0,
    marketsWithoutUniverseRow: 0,
    startsMoved: 0,
    daysFinished: [],
    gamesFailed: 0,
    durationMs: 0,
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const sameTime = (left: string | null, right: string | null) =>
  left !== null && right !== null && Date.parse(left) === Date.parse(right);

/** The 5-minute recovery. */
export async function runClosingLineRecovery(
  deps: ClosingLineRecoveryDeps,
  options: ClosingLineRecoveryOptions = {},
): Promise<ClosingLineRecoveryResult> {
  const startedAt = Date.now();
  const now = (options.now ?? (() => new Date()))().getTime();
  const result = emptyResult();
  const run = startRun(deps, options);
  try {
    // A failed listing of saved starts must not stop the games below either.
    await guarded(run, result, 'saved starts', () => reconcileSavedStarts(run, now, result));
    const games = await run.closingPrices.listGamesStartingBetween(iso(now - RECOVERY_WINDOW_MS), iso(now));
    for (const game of games) {
      if (!game.startsAt || Date.parse(game.startsAt) > now) continue;
      await guarded(run, result, `game ${game.eventId}`, async () => {
        const saved = await run.closingPrices.readSavedStarts(game.eventId);
        if (isCheckDue(saved, game.startsAt!, now)) await processGame(run, game, now, result, { fullCheck: false });
      });
    }
    for (let back = DAYS_TO_FINISH_PER_RUN; back >= 0; back -= 1) {
      const day = new Date(now - DAY_SETTLE_MS - back * DAY - DAY).toISOString().slice(0, 10);
      await guarded(run, result, `day ${day}`, () => tryFinishDay(run, day, now, result));
    }
  } catch (err) {
    options.logger?.error?.(
      JSON.stringify({
        service: 'closing-line-recovery',
        event: 'run.failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  result.durationMs = Date.now() - startedAt;
  options.logger?.info?.(JSON.stringify({ service: 'closing-line-recovery', event: 'run.completed', ...result }));
  return result;
}

export interface ClosingPriceRebuildInput {
  /** First UTC day, YYYY-MM-DD. */
  fromDay: string;
  /** Last UTC day, YYYY-MM-DD, included. */
  toDay: string;
}

/**
 * The late pass: the same rules as on time, for every game whose close lies in these days. It can
 * be stopped and run again; a day is recorded as finished only when every game in it is done.
 */
export async function runClosingPriceRebuild(
  deps: ClosingLineRecoveryDeps,
  input: ClosingPriceRebuildInput,
  options: ClosingLineRecoveryOptions = {},
): Promise<ClosingLineRecoveryResult> {
  const startedAt = Date.now();
  const now = (options.now ?? (() => new Date()))().getTime();
  const result = emptyResult();
  const run = startRun(deps, options);
  await guarded(run, result, 'saved starts', () => reconcileSavedStarts(run, now, result));
  for (let day = input.fromDay; day <= input.toDay; day = nextDay(day)) {
    for (const game of await gamesForDay(run, day)) {
      if (!game.startsAt || Date.parse(game.startsAt) > now) continue;
      await guarded(run, result, `game ${game.eventId}`, () => processGame(run, game, now, result, { fullCheck: true }));
    }
    // A failed game has not had its checks, so the day stays unfinished and is tried again.
    await guarded(run, result, `day ${day}`, () => tryFinishDay(run, day, now, result));
  }
  result.durationMs = Date.now() - startedAt;
  options.logger?.info?.(JSON.stringify({ service: 'closing-price-rebuild', event: 'run.completed', ...input, ...result }));
  return result;
}

function nextDay(day: string): string {
  return iso(Date.parse(`${day}T00:00:00.000Z`) + DAY).slice(0, 10);
}

/** Every game whose close can lie in this UTC day: it starts in the day or in the first 30 minutes of the next. */
async function gamesForDay(deps: Run, day: string): Promise<ClosingPriceGame[]> {
  const from = Date.parse(`${day}T00:00:00.000Z`);
  return deps.closingPrices.listGamesStartingBetween(iso(from), iso(from + DAY + MAX_TRUSTED_PRICE_AGE_MS));
}

function isCheckDue(saved: SavedClosingStarts | null, startsAt: string, now: number): boolean {
  const checks = saved && sameTime(saved.checkedStart, startsAt) ? saved.checks : 0;
  const due = CLOSING_CHECK_AGES_MS.filter((age) => now - Date.parse(startsAt) >= age).length;
  return checks < due;
}

/** Writes a new version of a game's saved starts, re-reading and retrying when another run got there first. */
async function updateSavedStarts(
  deps: Run,
  game: Pick<ClosingPriceGame, 'eventId' | 'providerEventId'>,
  change: (current: SavedClosingStarts) => SavedClosingStarts | null,
): Promise<SavedClosingStarts | null> {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
    const stored = await deps.closingPrices.readSavedStarts(game.eventId);
    const base: SavedClosingStarts = stored ?? {
      eventId: game.eventId,
      providerEventId: game.providerEventId,
      version: 0,
      starts: [],
      checkedStart: null,
      checks: 0,
      lastCheckedAt: null,
    };
    const next = change(structuredClone(base));
    if (!next) return stored;
    next.version = base.version + 1;
    if (await deps.closingPrices.writeSavedStarts(next, stored ? stored.version : null)) return next;
  }
  throw new Error(`saved starts for game ${game.eventId} kept changing under this run`);
}

function withStartUsed(saved: SavedClosingStarts, startsAt: string, stamp: string): SavedClosingStarts {
  const entry = saved.starts.find((start) => sameTime(start.startsAt, startsAt));
  if (entry) entry.lastUsedAt = stamp;
  else saved.starts.push({ startsAt: iso(Date.parse(startsAt)), lastUsedAt: stamp });
  return saved;
}

/**
 * Marks one game for its current start. The start is saved before anything is marked, and read
 * again afterwards: if it moved meanwhile, the start just used stays saved, so the next run clears
 * those marks. Two runs on the same game therefore never leave a mark no saved start points to.
 */
async function processGame(
  deps: Run,
  game: ClosingPriceGame,
  now: number,
  result: ClosingLineRecoveryResult,
  mode: { fullCheck: boolean },
): Promise<GameOutcome> {
  const startsAt = game.startsAt!;
  const before = await updateSavedStarts(deps, game, (saved) => withStartUsed(saved, startsAt, deps.stamp()));
  const outcome = await applyCloses(deps, game.providerEventId, startsAt);
  const [fresh] = await deps.closingPrices.findGames([game.eventId]);
  const stillCurrent = sameTime(fresh?.startsAt ?? null, startsAt);
  // A finished day counts a game only at its checked start. When that is about to become this start,
  // a day finished before now holds wrong counts: this start's day, and the day it was counted in.
  const counted = before?.checkedStart ?? null;
  if (stillCurrent && !sameTime(counted, startsAt)) {
    await recordChange(deps, game.eventId, counted === null ? [startsAt] : [counted, startsAt], now, 'start moved');
  }
  await updateSavedStarts(deps, game, (saved) => {
    // Another run may have dropped the start meanwhile; it is used again here, so keep it.
    withStartUsed(saved, startsAt, deps.stamp());
    if (!stillCurrent) return saved;
    const checks = mode.fullCheck
      ? CLOSING_CHECK_AGES_MS.length
      : Math.max(
          sameTime(saved.checkedStart, startsAt) ? saved.checks : 0,
          CLOSING_CHECK_AGES_MS.filter((age) => now - Date.parse(startsAt) >= age).length,
        );
    saved.checkedStart = iso(Date.parse(startsAt));
    saved.checks = checks;
    saved.lastCheckedAt = deps.stamp();
    return saved;
  });
  if (outcome.changed) await recordChange(deps, game.eventId, [startsAt], now, 'close marked again');
  result.gamesChecked += 1;
  result.marksSet += outcome.marksSet;
  result.marksCleared += outcome.marksCleared;
  result.universeRowsChanged += outcome.universeRowsChanged;
  result.marketsWithoutUniverseRow += outcome.marketsWithoutUniverseRow;
  return outcome;
}

/** Marks that leave every row in this window unmarked except, optionally, these trusted closes. */
function historyMarksFor(rows: readonly ClosingHistoryRow[], keep: ClosingMarkPlan<ClosingHistoryRow> | null) {
  const kept = new Set(keep ? [...keep.closes.values()].map(rowKey) : []);
  return planClearedMarks(rows)
    .filter((row) => !kept.has(rowKey(row)))
    .map((row) => ({ idempotencyKey: row.idempotency_key, snapshotAt: row.snapshot_at, isClosing: false }));
}

function rowKey(row: Pick<ClosingHistoryRow, 'idempotency_key' | 'snapshot_at'>): string {
  return `${row.idempotency_key}|${Date.parse(row.snapshot_at)}`;
}

async function readPlan(
  deps: Run,
  providerEventId: string,
  startsAt: string,
): Promise<{ rows: ClosingHistoryRow[]; plan: ClosingMarkPlan<ClosingHistoryRow> }> {
  const start = Date.parse(startsAt);
  const rows = await deps.closingPrices.readHistoryWindow(
    providerEventId,
    iso(start - MAX_TRUSTED_PRICE_AGE_MS),
    iso(start),
  );
  return { rows, plan: planClosingMarks(rows, startsAt) };
}

/** Leaves the right marks for one start, in history, in the current prices and in market_universe. */
async function applyCloses(
  deps: Run,
  providerEventId: string,
  startsAt: string,
): Promise<GameOutcome> {
  const { rows, plan } = await readPlan(deps, providerEventId, startsAt);
  const inWindow = new Set(rows.map(rowKey));
  const historyMarks = [
    ...plan.setMarks.map((row) => ({ idempotencyKey: row.idempotency_key, snapshotAt: row.snapshot_at, isClosing: true })),
    ...plan.clearMarks.map((row) => ({ idempotencyKey: row.idempotency_key, snapshotAt: row.snapshot_at, isClosing: false })),
  ];
  if (historyMarks.length > 0) await deps.closingPrices.setHistoryMarks(historyMarks);

  const currentMarks = (await deps.closingPrices.readCurrentRows(plan.identityKeys)).flatMap((current) => {
    // A current row outside this window belongs to another start: never ours to judge here.
    if (isProviderClosingPrice(current) || !inWindow.has(rowKey(current))) return [];
    const close = plan.closes.get(current.identity_key);
    const shouldMark = close !== undefined && rowKey(close) === rowKey(current);
    return shouldMark === current.is_closing
      ? []
      : [{ identityKey: current.identity_key, idempotencyKey: current.idempotency_key, snapshotAt: current.snapshot_at, isClosing: shouldMark }];
  });
  if (currentMarks.length > 0) await deps.closingPrices.setCurrentMarks(currentMarks);

  const universe = await syncUniverse(deps, providerEventId, plan);
  return {
    hasClose: plan.closes.size > 0,
    changed: historyMarks.length + currentMarks.length + universe.changed > 0,
    marksSet: plan.setMarks.length,
    marksCleared: plan.clearMarks.length + currentMarks.filter((mark) => !mark.isClosing).length,
    universeRowsChanged: universe.changed,
    marketsWithoutUniverseRow: universe.missing,
  };
}

/**
 * Makes every market_universe row of the game hold its trusted close, or no closing value when
 * there is none (or no plan: the game has not started). Updates only rows that exist; markets
 * with a close but no row are counted, and filled on a later run if the row appears.
 */
async function syncUniverse(
  deps: Run,
  providerEventId: string,
  plan: ClosingMarkPlan<ClosingHistoryRow> | null,
): Promise<{ changed: number; missing: number }> {
  const stored = await deps.closingPrices.listUniverseCloses(providerEventId);
  const seen = new Set<string>();
  const updates: ClosingPriceUniverseRow[] = [];
  for (const row of stored) {
    const key = closingUniverseKey(row);
    seen.add(key);
    const close = plan?.universe.get(key) ?? null;
    const next = {
      closing_line: close ? close.line : null,
      closing_over_odds: close ? (close.over_odds ?? null) : null,
      closing_under_odds: close ? (close.under_odds ?? null) : null,
    };
    if (
      next.closing_line !== row.closing_line ||
      next.closing_over_odds !== row.closing_over_odds ||
      next.closing_under_odds !== row.closing_under_odds
    ) {
      updates.push({ ...row, ...next });
    }
  }
  if (updates.length > 0) await deps.closingPrices.setUniverseCloses(updates);
  const missing = plan
    ? [...plan.universe].filter(([key, close]) => close !== null && !seen.has(key)).length
    : 0;
  return { changed: updates.length, missing };
}

/**
 * Compares every saved start of the last 45 days with the game's current start. Where they
 * differ, it clears our marks in the 30 minutes before the old start, applies the current start
 * (or clears market_universe when it has not started), then drops the old start once it has gone unused for
 * 15 minutes. Nothing is written when nothing differs.
 */
async function reconcileSavedStarts(
  deps: Run,
  now: number,
  result: ClosingLineRecoveryResult,
): Promise<void> {
  const saved = await deps.closingPrices.listSavedStartsSince(iso(now - SAVED_START_LOOKBACK_MS));
  const games = new Map(
    (await deps.closingPrices.findGames(saved.map((entry) => entry.eventId))).map((game) => [game.eventId, game]),
  );
  for (const entry of saved) {
    // A game that is not returned (deleted, or a failed read) is skipped, never cleared.
    const game = games.get(entry.eventId);
    if (!game) continue;
    await guarded(deps, result, `saved starts ${entry.eventId}`, () => reconcileEntry(deps, entry, game, now, result));
  }
}

async function reconcileEntry(
  deps: Run,
  entry: SavedClosingStarts,
  game: ClosingPriceGame,
  now: number,
  result: ClosingLineRecoveryResult,
): Promise<void> {
  {
    const current = game.startsAt;
    const oldStarts = entry.starts.filter((start) => !sameTime(start.startsAt, current));
    const started = current !== null && Date.parse(current) <= now;
    // `checkedStart` becomes the current start only once its closes are applied. Until then the game
    // is handled here on every run, even with no old start left: a failed write is tried again, and
    // the game loop does not reach a start outside the recovery window.
    const notApplied = started && !sameTime(entry.checkedStart, current);
    if (oldStarts.length === 0 && !notApplied) return;
    // The current start's closes are kept where the two windows overlap, so a moved start does
    // not clear and set the same mark on every run. Then the current start is applied in full,
    // which also repairs a mark another run removed while working for an old start.
    const currentPlan = started ? (await readPlan(deps, entry.providerEventId, current)).plan : null;
    let changed = 0;
    for (const old of oldStarts) {
      changed += await clearStart(deps, entry.providerEventId, old.startsAt, currentPlan);
    }
    if (started) {
      // No finished day has counted the game at this start yet. Recorded before the start is saved,
      // so a run that stops here is repeated.
      if (notApplied) await recordChange(deps, entry.eventId, [current], now, 'start moved');
      // Saved before anything is marked, as in processGame: a start outside the recovery window is
      // never saved by the game loop, and marks no saved start points to could not be cleared.
      await updateSavedStarts(deps, entry, (latest) => withStartUsed(latest, current, deps.stamp()));
      const outcome = await applyCloses(deps, entry.providerEventId, current);
      changed += outcome.changed ? 1 : 0;
      result.marksSet += outcome.marksSet;
      result.universeRowsChanged += outcome.universeRowsChanged;
    } else {
      const universe = await syncUniverse(deps, entry.providerEventId, null);
      changed += universe.changed;
      result.universeRowsChanged += universe.changed;
    }
    // A finished day counted this game at its checked start, so moving that start makes the day's
    // counts wrong even when no mark changed. The checked start is reset below, once this is
    // recorded, so one move reopens a day once.
    const countedStartMoved = oldStarts.some((old) => sameTime(old.startsAt, entry.checkedStart));
    if (changed > 0 || countedStartMoved) {
      result.startsMoved += 1;
      const affected = oldStarts.map((old) => old.startsAt);
      if (started) affected.push(current);
      await recordChange(deps, entry.eventId, affected, now, 'start moved');
    }
    await updateSavedStarts(deps, entry, (latest) => {
      const kept = latest.starts.filter(
        (start) =>
          sameTime(start.startsAt, current) ||
          !oldStarts.some((old) => sameTime(old.startsAt, start.startsAt)) ||
          now - Date.parse(start.lastUsedAt) < DROP_SAVED_START_AFTER_MS,
      );
      const resetChecks = oldStarts.some((old) => sameTime(old.startsAt, latest.checkedStart));
      // Applied, with none of its three checks yet. Left alone if another run set a newer start.
      const setApplied = notApplied && (resetChecks || latest.checkedStart === entry.checkedStart);
      if (kept.length === latest.starts.length && !resetChecks && !setApplied) return null;
      latest.starts = kept;
      if (resetChecks || setApplied) {
        latest.checkedStart = setApplied ? iso(Date.parse(current)) : null;
        latest.checks = 0;
      }
      // Another run may have dropped the start meanwhile; its marks are in place, so keep it.
      return setApplied ? withStartUsed(latest, current, deps.stamp()) : latest;
    });
  }
}

/** Clears our marks in the 30 minutes before an old start. Returns how many it cleared. */
async function clearStart(
  deps: Run,
  providerEventId: string,
  oldStart: string,
  keep: ClosingMarkPlan<ClosingHistoryRow> | null,
): Promise<number> {
  const { rows } = await readPlan(deps, providerEventId, oldStart);
  const historyClears = historyMarksFor(rows, keep);
  if (historyClears.length > 0) await deps.closingPrices.setHistoryMarks(historyClears);
  const inWindow = new Set(rows.map(rowKey));
  const kept = new Set(keep ? [...keep.closes.values()].map(rowKey) : []);
  const currentClears = (await deps.closingPrices.readCurrentRows([...new Set(rows.map(closingIdentityKey))]))
    .filter(
      (current) =>
        current.is_closing &&
        !isProviderClosingPrice(current) &&
        inWindow.has(rowKey(current)) &&
        !kept.has(rowKey(current)),
    )
    .map((current) => ({ identityKey: current.identity_key, idempotencyKey: current.idempotency_key, snapshotAt: current.snapshot_at, isClosing: false }));
  if (currentClears.length > 0) await deps.closingPrices.setCurrentMarks(currentClears);
  return historyClears.length + currentClears.length;
}

/**
 * Records a change to each day of these starts that is old enough to be finished. The day's version
 * always moves on, and the record is created unfinished if there is none, so a finish that read the
 * day before this change fails to write and is tried again. A finished day counts as unfinished
 * again, and the change is listed on it once.
 */
async function recordChange(
  deps: Run,
  eventId: string,
  starts: readonly string[],
  now: number,
  reason: string,
): Promise<void> {
  for (const day of new Set(starts.flatMap((startsAt) => closingDaysForStart(startsAt)))) {
    if (now - dayEndMs(day) < DAY_SETTLE_MS) continue;
    let written = false;
    for (let attempt = 0; attempt < WRITE_ATTEMPTS && !written; attempt += 1) {
      const record = await deps.closingPrices.readDay(day);
      const base: ClosingDayRecord = record ?? {
        day,
        version: 0,
        finished: false,
        finishedAt: null,
        games: 0,
        closes: 0,
        gamesWithoutClose: 0,
        marketsWithoutUniverseRow: 0,
        changes: [],
      };
      const next: ClosingDayRecord = {
        ...base,
        version: base.version + 1,
        finished: false,
        // An entry is kept only for a change after the day was finished; before that the version
        // alone stops a finish that read the day before this change.
        changes: base.finished ? [...base.changes, { at: deps.stamp(), eventId, reason }] : base.changes,
      };
      written = await deps.closingPrices.writeDay(next, record ? record.version : null);
    }
    if (!written) throw new Error(`day ${day} kept changing under this run`);
  }
}

/** When a day's last close can be saved: the end of the day plus the 30-minute window into the next. */
function dayEndMs(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`) + DAY + MAX_TRUSTED_PRICE_AGE_MS;
}

/**
 * Records a day as finished, with its counts, once it is at least 3 days old and every game whose
 * close lies in it has had all three checks for its current start. Running it again changes nothing.
 */
async function tryFinishDay(
  deps: Run,
  day: string,
  now: number,
  result: ClosingLineRecoveryResult,
): Promise<void> {
  if (now - dayEndMs(day) < DAY_SETTLE_MS) return;
  const record = await deps.closingPrices.readDay(day);
  if (record?.finished) return;
  const games = (await gamesForDay(deps, day)).filter((game) => game.startsAt);
  let closes = 0;
  let gamesWithoutClose = 0;
  let marketsWithoutUniverseRow = 0;
  for (const game of games) {
    const saved = await deps.closingPrices.readSavedStarts(game.eventId);
    const done = saved && sameTime(saved.checkedStart, game.startsAt) && saved.checks >= CLOSING_CHECK_AGES_MS.length;
    const moved = saved?.starts.some((start) => !sameTime(start.startsAt, game.startsAt)) ?? false;
    if (!done || moved) return;
    const counts = await countCloses(deps, game);
    if (counts.pending) return;
    closes += counts.closes;
    marketsWithoutUniverseRow += counts.marketsWithoutUniverseRow;
    if (counts.closes === 0) gamesWithoutClose += 1;
  }
  const next: ClosingDayRecord = {
    day,
    version: (record?.version ?? 0) + 1,
    finished: true,
    finishedAt: deps.stamp(),
    games: games.length,
    closes,
    gamesWithoutClose,
    marketsWithoutUniverseRow,
    changes: record?.changes ?? [],
  };
  if (await deps.closingPrices.writeDay(next, record ? record.version : null)) result.daysFinished.push(day);
}

async function countCloses(
  deps: Run,
  game: ClosingPriceGame,
): Promise<{ closes: number; marketsWithoutUniverseRow: number; pending: boolean }> {
  const start = Date.parse(game.startsAt!);
  const rows = await deps.closingPrices.readHistoryWindow(game.providerEventId, iso(start - MAX_TRUSTED_PRICE_AGE_MS), iso(start));
  const plan = planClosingMarks(rows, game.startsAt!);
  const stored = new Set((await deps.closingPrices.listUniverseCloses(game.providerEventId)).map(closingUniverseKey));
  const withClose = [...plan.universe].filter(([, close]) => close !== null).map(([key]) => key);
  return {
    closes: plan.closes.size,
    marketsWithoutUniverseRow: withClose.filter((key) => !stored.has(key)).length,
    pending: plan.setMarks.length + plan.clearMarks.length > 0,
  };
}
