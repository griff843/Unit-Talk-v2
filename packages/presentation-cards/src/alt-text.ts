import type {
  PickView,
  RecapSummary,
  PerformanceRow,
  SettlementView,
} from './types.js';
// Math.round matches recap-service; padding is the packet's explicit two-decimal display rule.
export const decimal = (value: number): string =>
  (Math.round(value * 100) / 100).toFixed(2);
export const units = (value: number): string =>
  `${value >= 0 ? '+' : ''}${decimal(value)}u`;
export const percent = (value: number): string =>
  `${value >= 0 ? '+' : ''}${decimal(value)}%`;
export const odds = (value: number): string =>
  `${value > 0 ? '+' : ''}${value}`;
export const recapMetrics = (s: RecapSummary): string[] => [
  s.record,
  units(s.netUnits),
  percent(s.roiPercent),
  `${decimal(s.totalRiskedUnits)}u`,
  String(s.totalPicks),
];
export function pickAlt(p: PickView): string {
  return `${p.synthetic ? 'SYNTHETIC. ' : ''}${p.market === 'parlay' ? 'PARLAY' : p.sport}${p.market !== 'parlay' && p.promotion ? ' ' + p.promotion : ''}: ${p.headline}. ${p.marketLine}. Odds ${odds(p.odds)}. Stake ${p.stakeUnits === null ? 'unknown' : decimal(p.stakeUnits) + 'u'}. ${p.market !== 'parlay' && p.away && p.home ? p.away.name + ' vs ' + p.home.name + '.' : ''}${p.market !== 'parlay' && p.startsAt ? ' ' + p.startsAt + '.' : ''} Capper ${p.capper}.${p.legs ? ' Legs: ' + p.legs.join('; ') + '.' : ''}`;
}
export function settlementAlt(s: SettlementView): string {
  return `${s.result.toUpperCase()}. ${units(s.profitLossUnits)}.${s.result === 'correction' ? ` Prior ${s.priorResult}; corrected ${s.correctedResult}.` : ''} ${pickAlt(s.pick)}`;
}
export function recapAlt(
  s: RecapSummary,
  start: number,
  end: number,
  page: number,
  pages: number,
): string {
  const m = recapMetrics(s);
  return (
    `${s.sampleContext}. ${s.period} ${s.window.label}. ${s.windowDescription}. Record ${m[0]}; net ${m[1]}; ROI ${m[2]}; risked ${m[3]}; count ${m[4]}; settled ${s.settledCount}; known stake ${s.knownStakeCount}; unknown stake ${s.unknownStakeCount}. Page ${page}/${pages}. ` +
    s.picks
      .slice(start, end)
      .map(
        (p, i) =>
          `${start + i + 1}. ${p.selection}${p.market ? '; ' + p.market : ''}; ${p.result}; ${p.profitLossUnits === null ? 'units unknown' : units(p.profitLossUnits)}.`,
      )
      .join(' ')
  );
}
export const performanceAlt = (row: PerformanceRow): string =>
  `${row.name}: record ${row.record}; units ${units(row.units)}; ROI ${percent(row.roiPercent)}; count ${row.sampleSize}.`;
