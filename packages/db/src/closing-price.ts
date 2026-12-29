/**
 * Which stored price is the closing price. Grading, the closing marker, market_universe and
 * the pick audit all use this file, so they cannot disagree.
 *
 * This file has no imports. The Command Center reads its built copy directly.
 */

/**
 * A trusted close was seen at or before the start and no more than this long before it.
 * One lost poll on a slow day leaves prices 23 minutes apart; two in a row is an outage.
 */
export const MAX_TRUSTED_PRICE_AGE_MS = 30 * 60 * 1000;

export interface ClosingPriceCandidate {
  provider_key: string | null;
  idempotency_key: string | null;
  snapshot_at: string | null;
  bookmaker_key: string | null;
  over_odds?: number | null;
  under_odds?: number | null;
}

const PAGE = 200;

/** A real American price: -100 or lower, or 100 or higher. Null, undefined, zero and anything between are missing. */
export function isAmericanPrice(odds: number | null | undefined): odds is number {
  return typeof odds === 'number' && Number.isFinite(odds) && Math.abs(odds) >= 100;
}

/**
 * SGO's own opening price. It is sent again on every poll with that poll's time, so it looks
 * as recent as the live price. `is_opening` cannot identify it: a live price carries that
 * flag too when its line is first seen. The key's ending can.
 */
export function isProviderOpeningPrice(
  offer: Pick<ClosingPriceCandidate, 'provider_key' | 'idempotency_key'>,
): boolean {
  return offer.provider_key === 'sgo' && (offer.idempotency_key ?? '').endsWith(':open');
}

/**
 * SGO's own closing price. In the database it carries the same `is_closing` flag as our own
 * mark; only the key's ending tells them apart. It is never a price we saw, whatever its time.
 */
export function isProviderClosingPrice(
  offer: Pick<ClosingPriceCandidate, 'provider_key' | 'idempotency_key'>,
): boolean {
  return offer.provider_key === 'sgo' && (offer.idempotency_key ?? '').endsWith(':close');
}

export type ClosingPriceLabel = 'sgo_closing' | 'pinnacle_closing' | 'consensus_closing';

/** Names where a closing price came from. SGO's own is never called ours. */
export function closingPriceLabel(
  offer: Pick<ClosingPriceCandidate, 'provider_key' | 'idempotency_key' | 'bookmaker_key'>,
): ClosingPriceLabel {
  if (isProviderClosingPrice(offer)) return 'sgo_closing';
  return offer.bookmaker_key === 'pinnacle' ? 'pinnacle_closing' : 'consensus_closing';
}

/**
 * A game's start as an ISO time, or null. A date alone is never a start: guessing the end of
 * the day would let a price from during the game count as the close.
 */
export function parseStartTime(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value.trim())) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** How long before the start this price was seen. Negative when it was seen after the start. */
export function closeAgeMs(snapshotAt: string | null, startsAt: string): number {
  return Date.parse(startsAt) - Date.parse(snapshotAt ?? '');
}

/** Whether a price seen at this time can be the trusted close for this start. */
export function isTrustedCloseTime(snapshotAt: string | null, startsAt: string): boolean {
  const age = closeAgeMs(snapshotAt, startsAt);
  return age >= 0 && age <= MAX_TRUSTED_PRICE_AGE_MS;
}

/**
 * The trusted close among one market's offers: Pinnacle's, or the newest of any book. An old
 * Pinnacle price does not block a fresh one from another book.
 */
export function chooseTrustedClose<T extends ClosingPriceCandidate>(
  offers: readonly T[],
  startsAt: string,
): T | null {
  const fresh = offers.filter((offer) => isTrustedCloseTime(offer.snapshot_at, startsAt));
  return (
    pickClosingOffer(fresh.filter((offer) => offer.bookmaker_key === 'pinnacle')) ??
    pickClosingOffer(fresh)
  );
}

/** WORK-2026121563 rule 8: the only CLV calculation a reader may count. */
export const COUNTED_CLV_VERSION = 2;

/**
 * True when a settlement payload holds a CLV a reader may count: it came from a trusted close
 * (WORK-2026121554) and was made by the corrected calculation, `clvVersion: 2` (WORK-2026121563).
 * Settlements from before either change lack the mark, so their CLV never counts.
 */
export function isCountedClvPayload(payload: unknown): payload is Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null) return false;
  const { closeTrusted, clvVersion, clvPercent } = payload as Record<string, unknown>;
  return (
    closeTrusted === true &&
    clvVersion === COUNTED_CLV_VERSION &&
    typeof clvPercent === 'number' &&
    Number.isFinite(clvPercent)
  );
}

/** The CLV saved with a settlement, or null unless `isCountedClvPayload` accepts it. */
export function readTrustedClvPercent(payload: unknown): number | null {
  return isCountedClvPayload(payload) ? (payload['clvPercent'] as number) : null;
}

/** Whether a counted CLV beat the close, or null unless `isCountedClvPayload` accepts it. */
export function readTrustedBeatsClosingLine(payload: unknown): boolean | null {
  if (!isCountedClvPayload(payload)) return null;
  const beats = payload['beatsClosingLine'];
  return typeof beats === 'boolean' ? beats : (payload['clvPercent'] as number) > 0;
}

/**
 * The closing price comes first. The order never depends on how the database returns rows:
 * 1. the latest time;
 * 2. both sides priced, before one side only;
 * 3. a live price, before SGO's own closing price;
 * 4. the consensus price (no book), before any book;
 * 5. the idempotency key, in character order.
 */
export function compareClosingOffers(
  left: ClosingPriceCandidate,
  right: ClosingPriceCandidate,
): number {
  const a = rank(left);
  const b = rank(right);
  const index = a.findIndex((value, position) => value !== b[position]);
  if (index >= 0) return a[index]! - b[index]!;
  const [leftKey, rightKey] = [left.idempotency_key ?? '', right.idempotency_key ?? ''];
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function rank(offer: ClosingPriceCandidate): number[] {
  return [
    -(Date.parse(offer.snapshot_at ?? '') || 0),
    Number(!isAmericanPrice(offer.over_odds) || !isAmericanPrice(offer.under_odds)),
    Number(isProviderClosingPrice(offer)),
    Number(offer.bookmaker_key !== null),
  ];
}

/**
 * The last live price among offers from before the start, whatever its age. Null when there
 * are only SGO's own opening and closing prices.
 */
export function pickClosingOffer<T extends ClosingPriceCandidate>(offers: readonly T[]): T | null {
  return (
    offers
      .filter((offer) => !isProviderOpeningPrice(offer) && !isProviderClosingPrice(offer))
      .sort(compareClosingOffers)[0] ?? null
  );
}

/**
 * Reads offers newest first, a page at a time, until the closing price is certain.
 * `readPage` takes the first and last row number, both included.
 */
export async function readClosingOffer<T extends ClosingPriceCandidate>(
  readPage: (from: number, to: number) => Promise<readonly T[]>,
): Promise<T | null> {
  const found: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const page = await readPage(from, from + PAGE - 1);
    found.push(...page);
    const closing = pickClosingOffer(found);
    // Rows at one time can span two pages, so stop only once an older row has been read.
    const oldest = Date.parse(found.at(-1)?.snapshot_at ?? '');
    const certain = closing !== null && oldest < Date.parse(closing.snapshot_at ?? '');
    if (certain || page.length < PAGE) return closing;
  }
}

/** One saved price row, as recovery reads it from `provider_offer_history`. */
export interface ClosingHistoryRow extends ClosingPriceCandidate {
  provider_key: string;
  provider_event_id: string;
  provider_market_key: string;
  provider_participant_id: string | null;
  snapshot_at: string;
  idempotency_key: string;
  is_closing: boolean;
  line: number | null;
}

/** The key of `provider_offer_current`: one row per market, player and book. */
export function closingIdentityKey(
  row: Pick<
    ClosingHistoryRow,
    'provider_key' | 'provider_event_id' | 'provider_market_key' | 'provider_participant_id' | 'bookmaker_key'
  >,
): string {
  return [
    row.provider_key,
    row.provider_event_id,
    row.provider_market_key,
    row.provider_participant_id ?? '',
    row.bookmaker_key ?? '',
  ].join(':');
}

/** The key of a `market_universe` row: one row per market and player, whatever the book. */
export function closingUniverseKey(
  row: Pick<ClosingHistoryRow, 'provider_key' | 'provider_event_id' | 'provider_market_key' | 'provider_participant_id'>,
): string {
  return [row.provider_key, row.provider_event_id, row.provider_participant_id ?? '', row.provider_market_key].join(':');
}

/** A mark of ours: set by recovery, never SGO's own closing price. */
export function isOurClosingMark(row: Pick<ClosingHistoryRow, 'is_closing' | 'provider_key' | 'idempotency_key'>): boolean {
  return row.is_closing && !isProviderClosingPrice(row);
}

export interface ClosingMarkPlan<T extends ClosingHistoryRow> {
  /** The trusted close for each market, player and book that has one. */
  closes: Map<string, T>;
  /** Every identity key seen in the window, with or without a close. */
  identityKeys: string[];
  /** Rows to mark: trusted closes not yet marked. */
  setMarks: T[];
  /** Rows to unmark: our marks that are not the trusted close. SGO's own rows are never here. */
  clearMarks: T[];
  /** The closing value for each `market_universe` key seen: Pinnacle first, then any book; null for none. */
  universe: Map<string, T | null>;
}

/**
 * What recovery should leave marked for one game, from the rows saved in the 30 minutes before
 * its start. Exactly one mark per market, player and book, on the trusted close, or none.
 */
export function planClosingMarks<T extends ClosingHistoryRow>(rows: readonly T[], startsAt: string): ClosingMarkPlan<T> {
  const byIdentity = new Map<string, T[]>();
  const byUniverse = new Map<string, T[]>();
  for (const row of rows) {
    const identity = closingIdentityKey(row);
    byIdentity.set(identity, [...(byIdentity.get(identity) ?? []), row]);
    const universe = closingUniverseKey(row);
    byUniverse.set(universe, [...(byUniverse.get(universe) ?? []), row]);
  }
  const closes = new Map<string, T>();
  const setMarks: T[] = [];
  const clearMarks: T[] = [];
  for (const [identity, group] of byIdentity) {
    const close = chooseTrustedClose(group, startsAt);
    if (close) closes.set(identity, close);
    for (const row of group) {
      if (row === close) {
        if (!row.is_closing) setMarks.push(row);
      } else if (isOurClosingMark(row)) {
        clearMarks.push(row);
      }
    }
  }
  const universe = new Map<string, T | null>();
  for (const [key, group] of byUniverse) universe.set(key, chooseTrustedClose(group, startsAt));
  return { closes, identityKeys: [...byIdentity.keys()], setMarks, clearMarks, universe };
}

/** Rows to unmark in the window of a start recovery no longer uses: every mark of ours there. */
export function planClearedMarks<T extends ClosingHistoryRow>(rows: readonly T[]): T[] {
  return rows.filter(isOurClosingMark);
}

/**
 * The UTC days whose saved prices a game's close can lie in: the day of its start, and the day
 * before when it starts in the first 30 minutes of a day.
 */
export function closingDaysForStart(startsAt: string): string[] {
  const start = Date.parse(startsAt);
  const days = new Set([new Date(start).toISOString().slice(0, 10)]);
  days.add(new Date(start - MAX_TRUSTED_PRICE_AGE_MS).toISOString().slice(0, 10));
  return [...days].sort();
}

/**
 * The most the key lists of one request may add to its URL, in encoded bytes. API gateways refuse a
 * URL past about 8 KB, so the key lists keep to half of that (WORK-2026121554).
 */
export const URL_LIST_BUDGET = 4000;

/** The bytes one value adds to an `in` list in a URL, counting the quotes it may get and its comma. */
export function urlListBytes(value: string): number {
  return new URLSearchParams({ v: `"${value}",` }).toString().length - 2;
}

/**
 * Splits items into requests whose key lists stay within the URL budget, with at most `maxCount`
 * items each. An item over the budget on its own is sent alone, so only its request fails.
 */
export function chunkForUrl<T>(
  items: readonly T[],
  bytes: (item: T) => number,
  maxCount: number,
  budget: number = URL_LIST_BUDGET,
): T[][] {
  const chunks: T[][] = [];
  let chunk: T[] = [];
  let used = 0;
  for (const item of items) {
    const size = bytes(item);
    if (chunk.length > 0 && (used + size > budget || chunk.length >= maxCount)) {
      chunks.push(chunk);
      chunk = [];
      used = 0;
    }
    chunk.push(item);
    used += size;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

/** Words for an error about one request: its size, and a key over the budget when it went alone. */
export function urlChunkNote<T>(
  chunk: readonly T[],
  bytes: (item: T) => number,
  budget: number = URL_LIST_BUDGET,
): string {
  const total = chunk.reduce((sum, item) => sum + bytes(item), 0);
  return chunk.length === 1 && total > budget
    ? ` (a single key of ${total} encoded bytes, over the ${budget}-byte limit for one request)`
    : ` (${chunk.length} keys, ${total} encoded bytes)`;
}
