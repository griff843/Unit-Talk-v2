/**
 * Which odds rows go to history (WORK-2026121528; PM, 2026-12-15).
 *
 * Every poll still updates the current offers. History is written on every poll when the
 * game starts in under 3 hours, at most every 15 minutes from 3 to 24 hours, and at most
 * every 30 minutes beyond that.
 *
 * Never dropped, whatever the schedule says:
 * - the first sighting of a line, and each new opening or closing price;
 * - the last price before the start. Skipped prices stay in the current offers until a
 *   later poll replaces them, so they are copied into history when a game leaves the
 *   thinned period or is about to be forgotten, before that poll is stored. If that copy
 *   fails, the poll leaves the game's current offers as they are, so a later poll can still
 *   copy them. Every other game is saved as usual.
 *
 * The schedule is kept in the cycle status row, which is written only after the odds are
 * stored. A restart or a failed poll therefore continues from the last save that worked.
 * A step after that can still fail and rewrite the row, so the last stored schedule is also
 * kept in memory. Otherwise steps that keep failing would save every game on every poll.
 */
import type { ProviderOfferRepository, SavedOfferLine } from '@unit-talk/db';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** A game that vanished from the feed is forgotten after this long, once its prices are copied. */
const FORGET_AFTER_MS = 72 * HOUR_MS;
/** Or after this long if copying them keeps failing. */
const GIVE_UP_AFTER_MS = 7 * 24 * HOUR_MS;

/** The shortest time between two saves of one game. 0 means every poll. */
export function historySaveIntervalMs(startsAt: string | null, now: string): number {
  const untilStart = Date.parse(startsAt ?? '') - Date.parse(now);
  // An unknown start time is NaN, which fails both comparisons.
  if (untilStart > 24 * HOUR_MS) return 30 * MINUTE_MS;
  if (untilStart >= 3 * HOUR_MS) return 15 * MINUTE_MS;
  return 0;
}

export interface GameHistoryState {
  startsAt: string | null;
  /** The last poll whose rows were all saved. */
  savedAt: string;
  /** The last poll with this game in the feed. */
  seenAt: string;
  /** Prices from this time on may be in the current offers only. Null when history has them all. */
  unsavedFrom: string | null;
}

export const HISTORY_STATE_KEY = 'historySchedule';

interface GameInFeed {
  providerEventId: string;
  startsAt: string | null;
}

type HistoryRepository = Pick<
  ProviderOfferRepository,
  'getLatestMergedCycleStatus' | 'listSavedOffers' | 'saveSkippedOffers'
>;

/** One league. Lives as long as the process. Each poll calls `startCycle`, or `noOffers`. */
export class OddsHistorySchedule {
  private games = new Map<string, GameHistoryState>();
  private due = new Set<string>();
  private thinned = new Set<string>();
  /** Lines already in history, per thinned game. A missing game is read from the database. */
  private known = new Map<string, Set<number>>();
  /** Lines met in this cycle. They become known once the cycle is stored. */
  private met = new Map<string, Set<number>>();
  /** Games copied since the last poll that stored offers. Nothing new can be missing. */
  private copied = new Set<string>();
  /** Games whose skipped prices this poll could not copy. Their current offers are the only copy. */
  private held = new Set<string>();
  private snapshotAt = '';
  /** The last cycle this process stored, in the form of its status row. Replaced each time. */
  private lastStored: { cycle_snapshot_at: string; metadata: Record<string, unknown> } | null = null;

  constructor(
    private readonly repository: HistoryRepository,
    private readonly providerKey: string,
    private readonly league: string,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  async startCycle(snapshotAt: string, events: ReadonlyArray<GameInFeed>, signal?: AbortSignal): Promise<void> {
    await this.planAndCopy(snapshotAt, events, signal);
    signal?.throwIfAborted();
    this.met = new Map();
    this.copied = new Set();
    this.snapshotAt = snapshotAt;
    await this.loadKnownLines();
  }

  /** A poll that was answered without any offers. It stores nothing, but time still passes. */
  async noOffers(snapshotAt: string, events: ReadonlyArray<GameInFeed>, signal?: AbortSignal): Promise<void> {
    try {
      await this.planAndCopy(snapshotAt, events, signal);
    } catch (error) {
      this.warn(`odds history: skipped prices not checked for ${this.league}: ${messageOf(error)}`);
    }
  }

  private async planAndCopy(snapshotAt: string, events: ReadonlyArray<GameInFeed>, signal?: AbortSignal): Promise<void> {
    this.held = new Set();
    const row = await this.repository.getLatestMergedCycleStatus(this.providerKey, this.league);
    const kept = this.lastStored;
    // The row wins unless it is missing or older.
    const rowIsCurrent = Date.parse(row?.cycle_snapshot_at ?? '') >= Date.parse(kept?.cycle_snapshot_at ?? '');
    const stored = kept && !rowIsCurrent ? kept : row;
    const continues = stored !== null && Date.parse(stored.cycle_snapshot_at) === Date.parse(this.snapshotAt);
    if (continues) {
      for (const [game, lines] of this.met) {
        const known = this.known.get(game);
        if (known) for (const line of lines) known.add(line);
        else this.known.set(game, lines);
      }
    } else {
      // Restarted, or the last cycle was not stored: what is known comes from the database.
      this.known.clear();
    }
    this.due = new Set();
    this.thinned = new Set();
    this.games = readState(stored?.metadata);
    if (!continues) {
      // A cycle that failed after storing offers left no note of what it skipped.
      for (const [game, state] of this.games) {
        this.games.set(game, { ...state, unsavedFrom: state.unsavedFrom ?? state.savedAt });
      }
    }

    for (const event of events) {
      const before = this.games.get(event.providerEventId);
      const interval = historySaveIntervalMs(event.startsAt, snapshotAt);
      const elapsed = Date.parse(snapshotAt) - Date.parse(before?.savedAt ?? '');
      const isDue = !(elapsed >= 0 && elapsed < interval);
      if (isDue) this.due.add(event.providerEventId);
      if (interval > 0) this.thinned.add(event.providerEventId);
      // A game held below moves its savedAt on although this poll writes nothing for it. That is
      // harmless only because a hold happens at interval 0, where every poll is due anyway, and
      // unsavedFrom, not savedAt, drives the retry.
      this.games.set(event.providerEventId, {
        startsAt: event.startsAt,
        savedAt: isDue ? snapshotAt : before!.savedAt,
        seenAt: snapshotAt,
        unsavedFrom: before?.unsavedFrom ?? (interval > 0 ? (before?.savedAt ?? snapshotAt) : null),
      });
    }

    for (const [game, state] of this.games) {
      const goneFor = Date.parse(snapshotAt) - Date.parse(state.seenAt);
      const forget = goneFor >= FORGET_AFTER_MS;
      if (!forget && historySaveIntervalMs(state.startsAt, snapshotAt) > 0) continue;
      // A timed-out cycle stops between games. The next poll copies the rest. (WORK-2026121527)
      signal?.throwIfAborted();
      const complete = await this.copySkippedPrices(game, state.unsavedFrom, snapshotAt);
      if (!complete) this.held.add(game);
      if (forget && (complete || goneFor >= GIVE_UP_AFTER_MS)) this.games.delete(game);
      else if (complete) this.games.set(game, { ...state, unsavedFrom: null });
    }
  }

  /** Whether this row goes to history. It updates the current offers either way. */
  shouldSave(offer: SavedOfferLine): boolean {
    const game = offer.providerEventId;
    if (!this.thinned.has(game)) return true;
    const line = lineKey(offer);
    let met = this.met.get(game);
    if (!met) this.met.set(game, (met = new Set()));
    met.add(line);
    return this.due.has(game) || !this.known.get(game)?.has(line);
  }

  /**
   * Whether this poll must leave the game's current offers as they are. Its skipped prices
   * could not be copied, and the current offers hold the only copy of the last one.
   */
  keepsCurrent(game: string): boolean {
    return this.held.has(game);
  }

  /** The games this poll holds. From 3 hours before the start, a held game serves an old price as current. */
  heldGames(): string[] {
    return [...this.held];
  }

  /** Goes into the cycle status row, once the odds are stored. */
  state(): Record<string, GameHistoryState> {
    return Object.fromEntries(this.games);
  }

  /** Call this once that row is written, before any step that can still fail. */
  cycleStored(): void {
    this.lastStored = { cycle_snapshot_at: this.snapshotAt, metadata: { [HISTORY_STATE_KEY]: this.state() } };
  }

  /**
   * Copies everything from `since` up to this poll, and says whether history is now complete.
   * A failure is tried again on the next poll. It never stops this one, which has the odds
   * of every other game in the league, but this poll keeps the game's current offers for the retry.
   */
  private async copySkippedPrices(game: string, since: string | null, snapshotAt: string): Promise<boolean> {
    if (since === null || this.copied.has(game)) return true;
    try {
      const { tooOld } = await this.repository.saveSkippedOffers({
        providerKey: this.providerKey,
        providerEventId: game,
        snapshotAtOrAfter: since,
        snapshotAtOrBefore: new Date(Date.parse(snapshotAt) - 1).toISOString(),
      });
      if (tooOld > 0) {
        this.warn(`odds history: ${tooOld} skipped price(s) of ${game} are older than the history that is kept, so they were not copied`);
      }
      this.copied.add(game);
      return true;
    } catch (error) {
      this.warn(`odds history: skipped prices of ${game} not copied, so its current offers are kept and it is tried again next poll: ${messageOf(error)}`);
      return false;
    }
  }

  private async loadKnownLines(): Promise<void> {
    for (const game of this.known.keys()) {
      if (!this.thinned.has(game)) this.known.delete(game);
    }
    const unread = [...this.thinned].filter((game) => !this.due.has(game) && !this.known.has(game));
    if (unread.length === 0) return;
    // Each game is read from its own last save. One distant game, saved less often, would
    // otherwise make the closer games' rows come back twice, in a process with little memory.
    const bySave = new Map<string, string[]>();
    for (const game of unread) {
      this.known.set(game, new Set());
      const savedAt = this.games.get(game)!.savedAt;
      bySave.set(savedAt, [...(bySave.get(savedAt) ?? []), game]);
    }
    for (const [savedAt, games] of bySave) {
      const rows = await this.repository.listSavedOffers({
        providerKey: this.providerKey,
        providerEventIds: games,
        snapshotAtOrAfter: savedAt,
      });
      for (const row of rows) this.known.get(row.providerEventId)?.add(lineKey(row));
    }
  }
}

/**
 * A live price is the same line when it moves. An opening or closing price is a new one
 * when its number or price changes. The price type ends the idempotency key.
 */
function lineKey(offer: SavedOfferLine): number {
  const type = /:(open|close)$/.exec(offer.idempotencyKey)?.[1];
  return hash([
    offer.providerMarketKey,
    offer.providerParticipantId ?? '',
    offer.bookmakerKey ?? '',
    ...(type ? [type, offer.line, offer.overOdds, offer.underOdds] : []),
  ].join('|'));
}

/** 53-bit string hash (cyrb53). A number takes a fraction of the memory of the key. */
function hash(text: string): number {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
}

/** Anything unreadable is left out, so that game is saved in full. */
function readState(metadata: unknown): Map<string, GameHistoryState> {
  const games = new Map<string, GameHistoryState>();
  const raw = isRecord(metadata) ? metadata[HISTORY_STATE_KEY] : null;
  if (!isRecord(raw)) return games;
  for (const [game, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    const savedAt = timeOrNull(value['savedAt']);
    const seenAt = timeOrNull(value['seenAt']);
    if (savedAt === null || seenAt === null) continue;
    games.set(game, {
      startsAt: timeOrNull(value['startsAt']),
      savedAt,
      seenAt,
      unsavedFrom: timeOrNull(value['unsavedFrom']),
    });
  }
  return games;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timeOrNull(value: unknown): string | null {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
}
