import {
  pickCard,
  settlementCard,
  recapCard,
  capperCard,
  leaderboardCard,
} from './templates.js';
import type {
  PickView,
  SettlementView,
  RecapSummary,
  PerformanceRow,
  TemplateContext,
  Card,
} from './types.js';
export const basePick: PickView = {
  id: 'fde5860a',
  sport: 'NBA',
  participantId: '1628369',
  headline: 'Jayson Tatum',
  market: 'player-prop',
  marketLine: 'Rebounds · Over 7.5',
  odds: -150,
  stakeUnits: 3,
  capper: 'Griff843',
  away: { id: 'bos', abbreviation: 'BOS', name: 'Boston Celtics' },
  home: { id: 'det', abbreviation: 'DET', name: 'Detroit Pistons' },
};
export const pickFixtures: readonly PickView[] = [
  basePick,
  {
    ...basePick,
    id: '8a095b43',
    sport: 'NCAAF',
    participantId: 'uga',
    headline: 'University of Georgia',
    market: 'moneyline',
    marketLine: 'Moneyline',
    odds: -340,
    stakeUnits: 4,
    away: { id: 'txst', abbreviation: 'TXST', name: 'Texas State University' },
    home: { id: 'uga', abbreviation: 'UGA', name: 'University of Georgia' },
    pickedSide: 'home',
  },
  {
    ...basePick,
    id: '4287b279',
    sport: 'MMA',
    promotion: 'UFC',
    participantId: '4285679',
    headline: 'Israel Adesanya',
    market: 'fighter-moneyline',
    marketLine: 'Moneyline',
    odds: -175,
    stakeUnits: 2,
    away: { id: '4285679', abbreviation: 'ADESANYA', name: 'Israel Adesanya' },
    home: { id: 'koplov', abbreviation: 'KOPLOV', name: 'Koplov' },
    individual: true,
    pickedSide: 'away',
  },
  {
    ...basePick,
    id: 'team-total-synthetic',
    sport: 'NHL',
    participantId: 'utah',
    headline: 'Utah Hockey Club',
    market: 'team-total',
    marketLine: 'Team total · Over 3.5',
    away: { id: 'utah', abbreviation: 'UTA', name: 'Utah Hockey Club' },
    home: { id: 'opponent', abbreviation: 'OPP', name: 'Synthetic opponent' },
    synthetic: true,
  },
  {
    ...basePick,
    id: 'long-team-synthetic',
    sport: 'NCAAF',
    participantId: 'long',
    headline: 'A'.repeat(40),
    market: 'spread',
    marketLine: 'Spread −2.5',
    away: {
      id: 'synthetic-ncaaf',
      abbreviation: 'SYN',
      name: 'Synthetic State University',
    },
    home: { id: 'long', abbreviation: 'LONGTEAMNAME', name: 'A'.repeat(40) },
    pickedSide: 'home',
    synthetic: true,
  },
  {
    ...basePick,
    id: 'long-player-synthetic',
    participantId: 'long-player-synthetic',
    headline: 'A'.repeat(32),
    synthetic: true,
  },
  {
    ...basePick,
    id: 'game-total-synthetic',
    participantId: 'game-total-synthetic',
    market: 'game-total',
    headline: 'Boston vs Detroit',
    marketLine: 'Game total · Over 215.5',
    synthetic: true,
  },
  {
    ...basePick,
    id: 'individual-synthetic',
    participantId: 'individual-synthetic',
    sport: 'TENNIS',
    individual: true,
    market: 'individual-moneyline',
    headline: 'Individual athlete',
    away: {
      id: 'individual-synthetic',
      abbreviation: 'ATHLETE',
      name: 'Individual athlete',
    },
    home: {
      id: 'tennis-opponent',
      abbreviation: 'OPPONENT',
      name: 'Synthetic tennis opponent',
    },
    marketLine: 'Moneyline',
    synthetic: true,
  },
  ...[3, 8].map((count) => ({
    odds: basePick.odds,
    stakeUnits: basePick.stakeUnits,
    capper: basePick.capper,
    id: `parlay-${count}-synthetic`,
    sport: 'PARLAY',
    participantId: `parlay-${count}-synthetic`,
    headline: `${count}-leg parlay`,
    market: 'parlay' as const,
    marketLine: 'Parlay · legs below',
    legs: Array.from(
      { length: count },
      (_, i) => `Synthetic selection ${i + 1} · Moneyline`,
    ),
    synthetic: true,
  })),
];
export const settlementFixtures: readonly SettlementView[] = [
  {
    pick: {
      ...basePick,
      id: '4570e686',
      sport: 'NFL',
      participantId: 'lar',
      headline: 'Los Angeles Rams',
      market: 'spread',
      marketLine: 'Spread −2.5',
      odds: -175,
      stakeUnits: 3,
      away: { id: 'lar', abbreviation: 'LAR', name: 'Los Angeles Rams' },
      home: { id: 'was', abbreviation: 'WAS', name: 'Washington Commanders' },
    },
    result: 'win',
    profitLossUnits: 1.71,
  },
  {
    pick: {
      ...basePick,
      id: '9181042a',
      sport: 'NCAAF',
      participantId: 'mia',
      headline: 'University of Miami (Florida)',
      market: 'moneyline',
      marketLine: 'Moneyline',
      odds: -150,
      stakeUnits: 3,
      away: {
        id: 'wake',
        abbreviation: 'WAKE',
        name: 'Wake Forest University',
      },
      home: {
        id: 'mia',
        abbreviation: 'MIA',
        name: 'University of Miami (Florida)',
      },
    },
    result: 'loss',
    profitLossUnits: -3,
  },
  ...(['push', 'void', 'correction'] as const).map((result) => ({
    pick: { ...basePick, id: `${result}-synthetic`, synthetic: true },
    result,
    profitLossUnits: 0,
    ...(result === 'correction'
      ? { priorResult: 'win' as const, correctedResult: 'push' as const }
      : {}),
  })),
];
const sampleContext = 'LAYOUT SAMPLE · TRACK ONLY ROWS · NOT A MEMBER RECAP';
export function recapFixture(
  period: RecapSummary['period'],
  count: number,
): RecapSummary {
  return {
    period,
    window: {
      startsAt: '2026-12-05T00:00:00Z',
      endsAt: '2026-12-06T00:00:00Z',
      label:
        period === 'daily' ? '2026-12-05 UTC' : 'Synthetic pagination sample',
    },
    settledCount: count,
    knownStakeCount: count,
    unknownStakeCount: 0,
    wins: 4,
    losses: 5,
    pushes: 0,
    record: '4–5',
    netUnits: -1.94,
    roiPercent: -12.93,
    totalRiskedUnits: 15,
    totalPicks: count,
    windowDescription: 'UTC settled window',
    sampleContext:
      period === 'daily' ? sampleContext : 'SYNTHETIC · LAYOUT SAMPLE',
    topPlay: {
      pickId: 'sample',
      market: 'Moneyline',
      selection: 'Layout sample',
      submittedBy: 'Sample',
      stakeUnits: 3,
      odds: -175,
      result: 'win',
      profitLossUnits: 1.71,
      sport: 'NFL',
    },
    picks: Array.from({ length: count }, (_, i) => ({
      selection: `${i + 1}: Synthetic selection`,
      market: 'Moneyline',
      result: i % 2 ? 'loss' : 'win',
      profitLossUnits: i % 2 ? -3 : 1.71,
      sport: 'NFL',
      submittedBy: 'Sample',
      stakeUnits: 3,
      odds: -175,
    })),
  };
}
// Real Track Only layout rows from the supplied prototype; these are never a member recap.
const dailyRows = [
  ['NFL', 'Lions −3', -210, 3, 'win', 1.43, 'Spread'],
  ['NFL', 'Rams −2.5', -175, 3, 'win', 1.71, 'Spread'],
  ['NBA', 'Jayson Tatum Assists O 6.5', -125, 3, 'loss', -3, 'Player prop'],
  ['NHL', 'Senators @ Sabres O 6.5', -125, 1, 'loss', -1, 'Total'],
  ['NHL', 'Oilers Over 4.5 (team total)', 102, 1, 'loss', -1, 'Team total'],
  ['NCAAF', 'Oregon @ Michigan State O 30.5', -115, 1, 'win', 0.87, 'Total'],
  ['NHL', 'Devils Over 3.5 (team total)', 105, 1, 'win', 1.05, 'Team total'],
  ['NFL', 'Giants Under 19.5 (team total)', 105, 1, 'loss', -1, 'Team total'],
  ['NHL', 'Canadiens Over 3.5 (team total)', 105, 1, 'loss', -1, 'Team total'],
] as const;
const weekly = recapFixture('weekly', 43),
  monthly = recapFixture('monthly', 47);
export const recapFixtures: readonly RecapSummary[] = [
  {
    ...recapFixture('daily', 9),
    picks: dailyRows.map(
      ([
        sport,
        selection,
        odds,
        stakeUnits,
        result,
        profitLossUnits,
        market,
      ]) => ({
        sport,
        selection,
        odds,
        stakeUnits,
        result,
        profitLossUnits,
        market,
        submittedBy: 'Griff843',
      }),
    ),
  },
  {
    ...weekly,
    wins: 22,
    losses: 21,
    record: '22–21',
    netUnits: -25.38,
    totalRiskedUnits: 129,
    roiPercent: -19.6744186,
  },
  {
    ...monthly,
    wins: 24,
    losses: 23,
    record: '24–23',
    unknownStakeCount: 2,
    knownStakeCount: 45,
    netUnits: -26.67,
    totalRiskedUnits: 135,
    roiPercent: -19.7555556,
    picks: monthly.picks.map((p, i) =>
      i >= 45 ? { ...p, stakeUnits: null, profitLossUnits: null } : p,
    ),
  },
];
export const performanceFixture: PerformanceRow = {
  name: 'Sample Capper',
  record: '24–16',
  units: 7.12,
  roiPercent: 8.9,
  sampleSize: 40,
};
export interface Fixture {
  id: string;
  build: (ctx: TemplateContext) => Card[];
  input: unknown;
}
export function fixtureMatrix(
  picks: readonly PickView[] = pickFixtures,
  settlements: readonly SettlementView[] = settlementFixtures,
): Fixture[] {
  return [
    ...picks.map((p) => ({
      id: `pick-${p.id}`,
      input: p,
      build: (ctx: TemplateContext) => [pickCard(p, ctx)],
    })),
    ...settlements.map((s) => ({
      id: `settlement-${s.pick.id}`,
      input: s,
      build: (ctx: TemplateContext) => [settlementCard(s, ctx)],
    })),
    ...recapFixtures.map((s) => ({
      id: `recap-${s.period}`,
      input: s,
      build: (ctx: TemplateContext) => recapCard(s, ctx) ?? [],
    })),
    {
      id: 'capper',
      input: performanceFixture,
      build: (ctx) => [capperCard(performanceFixture, ctx)],
    },
    {
      id: 'leaderboard',
      input: performanceFixture,
      build: (ctx) =>
        leaderboardCard(
          Array.from({ length: 9 }, (_, i) => ({
            ...performanceFixture,
            name: `Sample ${i + 1}`,
          })),
          ctx,
        ),
    },
  ];
}
