import type { EventOfferBrowseResult } from './api-client';
import { isMarketTypeId, type MarketTypeId } from './market-types';

/** SGO's full-game points total. It shares this key with a player's points and differs only by naming no player. */
const SGO_POINTS_MARKET_KEY = 'points-all-game-ou';
const GAME_TOTAL_MARKET_TYPE_ID = 'game_total_ou';
const FULL_GAME_SPREAD_IDS: ReadonlySet<string> = new Set(['spread', 'game_spread', 'game_spread_ou']);
const FULL_GAME_TOTAL_IDS: ReadonlySet<string> = new Set(['game_total', GAME_TOTAL_MARKET_TYPE_ID]);
const TEAM_TOTAL_IDS: ReadonlySet<string> = new Set(['team_total', 'team_total_ou']);

type OfferMarketFields = Pick<EventOfferBrowseResult, 'marketTypeId' | 'participantId' | 'providerParticipantId'> &
  Partial<Pick<EventOfferBrowseResult, 'providerMarketKey'>>;

/**
 * The market an offer is really for. The alias table maps SGO's points key to player points for
 * NBA and to player goals for NHL, and has no entry for NFL, so a game total arrives with the
 * wrong market or none. An offer on that key with no player is the game total.
 */
export function resolveOfferMarketTypeId(offer: OfferMarketFields): string | null {
  if (offer.providerMarketKey === SGO_POINTS_MARKET_KEY && !offer.participantId && !offer.providerParticipantId) {
    return GAME_TOTAL_MARKET_TYPE_ID;
  }
  return offer.marketTypeId;
}

/**
 * The form market an offer belongs under, or null when the form has no market for it. An
 * unrecognized market (regulation-only, three-way, first to score) is a different bet, so it is
 * never listed as the full-game spread or total.
 */
export function mapOfferToFormMarketType(offer: OfferMarketFields): MarketTypeId | null {
  const marketTypeId = resolveOfferMarketTypeId(offer)?.toLowerCase() ?? '';
  const namesParticipant = Boolean(offer.participantId || offer.providerParticipantId);
  // A three-way price is a different bet, but the alias table files it with the two-way moneyline.
  if (offer.providerMarketKey?.endsWith('-ml3way')) return null;
  if (isMarketTypeId(marketTypeId)) return marketTypeId;
  if (FULL_GAME_SPREAD_IDS.has(marketTypeId)) return 'spread';
  if (FULL_GAME_TOTAL_IDS.has(marketTypeId)) return 'total';
  if (TEAM_TOTAL_IDS.has(marketTypeId)) return 'team-total';
  // The canonical participantId can be missing when no entity alias exists for the player; the
  // provider's own id still says the offer is for one.
  if (namesParticipant && (marketTypeId === '' || /^player[._]/u.test(marketTypeId))) return 'player-prop';
  return null;
}
