import type { CachedArt } from './asset.js';
import type { RightsPolicy, RightsStatus } from './art-rights.js';
import type { LayoutBox } from './layout.js';
import type { BrandedTeam } from './team-logos.js';
export interface Team {
  id: string;
  abbreviation: string;
  name: string;
  art?: CachedArt;
}
export type Market =
  | 'player-prop'
  | 'moneyline'
  | 'spread'
  | 'game-total'
  | 'team-total'
  | 'fighter-moneyline'
  | 'individual-moneyline'
  | 'parlay';
export interface PickView {
  id: string;
  sport: string;
  league?: string;
  promotion?: string;
  participantId: string;
  headline: string;
  market: Market;
  marketLine: string;
  odds: number;
  stakeUnits: number | null;
  capper: string;
  away?: Team;
  home?: Team;
  pickedSide?: 'away' | 'home';
  startsAt?: string;
  individual?: boolean;
  art?: CachedArt;
  legs?: readonly string[];
  synthetic?: boolean;
}
export type Outcome = 'win' | 'loss' | 'push' | 'void' | 'correction';
export interface SettlementView {
  pick: PickView;
  result: Outcome;
  profitLossUnits: number;
  priorResult?: Exclude<Outcome, 'correction'>;
  correctedResult?: Exclude<Outcome, 'correction'>;
}
/** Display projection: canonical API summaries are structurally assignable; extra source metrics are never read. */
export interface RecapPickLine {
  stakeUnits?: number | null;
  odds?: number | null;
  selection: string;
  market?: string;
  result: 'win' | 'loss' | 'push';
  profitLossUnits: number | null;
  sport: string | null;
  submittedBy: string;
}
export interface RecapSummary {
  period: 'daily' | 'weekly' | 'monthly';
  window: { startsAt: string; endsAt: string; label: string };
  settledCount: number;
  knownStakeCount: number;
  unknownStakeCount: number;
  wins: number;
  losses: number;
  pushes: number;
  record: string;
  netUnits: number;
  roiPercent: number;
  totalRiskedUnits: number;
  totalPicks: number;
  windowDescription: string;
  sampleContext: string;
  topPlay: {
    pickId: string;
    market: string;
    selection: string;
    submittedBy: string;
    stakeUnits: number | null;
    odds: number | null;
    result: 'win' | 'loss' | 'push';
    profitLossUnits: number;
    sport: string | null;
  };
  picks: readonly RecapPickLine[];
}
export interface PerformanceRow {
  name: string;
  record: string;
  units: number;
  roiPercent: number;
  sampleSize: number;
}
export interface TemplateContext {
  rightsPolicy: RightsPolicy;
  scope?: string;
  leagueLogos?: Readonly<Record<string, CachedArt>>;
  fontCss?: string;
}
export interface Card {
  svg: string;
  width: number;
  height: number;
  altText: string;
  rightsPolicy: RightsPolicy;
  assets: readonly { participantId: string; rightsStatus: RightsStatus }[];
  boxes: readonly LayoutBox[];
  templateId: string;
  templateVersion: string;
}
/** Everything the official pick card shows. Values come from the queued pick, teams from the checked list. */
export interface OfficialPickView {
  league: string;
  market: 'moneyline' | 'spread' | 'game-total' | 'team-total' | 'player-prop';
  /** Such as "1st half". Absent for the full game. */
  period?: string;
  /** The saved team or player name. Shown when the team is not known by id, and always for a player. */
  name: string;
  side?: 'over' | 'under';
  line?: number;
  stat?: string;
  odds: number;
  stakeUnits: number;
  capper: string;
  /** The picked team, or the player's team. Set only when it is known by id. */
  team?: BrandedTeam;
  away?: BrandedTeam;
  home?: BrandedTeam;
  /** The saved matchup text, used only when the teams are not known. */
  matchup?: string;
  /** When the game starts, as a full time with its zone. Anything else is left off the card. */
  startsAt?: string;
}
