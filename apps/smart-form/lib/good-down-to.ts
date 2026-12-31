import { getMarketTypeFamily, type MarketTypeId } from './market-types';

/** The worst number the capper would still take, from the pick's own side. The line is null for a moneyline. */
export interface GoodDownTo {
  line: number | null;
  odds: number;
}

export interface GoodDownToInput {
  marketType: MarketTypeId;
  direction?: 'over' | 'under';
  line?: number;
  odds: number;
  goodDownToLine?: number;
  goodDownToOdds?: number;
}

function decimalOdds(odds: number): number {
  return odds > 0 ? 1 + odds / 100 : 1 + 100 / -odds;
}

/**
 * The limit saved with the pick, or null when the capper entered none. A half left blank is the
 * pick's own line or odds. Nothing else is ever filled in for the capper.
 */
export function resolveGoodDownTo(pick: GoodDownToInput): GoodDownTo | null {
  const isMoneyline = getMarketTypeFamily(pick.marketType) === 'moneyline';
  const line = isMoneyline ? undefined : pick.goodDownToLine;
  if (line === undefined && pick.goodDownToOdds === undefined) return null;
  return {
    line: isMoneyline ? null : (line ?? pick.line ?? null),
    odds: pick.goodDownToOdds ?? pick.odds,
  };
}

/** Why the limit cannot be used, or null. A limit easier than the pick itself is a typing mistake. */
export function goodDownToProblem(
  pick: GoodDownToInput,
): { field: 'goodDownToLine' | 'goodDownToOdds'; message: string } | null {
  const limit = resolveGoodDownTo(pick);
  if (!limit) return null;
  if (limit.line !== null && pick.line !== undefined && limit.line !== pick.line) {
    // An over wants a lower line. An under, and a spread from its own side, want a higher one.
    const wantsLower = getMarketTypeFamily(pick.marketType) !== 'spread' && pick.direction === 'over';
    const easier = wantsLower ? limit.line < pick.line : limit.line > pick.line;
    return easier
      ? { field: 'goodDownToLine', message: 'This line is better than your pick. Enter the worst line you would still take.' }
      : null;
  }
  return decimalOdds(limit.odds) > decimalOdds(pick.odds)
    ? { field: 'goodDownToOdds', message: 'These odds are better than your pick. Enter the worst odds you would still take.' }
    : null;
}

export function formatGoodDownTo(limit: GoodDownTo, marketType: MarketTypeId): string {
  const signed = (value: number) => (value > 0 ? `+${value}` : String(value));
  if (limit.line === null) return signed(limit.odds);
  const line = getMarketTypeFamily(marketType) === 'spread' ? signed(limit.line) : String(limit.line);
  return `${line} at ${signed(limit.odds)}`;
}
