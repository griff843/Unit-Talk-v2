/**
 * Which stored price is the closing price. Grading, the closing marker and the pick audit
 * all use this file, so they cannot disagree.
 */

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
    Number(offer.provider_key === 'sgo' && (offer.idempotency_key ?? '').endsWith(':close')),
    Number(offer.bookmaker_key !== null),
  ];
}

/** The closing price among offers from before the start, or null when only opening prices exist. */
export function pickClosingOffer<T extends ClosingPriceCandidate>(offers: readonly T[]): T | null {
  return (
    offers.filter((offer) => !isProviderOpeningPrice(offer)).sort(compareClosingOffers)[0] ?? null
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
