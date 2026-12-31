export const MARKET_KEY_MAP: Record<string, string> = {
  moneyline: 'moneyline',
  spread: 'spread',
  game_spread: 'spread',
  'game-spread': 'spread',
  total: 'game_total_ou',
  totals: 'game_total_ou',
  game_total: 'game_total_ou',
  'game-total': 'game_total_ou',
  team_total: 'team_total_ou',
  'team-total': 'team_total_ou',
  'player.points': 'points-all-game-ou',
  'player.rebounds': 'rebounds-all-game-ou',
  'player.assists': 'assists-all-game-ou',
  'player.threes': 'threes-all-game-ou',
  'player.3pm': 'threes-all-game-ou',
  'player.steals': 'steals-all-game-ou',
  'player.blocks': 'blocks-all-game-ou',
  'player.turnovers': 'turnovers-all-game-ou',
  'player.points_rebounds_assists': 'pra-all-game-ou',
  'player.pra': 'pra-all-game-ou',
  'player.points_rebounds': 'pr-all-game-ou',
  'player.points_assists': 'pa-all-game-ou',
  'player.rebounds_assists': 'ra-all-game-ou',
  'player.hits': 'batting-hits-all-game-ou',
  'player.home_runs': 'batting-home-runs-all-game-ou',
  'player.rbi': 'batting-rbi-all-game-ou',
  'player.walks': 'batting-walks-all-game-ou',
  'player.total_bases': 'batting-total-bases-all-game-ou',
  'player.pitching_strikeouts': 'pitching-strikeouts-all-game-ou',
  'player.pitching_innings_pitched': 'pitching-innings-all-game-ou',
  'player.singles': 'batting_singles-all-game-ou',
  'player.doubles': 'batting_doubles-all-game-ou',
  'player.triples': 'batting_triples-all-game-ou',
  'player.hits_runs_rbis': 'batting_hits+runs+rbi-all-game-ou',
  'player.earned_runs': 'pitching_earnedRuns-all-game-ou',
  'player.hits_allowed': 'pitching_hits-all-game-ou',
  'player.pitcher_outs': 'pitching_outs-all-game-ou',
  'player.goals': 'goals-all-game-ou',
  // SGO's own names, so the saved pick matches both the results and the closing prices.
  // A form market stays out of this list unless SGO's stat is known to mean the same thing.
  'player.shots': 'shots_onGoal-all-game-ou',
  'player.saves': 'goalie_saves-all-game-ou',
  'player.blocked_shots': 'blocks-all-game-ou',
  'player.passing_yards': 'passing_yards-all-game-ou',
  'player.passing_touchdowns': 'passing_touchdowns-all-game-ou',
  'player.passing_attempts': 'passing_attempts-all-game-ou',
  'player.rushing_yards': 'rushing_yards-all-game-ou',
  'player.rushing_attempts': 'rushing_attempts-all-game-ou',
  'player.receiving_yards': 'receiving_yards-all-game-ou',
  'player.receptions': 'receiving_receptions-all-game-ou',
  // Checked against SGO's results of 11 NFL games (2026-12-27): rush + rec was the sum of the two,
  // and touchdowns leave out the ones a quarterback throws. SGO names thrown and caught
  // interceptions apart; the form's sit with the passing stats, so a defender's stays open.
  // Plain `player.tackles` is absent on purpose: it doesn't say solo or combined, so it is settled by hand.
  'player.rush_rec_yards': 'rushing+receiving_yards-all-game-ou',
  'player.touchdowns': 'touchdowns-all-game-ou',
  'player.interceptions': 'passing_interceptions-all-game-ou',
  'player.solo_tackles': 'defense_soloTackles-all-game-ou',
  'player.assisted_tackles': 'defense_assistedTackles-all-game-ou',
  'player.tackles_assists': 'defense_combinedTackles-all-game-ou',
  // Production's own ids, which a pick on a live price keeps; its alias table misspells both SGO names.
  player_rush_rec_yards_ou: 'rushing+receiving_yards-all-game-ou',
  player_sacks_ou: 'defense_sacks-all-game-ou',
  'player.pim': 'pim-all-game-ou',
  'player.strikeouts': 'batting-strikeouts-all-game-ou',
  'NBA points': 'points-all-game-ou',
  'NBA assists': 'assists-all-game-ou',
  'NBA rebounds': 'rebounds-all-game-ou',
  'NBA steals': 'steals-all-game-ou',
  'NBA blocks': 'blocks-all-game-ou',
  'NBA turnovers': 'turnovers-all-game-ou',
  'NBA PRA': 'pra-all-game-ou',
  'NBA PR': 'pr-all-game-ou',
  'NBA RA': 'ra-all-game-ou',
  'MLB batting hits': 'batting-hits-all-game-ou',
  'MLB batting home runs': 'batting-home-runs-all-game-ou',
  'MLB batting RBI': 'batting-rbi-all-game-ou',
  'MLB batting strikeouts': 'batting-strikeouts-all-game-ou',
  'MLB batting walks': 'batting-walks-all-game-ou',
  'MLB pitching strikeouts': 'pitching-strikeouts-all-game-ou',
  'MLB pitching innings': 'pitching-innings-all-game-ou',
  'NHL goals': 'goals-all-game-ou',
  'NHL shots on goal': 'shots_onGoal-all-game-ou',
  'NHL saves': 'goalie_saves-all-game-ou',
  'NHL penalty minutes': 'pim-all-game-ou',
};

/** Keys that are already in canonical form — pass them through unchanged. */
const CANONICAL_GAME_LINE_KEYS = new Set([
  'moneyline',
  'spread',
  'game_total_ou',
  'team_total_ou',
]);

export function normalizeMarketKey(market: string): string {
  const trimmed = market.trim();

  // Already a canonical key — return as-is (handles SGO-format keys like
  // "turnovers-all-game-ou" or "points-all-game-ou" that arrive from provider_offers).
  if (CANONICAL_GAME_LINE_KEYS.has(trimmed) || trimmed.endsWith('-all-game-ou')) {
    return trimmed;
  }

  const normalizedLookup = MARKET_KEY_MAP[trimmed] ?? MARKET_KEY_MAP[trimmed.toLowerCase()];
  if (normalizedLookup) {
    return normalizedLookup;
  }

  if (/moneyline/i.test(market)) {
    return 'moneyline';
  }

  return MARKET_KEY_MAP[market] ?? market;
}
