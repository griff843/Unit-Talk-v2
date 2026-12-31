const DAY_MS = 24 * 60 * 60 * 1000;

export interface BookPriceSeen {
  /** The book's own time for this price, as SGO sent it. */
  bookTime: unknown;
  line: number | null;
  /** Which poll this is. The same market can be read twice in one poll. */
  poll: string;
}

interface Remembered {
  time: number;
  line: number | null;
  /** An older time that was refused, with nothing newer since. */
  refused?: { time: number; poll: string };
}

/**
 * The newest time each sportsbook gave its own prices. SGO now and then answers with a book's
 * older price inside a newer reply, and the collector stamps every price with its own poll
 * time, so without this the older price would replace the newer one and look fresh.
 *
 * An older time is refused for one poll only. When the next poll still has no newer one, that
 * is what the book offers now: its main line may have moved to one it had priced earlier, or
 * its clock may have stepped back. Refusing it for longer would keep a price that is gone.
 *
 * Kept in memory only: the first poll after a restart has nothing to compare with.
 */
export class BookTimeMemory {
  private readonly games = new Map<string, { seenAt: number; prices: Map<string, Remembered> }>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Returns the newer price already seen when this one must be refused, or null. A missing or
   * unreadable time is never refused. A time in the future is not remembered: it would make
   * this book's next good price look old.
   */
  newerThan(
    gameId: string,
    price: string,
    seen: BookPriceSeen,
  ): { time: number; line: number | null } | null {
    const time = typeof seen.bookTime === 'string' ? Date.parse(seen.bookTime) : Number.NaN;
    const now = this.now();
    if (!Number.isFinite(time) || time > now) return null;

    let game = this.games.get(gameId);
    if (!game) {
      for (const [id, { seenAt }] of this.games) {
        if (now - seenAt > DAY_MS) this.games.delete(id);
      }
      game = { seenAt: now, prices: new Map() };
      this.games.set(gameId, game);
    }
    game.seenAt = now;
    const known = game.prices.get(price);
    if (known && time < known.time) {
      const refused = known.refused;
      const stillOlder = refused && refused.poll !== seen.poll && time >= refused.time;
      if (!stillOlder) {
        known.refused = { time, poll: seen.poll };
        return { time: known.time, line: known.line };
      }
    }
    game.prices.set(price, { time, line: seen.line });
    return null;
  }
}
