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
