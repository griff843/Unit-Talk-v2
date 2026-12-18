import { normalizeMarketKey } from '@unit-talk/domain';

/** Words a full-game moneyline may be written with, besides a sport. */
const FULL_GAME_MONEYLINE_WORDS = new Set([
  'moneyline', 'full', 'game', 'match',
  'nba', 'wnba', 'nfl', 'mlb', 'nhl', 'ncaab', 'ncaaf', 'mma', 'soccer', 'tennis',
]);

/**
 * WORK-2026121511: the market key of a pick.
 *
 * The shared `normalizeMarketKey` decides every name. It also calls any name containing
 * "moneyline" a `moneyline`, so a bet on part of a game would be saved, shown and settled
 * as a full-game bet. That one answer is checked here: unless the name says nothing but a
 * full-game moneyline, the pick keeps its own name, as period spreads and totals do.
 *
 * An allowlist, because the ways to name part of a game (`1h`, `Q1`, `first five`,
 * `regulation`, `3-way`) have no end.
 */
export function normalizePickMarketKey(market: string): string {
  const key = normalizeMarketKey(market);
  if (key !== 'moneyline') return key;
  const words = market.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.every((word) => FULL_GAME_MONEYLINE_WORDS.has(word)) ? key : market;
}
