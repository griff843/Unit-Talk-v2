/**
 * WORK-2026122105: does a line move matter to one published pick, and which way?
 *
 * Pure: no I/O, no environment, no clock. The caller resolves the pick's provider
 * identity (event, market, participant) and passes a line-move detection for that
 * market. Lines and sides follow the stored offer convention: `over` is the over of a
 * total or prop and the home team of a spread or moneyline, and a spread line is the
 * home team's line.
 */
import {
  readPinnedDeliveryDestination,
  type PinnedDeliveryDestination,
} from '@unit-talk/contracts';

export type PublishedPickMarketType = 'total' | 'spread' | 'moneyline' | 'player_prop';

/** The pick as the update needs it, in the stored offer convention. */
export interface PublishedPickPosition {
  marketType: PublishedPickMarketType;
  /** `over` = over, or the home team for spreads and moneylines; `under` = under, or the away team. */
  side: 'over' | 'under';
  /** The pick's own line, from the pick's side (a home -3.5 pick is -3.5, an away +3.5 pick is 3.5). Null for moneylines. */
  line: number | null;
  /** The pick's own American price. */
  odds: number;
}

/** The part of a line-move detection the classifier reads. */
export interface PublishedPickLineMove {
  marketType: PublishedPickMarketType;
  /** The new line (home line for spreads), or the new price of the side that moved most for moneylines. */
  newLine: number;
  oldLine: number;
  /** Moneylines only: which side's price moved (`over` = home). */
  movedSide?: 'over' | 'under' | null | undefined;
}

export type PublishedPickUpdateVerdict =
  | { kind: 'helps'; reason: string; marketLineForPick: number }
  | { kind: 'hurts'; reason: string; marketLineForPick: number }
  | { kind: 'no-update'; reason: string };

/** Implied chance of an American price, margin left in. Null for a price that is not a real price. */
function impliedChance(price: number): number | null {
  if (!Number.isFinite(price) || Math.abs(price) < 100) return null;
  return price < 0 ? -price / (-price + 100) : 100 / (price + 100);
}

/**
 * Says whether the market moved toward the pick (`helps`: the pick now holds a better
 * number than the market) or away from it (`hurts`), or that there is nothing to say.
 */
export function classifyPublishedPickLineMove(
  pick: PublishedPickPosition,
  move: PublishedPickLineMove,
): PublishedPickUpdateVerdict {
  if (pick.marketType !== move.marketType) {
    return { kind: 'no-update', reason: `the move is on a ${move.marketType} market, the pick is ${pick.marketType}` };
  }
  if (!Number.isFinite(move.newLine) || !Number.isFinite(move.oldLine)) {
    return { kind: 'no-update', reason: 'the move has no usable line' };
  }

  if (pick.marketType === 'moneyline') {
    const movedSide = move.movedSide ?? null;
    const before = impliedChance(move.oldLine);
    const after = impliedChance(move.newLine);
    if (movedSide === null || before === null || after === null || impliedChance(pick.odds) === null) {
      return { kind: 'no-update', reason: 'the moneyline move or the pick price is not a usable price' };
    }
    if (after === before) return { kind: 'no-update', reason: 'the price did not move' };
    // A side whose chance went up is the side the market moved toward.
    const towardMovedSide = after > before;
    const towardPick = movedSide === pick.side ? towardMovedSide : !towardMovedSide;
    const reason = `${movedSide === pick.side ? 'the pick side' : 'the other side'} moved from ${move.oldLine} to ${move.newLine}`;
    return towardPick
      ? { kind: 'helps', reason, marketLineForPick: move.newLine }
      : { kind: 'hurts', reason, marketLineForPick: move.newLine };
  }

  if (pick.line === null || !Number.isFinite(pick.line)) {
    return { kind: 'no-update', reason: 'the pick has no line' };
  }

  if (pick.marketType === 'spread') {
    // Stored spreads are the home line; the away line is its opposite.
    const marketLineForPick = pick.side === 'over' ? move.newLine : -move.newLine;
    if (marketLineForPick === pick.line) return { kind: 'no-update', reason: 'the market is at the pick line' };
    // A lower number on the pick's own team (-4.5 against -3.5, +2.5 against +3.5) means the
    // market now asks more of that team, so the pick holds the better number.
    const reason = `the spread for the pick's team is now ${marketLineForPick} against the pick's ${pick.line}`;
    return marketLineForPick < pick.line
      ? { kind: 'helps', reason, marketLineForPick }
      : { kind: 'hurts', reason, marketLineForPick };
  }

  // Totals and props: an over is helped by a higher market line, an under by a lower one.
  const marketLineForPick = move.newLine;
  if (marketLineForPick === pick.line) return { kind: 'no-update', reason: 'the market is at the pick line' };
  const higher = marketLineForPick > pick.line;
  const reason = `the line is now ${marketLineForPick} against the pick's ${pick.side} ${pick.line}`;
  return higher === (pick.side === 'over')
    ? { kind: 'helps', reason, marketLineForPick }
    : { kind: 'hurts', reason, marketLineForPick };
}

/**
 * The destination a published pick was delivered to, read from its delivered outbox
 * payload. A missing or malformed pin is no destination, never a guessed one.
 */
export function readPublishedPickDestination(outboxPayload: unknown): PinnedDeliveryDestination | null {
  return readPinnedDeliveryDestination(outboxPayload);
}

/** The switch that would let a later caller post. Only exactly `true` is on. */
export const PUBLISHED_PICK_UPDATES_LIVE_ENV = 'UNIT_TALK_PUBLISHED_PICK_UPDATES_LIVE';

export function isPublishedPickUpdatesLive(value: string | undefined | null): boolean {
  return value === 'true';
}
