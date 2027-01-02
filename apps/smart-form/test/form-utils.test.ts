import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  buildSelectionString,
  buildSubmissionPayload,
  calcPayout,
  canOfferManualPlayer,
  describeInvalidFields,
  describeStartedGame,
  distributionModeFor,
  findPlayerSide,
  isSameSide,
  describeOffersState,
  describeUnreadOffers,
  formatObservedAt,
  describeSearchResultContext,
  easternDateIso,
  evaluateSubmissionGuards,
  getMarketTypesForSport,
  inferStatTypeFromMarketTypeId,
  mapOfferToFormMarketType,
  getStatTypesForSport,
  resolvePlayerPropMarketKey,
  resolveSportsbookId,
  withManualPlayer,
  withPlayerSides,
  manualPlayerCandidateSide,
  type PlayerSearchResolution,
} from '../lib/form-utils.ts';
import type { CanonicalParticipantResolution } from '@unit-talk/contracts';
import { betFormSchema, type BetFormValues } from '../lib/form-schema.ts';
import type { CatalogData } from '../lib/catalog.ts';
import type { BrowseSearchResult } from '../lib/api-client.ts';

function buildBaseValues(overrides: Partial<BetFormValues> = {}): BetFormValues {
  return {
    sport: 'NBA',
    marketType: 'player-prop',
    eventName: 'Nuggets vs Jazz',
    playerName: 'Jamal Murray',
    statType: 'Assists',
    direction: 'over',
    line: 7,
    sportsbook: 'Fanatics',
    odds: -140,
    units: 1.5,
    capperConviction: 8,
    capper: 'griff843',
    gameDate: '2026-04-02',
    ...overrides,
  };
}

test('easternDateIso returns the Eastern calendar date across standard-time boundaries', () => {
  assert.equal(easternDateIso(new Date('2026-10-29T01:30:00Z')), '2026-10-28');
  assert.equal(easternDateIso(new Date('2026-12-01T04:59:00Z')), '2026-11-30');
  assert.equal(easternDateIso(new Date('2026-12-01T05:00:00Z')), '2026-12-01');
});

test('easternDateIso handles spring-forward and fall-back boundary instants', () => {
  assert.equal(easternDateIso(new Date('2026-03-08T06:59:00Z')), '2026-03-08');
  assert.equal(easternDateIso(new Date('2026-03-08T07:00:00Z')), '2026-03-08');
  assert.equal(easternDateIso(new Date('2026-11-01T05:59:00Z')), '2026-11-01');
  assert.equal(easternDateIso(new Date('2026-11-01T06:00:00Z')), '2026-11-01');
});

const catalog: CatalogData = {
  sports: [
    {
      id: 'NBA',
      name: 'NBA',
      marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'],
      statTypes: [],
      teams: [],
    },
    {
      id: 'MLB',
      name: 'MLB',
      marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'],
      statTypes: [],
      teams: [],
    },
  ],
  sportsbooks: [
    { id: 'fanatics', name: 'Fanatics' },
    { id: 'draftkings', name: 'DraftKings' },
  ],
  ticketTypes: [],
  cappers: [{ id: 'griff843', displayName: 'griff843' }],
};

test('describeSearchResultContext names the team or the opponent and never a time', () => {
  const result = (overrides: Partial<BrowseSearchResult>): BrowseSearchResult => ({
    resultType: 'team', participantId: 'home-id', displayName: 'Chiefs', teamId: 'home-id', teamName: 'Chiefs',
    contextLabel: 'vs Jaguars · Dec 28, 12:00 AM',
    matchup: {
      eventId: 'evt', externalId: null, eventName: 'Jacksonville Jaguars vs. Kansas City Chiefs', eventDate: '2026-12-28',
      startTime: '2026-12-28T18:00:00Z', status: 'scheduled', sportId: 'NFL', leagueId: null,
      teams: [
        { participantId: 'home-id', teamId: null, displayName: 'Chiefs', role: 'home' },
        { participantId: 'away-id', teamId: 'away-team', displayName: 'Jaguars', role: 'away' },
      ],
    },
    ...overrides,
  });
  assert.equal(describeSearchResultContext(result({})), 'vs Jaguars');
  assert.equal(describeSearchResultContext(result({ participantId: 'away-team' })), 'vs Chiefs');
  assert.equal(describeSearchResultContext(result({ participantId: 'unknown' })), null);
  assert.equal(describeSearchResultContext(result({ resultType: 'player', participantId: 'p' })), 'Chiefs');
  assert.equal(describeSearchResultContext(result({ resultType: 'player', participantId: 'p', teamName: null })), 'Team not listed');
  assert.equal(describeSearchResultContext(result({ resultType: 'matchup', participantId: null })), null);
});

test('calcPayout returns profit for positive American odds', () => {
  assert.equal(calcPayout(2, 150), 3);
});

test('calcPayout returns profit for negative American odds', () => {
  const result = calcPayout(1, -110);
  assert.ok(result !== null);
  assert.ok(Math.abs(result - 0.909) < 0.01);
});

test('calcPayout returns null for invalid values', () => {
  assert.equal(calcPayout(0, -110), null);
  assert.equal(calcPayout(1, 0), null);
  assert.equal(calcPayout(-1, 200), null);
});

test('buildSelectionString formats player props', () => {
  assert.equal(buildSelectionString(buildBaseValues()), 'Jamal Murray Assists O 7');
});

test('buildSelectionString formats moneylines', () => {
  assert.equal(
    buildSelectionString(buildBaseValues({ marketType: 'moneyline', team: 'Nuggets' })),
    'Nuggets',
  );
});

test('buildSelectionString formats spreads', () => {
  assert.equal(
    buildSelectionString(buildBaseValues({ marketType: 'spread', team: 'Jazz', line: 3.5 })),
    'Jazz +3.5',
  );
});

test('buildSelectionString formats totals', () => {
  assert.equal(
    buildSelectionString(buildBaseValues({ marketType: 'total', line: 229.5, playerName: undefined, statType: undefined })),
    'O 229.5',
  );
});

test('buildSelectionString formats team totals', () => {
  assert.equal(
    buildSelectionString(buildBaseValues({ marketType: 'team-total', team: 'Nuggets', line: 116.5 })),
    'Nuggets Over 116.5',
  );
});

test('mapOfferToFormMarketType identifies combo player props', () => {
  assert.equal(
    mapOfferToFormMarketType({ marketTypeId: 'player.points_assists', participantId: 'player-1', providerParticipantId: null }),
    'player-prop',
  );
});

test('mapOfferToFormMarketType identifies MLB player props without canonical participantId', () => {
  // MLB offers often have a providerParticipantId but no canonical participantId
  // because provider_entity_aliases may not have a row yet. The marketTypeId
  // starting with "player_" is the reliable signal.
  assert.equal(
    mapOfferToFormMarketType({ marketTypeId: 'player_batting_hits_ou', participantId: null, providerParticipantId: 'sgo-player-123' }),
    'player-prop',
  );
  assert.equal(
    mapOfferToFormMarketType({ marketTypeId: 'player_batting_home_runs_ou', participantId: null, providerParticipantId: 'sgo-player-456' }),
    'player-prop',
  );
});

test('mapOfferToFormMarketType falls back to providerParticipantId for player props with no marketTypeId', () => {
  assert.equal(
    mapOfferToFormMarketType({ marketTypeId: null, participantId: null, providerParticipantId: 'sgo-player-789' }),
    'player-prop',
  );
});

test('getMarketTypesForSport appends canonical period markets by sport', () => {
  assert.deepEqual(
    getMarketTypesForSport(catalog, 'NBA').slice(0, 11),
    [
      'player-prop',
      'moneyline',
      'spread',
      'total',
      'team-total',
      '1h_moneyline',
      '1h_spread',
      '1h_total_ou',
      '2h_moneyline',
      '2h_spread',
      '2h_total_ou',
    ],
  );

  assert.ok(getMarketTypesForSport(catalog, 'MLB').includes('f5_total_ou'));
  for (const market of ['1h_moneyline', '1h_spread', '1h_total_ou', '2h_spread', '1q_total_ou', '4q_spread'] as const) {
    assert.ok(getMarketTypesForSport(catalog, 'NFL').includes(market), `NFL ${market}`);
  }
});

test('mapOfferToFormMarketType preserves canonical period market ids', () => {
  assert.equal(
    mapOfferToFormMarketType({ marketTypeId: '1h_spread', participantId: 'team-1', providerParticipantId: null }),
    '1h_spread',
  );
  assert.equal(
    mapOfferToFormMarketType({ marketTypeId: 'f5_total_ou', participantId: null, providerParticipantId: null }),
    'f5_total_ou',
  );
});

test('inferStatTypeFromMarketTypeId resolves combo stat labels', () => {
  assert.equal(
    inferStatTypeFromMarketTypeId('player.points_assists'),
    'Points + Assists',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player.pra'),
    'Points + Rebounds + Assists',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_rebs_asts_ou'),
    'Rebounds + Assists',
  );
});

test('inferStatTypeFromMarketTypeId names every NBA player market SGO prices', () => {
  // The player markets production held NBA prices for on 2026-12-26. Without a stat, a live price can't be saved.
  const expected: Record<string, string> = {
    player_points_ou: 'Points',
    player_rebounds_ou: 'Rebounds',
    player_assists_ou: 'Assists',
    player_3pm_ou: 'Threes',
    player_steals_ou: 'Steals',
    player_blocks_ou: 'Blocks',
    player_blocks_steals_ou: 'Blocks + Steals',
    player_turnovers_ou: 'Turnovers',
    player_pra_ou: 'Points + Rebounds + Assists',
    player_pts_rebs_ou: 'Points + Rebounds',
    player_pts_asts_ou: 'Points + Assists',
    player_rebs_asts_ou: 'Rebounds + Assists',
    player_fgm_ou: 'Field Goals Made',
    player_fga_ou: 'Field Goals Attempted',
    player_ftm_ou: 'Free Throws Made',
    player_fta_ou: 'Free Throws Attempted',
    player_2pm_ou: 'Two Pointers Made',
    player_2pa_ou: 'Two Pointers Attempted',
    player_3pa_ou: 'Three Pointers Attempted',
    player_fantasy_score_ou: 'Fantasy Score',
  };
  for (const [marketTypeId, stat] of Object.entries(expected)) {
    assert.equal(inferStatTypeFromMarketTypeId(marketTypeId), stat, marketTypeId);
  }
});

test('inferStatTypeFromMarketTypeId does not name another stat for a longer market id', () => {
  assert.equal(inferStatTypeFromMarketTypeId('player_goals_against_ou'), 'Goals Against');
  assert.equal(inferStatTypeFromMarketTypeId('player_pp_points_ou'), 'Power Play Points');
  assert.equal(inferStatTypeFromMarketTypeId('player_pitching_walks_ou'), 'Pitching Walks');
});

test('inferStatTypeFromMarketTypeId resolves MLB, NHL, and NFL labels', () => {
  assert.equal(
    inferStatTypeFromMarketTypeId('player_pitching_strikeouts_ou'),
    'Pitching Strikeouts',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_pitching_innings_pitched_ou'),
    'Pitching Innings Pitched',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_batting_total_bases_ou'),
    'Total Bases',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_hits_runs_rbis_ou'),
    'Hits + Runs + RBIs',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_earned_runs_ou'),
    'Earned Runs',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_hits_allowed_ou'),
    'Hits Allowed',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_singles_ou'),
    'Singles',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_batting_singles_ou'),
    'Singles',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_doubles_ou'),
    'Doubles',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_batting_doubles_ou'),
    'Doubles',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_triples_ou'),
    'Triples',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_batting_triples_ou'),
    'Triples',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_batting_hrr_ou'),
    'Hits + Runs + RBIs',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_pitching_earned_runs_ou'),
    'Earned Runs',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_pitching_hits_allowed_ou'),
    'Hits Allowed',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_pitching_outs_ou'),
    'Pitcher Outs',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_shots_on_goal_ou'),
    'Shots on Goal',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_blocked_shots_ou'),
    'Blocked Shots',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_receiving_yards_ou'),
    'Receiving Yards',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_rushing_attempts_ou'),
    'Rushing Attempts',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_rush_rec_yards_ou'),
    'Rush + Rec Yards',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_passing_touchdowns_ou'),
    'Passing Touchdowns',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_passing_attempts_ou'),
    'Passing Attempts',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_touchdowns_ou'),
    'Touchdowns',
  );
  assert.equal(
    inferStatTypeFromMarketTypeId('player_tackles_ou'),
    'Tackles',
  );
});

test('resolveSportsbookId matches by canonical id and display name', () => {
  assert.equal(resolveSportsbookId(catalog, 'fanatics'), 'fanatics');
  assert.equal(resolveSportsbookId(catalog, 'Fanatics'), 'fanatics');
  assert.equal(resolveSportsbookId(catalog, 'Unknown'), null);
});

test('buildSubmissionPayload keeps smart-form identity and conviction mapping', () => {
  const payload = buildSubmissionPayload(buildBaseValues());

  assert.equal(payload.source, 'smart-form');
  assert.equal(payload.submittedBy, 'griff843');
  assert.equal(payload.market, 'player.assists');
  assert.equal(payload.selection, 'Jamal Murray Assists O 7');
  assert.equal(payload.confidence, 0.8);
  assert.equal(payload.metadata?.capperConviction, 8);
  assert.deepEqual(payload.metadata?.promotionScores, { trust: 80 });
});

test('buildSubmissionPayload records canonical browse metadata for live-offer selections', () => {
  const payload = buildSubmissionPayload(buildBaseValues(), {
    submissionMode: 'live-offer',
    eventId: 'evt-1',
    leagueId: 'nba',
    playerId: 'player-1',
    teamId: 'team-1',
    canonicalMarketTypeId: 'player.points_assists',
    sportsbookId: 'fanatics',
    selectedOffer: {
      providerKey: 'sgo',
      providerMarketKey: 'nba-player-pa',
      providerParticipantId: 'provider-player-1',
      snapshotAt: '2026-04-02T18:30:00.000Z',
      sportsbookId: 'fanatics',
      marketTypeId: 'player.points_assists',
      participantId: 'player-1',
      side: 'over',
      line: 30.5,
      odds: -115,
    },
  });

  assert.equal(payload.market, 'player.points_assists');
  assert.equal(payload.metadata?.submissionMode, 'live-offer');
  assert.equal(payload.metadata?.eventId, 'evt-1');
  assert.equal(payload.metadata?.leagueId, 'nba');
  assert.equal(payload.metadata?.playerId, 'player-1');
  assert.equal(payload.metadata?.participantId, 'player-1');
  assert.equal(payload.metadata?.teamId, 'team-1');
  assert.equal(payload.metadata?.sportsbookId, 'fanatics');
  assert.deepEqual(payload.metadata?.selectedOffer, {
    providerKey: 'sgo',
    providerMarketKey: 'nba-player-pa',
    providerParticipantId: 'provider-player-1',
    snapshotAt: '2026-04-02T18:30:00.000Z',
    sportsbookId: 'fanatics',
    marketTypeId: 'player.points_assists',
    participantId: 'player-1',
    side: 'over',
    line: 30.5,
    odds: -115,
  });
});

test('buildSubmissionPayload preserves signed values and structured fallback participant IDs', () => {
  const payload = buildSubmissionPayload(
    buildBaseValues({
      sport: 'NCAAF',
      marketType: 'spread',
      eventName: 'TCU @ UNC',
      playerName: undefined,
      statType: undefined,
      direction: undefined,
      team: 'TCU',
      line: -3.5,
      odds: -110,
    }),
    {
      submissionMode: 'manual',
      eventId: null,
      teamId: 'team-tcu',
      participantResolution: {
        resolution: 'canonical',
        sportId: 'NCAAF',
        eventId: null,
        eventName: 'TCU @ UNC',
        away: {
          participantId: 'team-tcu',
          displayName: 'TCU',
          participantType: 'team',
          teamId: null,
        },
        home: {
          participantId: 'team-unc',
          displayName: 'UNC',
          participantType: 'team',
          teamId: null,
        },
        team: {
          participantId: 'team-tcu',
          displayName: 'TCU',
          participantType: 'team',
          teamId: null,
        },
        player: null,
      },
    },
  );

  assert.equal(payload.line, -3.5);
  assert.equal(payload.odds, -110);
  assert.equal(payload.metadata?.eventId, null);
  assert.equal(payload.metadata?.teamId, 'team-tcu');
  assert.deepEqual(payload.metadata?.participantResolution, {
    resolution: 'canonical',
    sportId: 'NCAAF',
    eventId: null,
    eventName: 'TCU @ UNC',
    away: {
      participantId: 'team-tcu',
      displayName: 'TCU',
      participantType: 'team',
      teamId: null,
    },
    home: {
      participantId: 'team-unc',
      displayName: 'UNC',
      participantType: 'team',
      teamId: null,
    },
    team: {
      participantId: 'team-tcu',
      displayName: 'TCU',
      participantType: 'team',
      teamId: null,
    },
    player: null,
  });
});

test('buildSubmissionPayload keeps manual coverage-gap provenance free of canonical IDs', () => {
  const payload = buildSubmissionPayload(
    buildBaseValues({
      sport: 'NCAAF',
      marketType: 'moneyline',
      eventName: 'Temple @ Navy',
      playerName: undefined,
      statType: undefined,
      direction: undefined,
      line: undefined,
      team: 'Navy',
    }),
    {
      submissionMode: 'manual',
      eventId: null,
      teamId: null,
      playerId: null,
      participantResolution: {
        resolution: 'manual',
        sportId: 'NCAAF',
        eventId: null,
        manualOverride: true,
        reason: 'canonical-coverage-gap',
        enteredEventName: 'Temple @ Navy',
        enteredParticipants: [
          { role: 'away', displayName: 'Temple', canonicalParticipantId: null },
          { role: 'home', displayName: 'Navy', canonicalParticipantId: null },
        ],
      },
    },
  );

  assert.equal(payload.metadata?.eventId, null);
  assert.equal(payload.metadata?.teamId, null);
  assert.equal(payload.metadata?.playerId, null);
  assert.deepEqual(payload.metadata?.participantResolution, {
    resolution: 'manual',
    sportId: 'NCAAF',
    eventId: null,
    manualOverride: true,
    reason: 'canonical-coverage-gap',
    enteredEventName: 'Temple @ Navy',
    enteredParticipants: [
      { role: 'away', displayName: 'Temple', canonicalParticipantId: null },
      { role: 'home', displayName: 'Navy', canonicalParticipantId: null },
    ],
  });
});

test('buildSubmissionPayload uses normalized manual market keys instead of lossy display strings', () => {
  const totalPayload = buildSubmissionPayload(
    buildBaseValues({
      marketType: 'total',
      direction: 'over',
      playerName: '',
      statType: '',
      team: '',
      line: 228.5,
    }),
  );
  const propPayload = buildSubmissionPayload(
    buildBaseValues({
      marketType: 'player-prop',
      statType: 'Points + Assists',
    }),
  );

  assert.equal(totalPayload.market, 'game_total_ou');
  assert.equal(propPayload.market, 'player.points_assists');
});

test('buildSubmissionPayload keeps canonical period market ids unchanged', () => {
  const payload = buildSubmissionPayload(
    buildBaseValues({
      sport: 'NBA',
      marketType: '1h_spread',
      playerName: undefined,
      statType: undefined,
      direction: undefined,
      team: 'Nuggets',
      line: -4.5,
    }),
  );

  assert.equal(payload.market, '1h_spread');
  assert.equal(payload.selection, 'Nuggets -4.5');
});

test('buildSubmissionPayload records sportsbook manual override metadata when book is typed', () => {
  const payload = buildSubmissionPayload(buildBaseValues({ sportsbook: 'PrizePicks' }), {
    manualOverrideFields: ['sportsbook'],
  });

  assert.equal(payload.metadata?.manualEntry, true);
  assert.deepEqual(payload.metadata?.manualOverrideFields, ['sportsbook']);
  assert.equal(payload.metadata?.sportsbook, 'PrizePicks');
  assert.equal(payload.metadata?.sportsbookId, null);
});

// UTV2-615: NHL stat types in STAT_TYPE_TO_SUBMISSION_MARKET_KEY
test('buildSubmissionPayload resolves NHL stat types to canonical player prop market keys', () => {
  const goalsPayload = buildSubmissionPayload(
    buildBaseValues({ sport: 'NHL', statType: 'goals', playerName: 'Connor McDavid' }),
  );
  assert.equal(goalsPayload.market, 'player.goals');

  const shotsPayload = buildSubmissionPayload(
    buildBaseValues({ sport: 'NHL', statType: 'shots on goal', playerName: 'Connor McDavid' }),
  );
  assert.equal(shotsPayload.market, 'player.shots');

  const savesPayload = buildSubmissionPayload(
    buildBaseValues({ sport: 'NHL', statType: 'saves', playerName: 'Marc-Andre Fleury' }),
  );
  assert.equal(savesPayload.market, 'player.saves');

  const pimPayload = buildSubmissionPayload(
    buildBaseValues({ sport: 'NHL', statType: 'penalty minutes', playerName: 'Connor McDavid' }),
  );
  assert.equal(pimPayload.market, 'player.pim');
});

// Every stat_types row seeded for the sports the form offers (reference-data
// foundation plus the 391/392/393 taxonomy migrations). Each must resolve.
const CATALOG_STAT_TYPES: Record<string, string[]> = {
  NBA: [
    'Points', 'Rebounds', 'Assists', 'Threes', 'Steals', 'Blocks', 'Turnovers',
    'Points + Assists', 'Field Goals Made', 'Free Throws Made', 'Minutes Played',
    'Plus Minus', 'Plus/Minus', 'Double-Double', 'Triple-Double',
  ],
  NHL: [
    'Shots on Goal', 'Saves', 'Goals', 'Assists', 'Points', 'Blocked Shots',
    'Goals Against', 'Save Percentage', 'Plus/Minus',
  ],
  MLB: [
    'Strikeouts', 'Hits', 'Home Runs', 'RBI', 'Walks', 'Total Bases',
    'Singles', 'Doubles', 'Triples', 'Earned Runs', 'Hits Allowed', 'Pitcher Outs',
  ],
  NFL: [
    'Passing Yards', 'Rushing Yards', 'Receiving Yards', 'Touchdowns', 'Receptions',
    'Interceptions', 'Rushing Attempts', 'Passing Attempts', 'Passing Touchdowns',
    'Rush + Rec Yards', 'Tackles', 'Tackles + Assists', 'Solo Tackles', 'Assisted Tackles', 'Sacks',
  ],
};

test('NFL tackles must say which kind; other stats are listed as they are', () => {
  const catalog = {
    sports: ['NFL', 'NBA'].map((id) => ({
      id, name: id, marketTypes: [], teams: [],
      statTypes: ['Tackles', 'Solo Tackles', 'Tackles + Assists', 'Sacks'],
    })),
    sportsbooks: [], ticketTypes: [], cappers: [],
  } as unknown as Parameters<typeof getStatTypesForSport>[0];
  assert.deepEqual(getStatTypesForSport(catalog, 'NFL'), ['Solo Tackles', 'Tackles + Assists', 'Sacks']);
  assert.equal(getStatTypesForSport(catalog, 'NBA').length, 4);
});

test('every catalog stat type for NHL, NBA, MLB and NFL resolves a market key without throwing', () => {
  for (const [sport, statTypes] of Object.entries(CATALOG_STAT_TYPES)) {
    for (const statType of statTypes) {
      const payload = buildSubmissionPayload(
        buildBaseValues({ sport, statType, playerName: 'Test Player' }),
      );
      assert.ok(payload.market, `${sport} ${statType} must resolve a market`);
      assert.equal(payload.market, resolvePlayerPropMarketKey(sport, statType));
    }
  }
});

test('player prop market keys are sport-aware: NHL Points is hockey, NBA Points is basketball', () => {
  assert.equal(resolvePlayerPropMarketKey('NHL', 'Points'), 'player_hockey_points_ou');
  assert.equal(resolvePlayerPropMarketKey('NBA', 'Points'), 'player.points');
  assert.notEqual(
    buildSubmissionPayload(buildBaseValues({ sport: 'NHL', statType: 'Points' })).market,
    buildSubmissionPayload(buildBaseValues({ sport: 'NBA', statType: 'Points' })).market,
  );
  assert.equal(resolvePlayerPropMarketKey('NHL', 'Assists'), 'player.assists');
  assert.equal(resolvePlayerPropMarketKey('NBA', 'Assists'), 'player.assists');
});

test('previously unmapped catalog stat types resolve to production market ids', () => {
  assert.equal(resolvePlayerPropMarketKey('NHL', 'Goals Against'), 'player_goals_against_ou');
  assert.equal(resolvePlayerPropMarketKey('NHL', 'Save Percentage'), 'player_save_pct_ou');
  assert.equal(resolvePlayerPropMarketKey('NHL', 'Plus/Minus'), 'player_plus_minus_ou');
  assert.equal(resolvePlayerPropMarketKey('NBA', 'Field Goals Made'), 'player_fgm_ou');
  assert.equal(resolvePlayerPropMarketKey('NBA', 'Free Throws Made'), 'player_ftm_ou');
  assert.equal(resolvePlayerPropMarketKey('NBA', 'Minutes Played'), 'player_minutes_ou');
  assert.equal(resolvePlayerPropMarketKey('NBA', 'Plus Minus'), 'player_plus_minus_ou');
  assert.equal(resolvePlayerPropMarketKey('NFL', 'Sacks'), 'player_sacks_ou');
});

test('an unknown stat type is refused explicitly and never falls back to another sport', () => {
  assert.equal(resolvePlayerPropMarketKey('NHL', 'Hat Tricks'), null);
  // No canonical market_types id exists for MLB Runs, so it is refused, not invented.
  assert.equal(resolvePlayerPropMarketKey('MLB', 'Runs'), null);
  // sport_market_type_availability lists FGM/FTM/Minutes/Plus-Minus for NBA and WNBA only.
  assert.equal(resolvePlayerPropMarketKey('NCAAB', 'Field Goals Made'), null);
  assert.equal(resolvePlayerPropMarketKey('WNBA', 'Field Goals Made'), 'player_fgm_ou');
  assert.equal(resolvePlayerPropMarketKey('NCAAF', 'Sacks'), null);
  assert.equal(resolvePlayerPropMarketKey('NHL', 'Rebounds'), null);
  assert.equal(resolvePlayerPropMarketKey('NBA', 'Goals'), null);
  assert.equal(resolvePlayerPropMarketKey('NHL', ''), null);
  assert.throws(
    () => buildSubmissionPayload(buildBaseValues({ sport: 'NHL', statType: 'Hat Tricks' })),
    /Cannot resolve canonical market key/,
  );
  assert.throws(
    () => buildSubmissionPayload(buildBaseValues({ sport: 'NHL', statType: 'Rebounds' })),
    /Cannot resolve canonical market key/,
  );
});

test('buildSubmissionPayload resolves MLB batting strikeouts to player.strikeouts', () => {
  const payload = buildSubmissionPayload(
    buildBaseValues({ sport: 'MLB', statType: 'strikeouts', playerName: 'Aaron Judge' }),
  );
  assert.equal(payload.market, 'player.strikeouts');
});

test('buildSubmissionPayload populates metadata.player from playerName for participant resolution', () => {
  const payload = buildSubmissionPayload(
    buildBaseValues({ sport: 'NHL', statType: 'goals', playerName: 'Connor McDavid' }),
  );
  assert.equal(payload.metadata?.player, 'Connor McDavid');
  assert.equal(payload.metadata?.sport, 'NHL');
});

// UTV2-255: conviction=8/9/4 trust mapping proof
test('conviction=9 maps to trust=90 and confidence=0.9', () => {
  const payload = buildSubmissionPayload(buildBaseValues({ capperConviction: 9 }));
  assert.equal(payload.confidence, 0.9);
  assert.equal(payload.metadata?.capperConviction, 9);
  assert.deepEqual(payload.metadata?.promotionScores, { trust: 90 });
});

test('conviction=4 maps to trust=40 and confidence=0.4', () => {
  const payload = buildSubmissionPayload(buildBaseValues({ capperConviction: 4 }));
  assert.equal(payload.confidence, 0.4);
  assert.equal(payload.metadata?.capperConviction, 4);
  assert.deepEqual(payload.metadata?.promotionScores, { trust: 40 });
});

// UTV2-1379: conviction=10 must not produce confidence=1.0 (fails the strict
// confidence<1 guard downstream and silently skips domainAnalysis entirely).
test('conviction=10 maps to a capped confidence below 1.0, not exactly 1.0', () => {
  const payload = buildSubmissionPayload(buildBaseValues({ capperConviction: 10 }));
  assert.equal(payload.confidence, 0.99, 'confidence must be capped at 0.99, not 1.0');
  assert.ok((payload.confidence as number) < 1, 'confidence must be strictly less than 1');
  assert.equal(payload.metadata?.capperConviction, 10, 'displayed conviction must remain 10/10, unchanged');
  assert.equal(payload.metadata?.confidenceSource, 'capper-conviction', 'provenance must be explicit');
  assert.deepEqual(payload.metadata?.promotionScores, { trust: 100 });
});

// UTV2-577: unknown stat type must throw rather than return a lossy display string
test('buildSubmissionPayload throws for unknown player-prop stat type', () => {
  assert.throws(
    () =>
      buildSubmissionPayload(
        buildBaseValues({ marketType: 'player-prop', statType: 'unknown-future-stat' }),
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(
        err.message.includes('Cannot resolve canonical market key'),
        `Expected error to mention canonical market key, got: ${err.message}`,
      );
      return true;
    },
  );
});

// UTV2-577: NHL stat types resolve to canonical market keys
test('buildSubmissionPayload resolves NHL stat types to canonical keys', () => {
  const goalsPayload = buildSubmissionPayload(
    buildBaseValues({ sport: 'NHL', statType: 'Goals' }),
  );
  assert.equal(goalsPayload.market, 'player.goals');

  const sogPayload = buildSubmissionPayload(
    buildBaseValues({ sport: 'NHL', statType: 'Shots on Goal' }),
  );
  assert.equal(sogPayload.market, 'player.shots');

  const blockedPayload = buildSubmissionPayload(
    buildBaseValues({ sport: 'NHL', statType: 'Blocked Shots' }),
  );
  assert.equal(blockedPayload.market, 'player.blocked_shots');
});

// UTV2-1859 — the client submission guards mirror server rules, which makes them
// one rule stored twice. That is the shape that produced this lane: UTV2-1856
// deleted a server refusal, the client copy survived, every test stayed green
// because each copy was only ever tested against itself, and the browser refused
// a pick the server would have accepted. No server-side evidence can detect that
// class, because the defect is that the request is never sent.
//
// This reads the server module as text rather than importing it — invariant 8
// forbids an app importing another app — and is the same technique
// executor-result-validate.test.ts uses to hold two copies of a regex in step.
test('every client submission guard cites a server rule that still exists', () => {
  const guardSource = readFileSync(
    new URL('../lib/form-utils.ts', import.meta.url),
    'utf8',
  );
  const serverSource = readFileSync(
    new URL('../../api/src/smart-form-validation.ts', import.meta.url),
    'utf8',
  );

  const cited = [...guardSource.matchAll(/^\s*\/\/ SERVER-RULE: (.+)$/gmu)].map((m) =>
    m[1]!.trim(),
  );

  // Non-vacuity: a citation format change that silently matched nothing would
  // otherwise turn this test into an assertion about an empty list.
  assert.ok(cited.length >= 3, `expected at least 3 SERVER-RULE citations, found ${cited.length}`);

  for (const fragment of cited) {
    assert.ok(
      serverSource.includes(fragment),
      `client guard cites a server rule that is no longer in apps/api/src/smart-form-validation.ts: ${fragment}`,
    );
  }
});

test('no client guard refuses a structured-fallback player prop that has no event', () => {
  // The specific regression UTV2-1859 repaired, asserted on the guard's own
  // behaviour rather than on the absence of a string.
  assert.equal(
    evaluateSubmissionGuards({
      sportId: 'NBA',
      identityMode: 'structured-fallback',
      canonicalEventId: null,
      selectedPlayerId: 'player-123',
    }),
    null,
  );
});

test('WORK-2026110705: stale offers state surfaces the last-observed timestamp, distinct from the generic empty message', () => {
  const stale = describeOffersState({
    status: 'stale',
    newestObservedAt: '2026-06-30T12:41:02.424Z',
    freshSince: '2026-11-08T14:00:00.000Z',
    truncated: false,
  });
  assert.ok(stale);
  assert.equal(stale.tone, 'stale');
  assert.match(stale.label, /Stale offers/);
  assert.match(stale.label, /Jun 30, 8:41\sAM ET$/);
  assert.equal(stale.lastObservedAt, '2026-06-30T12:41:02.424Z');
  assert.doesNotMatch(stale.label, /No live offers/);

  const empty = describeOffersState({ status: 'empty', newestObservedAt: null, freshSince: 'x', truncated: false });
  assert.equal(empty?.tone, 'none');
  assert.notEqual(empty?.label, stale.label);
});

test('WORK-2026122852: an observed time is Eastern, with the day unless it is today', () => {
  const now = new Date('2026-12-28T19:15:00.000Z');
  assert.match(formatObservedAt('2026-12-28T19:13:29.659Z', now), /^2:13\sPM ET$/);
  // 11 PM Eastern the day before is already the 28th in UTC.
  assert.match(formatObservedAt('2026-12-28T04:00:00.000Z', now), /^Dec 27, 11:00\sPM ET$/);
});

test('WORK-2026122852: prices that were not read are never reported as no live offers', () => {
  assert.equal(describeUnreadOffers(false, false), 'Choose a game for live offers');
  assert.equal(describeUnreadOffers(true, false), 'Loading offers');
  assert.equal(describeUnreadOffers(true, true), 'Offers didn’t load');
});

test('WORK-2026110705: truncated fresh offers are flagged partial; complete fresh and missing state are silent', () => {
  const partial = describeOffersState({
    status: 'fresh',
    newestObservedAt: '2026-11-08T13:59:00.000Z',
    freshSince: '2026-11-08T12:00:00.000Z',
    truncated: true,
  });
  assert.match(partial?.label ?? '', /Partial offers/);
  assert.equal(
    describeOffersState({ status: 'fresh', newestObservedAt: '2026-11-08T13:59:00.000Z', freshSince: 'x', truncated: false }),
    null,
  );
  assert.equal(describeOffersState(undefined), null);
});

test('WORK-2026110705: BetForm routes an empty offers list through the offers state before falling back to "No live offers"', () => {
  const source = readFileSync(new URL('../app/submit/components/BetForm.tsx', import.meta.url), 'utf8');
  assert.match(source, /describeOffersState\(eventBrowse\.offersState\)/);
  assert.match(source, /offersStateNotice\.label/);
});

// ---------------------------------------------------------------------------
// WORK-2026110802: canonical teams + one manually entered player
// ---------------------------------------------------------------------------

const ALL_SEARCH_STATES: PlayerSearchResolution[] = ['idle', 'searching', 'results', 'not-found', 'error', 'resolved'];

test('WORK-2026110802: manual player entry is offered only after a definitive not-found in the structured team fallback', () => {
  for (const state of ALL_SEARCH_STATES) {
    assert.equal(
      canOfferManualPlayer({
        identityMode: 'structured-fallback',
        isPlayerProp: true,
        selectedPlayerId: null,
        playerSearchResolution: state,
      }),
      state === 'not-found',
      `search state ${state}`,
    );
  }
  // Not offered once a canonical player is selected, outside player props, or outside the
  // structured team fallback (canonical+event has the event's players; all-manual has its own path).
  assert.equal(canOfferManualPlayer({ identityMode: 'structured-fallback', isPlayerProp: true, selectedPlayerId: 'player-1', playerSearchResolution: 'not-found' }), false);
  assert.equal(canOfferManualPlayer({ identityMode: 'structured-fallback', isPlayerProp: false, selectedPlayerId: null, playerSearchResolution: 'not-found' }), false);
  assert.equal(canOfferManualPlayer({ identityMode: 'canonical', isPlayerProp: true, selectedPlayerId: null, playerSearchResolution: 'not-found' }), false);
  assert.equal(canOfferManualPlayer({ identityMode: 'manual', isPlayerProp: true, selectedPlayerId: null, playerSearchResolution: 'not-found' }), false);
});

const manualPlayerGuardBase = {
  sportId: 'NBA',
  identityMode: 'structured-fallback' as const,
  awayParticipantName: 'Boston Celtics',
  homeParticipantName: 'Milwaukee Bucks',
  team: 'Milwaukee Bucks',
  playerName: 'Tyler Herro',
  canonicalEventId: null,
  selectedPlayerId: null,
  isPlayerProp: true,
  manualPlayerRequested: true,
  playerSearchResolution: 'not-found' as PlayerSearchResolution,
  distributionMode: 'track-only' as const,
};

test('WORK-2026110802: the client guard accepts a typed player only after a definitive not-found, never after an errored or unrun search', () => {
  assert.equal(evaluateSubmissionGuards(manualPlayerGuardBase), null);
  for (const state of ['error', 'idle', 'searching', 'results', 'resolved'] as const) {
    const failure = evaluateSubmissionGuards({ ...manualPlayerGuardBase, playerSearchResolution: state });
    assert.equal(failure?.code, 'manual-player-requires-definitive-not-found', `search state ${state}`);
  }
  assert.match(
    evaluateSubmissionGuards({ ...manualPlayerGuardBase, playerSearchResolution: 'error' })?.description ?? '',
    /failed search is never saved as an unverified manual player/,
  );
});

test('WORK-2026110802: without the manual choice, a typed player name is still refused in every search state', () => {
  for (const state of ALL_SEARCH_STATES) {
    const failure = evaluateSubmissionGuards({ ...manualPlayerGuardBase, manualPlayerRequested: false, playerSearchResolution: state });
    assert.equal(failure?.code, 'player-requires-selection', `search state ${state}`);
  }
  // The refusal points at the manual path only when that path is actually available.
  assert.match(
    evaluateSubmissionGuards({ ...manualPlayerGuardBase, manualPlayerRequested: false })?.description ?? '',
    /Player not found: enter manually/,
  );
  assert.match(
    evaluateSubmissionGuards({ ...manualPlayerGuardBase, manualPlayerRequested: false, playerSearchResolution: 'error' })?.description ?? '',
    /Typing a name is not enough/,
  );
});

test('WORK-2026110802: the client guard keeps a manual player Track Only and out of every other identity shape', () => {
  assert.equal(
    evaluateSubmissionGuards({ ...manualPlayerGuardBase, distributionMode: 'delivery-eligible' })?.code,
    'manual-player-requires-track-only',
  );
  assert.equal(
    evaluateSubmissionGuards({ ...manualPlayerGuardBase, selectedPlayerId: 'player-tatum' })?.code,
    'manual-player-with-canonical-player',
  );
  assert.equal(
    evaluateSubmissionGuards({ ...manualPlayerGuardBase, identityMode: 'canonical', canonicalEventId: 'event-1' })?.code,
    'manual-player-requires-structured-teams',
  );
  assert.equal(
    evaluateSubmissionGuards({ ...manualPlayerGuardBase, canonicalEventId: 'event-1' })?.code,
    'manual-player-requires-structured-teams',
  );
  assert.equal(
    evaluateSubmissionGuards({ ...manualPlayerGuardBase, playerName: '   ' })?.code,
    'manual-player-requires-name',
  );
});

const structuredResolution = (
  sportId: string,
  away: [string, string],
  home: [string, string],
  team: [string, string],
): CanonicalParticipantResolution => ({
  resolution: 'canonical',
  sportId,
  eventId: null,
  eventName: `${away[1]} @ ${home[1]}`,
  away: { participantId: away[0], displayName: away[1], participantType: 'team', teamId: null },
  home: { participantId: home[0], displayName: home[1], participantType: 'team', teamId: null },
  team: { participantId: team[0], displayName: team[1], participantType: 'team', teamId: null },
  player: null,
});

for (const shape of [
  { label: 'Herro', sport: 'NBA', statType: 'Threes', line: 2.5, market: 'player.threes', player: 'Tyler Herro', away: ['team-bos', 'Boston Celtics'], home: ['team-mil', 'Milwaukee Bucks'], team: ['team-mil', 'Milwaukee Bucks'] },
  { label: 'Burries', sport: 'NBA', statType: 'Rebounds', line: 4.5, market: 'player.rebounds', player: 'Burries', away: ['team-bos', 'Boston Celtics'], home: ['team-mil', 'Milwaukee Bucks'], team: ['team-bos', 'Boston Celtics'] },
  { label: 'Dulcich', sport: 'NFL', statType: 'Receptions', line: 3.5, market: 'player.receptions', player: 'Greg Dulcich', away: ['team-det', 'Detroit Lions'], home: ['team-mia', 'Miami Dolphins'], team: ['team-det', 'Detroit Lions'] },
] as const) {
  test(`WORK-2026110802: the ${shape.label} payload carries canonical teams, a manual player, Track Only and manual provenance`, () => {
    const eventName = `${shape.away[1]} @ ${shape.home[1]}`;
    const resolution = withManualPlayer(
      structuredResolution(shape.sport, [...shape.away], [...shape.home], [...shape.team]),
      `  ${shape.player} `,
    );
    const payload = buildSubmissionPayload(
      buildBaseValues({
        sport: shape.sport,
        marketType: 'player-prop',
        eventName,
        playerName: shape.player,
        statType: shape.statType,
        direction: 'over',
        line: shape.line,
        odds: -110,
        team: shape.team[1],
        trackOnly: true,
      }),
      {
        submissionMode: 'manual',
        eventId: null,
        teamId: shape.team[0],
        playerId: null,
        distributionMode: 'track-only',
        participantResolution: resolution,
        playerProvenance: 'manual-unverified-identity',
      },
    );

    assert.equal(payload.market, shape.market);
    assert.deepEqual(payload.metadata?.participantResolution, {
      resolution: 'canonical',
      sportId: shape.sport,
      eventId: null,
      eventName,
      away: { participantId: shape.away[0], displayName: shape.away[1], participantType: 'team', teamId: null },
      home: { participantId: shape.home[0], displayName: shape.home[1], participantType: 'team', teamId: null },
      team: { participantId: shape.team[0], displayName: shape.team[1], participantType: 'team', teamId: null },
      player: null,
      manualPlayer: { displayName: shape.player, canonicalParticipantId: null, reason: 'unverified-identity' },
    });
    assert.equal(payload.metadata?.distributionMode, 'track-only');
    assert.equal(payload.metadata?.playerProvenance, 'manual-unverified-identity');
    // PM F3: the manual labels agree with the provenance -- never manualEntry:false beside it.
    assert.equal(payload.metadata?.manualEntry, true);
    assert.deepEqual(payload.metadata?.manualOverrideFields, ['player']);
    assert.equal(payload.metadata?.playerId, null);
    assert.equal(payload.metadata?.participantId, null);
    assert.equal(payload.metadata?.player, shape.player);
    assert.equal(payload.metadata?.teamId, shape.team[0]);
    assert.equal(payload.metadata?.eventId, null);
    assert.equal(payload.metadata?.selectedOffer, null);
  });
}

test('WORK-2026110802: withManualPlayer drops any canonical player and event id', () => {
  const resolution = withManualPlayer(
    {
      ...structuredResolution('NBA', ['team-bos', 'Boston Celtics'], ['team-mil', 'Milwaukee Bucks'], ['team-bos', 'Boston Celtics']),
      eventId: 'event-should-not-survive',
      player: { participantId: 'player-tatum', displayName: 'Jayson Tatum', participantType: 'player', teamId: 'team-bos' },
    },
    'Burries',
  );
  assert.equal(resolution.player, null);
  assert.equal(resolution.eventId, null);
  assert.deepEqual(resolution.manualPlayer, { displayName: 'Burries', canonicalParticipantId: null, reason: 'unverified-identity' });
});

test('WORK-2026110802: a payload without a manual player carries no player provenance claim', () => {
  const payload = buildSubmissionPayload(buildBaseValues(), { playerId: 'player-1' });
  assert.equal('playerProvenance' in (payload.metadata ?? {}), false);
});

test('WORK-2026110802 F3: the client provenance constant is the contract constant', async () => {
  const contracts = await import('@unit-talk/contracts');
  const { MANUAL_PLAYER_PROVENANCE } = await import('../lib/form-utils');
  assert.equal(MANUAL_PLAYER_PROVENANCE, contracts.manualPlayerProvenance);
});

test('WORK-2026110802: the form sends the unverified-identity stamp and reason, never the legacy ones', async () => {
  const contracts = await import('@unit-talk/contracts');
  const { MANUAL_PLAYER_PROVENANCE, MANUAL_PLAYER_REASON } = await import('../lib/form-utils');
  assert.equal(MANUAL_PLAYER_PROVENANCE, 'manual-unverified-identity');
  assert.equal(MANUAL_PLAYER_REASON, contracts.manualPlayerReason);
  assert.equal(MANUAL_PLAYER_REASON, 'unverified-identity');
  assert.notEqual(MANUAL_PLAYER_PROVENANCE, contracts.legacyManualPlayerProvenance);
  assert.notEqual(MANUAL_PLAYER_REASON, contracts.legacyManualPlayerReason);
  // The legacy stamp is still recognized as a manual, unverified player.
  assert.equal(contracts.isManualPlayerProvenance('manual-coverage-gap'), true);
  assert.equal(contracts.isManualPlayerProvenance('manual-unverified-identity'), true);
  assert.equal(contracts.isManualPlayerProvenance('canonical'), false);
});

test('WORK-2026110802 F3: a manual player keeps other manual fields and adds player once', () => {
  const payload = buildSubmissionPayload(buildBaseValues({ sportsbook: 'PrizePicks' }), {
    manualOverrideFields: ['sportsbook', 'player'],
    playerProvenance: 'manual-unverified-identity',
  });
  assert.equal(payload.metadata?.manualEntry, true);
  assert.deepEqual(payload.metadata?.manualOverrideFields, ['sportsbook', 'player']);
});

test('WORK-2026110802 F3: without a manual player no player label is added', () => {
  const payload = buildSubmissionPayload(buildBaseValues(), { manualOverrideFields: [], playerProvenance: null });
  assert.equal(payload.metadata?.manualEntry, false);
  assert.deepEqual(payload.metadata?.manualOverrideFields, []);
  assert.equal(payload.metadata?.playerProvenance, undefined);
});

test('WORK-2026110802 P3: the client player-prop market keys match the contract copy the API enforces', async () => {
  // The API binds a manual player to EXACTLY the market the form builds
  // (resolveSmartFormPlayerPropMarketKey). The client cannot import contract runtime values
  // (next build), so the tables are copied; this test keeps them identical.
  const contracts = await import('@unit-talk/contracts');
  const source = readFileSync(new URL('../lib/form-utils.ts', import.meta.url), 'utf8');
  const clientStats = [...source.matchAll(/^\s*(?:'([^']+)'|([a-z0-9]+)):\s*'player[._][a-z0-9_.]*',?$/gmu)].map(
    (match) => match[1] ?? match[2],
  );
  assert.ok(clientStats.length > 20, `parsed ${clientStats.length} client stat keys`);
  const stats = new Set([...clientStats, ...contracts.smartFormPlayerPropStatTypes()]);
  const sports = new Set([...contracts.smartFormPlayerPropSports, 'SOCCER', 'MMA', 'TENNIS', 'nba', ' NFL ', '']);
  let compared = 0;
  for (const sport of sports) {
    for (const stat of stats) {
      for (const spelling of [stat, stat.toUpperCase(), ` ${stat} `]) {
        assert.equal(
          resolvePlayerPropMarketKey(sport, spelling),
          contracts.resolveSmartFormPlayerPropMarketKey(sport, spelling),
          `${JSON.stringify(sport)} / ${JSON.stringify(spelling)}`,
        );
        compared += 1;
      }
    }
  }
  assert.ok(compared > 500, `${compared} comparisons`);
});

test('WORK-2026110802 confirm: the client 409 code is the contract constant', async () => {
  const contracts = await import('@unit-talk/contracts');
  const { MANUAL_PLAYER_CONFIRMATION_REQUIRED_CODE } = await import('../lib/form-utils');
  assert.equal(MANUAL_PLAYER_CONFIRMATION_REQUIRED_CODE, contracts.manualPlayerConfirmationRequiredCode);
});

test('WORK-2026110802 confirm: only a well-formed 409 yields candidates to show', async () => {
  const { readManualPlayerCandidates } = await import('../lib/form-utils');
  const code = 'SMART_FORM_MANUAL_PLAYER_CONFIRMATION_REQUIRED';
  const candidate = { participantId: 'p-1', displayName: 'Tyler Adams', teamId: 'team-bos', teamName: 'Boston Celtics' };
  assert.deepEqual(readManualPlayerCandidates({ code, details: { candidates: [candidate] } }), [candidate]);
  assert.deepEqual(readManualPlayerCandidates({ code, details: { candidates: [] } }), []);
  assert.deepEqual(
    readManualPlayerCandidates({ code, details: { candidates: [{ participantId: 'p-2', displayName: 'X', teamId: 7 }] } }),
    [{ participantId: 'p-2', displayName: 'X', teamId: null, teamName: null }],
  );
  for (const error of [
    null,
    new Error('confirm'),
    { code: 'SMART_FORM_RELATIONSHIP_INVALID', details: { candidates: [candidate] } },
    { code, details: null },
    { code, details: { candidates: 'p-1' } },
    { code, details: { candidates: [candidate, { displayName: 'no id' }] } },
    { code, details: { candidates: [null] } },
  ]) {
    assert.equal(readManualPlayerCandidates(error), null, JSON.stringify(error));
  }
});

test('WORK-2026110802 confirm: the confirmation rides on manualPlayer only when given', async () => {
  const { withManualPlayer } = await import('../lib/form-utils');
  const resolution = {
    resolution: 'canonical',
    sportId: 'NBA',
    eventId: null,
    eventName: 'A @ B',
    away: null,
    home: null,
    team: null,
    player: null,
  } as unknown as CanonicalParticipantResolution;
  assert.deepEqual(withManualPlayer(resolution, ' Tyler Herro ').manualPlayer, {
    displayName: 'Tyler Herro',
    canonicalParticipantId: null,
    reason: 'unverified-identity',
  });
  assert.deepEqual(withManualPlayer(resolution, 'Tyler Herro', ['p-1', 'p-2']).manualPlayer, {
    displayName: 'Tyler Herro',
    canonicalParticipantId: null,
    reason: 'unverified-identity',
    confirmedNotCandidates: ['p-1', 'p-2'],
  });
  // An empty confirmation (the "suggestions changed" case) is still sent, as [].
  assert.deepEqual(withManualPlayer(resolution, 'Tyler Herro', []).manualPlayer?.confirmedNotCandidates, []);
});

test('WORK-2026110802 (Codex P2): a picked candidate maps to its own matchup side, or to none', () => {
  const sides = [
    { participantId: 'team-celtics', label: 'Boston Celtics' },
    { participantId: 'team-knicks', label: 'New York Knicks' },
  ];
  // Same side as the selected team: that side (the form keeps it).
  assert.equal(manualPlayerCandidateSide({ teamId: 'team-knicks' }, sides), sides[1]);
  // The other matchup side: that side, so the form switches the leg's team to it.
  assert.equal(manualPlayerCandidateSide({ teamId: 'team-celtics' }, sides), sides[0]);
  // Neither matchup team, or no team: null, so the candidate cannot be picked.
  assert.equal(manualPlayerCandidateSide({ teamId: 'team-lakers' }, sides), null);
  assert.equal(manualPlayerCandidateSide({ teamId: null }, sides), null);
  // A side without a canonical id never matches, even a candidate without a team.
  assert.equal(
    manualPlayerCandidateSide({ teamId: null }, [{ participantId: null, label: 'Unresolved' }, sides[1]!]),
    null,
  );
});

test('a pick the form stops is described by the fields the capper sees, in form order', () => {
  const invalid = betFormSchema.safeParse({
    ...buildBaseValues(),
    trackOnly: undefined,
    capperConviction: undefined,
    odds: undefined,
  });
  assert.equal(invalid.success, false);
  assert.equal(
    describeInvalidFields(invalid.error!.flatten().fieldErrors),
    'Missing or not valid: Odds, Conviction, Official pick or Track Only.',
  );
  // Every field of the form has a name to show.
  for (const field of Object.keys(betFormSchema._def.schema.shape)) {
    assert.match(describeInvalidFields({ [field]: true }), /^Missing or not valid: [A-Z]/u, field);
  }
  assert.equal(describeInvalidFields({}), 'Check the highlighted fields and submit again.');
});

test('WORK-2026122591: a fight is sent as two players and a picked player, never as teams', () => {
  const side = (id: string, displayName: string) => ({ participantId: id, displayName, participantType: 'team' as const, teamId: null });
  const participantResolution = withPlayerSides({
    resolution: 'canonical',
    sportId: 'MMA',
    eventId: null,
    eventName: 'Fighter A @ Fighter B',
    away: side('fighter-a', 'Fighter A'),
    home: side('fighter-b', 'Fighter B'),
    team: side('fighter-b', 'Fighter B'),
    player: null,
  });
  const payload = buildSubmissionPayload(
    buildBaseValues({ sport: 'MMA', marketType: 'moneyline', eventName: 'Fighter A @ Fighter B', team: 'Fighter B', playerName: '' }),
    { teamId: 'fighter-b', playerId: null, pickedSideIsPlayer: true, participantResolution },
  );
  assert.equal(payload.selection, 'Fighter B');
  const metadata = payload.metadata as Record<string, unknown>;
  assert.equal(metadata['player'], 'Fighter B');
  assert.equal(metadata['playerId'], 'fighter-b');
  assert.equal(metadata['participantId'], 'fighter-b');
  assert.equal(metadata['team'], undefined);
  assert.equal(metadata['teamId'], null);
  const fighter = (id: string, displayName: string) => ({ participantId: id, displayName, participantType: 'player', teamId: null });
  assert.deepEqual(metadata['participantResolution'], {
    ...participantResolution,
    away: fighter('fighter-a', 'Fighter A'),
    home: fighter('fighter-b', 'Fighter B'),
    team: null,
    player: fighter('fighter-b', 'Fighter B'),
  });
});

test('WORK-2026122591: a fight needs a picked fighter, and no listed event', () => {
  const guard = (selectedSideId: string | null, canonicalEventId: string | null = null) =>
    evaluateSubmissionGuards({
      sportId: 'MMA',
      identityMode: canonicalEventId ? 'canonical' : 'structured-fallback',
      canonicalEventId,
      selectedSideId,
    })?.code ?? null;
  assert.equal(guard('fighter-a'), null);
  assert.equal(guard('fighter-a', 'event-1'), null);
  assert.equal(guard(null), 'fighter-requires-selection');
  assert.equal(guard(null, 'event-1'), 'fighter-requires-selection');
});

test('only an explicit Official choice asks for delivery', () => {
  assert.equal(distributionModeFor(false), 'delivery-eligible');
  assert.equal(distributionModeFor(true), 'track-only');
  assert.equal(distributionModeFor(undefined), 'track-only');
});

test('a player is placed on their side of the game by either team id', () => {
  const sides = [
    { participantId: 'p-bos', teamId: 'bos', displayName: 'Boston Celtics' },
    { participantId: 'p-nyk', teamId: null, displayName: 'New York Knicks' },
  ];
  assert.equal(findPlayerSide('BOS', sides)?.displayName, 'Boston Celtics');
  assert.equal(findPlayerSide('p-nyk', sides)?.displayName, 'New York Knicks');
  assert.equal(findPlayerSide('lal', sides), null);
  assert.equal(findPlayerSide(null, sides), null);
  assert.equal(isSameSide('bos', 'p-bos', sides), true);
  assert.equal(isSameSide('bos', 'p-nyk', sides), false);
  assert.equal(isSameSide('lal', 'p-lal', sides), false);
  assert.equal(isSameSide(null, null, sides), false);
});

test('a started game is described, and an upcoming or unknown start is not', () => {
  const now = Date.parse('2026-12-31T22:07:00Z');
  assert.match(describeStartedGame('2026-12-31T22:00:00Z', now) ?? '', /5:00 PM.*7 min ago/);
  assert.match(describeStartedGame('2026-12-31T20:00:00Z', now) ?? '', /2 hr 7 min ago/);
  assert.equal(describeStartedGame('2026-12-31T22:30:00Z', now), null);
  assert.equal(describeStartedGame(null, now), null);
  assert.equal(describeStartedGame('not a date', now), null);
});
