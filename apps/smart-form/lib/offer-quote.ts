import type { EventOfferBrowseResult } from './api-client';
import { resolveOfferMarketTypeId } from './offer-market';

/** Older than this, a price is labelled stale (T1_SMART_FORM_LIVE_OFFER_UX_CONTRACT.md §5, State 4). */
export const OFFER_STALE_MINUTES = 30;

export type OfferSide = 'over' | 'under' | 'side';

/** The provider price a ticket was filled from, as it was quoted, so a saved pick can be checked against its source. */
export interface OfferQuote {
  providerKey: string;
  providerMarketKey: string;
  providerParticipantId: string | null;
  snapshotAt: string;
  sportsbookId: string | null;
  marketTypeId: string | null;
  /** The canonical team or player the price is for; null for a game total. */
  participantId: string | null;
  side: OfferSide;
  line: number | null;
  odds: number | null;
}

export function offerOdds(offer: EventOfferBrowseResult, side: OfferSide): number | null {
  return side === 'under' ? offer.underOdds : offer.overOdds;
}

export function buildOfferQuote(offer: EventOfferBrowseResult, side: OfferSide): OfferQuote {
  return {
    providerKey: offer.providerKey,
    providerMarketKey: offer.providerMarketKey,
    providerParticipantId: offer.providerParticipantId,
    snapshotAt: offer.snapshotAt,
    sportsbookId: offer.sportsbookId,
    marketTypeId: resolveOfferMarketTypeId(offer),
    participantId: offer.participantId,
    side,
    line: offer.line,
    odds: offerOdds(offer, side),
  };
}

/** The ticket fields that no longer hold what the source quoted. */
export function editedQuoteFields(
  quote: Pick<OfferQuote, 'line' | 'odds'>,
  ticket: { line?: number | null | undefined; odds?: number | null | undefined },
): Array<'line' | 'odds'> {
  const edited: Array<'line' | 'odds'> = [];
  if ((ticket.line ?? null) !== quote.line) edited.push('line');
  if ((ticket.odds ?? null) !== quote.odds) edited.push('odds');
  return edited;
}

export type RecheckedOffer =
  | { kind: 'unchanged'; offer: EventOfferBrowseResult }
  | { kind: 'moved'; offer: EventOfferBrowseResult }
  | { kind: 'gone' };

/** Finds the price a ticket was filled from in a newly loaded set of offers. */
export function recheckOffer(
  previous: EventOfferBrowseResult,
  side: OfferSide,
  offers: readonly EventOfferBrowseResult[],
): RecheckedOffer {
  const sameBet = offers.filter(
    (offer) =>
      offer.providerKey === previous.providerKey &&
      offer.sportsbookId === previous.sportsbookId &&
      offer.providerMarketKey === previous.providerMarketKey &&
      offer.providerParticipantId === previous.providerParticipantId &&
      offer.participantId === previous.participantId &&
      offerOdds(offer, side) !== null,
  );
  const sameLine = sameBet.find((offer) => offer.line === previous.line);
  if (sameLine) {
    return offerOdds(sameLine, side) === offerOdds(previous, side)
      ? { kind: 'unchanged', offer: sameLine }
      : { kind: 'moved', offer: sameLine };
  }
  const newest = [...sameBet].sort((left, right) => Date.parse(right.snapshotAt) - Date.parse(left.snapshotAt))[0];
  return newest ? { kind: 'moved', offer: newest } : { kind: 'gone' };
}

/** How old one price is. A price whose time can't be read is never shown as current. */
export function describeOfferAge(snapshotAt: string, now: number): { stale: boolean; label: string } {
  const observed = Date.parse(snapshotAt);
  if (Number.isNaN(observed)) return { stale: true, label: 'Stale · time unknown' };
  const minutes = Math.max(0, Math.floor((now - observed) / 60_000));
  const age = minutes < 1 ? 'just now' : minutes < 120 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
  const stale = minutes > OFFER_STALE_MINUTES;
  return { stale, label: stale ? `Stale · ${age}` : age };
}
