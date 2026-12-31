/**
 * Player stats whose alias table rows include an old SGO name that sorts first, so the table
 * alone answers with a name SGO no longer sends. This is the name on its prices and results.
 */
export const LIVE_SGO_KEY_BY_MARKET_TYPE_ID: Readonly<Record<string, string>> = {
  player_fgm_ou: 'fieldGoalsMade-all-game-ou',
  player_ftm_ou: 'freeThrowsMade-all-game-ou',
  player_minutes_ou: 'minutesPlayed-all-game-ou',
  player_plus_minus_ou: 'plusMinus-all-game-ou',
  player_goals_against_ou: 'goalie_goalsAgainst-all-game-ou',
};

/**
 * Picks whose saved `market_type_id` can't be used to find their closing price. NHL Points
 * (goals + assists) is saved with the basketball id `player_points_ou`, taken from the stat
 * name, and SGO's `points` means goals in hockey. NHL Goals is saved with no id at all.
 */
const CLOSING_PRICE_MARKET_KEYS: Readonly<Record<string, string>> = {
  player_hockey_points_ou: 'player_hockey_points_ou',
  'goals-all-game-ou': 'player_goals_ou',
};

/**
 * How to find SGO's name for a pick's market. The ingestor asks SGO for a closing price under this
 * name and closing-line value looks it up again, so both must use the same steps.
 */
export function closingPriceMarketNames(
  market: string,
  marketTypeId: string | null | undefined,
): {
  /** The market's own type, when it is known. */
  canonical: string;
  /** SGO's name, when the alias table would give an old one. */
  live: string | null;
  /** The names to try in the alias table, in order. When none is there, the market is its own name. */
  aliases: string[];
} {
  const canonical = CLOSING_PRICE_MARKET_KEYS[market] ?? marketTypeId ?? market;
  return {
    canonical,
    live: LIVE_SGO_KEY_BY_MARKET_TYPE_ID[canonical] ?? null,
    aliases: canonical === market ? [canonical] : [canonical, market],
  };
}
