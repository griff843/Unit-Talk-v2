import type { EventOfferBrowseResult } from './api-client';
import { isMarketTypeId, type MarketTypeId } from './market-types';

/** SGO's full-game points total. It shares this key with a player's points and differs only by naming no player. */
const SGO_POINTS_MARKET_KEY = 'points-all-game-ou';
const GAME_TOTAL_MARKET_TYPE_ID = 'game_total_ou';
const FULL_GAME_SPREAD_IDS: ReadonlySet<string> = new Set(['spread', 'game_spread', 'game_spread_ou']);
const FULL_GAME_TOTAL_IDS: ReadonlySet<string> = new Set(['game_total', GAME_TOTAL_MARKET_TYPE_ID]);
const TEAM_TOTAL_IDS: ReadonlySet<string> = new Set(['team_total', 'team_total_ou']);

/**
 * The stat a player market is for, where the form's keyword match finds none or finds another stat
 * ("blocks_steals" contains "steals"). Names match the stat catalog where it has one. Keyed by the
 * exact ids in production's market_types.
 */
const PLAYER_STAT_BY_MARKET_TYPE_ID: ReadonlyMap<string, string> = new Map([
  ['player_3pm_ou', 'Threes'],
  ['player_pts_asts_ou', 'Points + Assists'],
  ['player_blocks_steals_ou', 'Blocks + Steals'],
  ['player_fgm_ou', 'Field Goals Made'],
  ['player_fga_ou', 'Field Goals Attempted'],
  ['player_ftm_ou', 'Free Throws Made'],
  ['player_fta_ou', 'Free Throws Attempted'],
  ['player_2pm_ou', 'Two Pointers Made'],
  ['player_2pa_ou', 'Two Pointers Attempted'],
  ['player_3pa_ou', 'Three Pointers Attempted'],
  ['player_minutes_ou', 'Minutes Played'],
  ['player_plus_minus_ou', 'Plus Minus'],
  ['player_fantasy_score_ou', 'Fantasy Score'],
  ['player_shots_ou', 'Shots on Goal'],
  ['player_goals_against_ou', 'Goals Against'],
  ['player_save_pct_ou', 'Save Percentage'],
  ['player_pp_points_ou', 'Power Play Points'],
  ['player_faceoffs_won_ou', 'Faceoffs Won'],
  ['player_passing_tds_ou', 'Passing Touchdowns'],
  ['player_sacks_ou', 'Sacks'],
  ['player_batting_stolen_bases_ou', 'Stolen Bases'],
  ['player_pitching_walks_ou', 'Pitching Walks'],
  ['player_pitching_pitches_thrown_ou', 'Pitches Thrown'],
]);

export function exactPlayerStat(marketTypeId: string | null | undefined): string | undefined {
  return PLAYER_STAT_BY_MARKET_TYPE_ID.get(marketTypeId?.toLowerCase() ?? '');
}

/** SGO writes the period into its key: `points+rebounds+assists-all-1h-ou` is a first-half bet. */
const isPartOfGame = (providerMarketKey: string) =>
  /-all-[^-]+-[^-]+$/u.test(providerMarketKey) && !/-all-game-[^-]+$/u.test(providerMarketKey);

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
  if (namesParticipant && offer.providerMarketKey) {
    // The form has no part-of-game player markets, but the alias table files some with the full game.
    if (isPartOfGame(offer.providerMarketKey)) return null;
    // A stat the alias table doesn't know ("offensiveRebounds") would be saved as one it does.
    if (marketTypeId === '') return null;
  }
  if (namesParticipant && (marketTypeId === '' || /^player[._]/u.test(marketTypeId))) return 'player-prop';
  return null;
}
