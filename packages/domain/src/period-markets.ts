/**
 * Bets on part of a game: which part each market names, and the result key that settles it.
 *
 * Results have keys of their own. SGO's raw rows (`points-all-1h-sp`) hold one team's score, which
 * read as a margin or a win would settle a bet wrongly.
 */
export const GAME_PERIODS = ['1h', '2h', '1q', '2q', '3q', '4q', '1p', 'f3', 'f5', 'f7'] as const;
export type GamePeriod = (typeof GAME_PERIODS)[number];
export type PeriodBet = 'moneyline' | 'spread' | 'total';

const RESULT_SUFFIX: Readonly<Record<PeriodBet, string>> = {
  moneyline: 'moneyline_win',
  spread: 'spread_margin',
  total: 'total_points',
};
const BET_BY_MARKET_SUFFIX: Readonly<Record<string, PeriodBet>> = {
  moneyline: 'moneyline',
  spread: 'spread',
  total_ou: 'total',
};

/** `1h_total_ou` is the first half's total. Null for every full-game or unknown market. */
export function parsePeriodMarket(market: string): { period: GamePeriod; bet: PeriodBet } | null {
  const split = market.indexOf('_');
  const period = GAME_PERIODS.find((known) => known === market.slice(0, split));
  const suffix = market.slice(split + 1);
  const bet = Object.hasOwn(BET_BY_MARKET_SUFFIX, suffix) ? BET_BY_MARKET_SUFFIX[suffix] : undefined;
  return period && bet ? { period, bet } : null;
}

/** The part of the game a market covers, as members read it. Null for the whole game. */
export function periodLabel(market: string): string | null {
  const period = parsePeriodMarket(market)?.period;
  if (!period) return null;
  if (period.startsWith('f')) return `First ${period.slice(1)} innings`;
  const part = { h: 'half', q: 'quarter', p: 'period' }[period.slice(1)];
  const nth = { '1': '1st', '2': '2nd', '3': '3rd', '4': '4th' }[period.slice(0, 1)];
  return part && nth ? `${nth} ${part}` : period.toUpperCase();
}

export function periodResultKey(period: GamePeriod, bet: PeriodBet): string {
  return `${period}_${RESULT_SUFFIX[bet]}`;
}
