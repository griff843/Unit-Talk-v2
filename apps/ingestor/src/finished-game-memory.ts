import { createHash } from 'node:crypto';
import type { SGOEventResult } from './results-fetcher.js';

const HOUR_MS = 60 * 60 * 1000;
/** A remembered game is checked against the database again after this long, or up to twice as long. */
export const FINISHED_GAME_RECHECK_MS = 2 * HOUR_MS;

/** What a skipped game still adds to the cycle's totals. */
export interface FinishedGameCounts {
  insertedResults: number;
  skippedResults: number;
  /** Feed ids of both teams when the catalog has them. */
  teamIds: string[];
}

/**
 * Finished games that need nothing more. The feed sends every final again for 48 hours, and
 * checking one against the database takes about a second, so a full college basketball
 * weekend would not fit in the league's time limit.
 *
 * A game is skipped only while the feed's whole answer for it stays the same. Any change, such
 * as a corrected score, drops it from memory and it is processed as usual. Each game is also
 * looked at again after two to four hours, for changes on our side such as a new team in the
 * catalog. The time differs by game, so they don't all come back in one cycle.
 *
 * Kept in memory only: after a restart every game is checked once.
 */
export class FinishedGameMemory {
  private readonly games = new Map<
    string,
    { answer: string; until: number; counts: FinishedGameCounts }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  /** The game's counts when nothing changed since it was remembered, or null. */
  recall(game: SGOEventResult): FinishedGameCounts | null {
    const known = this.games.get(game.providerEventId);
    if (!known) return null;
    if (known.until > this.now() && known.answer === hashOf(game)) return known.counts;
    this.games.delete(game.providerEventId);
    return null;
  }

  remember(game: SGOEventResult, counts: FinishedGameCounts): void {
    const now = this.now();
    for (const [id, { until }] of this.games) {
      if (until <= now) this.games.delete(id);
    }
    const answer = hashOf(game);
    const spread = Number.parseInt(answer.slice(0, 8), 16) / 0xffffffff;
    this.games.set(game.providerEventId, {
      answer,
      until: now + FINISHED_GAME_RECHECK_MS * (1 + spread),
      counts,
    });
  }
}

function hashOf(game: SGOEventResult): string {
  return createHash('sha256').update(JSON.stringify(game)).digest('hex');
}
