/**
 * Player availability for a published pick. Pure: the caller reads the data and saves the update.
 *
 * Two kinds of evidence, never mixed:
 * - `evaluateQuietPrices`: every book has stopped changing a player's prices. It says only that.
 * - `decideAvailabilityChange`: dated injury or lineup reports. No report source is connected yet.
 */
import { STALENESS_THRESHOLD_HOURS } from '@unit-talk/domain';
import type { InjuryStatus } from './injury-types.js';

const MINUTE_MS = 60_000;
const MAX_CLOCK_SKEW_MS = MINUTE_MS;

/** One stored price of one book, at one collection. */
export interface StoredPrice {
  marketKey: string;
  bookmakerKey: string | null;
  line: number | null;
  overOdds: number | null;
  underOdds: number | null;
  observedAt: string | null;
}

export type QuietPrices =
  | { state: 'quiet'; quietMinutes: number; books: number }
  | { state: 'none'; reason: string };

/** Together these four change often enough for silence to mean something. One alone does not. */
export const QUIET_PLAYER_MARKETS = [
  'points-all-game-ou', 'rebounds-all-game-ou', 'assists-all-game-ou', 'threePointersMade-all-game-ou',
] as const;
export const QUIET_GAME_MARKETS = ['points-all-game-ou', 'points-all-game-sp', 'points-all-game-ml'] as const;
/** How far back the prices are read. */
export const QUIET_LOOKBACK_MS = 6 * 60 * MINUTE_MS;
/** Only this close to the start. Earlier in the day books are often quiet for everyone. */
export const QUIET_BEFORE_START_MS = 3 * 60 * MINUTE_MS;
const QUIET_MS = 90 * MINUTE_MS;
const MIN_BOOKS = 4;
const MIN_BOOKS_THAT_MOVED = 3;
const MAX_PRICE_AGE_MS = 15 * MINUTE_MS;

/**
 * A price that stops changing is the signal, whether it is sent again unchanged or the book withdrew
 * it and it is no longer stored. `collectedAt` is when any player's price in this game was last
 * collected: without a recent one, missing prices say nothing. `game` is the same game's own lines:
 * if those have stopped too, the feed is stuck and this says nothing about the player.
 */
export function evaluateQuietPrices(
  player: readonly StoredPrice[],
  game: readonly StoredPrice[],
  collectedAt: string | null,
  now: Date,
): QuietPrices {
  const prices = readChanges(player, now);
  const none = (reason: string): QuietPrices => ({ state: 'none', reason });
  if (prices.books.size < MIN_BOOKS) return none('fewer than four books price this player');
  const collectedMs = now.getTime() - Date.parse(collectedAt ?? '');
  if (!(collectedMs <= MAX_PRICE_AGE_MS && collectedMs >= -MAX_CLOCK_SKEW_MS)) return none('player prices were not collected recently');
  if (prices.moved.size < MIN_BOOKS_THAT_MOVED) return none('too few books changed a price earlier to compare with');
  const quietMs = now.getTime() - prices.lastChange;
  if (quietMs < QUIET_MS) return none('a book changed this player\'s price recently');
  if (!(now.getTime() - readChanges(game, now).lastChange < QUIET_MS)) return none('the game\'s own lines have not changed either');
  return { state: 'quiet', quietMinutes: Math.floor(quietMs / MINUTE_MS), books: prices.books.size };
}

function readChanges(prices: readonly StoredPrice[], now: Date) {
  const books = new Set<string>();
  const moved = new Set<string>();
  const last = new Map<string, string>();
  let lastChange = -Infinity;
  // A book can give several prices for one market at once, such as an over and an under with
  // different lines. Together they are its one answer at that collection, whatever their order.
  const answers = new Map<string, { slot: string; book: string; at: number; values: Set<string> }>();
  for (const price of prices) {
    const at = Date.parse(price.observedAt ?? '');
    const book = price.bookmakerKey;
    if (!book || !(at <= now.getTime() + MAX_CLOCK_SKEW_MS)) continue;
    const slot = `${price.marketKey}:${book}`;
    const answer = answers.get(`${slot}:${at}`) ?? { slot, book, at, values: new Set<string>() };
    answer.values.add([price.line, price.overOdds, price.underOdds].join('/'));
    answers.set(`${slot}:${at}`, answer);
  }
  for (const { slot, book, at, values } of [...answers.values()].sort((left, right) => left.at - right.at)) {
    const value = [...values].sort().join('|');
    books.add(book);
    if (last.has(slot) && last.get(slot) !== value) {
      moved.add(book);
      lastChange = at;
    }
    last.set(slot, value);
  }
  return { books, moved, lastChange };
}

/** What members read. It names what was seen and never a cause. */
export function quietPricesText(playerName: string, quiet: Extract<QuietPrices, { state: 'quiet' }>): { title: string; text: string } {
  return {
    title: `Check player status · ${playerName}`,
    text: `None of the ${quiet.books} books we track has posted a new number for ${playerName} in the last ${quiet.quietMinutes} minutes, `
      + 'while the game\'s own lines kept moving. That can happen when a player\'s status is in doubt.\n'
      + 'This is not an injury report. Check the official status before the game.',
  };
}

export type LineupStatus = 'starting' | 'bench' | 'inactive' | 'unknown';

interface ReportOf<Kind extends string, Status extends string> {
  kind: Kind;
  participantId: string;
  playerName: string;
  previousStatus: Status | null;
  currentStatus: Status;
  /** When the source says the status changed, with its time zone. Not when we read it. */
  reportedAt: string;
}
export type AvailabilityReport = ReportOf<'injury', InjuryStatus> | ReportOf<'lineup', LineupStatus>;

/** `risk`: worse than before. `eased`: better, but a risk remains. `cleared`: no risk remains. */
export type AvailabilityDirection = 'risk' | 'eased' | 'cleared';

export interface AvailabilityChange {
  /** Holds the time, so out, cleared and out again are three changes. */
  key: string;
  direction: AvailabilityDirection;
  report: AvailabilityReport;
}

/** Higher is worse for the player taking the field. Null says nothing about it. */
const RISK: Record<AvailabilityReport['kind'], Record<string, number | null>> = {
  injury: { available: 0, confirmed: 0, probable: 1, questionable: 2, doubtful: 3, out: 4, unknown: null },
  lineup: { starting: 0, bench: 1, inactive: 2, unknown: null },
};
const DIRECTION_ORDER: readonly AvailabilityDirection[] = ['risk', 'eased', 'cleared'];

export function availabilityDirection(report: AvailabilityReport): AvailabilityDirection | null {
  const current = RISK[report.kind][report.currentStatus] ?? null;
  const previous = report.previousStatus === null ? 0 : RISK[report.kind][report.previousStatus] ?? null;
  if (current === null || previous === null || current === previous) return null;
  if (current > previous) return 'risk';
  return current > 0 ? 'eased' : 'cleared';
}

/**
 * The one change to tell members about for this player and kind of report, or null. Give it one
 * pick's reports of one kind: a lineup report never withdraws an injury change.
 */
export function decideAvailabilityChange(
  reports: readonly AvailabilityReport[],
  postedAt: string | null,
  now: Date,
): AvailabilityChange | null {
  const posted = readTime(postedAt);
  if (posted === null) return null;
  const dated = reports
    .map((report) => ({ report, at: readTime(report.reportedAt) }))
    .filter((entry): entry is { report: AvailabilityReport; at: number } => entry.at !== null
      && entry.at - now.getTime() <= MAX_CLOCK_SKEW_MS
      && now.getTime() - entry.at < STALENESS_THRESHOLD_HOURS * 60 * MINUTE_MS)
    .sort((left, right) => right.at - left.at);
  const status = dated[0]?.report.currentStatus;

  for (let index = 0; index < dated.length;) {
    const { at } = dated[index]!;
    const together = dated.filter((entry) => entry.at === at).map((entry) => entry.report);
    index += together.length;
    // The newest report decides. An older change it contradicts is no longer true.
    if (together.some((report) => report.currentStatus !== status)) return null;
    // Two sources can agree on the status and not on what came before. The worse news is told.
    const [change] = together
      .map((report) => ({ report, direction: availabilityDirection(report) }))
      .filter((entry): entry is { report: AvailabilityReport; direction: AvailabilityDirection } => entry.direction !== null)
      .sort((left, right) => DIRECTION_ORDER.indexOf(left.direction) - DIRECTION_ORDER.indexOf(right.direction));
    if (!change) continue;
    if (at < posted) return null;
    const { report, direction } = change;
    return {
      key: [report.kind, report.participantId, direction, report.currentStatus, new Date(at).toISOString()].join(':'),
      direction,
      report,
    };
  }
  return null;
}

const STATUS_TEXT: Record<InjuryStatus | LineupStatus, string> = {
  available: 'available', confirmed: 'confirmed to play', probable: 'probable', questionable: 'questionable',
  doubtful: 'doubtful', out: 'out', starting: 'starting', bench: 'coming off the bench', inactive: 'inactive', unknown: 'unknown',
};

export function availabilityChangeText({ report, direction }: AvailabilityChange): { title: string; text: string } {
  const was = report.previousStatus === null ? '' : ` Before: ${STATUS_TEXT[report.previousStatus]}.`;
  const reported = `<t:${Math.floor(Date.parse(report.reportedAt) / 1000)}:t>`;
  return {
    title: `Player status · ${report.playerName}`,
    text: `Now ${STATUS_TEXT[report.currentStatus]}.${was} Reported ${reported}.`
      + (direction === 'eased' ? '\nBetter than before, but still not certain.' : ''),
  };
}

/** Null without a full date, time and time zone. A time with no zone could be hours off. */
function readTime(value: string | null): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/.test(value)) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}
