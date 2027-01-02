import type { CatalogData } from './catalog';
import type { BrowseSearchResult, EventOffersState } from './api-client';
export { mapOfferToFormMarketType, resolveOfferMarketTypeId } from './offer-market';
import { formatTimeInEST } from './betting-utils';
import { exactPlayerStat } from './offer-market';
import { editedQuoteFields, type OfferQuote } from './offer-quote';
import type { BetFormValues } from './form-schema';
import { resolveBreakdown } from './breakdown';
import { resolveGoodDownTo } from './good-down-to';
import type { SubmitPickPayload } from './api-client';
import type {
  CanonicalParticipantResolution,
  ManualPlayerCoverageGap,
  SmartFormDistributionMode,
  SmartFormParticipantResolution,
} from '@unit-talk/contracts';
// Type-only on purpose: the contracts index uses NodeNext `.js` specifiers that the Next.js
// bundler cannot resolve, so a runtime import breaks `next build`. The annotation below binds
// the client value to the contract constant at compile time, and form-utils.test.ts asserts
// runtime equality against the real contract export.
import type {
  ManualPlayerCandidate,
  manualPlayerConfirmationRequiredCode,
  manualPlayerProvenance,
  manualPlayerReason,
} from '@unit-talk/contracts';
import {
  getMarketTypeFamily,
  getSupportedMarketTypesForSport,
  isMarketTypeId,
  type MarketTypeId,
} from './market-types';

const easternDateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function easternDateIso(now: Date): string {
  const parts = easternDateFormatter.formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

/**
 * Who a search result belongs to: a player's team, or a team's opponent. The game and its start
 * time are shown once, on their own line. The API's `contextLabel` is not used here because it
 * formats the game's date as a time, so every game read "12:00 AM".
 */
export function describeSearchResultContext(result: BrowseSearchResult): string | null {
  if (result.resultType === 'player') return result.teamName ?? 'Team not listed';
  if (result.resultType !== 'team') return null;
  const isTeam = (team: BrowseSearchResult['matchup']['teams'][number]) =>
    team.teamId === result.participantId || team.participantId === result.participantId;
  const opponent = result.matchup.teams.some(isTeam)
    ? result.matchup.teams.find((team) => !isTeam(team))
    : undefined;
  return opponent ? `vs ${opponent.displayName}` : null;
}

export interface SubmissionContext {
  submissionMode?: 'live-offer' | 'manual';
  eventId?: string | null;
  leagueId?: string | null;
  teamId?: string | null;
  playerId?: string | null;
  /** The picked side is a person: `values.team` and `teamId` are saved as the player. */
  pickedSideIsPlayer?: boolean;
  canonicalMarketTypeId?: string | null;
  sportsbookId?: string | null;
  manualOverrideFields?: string[];
  /** The price the ticket was filled from, as quoted. Edits to the ticket never change it. */
  selectedOffer?: OfferQuote | null;
  distributionMode?: SmartFormDistributionMode;
  participantResolution?: SmartFormParticipantResolution;
  /**
   * WORK-2026110802: set only when the player is a manual entry beside
   * canonical teams. Recorded on metadata so the persisted pick says how its
   * player was identified; the API requires it beside `manualPlayer`.
   */
  playerProvenance?: typeof MANUAL_PLAYER_PROVENANCE | null;
}

export function getMarketTypesForSport(
  catalog: CatalogData,
  sportId: string,
): MarketTypeId[] {
  const sport = catalog.sports.find((s) => s.id === sportId);
  return getSupportedMarketTypesForSport(sportId, sport?.marketTypes ?? []);
}

export function getStatTypesForSport(
  catalog: CatalogData,
  sportId: string,
): string[] {
  const sport = catalog.sports.find((s) => s.id === sportId);
  // The database still lists plain "Tackles" for the NFL, which doesn't say solo or combined.
  return (sport?.statTypes ?? []).filter((stat) => sportId !== 'NFL' || stat !== 'Tackles');
}

/**
 * Calculates potential profit (not total payout) from American odds + units.
 * Returns null if inputs are invalid.
 */
export function calcPayout(units: number, odds: number): number | null {
  if (!units || !odds || units <= 0) return null;
  if (odds >= 100) return units * (odds / 100);
  if (odds <= -100) return units * (100 / Math.abs(odds));
  return null;
}

export function buildSelectionString(values: BetFormValues): string {
  const { marketType, playerName, statType, direction, line, team } = values;
  const marketFamily = getMarketTypeFamily(marketType);

  if (marketFamily === 'player-prop') {
    const dirLabel = direction === 'over' ? 'O' : direction === 'under' ? 'U' : '';
    const parts = [playerName, statType, dirLabel, line !== undefined ? String(line) : ''];
    return parts.filter(Boolean).join(' ');
  }

  if (marketFamily === 'moneyline') {
    return team ?? '';
  }

  if (marketFamily === 'spread') {
    const parts = [team, line !== undefined ? (line > 0 ? `+${line}` : String(line)) : ''];
    return parts.filter(Boolean).join(' ');
  }

  if (marketFamily === 'team-total') {
    const dirLabel = direction === 'over' ? 'Over' : direction === 'under' ? 'Under' : '';
    const parts = [team, dirLabel, line !== undefined ? String(line) : ''];
    return parts.filter(Boolean).join(' ');
  }

  if (marketFamily === 'total') {
    const dirLabel = values.direction === 'over' ? 'O' : values.direction === 'under' ? 'U' : '';
    return [dirLabel, line !== undefined ? String(line) : ''].filter(Boolean).join(' ');
  }

  return '';
}

export function inferStatTypeFromMarketTypeId(
  marketTypeId: string | null | undefined,
  marketDisplayName?: string | null,
): string | undefined {
  const exact = exactPlayerStat(marketTypeId);
  if (exact) return exact;
  const marketKey = marketTypeId?.toLowerCase() ?? marketDisplayName?.toLowerCase() ?? '';
  if (
    marketKey.includes('points + assists') ||
    marketKey.includes('points_assists') ||
    marketKey.includes('pa-') ||
    marketKey.includes('pa-all-game-ou')
  ) {
    return 'Points + Assists';
  }
  if (
    marketKey.includes('points + rebounds + assists') ||
    marketKey.includes('points_rebounds_assists') ||
    marketKey.includes('pra')
  ) {
    return 'Points + Rebounds + Assists';
  }
  if (
    marketKey.includes('points + rebounds') ||
    marketKey.includes('points_rebounds') ||
    marketKey.includes('pts_rebs') ||
    marketKey.includes('pr-') ||
    marketKey.includes('pr-all-game-ou')
  ) {
    return 'Points + Rebounds';
  }
  if (
    marketKey.includes('rebounds + assists') ||
    marketKey.includes('rebounds_assists') ||
    marketKey.includes('rebs_asts') ||
    marketKey.includes('ra-') ||
    marketKey.includes('ra-all-game-ou')
  ) {
    return 'Rebounds + Assists';
  }
  if (marketKey.includes('pitcher_outs') || marketKey.includes('pitching_outs') || marketKey.includes('pitching-outs')) {
    return 'Pitcher Outs';
  }
  if (marketKey.includes('innings') || marketKey.includes('innings_pitched')) {
    return 'Pitching Innings Pitched';
  }
  if (marketKey.includes('strikeouts')) {
    return marketKey.includes('pitch') ? 'Pitching Strikeouts' : 'Strikeouts';
  }
  if (marketKey.includes('earned runs') || marketKey.includes('earned_runs')) {
    return 'Earned Runs';
  }
  if (marketKey.includes('hits + runs + rbis') || marketKey.includes('hits_runs_rbis') || marketKey.includes('hrr')) {
    return 'Hits + Runs + RBIs';
  }
  if (marketKey.includes('hits allowed') || marketKey.includes('hits_allowed')) {
    return 'Hits Allowed';
  }
  if (marketKey.includes('double_double')) return 'Double-Double';
  if (marketKey.includes('triple_double')) return 'Triple-Double';
  if (
    marketKey.includes('singles') ||
    marketKey.includes('batter_singles') ||
    marketKey.includes('player_singles')
  ) {
    return 'Singles';
  }
  if (
    marketKey.includes('doubles') ||
    marketKey.includes('batter_doubles') ||
    marketKey.includes('player_doubles')
  ) {
    return 'Doubles';
  }
  if (
    marketKey.includes('triples') ||
    marketKey.includes('batter_triples') ||
    marketKey.includes('player_triples')
  ) {
    return 'Triples';
  }
  if (marketKey.includes('home runs') || marketKey.includes('home_runs')) {
    return 'Home Runs';
  }
  if (marketKey.includes('total bases') || marketKey.includes('total_bases')) {
    return 'Total Bases';
  }
  if (marketKey.includes('walks')) {
    return 'Walks';
  }
  if (marketKey.includes('rbi')) {
    return 'RBI';
  }
  if (marketKey.includes('hits')) {
    return 'Hits';
  }
  if (marketKey.includes('points')) {
    return 'Points';
  }
  if (marketKey.includes('rebounds')) {
    return 'Rebounds';
  }
  if (marketKey.includes('assists')) {
    return 'Assists';
  }
  if (marketKey.includes('threes') || marketKey.includes('3pt')) {
    return 'Threes';
  }
  if (marketKey.includes('steals')) {
    return 'Steals';
  }
  if (marketKey.includes('blocks')) {
    return 'Blocks';
  }
  if (marketKey.includes('turnovers')) {
    return 'Turnovers';
  }
  if (
    marketKey.includes('shots on goal') ||
    marketKey.includes('shots_on_goal') ||
    marketKey.includes('sog')
  ) {
    return 'Shots on Goal';
  }
  if (marketKey.includes('saves')) {
    return 'Saves';
  }
  if (marketKey.includes('goals')) {
    return 'Goals';
  }
  if (marketKey.includes('blocked shots') || marketKey.includes('blocked_shots')) {
    return 'Blocked Shots';
  }
  if (marketKey.includes('passing yards') || marketKey.includes('passing_yards')) {
    return 'Passing Yards';
  }
  if (marketKey.includes('passing touchdowns') || marketKey.includes('passing_touchdowns') || marketKey.includes('pass_tds')) {
    return 'Passing Touchdowns';
  }
  if (marketKey.includes('passing attempts') || marketKey.includes('passing_attempts') || marketKey.includes('pass_attempts')) {
    return 'Passing Attempts';
  }
  if (marketKey.includes('rushing yards') || marketKey.includes('rushing_yards')) {
    return 'Rushing Yards';
  }
  if (marketKey.includes('rushing attempts') || marketKey.includes('rushing_attempts') || marketKey.includes('rush_attempts')) {
    return 'Rushing Attempts';
  }
  if (
    marketKey.includes('rush + rec') ||
    marketKey.includes('rush_rec') ||
    marketKey.includes('rushing + receiving')
  ) {
    return 'Rush + Rec Yards';
  }
  if (marketKey.includes('receiving yards') || marketKey.includes('receiving_yards')) {
    return 'Receiving Yards';
  }
  if (marketKey.includes('receptions')) {
    return 'Receptions';
  }
  if (marketKey.includes('interceptions')) {
    return 'Interceptions';
  }
  if (marketKey.includes('touchdowns')) {
    return 'Touchdowns';
  }
  if (marketKey.includes('tackles')) {
    return 'Tackles';
  }
  return undefined;
}

export function resolveSportsbookId(catalog: CatalogData, sportsbookValue: string | undefined): string | null {
  if (!sportsbookValue) {
    return null;
  }

  const exactId = catalog.sportsbooks.find((sportsbook) => sportsbook.id === sportsbookValue);
  if (exactId) {
    return exactId.id;
  }

  const byName = catalog.sportsbooks.find(
    (sportsbook) => sportsbook.name.toLowerCase() === sportsbookValue.toLowerCase(),
  );
  return byName?.id ?? null;
}

export function buildSubmissionPayload(
  values: BetFormValues,
  context: SubmissionContext = {},
): SubmitPickPayload {
  const market = resolveSubmissionMarketKey(values, context);
  const selection = buildSelectionString(values);
  const trustScore = values.capperConviction * 10;

  // UTV2-1379: capperConviction=10 maps to confidence=1.0 exactly, which fails
  // the strict confidence<1 guard downstream (domain-analysis-service.ts,
  // submission-service.ts) and silently skips domainAnalysis entirely for
  // max-conviction picks. Cap at 0.99 — the capper's displayed conviction
  // stays 10/10 (capperConviction field, unchanged); only the internal
  // probability-like confidence value is capped below 1.0. No fake certainty:
  // 0.99 is still an honest "very high but not absolute" probability, not a
  // rounding trick.
  const confidence = values.capperConviction >= 10 ? 0.99 : values.capperConviction / 10;

  // WORK-2026110802: a manual player is a manual field. Recording it here keeps
  // `manualEntry`/`manualOverrideFields` consistent with `playerProvenance` (the API stamps the
  // same labels authoritatively; this is what the request says before it does).
  const manualOverrideFields = [
    ...new Set([
      ...(context.manualOverrideFields ?? []).filter((field) => field !== 'player'),
      ...(context.playerProvenance ? ['player'] : []),
      ...(context.selectedOffer
        ? editedQuoteFields(context.selectedOffer, { line: values.line, odds: values.odds })
        : []),
    ]),
  ];
  const goodDownTo = resolveGoodDownTo(values);
  const breakdown = resolveBreakdown(values);
  const playerId = (context.pickedSideIsPlayer ? context.teamId : context.playerId) ?? null;
  return {
    source: 'smart-form',
    submittedBy: values.capper,
    market,
    selection,
    line: values.line,
    odds: values.odds,
    stakeUnits: values.units,
    confidence,
    eventName: values.eventName,
    metadata: {
      ticketType: 'single',
      sport: values.sport,
      marketType: values.marketType,
      date: values.gameDate,
      capper: values.capper,
      sportsbook: values.sportsbook,
      sportsbookId: context.sportsbookId ?? null,
      player: context.pickedSideIsPlayer ? values.team : values.playerName,
      playerId,
      participantId: playerId,
      statType: values.statType,
      overUnder: values.direction,
      team: context.pickedSideIsPlayer ? undefined : values.team,
      teamId: context.pickedSideIsPlayer ? null : (context.teamId ?? null),
      eventName: values.eventName,
      eventId: context.eventId ?? null,
      leagueId: context.leagueId ?? null,
      marketTypeId: context.canonicalMarketTypeId ?? null,
      submissionMode: context.submissionMode ?? 'manual',
      distributionMode: context.distributionMode ?? distributionModeFor(values.trackOnly),
      participantResolution: context.participantResolution ?? {
        resolution: 'manual',
        sportId: values.sport,
        eventId: null,
        manualOverride: true,
        reason: 'canonical-coverage-gap',
        enteredEventName: values.eventName,
        enteredParticipants: [
          values.team ? { role: 'team' as const, displayName: values.team, canonicalParticipantId: null } : null,
          values.playerName ? { role: 'player' as const, displayName: values.playerName, canonicalParticipantId: null } : null,
        ].filter((value): value is NonNullable<typeof value> => value !== null),
      },
      ...(context.playerProvenance ? { playerProvenance: context.playerProvenance } : {}),
      manualEntry: manualOverrideFields.length > 0,
      manualOverrideFields,
      selectedOffer: context.selectedOffer ? { ...context.selectedOffer } : null,
      ...(goodDownTo ? { goodDownTo } : {}),
      ...(breakdown ? { breakdown } : {}),
      capperConviction: values.capperConviction,
      // UTV2-1379: explicit provenance — this confidence value is a linear
      // mapping of the capper's self-reported conviction (1-10), not a
      // market-derived or implicitly-inferred value.
      confidenceSource: 'capper-conviction',
      promotionScores: {
        trust: trustScore,
      },
    },
  };
}

function resolveSubmissionMarketKey(
  values: BetFormValues,
  context: SubmissionContext,
) {
  if (context.canonicalMarketTypeId) {
    return context.canonicalMarketTypeId;
  }

  const marketFamily = getMarketTypeFamily(values.marketType);
  if (isMarketTypeId(values.marketType) && values.marketType.includes('_')) {
    return values.marketType;
  }

  if (marketFamily === 'moneyline') {
    return 'moneyline';
  }
  if (marketFamily === 'spread') {
    return 'spread';
  }
  if (marketFamily === 'total') {
    return 'game_total_ou';
  }
  if (marketFamily === 'team-total') {
    return 'team_total_ou';
  }

  const statDrivenMarketKey = resolvePlayerPropMarketKey(values.sport, values.statType);
  if (statDrivenMarketKey) {
    return statDrivenMarketKey;
  }

  throw new Error(
    `Cannot resolve canonical market key: sport=${values.sport}, marketType=${values.marketType}, statType=${values.statType ?? 'none'}. Add this combination to SPORT_STAT_TYPE_MARKET_KEYS.`,
  );
}

// Legacy flat map, keyed by stat name only. It is consulted ONLY for sports that
// have no entry in SPORT_STAT_TYPE_MARKET_KEYS, so a stat name shared across
// sports (Points, Assists) can never leak one sport's market onto another.
const STAT_TYPE_TO_SUBMISSION_MARKET_KEY: Record<string, string> = {
  // NBA / basketball
  points: 'player.points',
  rebounds: 'player.rebounds',
  assists: 'player.assists',
  threes: 'player.threes',
  steals: 'player.steals',
  blocks: 'player.blocks',
  turnovers: 'player.turnovers',
  'points + rebounds + assists': 'player.pra',
  'points + rebounds': 'player.points_rebounds',
  'points + assists': 'player.points_assists',
  'rebounds + assists': 'player.rebounds_assists',
  // MLB / baseball
  hits: 'player.hits',
  'home runs': 'player.home_runs',
  rbi: 'player.rbi',
  walks: 'player.walks',
  'total bases': 'player.total_bases',
  singles: 'player.singles',
  doubles: 'player.doubles',
  triples: 'player.triples',
  'hits + runs + rbis': 'player.hits_runs_rbis',
  'earned runs': 'player.earned_runs',
  'hits allowed': 'player.hits_allowed',
  'pitcher outs': 'player.pitcher_outs',
  'pitching strikeouts': 'player.pitching_strikeouts',
  'pitching innings pitched': 'player.pitching_innings_pitched',
  strikeouts: 'player.strikeouts',
  // NHL / hockey
  goals: 'player.goals',
  'shots on goal': 'player.shots',
  'blocked shots': 'player.blocked_shots',
  saves: 'player.saves',
  'penalty minutes': 'player.pim',
  // NFL / football
  'passing yards': 'player.passing_yards',
  'passing touchdowns': 'player.passing_touchdowns',
  'passing attempts': 'player.passing_attempts',
  'rushing yards': 'player.rushing_yards',
  'rushing attempts': 'player.rushing_attempts',
  'rush + rec yards': 'player.rush_rec_yards',
  'receiving yards': 'player.receiving_yards',
  receptions: 'player.receptions',
  touchdowns: 'player.touchdowns',
  tackles: 'player.tackles',
  interceptions: 'player.interceptions',
};

const BASKETBALL_STAT_TYPE_MARKET_KEYS: Record<string, string> = {
  points: 'player.points',
  rebounds: 'player.rebounds',
  assists: 'player.assists',
  threes: 'player.threes',
  steals: 'player.steals',
  blocks: 'player.blocks',
  turnovers: 'player.turnovers',
  'points + rebounds + assists': 'player.pra',
  'points + rebounds': 'player.points_rebounds',
  'points + assists': 'player.points_assists',
  'rebounds + assists': 'player.rebounds_assists',
};

// Production market_types ids (player_fgm_ou, player_ftm_ou, player_minutes_ou,
// player_plus_minus_ou). sport_market_type_availability lists them for NBA and
// WNBA only, so NCAAB deliberately does not receive them. stat_types names are
// "Plus Minus" (NBA) and "Plus/Minus" (NHL).
const NBA_WNBA_BASKETBALL_STAT_TYPE_MARKET_KEYS: Record<string, string> = {
  ...BASKETBALL_STAT_TYPE_MARKET_KEYS,
  'field goals made': 'player_fgm_ou',
  'free throws made': 'player_ftm_ou',
  'minutes played': 'player_minutes_ou',
  'plus minus': 'player_plus_minus_ou',
  'plus/minus': 'player_plus_minus_ou',
  // Over 0.5 is Yes, under 0.5 is No.
  'double-double': 'player_double_double',
  'triple-double': 'player_triple_double',
};

const COLLEGE_FOOTBALL_STAT_TYPE_MARKET_KEYS: Record<string, string> = {
  'passing yards': 'player.passing_yards',
  'passing touchdowns': 'player.passing_touchdowns',
  'passing attempts': 'player.passing_attempts',
  'rushing yards': 'player.rushing_yards',
  'rushing attempts': 'player.rushing_attempts',
  'rush + rec yards': 'player.rush_rec_yards',
  'receiving yards': 'player.receiving_yards',
  receptions: 'player.receptions',
  touchdowns: 'player.touchdowns',
  interceptions: 'player.interceptions',
};

// player_sacks_ou is available for NFL only. Plain "Tackles" is still read from forms already
// open, but no longer offered: it doesn't say solo or combined, so it settles by hand.
const NFL_STAT_TYPE_MARKET_KEYS: Record<string, string> = {
  ...COLLEGE_FOOTBALL_STAT_TYPE_MARKET_KEYS,
  tackles: 'player.tackles',
  'solo tackles': 'player.solo_tackles',
  'assisted tackles': 'player.assisted_tackles',
  'tackles + assists': 'player.tackles_assists',
  sacks: 'player_sacks_ou',
};

const SPORT_STAT_TYPE_MARKET_KEYS: Record<string, Record<string, string>> = {
  NBA: NBA_WNBA_BASKETBALL_STAT_TYPE_MARKET_KEYS,
  WNBA: NBA_WNBA_BASKETBALL_STAT_TYPE_MARKET_KEYS,
  NCAAB: BASKETBALL_STAT_TYPE_MARKET_KEYS,
  NFL: NFL_STAT_TYPE_MARKET_KEYS,
  NCAAF: COLLEGE_FOOTBALL_STAT_TYPE_MARKET_KEYS,
  MLB: {
    hits: 'player.hits',
    'home runs': 'player.home_runs',
    rbi: 'player.rbi',
    // MLB Runs is deliberately absent: production market_types has no canonical id
    // for it, so it is refused explicitly rather than given an invented key.
    walks: 'player.walks',
    'total bases': 'player.total_bases',
    singles: 'player.singles',
    doubles: 'player.doubles',
    triples: 'player.triples',
    'hits + runs + rbis': 'player.hits_runs_rbis',
    'earned runs': 'player.earned_runs',
    'hits allowed': 'player.hits_allowed',
    'pitcher outs': 'player.pitcher_outs',
    'pitching strikeouts': 'player.pitching_strikeouts',
    'pitching innings pitched': 'player.pitching_innings_pitched',
    strikeouts: 'player.strikeouts',
  },
  NHL: {
    goals: 'player.goals',
    // Hockey points are goals + assists: production id player_hockey_points_ou,
    // never the basketball player.points key.
    points: 'player_hockey_points_ou',
    // Production shares player_assists_ou across NHL and NBA (NHL availability row).
    assists: 'player.assists',
    'shots on goal': 'player.shots',
    'blocked shots': 'player.blocked_shots',
    saves: 'player.saves',
    'penalty minutes': 'player.pim',
    'goals against': 'player_goals_against_ou',
    'save percentage': 'player_save_pct_ou',
    'plus/minus': 'player_plus_minus_ou',
    'plus minus': 'player_plus_minus_ou',
  },
};

/**
 * Sport-aware stat type -> canonical market key. Returns null when the stat
 * type is not mapped, so callers refuse explicitly; it never substitutes a
 * market from another sport. Sports with no sport table keep the legacy flat map.
 */
export function resolvePlayerPropMarketKey(
  sport: string | null | undefined,
  statType: string | null | undefined,
): string | null {
  const stat = (statType ?? '').trim().toLowerCase();
  if (!stat) {
    return null;
  }
  const sportTable = SPORT_STAT_TYPE_MARKET_KEYS[(sport ?? '').trim().toUpperCase()];
  if (sportTable) {
    return sportTable[stat] ?? null;
  }
  return STAT_TYPE_TO_SUBMISSION_MARKET_KEY[stat] ?? null;
}

// UTV2-1786 SUBMISSION_GUARD_START
//
// The API's Smart Form contract (`apps/api/src/smart-form-validation.ts`)
// refuses several payload shapes this form was happy to build. Each refusal
// below mirrors a specific server rule, so an operator is stopped in the UI
// with an actionable message instead of getting a 400 after the fact.
//
// These live here, as pure functions over form state, so they can be executed
// in the unit suite. `BetForm` calls them; it does not restate the rules.

/**
 * Mirror of `TEAM_SPORTS` in `apps/api/src/smart-form-validation.ts:9`.
 *
 * It cannot be imported: `apps` never import from `apps`, and the list is not
 * in a shared package. `submissionGuardsMatchServerTeamSports` in the unit
 * suite pins this copy so a server-side change to the list fails here rather
 * than silently splitting client and server behaviour.
 */
export const CLIENT_TEAM_SPORT_IDS: ReadonlySet<string> = new Set([
  'NFL',
  'NCAAF',
  'NBA',
  'WNBA',
  'NCAAB',
  'MLB',
  'NHL',
  'SOCCER',
]);

export function isTeamSportId(sportId: string | null | undefined): boolean {
  return CLIENT_TEAM_SPORT_IDS.has((sportId ?? '').trim().toUpperCase());
}

/** Mirror of `ONE_PERSON_SIDE_SPORTS` in the same server file, pinned by the same kind of test. */
export const CLIENT_ONE_PERSON_SIDE_SPORT_IDS: ReadonlySet<string> = new Set(['MMA']);

export function hasOnePersonSides(sportId: string | null | undefined): boolean {
  return CLIENT_ONE_PERSON_SIDE_SPORT_IDS.has((sportId ?? '').trim().toUpperCase());
}

/**
 * The form keeps the picked side as `team` in every sport. In a fight the sides are people, so
 * the resolution names them as players and carries no team.
 */
export function withPlayerSides(resolution: CanonicalParticipantResolution): CanonicalParticipantResolution {
  const asPlayer = (side: CanonicalParticipantResolution['away']) =>
    side ? { ...side, participantType: 'player' as const, teamId: null } : null;
  return {
    ...resolution,
    away: asPlayer(resolution.away),
    home: asPlayer(resolution.home),
    team: null,
    player: asPlayer(resolution.team),
  };
}

/**
 * Client-side approximation of the server's `aliasKey`: NFKD-fold, drop
 * diacritics, lower-case, then keep only `[a-z0-9]`.
 *
 * The server additionally maps Cyrillic and Greek look-alikes back to ASCII
 * (`foldConfusables`), which this copy does not do. The consequence is
 * one-directional and worth stating precisely, because the obvious guess about
 * it is wrong: the server's non-ASCII refusal is `hasNonAscii(foldConfusables(
 * name))`, so a look-alike that IS in the confusable table folds to ASCII and
 * passes that check rather than being refused by it. What actually catches the
 * duplicate is `aliasKey`, which folds as well.
 *
 * So a manual entry spelling one side with a Cyrillic look-alike is still
 * refused — by the server, fail-closed — but this client does not collapse the
 * pair and will not stop it first. The cost is a raw 400 instead of the
 * pre-submit toast; there is no path where the client admits something the
 * server accepts. The reverse direction cannot happen: dropping an unmapped
 * character removes it rather than mapping two distinct names onto one key.
 */
export function participantAliasKey(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/gu, '');
}

export type ManualParticipantRole = 'away' | 'home' | 'team' | 'player';

export interface ManualEnteredParticipant {
  role: ManualParticipantRole;
  displayName: string;
  canonicalParticipantId: null;
}

export interface ManualParticipantNames {
  awayParticipantName?: string | null;
  homeParticipantName?: string | null;
  team?: string | null;
  playerName?: string | null;
}

/**
 * Build manual provenance from *distinct* entered names.
 *
 * `values.team` normally repeats whichever side the operator bet, so appending
 * it unconditionally emitted the same display name under two roles — which
 * `validateManualResolution` rejects outright ("manual participants must be
 * distinct"). The market side is already carried by the payload's own
 * `selection`/`team` fields, so dropping the duplicate provenance entry loses
 * no information the server needs.
 *
 * Order is away, home, team, player: the first occurrence of a name keeps its
 * role, matching the server's first-wins `seen` map.
 */
export function buildManualEnteredParticipants(
  values: ManualParticipantNames,
): ManualEnteredParticipant[] {
  const candidates: Array<{ role: ManualParticipantRole; displayName: string | null | undefined }> = [
    { role: 'away', displayName: values.awayParticipantName },
    { role: 'home', displayName: values.homeParticipantName },
    { role: 'team', displayName: values.team },
    { role: 'player', displayName: values.playerName },
  ];

  const seen = new Set<string>();
  const participants: ManualEnteredParticipant[] = [];
  for (const candidate of candidates) {
    const displayName = candidate.displayName?.trim();
    if (!displayName) continue;
    const key = participantAliasKey(displayName);
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    participants.push({ role: candidate.role, displayName, canonicalParticipantId: null });
  }
  return participants;
}

// WORK-2026110802 MANUAL_PLAYER_CLIENT_START
/** Mirrors `ParticipantAutocompleteField`'s per-field search state. */
export type PlayerSearchResolution = 'idle' | 'searching' | 'results' | 'not-found' | 'error' | 'resolved';

/**
 * The player provenance recorded beside a manual player, bound to the contract constant
 * `manualPlayerProvenance` (type-checked here, value-checked in form-utils.test.ts) so the
 * client, the API stamp and the CLV exclusion cannot drift apart. The API overwrites whatever
 * the client sends; the client sends it so the request is self-describing.
 */
export const MANUAL_PLAYER_PROVENANCE: typeof manualPlayerProvenance = 'manual-unverified-identity';

/**
 * The `manualPlayer.reason` the form sends: the player's identity is unverified (the catalog
 * search found no match, which does not prove the catalog lacks the player). Bound to the
 * contract constant `manualPlayerReason` like `MANUAL_PLAYER_PROVENANCE`.
 */
export const MANUAL_PLAYER_REASON: typeof manualPlayerReason = 'unverified-identity';

/**
 * Whether the form may offer "Player not found: enter manually".
 *
 * Only after a DEFINITIVE not-found in the structured team fallback: canonical
 * teams are chosen, no event exists, the market is a player prop, and the player
 * search completed and returned nothing. A search that errored, is still
 * running, or never ran found nothing, so it offers nothing
 * and the ordinary "select a search result" refusal stands.
 */
export function canOfferManualPlayer(input: {
  identityMode: SmartFormIdentityMode;
  isPlayerProp: boolean;
  selectedPlayerId: string | null | undefined;
  playerSearchResolution: PlayerSearchResolution;
}): boolean {
  return (
    input.identityMode === 'structured-fallback' &&
    input.isPlayerProp &&
    !input.selectedPlayerId &&
    input.playerSearchResolution === 'not-found'
  );
}

/** The `manualPlayer` entry the API checks: unverified identity, never a canonical id. */
export function buildManualPlayerCoverageGap(
  playerName: string,
  confirmedNotCandidates?: readonly string[] | null,
): ManualPlayerCoverageGap {
  return {
    displayName: playerName.trim(),
    canonicalParticipantId: null,
    reason: MANUAL_PLAYER_REASON,
    ...(confirmedNotCandidates ? { confirmedNotCandidates: [...confirmedNotCandidates] } : {}),
  };
}

/**
 * The API's 409 code when a manual player is similar to catalog players. A copy of the contract
 * constant `manualPlayerConfirmationRequiredCode` (the client cannot import contract runtime
 * values); a test keeps them equal.
 */
export const MANUAL_PLAYER_CONFIRMATION_REQUIRED_CODE: typeof manualPlayerConfirmationRequiredCode =
  'SMART_FORM_MANUAL_PLAYER_CONFIRMATION_REQUIRED';

/**
 * The catalog candidates of a 409 confirmation-required refusal, or null when `error` is not
 * one. Malformed candidate entries make the whole answer null: the operator is never shown,
 * and never confirms against, a list the server did not send.
 */
export function readManualPlayerCandidates(error: unknown): ManualPlayerCandidate[] | null {
  if (typeof error !== 'object' || error === null) return null;
  const { code, details } = error as { code?: unknown; details?: unknown };
  if (code !== MANUAL_PLAYER_CONFIRMATION_REQUIRED_CODE) return null;
  const candidates = (details as { candidates?: unknown } | null | undefined)?.candidates;
  if (!Array.isArray(candidates)) return null;
  const parsed: ManualPlayerCandidate[] = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) return null;
    const { participantId, displayName, teamId, teamName } = candidate as Record<string, unknown>;
    if (typeof participantId !== 'string' || typeof displayName !== 'string') return null;
    parsed.push({
      participantId,
      displayName,
      teamId: typeof teamId === 'string' ? teamId : null,
      teamName: typeof teamName === 'string' ? teamName : null,
    });
  }
  return parsed;
}

/**
 * The matchup side a suggested catalog player belongs to, or null when the player is on neither
 * side. The 409 candidates are gathered across the whole sport (a similar player on another team
 * is still a duplicate risk), but only a player on one of the two matchup teams can become this
 * leg: picking one switches the selected team to that side, and any other candidate is shown but
 * cannot be picked, because the API refuses a player whose team is not a side of the matchup.
 */
export function manualPlayerCandidateSide<Side extends { participantId: string | null }>(
  candidate: Pick<ManualPlayerCandidate, 'teamId'>,
  sides: readonly Side[],
): Side | null {
  if (!candidate.teamId) return null;
  return sides.find((side) => side.participantId !== null && side.participantId === candidate.teamId) ?? null;
}

/**
 * Replace the player of a structured-fallback resolution with a manual player.
 * Teams keep their canonical identities; the canonical `player` is removed,
 * because the API refuses the two together.
 */
export function withManualPlayer(
  resolution: CanonicalParticipantResolution,
  playerName: string,
  confirmedNotCandidates?: readonly string[] | null,
): CanonicalParticipantResolution {
  return {
    ...resolution,
    eventId: null,
    player: null,
    manualPlayer: buildManualPlayerCoverageGap(playerName, confirmedNotCandidates),
  };
}
// WORK-2026110802 MANUAL_PLAYER_CLIENT_END

export interface SubmissionGuardFailure {
  code:
    | 'manual-team-sport-requires-both-sides'
    | 'manual-requires-a-participant'
    | 'canonical-requires-event'
    | 'canonical-without-event-requires-team-sport'
    | 'player-requires-selection'
    | 'fighter-requires-selection'
    | 'manual-player-requires-structured-teams'
    | 'manual-player-with-canonical-player'
    | 'manual-player-requires-definitive-not-found'
    | 'manual-player-requires-track-only'
    | 'manual-player-requires-name';
  title: string;
  description: string;
}

export type SmartFormIdentityMode = 'canonical' | 'structured-fallback' | 'manual';

export interface SubmissionGuardInput {
  sportId: string;
  identityMode: SmartFormIdentityMode;
  awayParticipantName?: string | null;
  homeParticipantName?: string | null;
  team?: string | null;
  playerName?: string | null;
  /** The canonical event backing this submission, or null when none is selected. */
  canonicalEventId?: string | null;
  /** The picked side's participant id, set only when one was chosen from search or a listed event. */
  selectedSideId?: string | null;
  /** A canonical player participant id, set only when one was chosen from search. */
  selectedPlayerId?: string | null;
  /** WORK-2026110802: the market is a player prop, so a player must be identified. */
  isPlayerProp?: boolean;
  /** WORK-2026110802: the operator chose "Player not found: enter manually". */
  manualPlayerRequested?: boolean;
  /** WORK-2026110802: the player field's search state at submit time. */
  playerSearchResolution?: PlayerSearchResolution;
  /** WORK-2026110802: the distribution mode this submission will request. */
  distributionMode?: SmartFormDistributionMode;
}

/**
 * Returns the first server rule this submission would violate, or null when the
 * payload shape is acceptable. Each branch cites the rule it mirrors.
 */
export function evaluateSubmissionGuards(
  input: SubmissionGuardInput,
): SubmissionGuardFailure | null {
  const teamSport = isTeamSportId(input.sportId);

  // WORK-2026110802: canonical teams + one manually entered player.
  if (input.manualPlayerRequested) {
    // SERVER-RULE: manualPlayer is only valid on a structured team fallback with canonical teams
    if (input.identityMode !== 'structured-fallback' || input.canonicalEventId) {
      return {
        code: 'manual-player-requires-structured-teams',
        title: 'Manual player needs both teams',
        description: 'A manual player is only accepted beside two teams chosen from search, with no event selected.',
      };
    }
    // SERVER-RULE: manualPlayer and a canonical player selection are mutually exclusive
    if (input.selectedPlayerId) {
      return {
        code: 'manual-player-with-canonical-player',
        title: 'Player already selected',
        description: 'A player was chosen from search; the manual entry is not needed.',
      };
    }
    // A search that errored, is still running, or never ran has found nothing yet.
    // SERVER-RULE: a failed search is never recorded as an unverified manual player
    if (input.playerSearchResolution !== 'not-found') {
      return {
        code: 'manual-player-requires-definitive-not-found',
        title: 'Player search did not finish',
        description:
          input.playerSearchResolution === 'error'
            ? 'The player search failed. Retry the search; a failed search is never saved as an unverified manual player.'
            : 'Wait for the player search to finish. Manual entry is only available when the search finds no match.',
      };
    }
    // SERVER-RULE: a manually entered player is accepted only as Track Only
    if (input.distributionMode !== 'track-only') {
      return {
        code: 'manual-player-requires-track-only',
        title: 'Manual player picks are Track Only',
        description: 'A manually entered player is saved only as Track Only. Turn Track Only back on to submit.',
      };
    }
    // SERVER-RULE: manualPlayer.displayName
    if (!input.playerName?.trim()) {
      return {
        code: 'manual-player-requires-name',
        title: 'Enter the player name',
        description: 'Type the player name to save it as a manual entry.',
      };
    }
  } else if (input.isPlayerProp && input.identityMode !== 'manual' && !input.selectedPlayerId) {
    return {
      code: 'player-requires-selection',
      title: 'Select a player from the results',
      description:
        input.identityMode === 'structured-fallback' && input.playerSearchResolution === 'not-found'
          ? 'The player search found no match in the reference data. Choose "Player not found: enter manually" to save it as an unverified manual entry (Track Only).'
          : 'Typing a name is not enough; select a search result.',
    };
  }

  if (input.identityMode === 'manual') {
    const participants = buildManualEnteredParticipants(input);

    // SERVER-RULE: manual participant resolution requires at least one entered participant
    if (participants.length === 0) {
      return {
        code: 'manual-requires-a-participant',
        title: 'Enter the matchup participants',
        description:
          'A manual override must name the participants it is standing in for.',
      };
    }

    // Counted after the duplicate rule, because two entries with the same name
    // collapse to one and would be refused as a duplicate rather than accepted as two.
    // SERVER-RULE: manual participant resolution requires both sides of the entered matchup
    if (teamSport && participants.length < 2) {
      return {
        code: 'manual-team-sport-requires-both-sides',
        title: 'Enter both sides of the matchup',
        description:
          'A manual team-sport override must name two distinct participants: enter both the away and the home side.',
      };
    }

    return null;
  }

  const onePersonSides = hasOnePersonSides(input.sportId);
  if (onePersonSides && !input.selectedSideId) {
    // SERVER-RULE: canonical participant resolution without an event is not verifiable
    return {
      code: 'fighter-requires-selection',
      title: 'Choose the fighter to win',
      description: 'Select one of the two fighters in this matchup.',
    };
  }

  if (input.identityMode === 'canonical') {
    if (input.canonicalEventId) {
      return null;
    }

    // SERVER-RULE: canonical participant resolution without an event is not verifiable
    return {
      code: 'canonical-requires-event',
      title: 'Select a canonical matchup',
      description: 'Canonical mode requires a matchup selected from the browse results.',
    };
  }

  if (input.canonicalEventId) {
    return null;
  }

  // UTV2-1859: there is deliberately no player branch here. This guard used to
  // refuse every canonical player selection without an event, mirroring a server
  // rule UTV2-1856 removed. The server now resolves team membership from the
  // provider observation edge and refuses only the player whose team relationship
  // the database cannot establish -- a fact this client cannot evaluate, because
  // it requires the same `searchPlayers` read the server performs. Mirroring it
  // here would either re-refuse valid picks or guess. The server's refusal is
  // explicit and reaches the operator as a submission error, so the honest client
  // behaviour is to send the request and let the authority answer.

  // Outside team sports and fights there is no structured fallback at all.
  // SERVER-RULE: canonical participant resolution without an event is not verifiable
  if (!teamSport && !onePersonSides) {
    return {
      code: 'canonical-without-event-requires-team-sport',
      title: 'Select a canonical matchup',
      description:
        'This sport has no structured fallback. Select a matchup, or use the verified coverage-gap path.',
    };
  }

  return null;
}
// UTV2-1786 SUBMISSION_GUARD_END

export interface OffersStateNotice {
  tone: 'stale' | 'none';
  label: string;
  /** ISO timestamp of the newest observed offer, when one exists. */
  lastObservedAt: string | null;
}

/** When a price was seen, in Eastern time like the form's dates. The day is left out when it is today. */
export function formatObservedAt(isoString: string, now = new Date()): string {
  const observedAt = new Date(isoString);
  const time = `${formatTimeInEST(observedAt)} ET`;
  if (easternDateIso(observedAt) === easternDateIso(now)) return time;
  const day = observedAt.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' });
  return `${day}, ${time}`;
}

/** The status badge while a game's prices have not been read, which is not the same as having none. */
export function describeUnreadOffers(gameChosen: boolean, failed: boolean): string {
  if (!gameChosen) return 'Choose a game for live offers';
  return failed ? 'Offers didn’t load' : 'Loading offers';
}

/**
 * WORK-2026110705: turn the API's offers freshness state into something the user
 * can see. Stale and empty are different facts and must not collapse into the
 * generic "No live offers": stale carries its last-observed time. Returns null
 * when the offers are fresh and complete, or when the API sent no state.
 */
export function describeOffersState(state: EventOffersState | null | undefined): OffersStateNotice | null {
  if (!state) {
    return null;
  }
  const lastObservedAt =
    state.newestObservedAt && !Number.isNaN(Date.parse(state.newestObservedAt))
      ? state.newestObservedAt
      : null;
  if (state.status === 'stale') {
    const when = lastObservedAt
      ? formatObservedAt(lastObservedAt)
      : 'unknown time';
    return { tone: 'stale', label: `Stale offers — last observed ${when}`, lastObservedAt };
  }
  if (state.status === 'empty') {
    return { tone: 'none', label: 'No offers recorded for this event', lastObservedAt: null };
  }
  if (state.truncated) {
    return {
      tone: 'stale',
      label: 'Partial offers — result was truncated; some offers may be missing',
      lastObservedAt,
    };
  }
  return null;
}

/** Every form field by the name the capper sees, in the order the form shows them. */
const FIELD_LABELS: ReadonlyArray<readonly [keyof BetFormValues, string]> = [
  ['sport', 'Sport'],
  ['gameDate', 'Date'],
  ['sportsbook', 'Sportsbook'],
  ['marketType', 'Market'],
  ['eventName', 'Matchup'],
  ['awayParticipantName', 'Away Team'],
  ['homeParticipantName', 'Home Team'],
  ['team', 'Team'],
  ['playerName', 'Player'],
  ['statType', 'Stat Type'],
  ['direction', 'Over / Under'],
  ['line', 'Line'],
  ['odds', 'Odds'],
  ['goodDownToLine', 'Worst number'],
  ['goodDownToOdds', 'Worst price'],
  ['units', 'Units'],
  ['capperConviction', 'Conviction'],
  ['capper', 'Capper'],
  ['trackOnly', 'Official pick or Track Only'],
  ['breakdownWhy', 'Breakdown'],
  ['breakdownRisk', 'What would change your mind'],
];

/** What a capper is told when the form itself stops a pick, so nothing was sent. */
export function describeInvalidFields(errors: Partial<Record<keyof BetFormValues, unknown>>): string {
  const labels = FIELD_LABELS.filter(([field]) => errors[field]).map(([, label]) => label);
  return labels.length > 0
    ? `Missing or not valid: ${labels.join(', ')}.`
    : 'Check the highlighted fields and submit again.';
}

/** Only an explicit "official" asks for delivery. A missing choice never does. */
export function distributionModeFor(trackOnly: boolean | undefined): 'track-only' | 'delivery-eligible' {
  return trackOnly === false ? 'delivery-eligible' : 'track-only';
}

interface MatchupSide {
  participantId: string;
  teamId: string | null;
  displayName: string;
}

/**
 * The side of this game a player is on. Reference data names a team by either of its two ids, and
 * often leaves the team's name off the player, which used to save the pick with a blank team.
 */
export function findPlayerSide<Side extends MatchupSide>(
  playerTeamId: string | null | undefined,
  sides: readonly Side[],
): Side | null {
  const id = playerTeamId?.trim().toLowerCase();
  if (!id) return null;
  return sides.find((side) => [side.participantId, side.teamId].some((value) => value?.toLowerCase() === id)) ?? null;
}

/** Whether two team ids name the same team, when each may be either of its ids. */
export function isSameSide(left: string | null | undefined, right: string | null | undefined, sides: readonly MatchupSide[]): boolean {
  if (!left || !right) return false;
  const side = findPlayerSide(left, sides);
  return left === right || (side !== null && side === findPlayerSide(right, sides));
}

/** Says a game has started, and how long ago. Null before the start or when it isn't known. */
export function describeStartedGame(startTime: string | null | undefined, now: number): string | null {
  const start = startTime ? Date.parse(startTime) : Number.NaN;
  if (Number.isNaN(start) || start > now) return null;
  const minutes = Math.floor((now - start) / 60_000);
  const ago = minutes < 1 ? 'just now'
    : minutes < 60 ? `${minutes} min ago`
    : minutes < 1440 ? `${Math.floor(minutes / 60)} hr ${minutes % 60} min ago`
    : 'on an earlier day';
  return `This game was listed to start at ${formatObservedAt(startTime as string, new Date(now))}, ${ago}.`;
}
