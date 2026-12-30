import assert from 'node:assert/strict';
import test from 'node:test';
import { isTeamSportId } from '../lib/form-utils.ts';
import { mapOfferToFormMarketType, resolveOfferMarketTypeId } from '../lib/offer-market.ts';

const offer = (marketTypeId: string | null, providerMarketKey: string, player: string | null = null) => ({
  marketTypeId,
  providerMarketKey,
  participantId: null,
  providerParticipantId: player,
});

test('an SGO points offer with no player is the game total, whatever the alias table says', () => {
  // NBA, NHL, MLB and NFL as production's provider_market_aliases held them on 2026-12-25.
  for (const alias of ['player_points_ou', 'player_goals_ou', 'game_total_ou', null]) {
    const total = offer(alias, 'points-all-game-ou');
    assert.equal(mapOfferToFormMarketType(total), 'total');
    assert.equal(resolveOfferMarketTypeId(total), 'game_total_ou');
  }
});

test('WORK-2026122802: college game lines are listed under their own markets', () => {
  // College has no alias for the total; the moneyline and spread aliases cover every sport.
  const lines = [offer('moneyline', 'points-all-game-ml'), offer('spread', 'points-all-game-sp'), offer(null, 'points-all-game-ou')];
  assert.deepEqual(lines.map(mapOfferToFormMarketType), ['moneyline', 'spread', 'total']);
  assert.ok(['NCAAF', 'NCAAB'].every(isTeamSportId));
});

test("the same key with a player stays that player's prop", () => {
  const prop = offer('player_points_ou', 'points-all-game-ou', 'LEBRON_JAMES_1_NBA');
  assert.equal(mapOfferToFormMarketType(prop), 'player-prop');
  assert.equal(resolveOfferMarketTypeId(prop), 'player_points_ou');
});

test('full-game and supported period markets keep their own market', () => {
  assert.equal(mapOfferToFormMarketType(offer('spread', 'points-all-game-sp')), 'spread');
  assert.equal(mapOfferToFormMarketType(offer('moneyline', 'points-all-game-ml')), 'moneyline');
  assert.equal(mapOfferToFormMarketType(offer('team_total_ou', 'points-home-game-ou')), 'team-total');
  assert.equal(mapOfferToFormMarketType(offer('1q_total_ou', 'points-all-1q-ou')), '1q_total_ou');
  assert.equal(mapOfferToFormMarketType(offer('1h_spread', 'points-all-1h-sp')), '1h_spread');
});

test('a market the form does not support is never listed as another bet', () => {
  for (const [alias, key] of [
    ['game_reg_spread', 'points-all-reg-sp'],
    ['game_reg_total_ou', 'points-all-reg-ou'],
    ['game_reg_moneyline', 'points-all-reg-ml'],
    ['game_reg_ml3way', 'points-all-reg-ml3way'],
    ['game_first_to_score_ml', 'firstToScore-all-game-ml'],
    ['2p_spread', 'points-all-2p-sp'],
    ['3p_total_ou', 'points-all-3p-ou'],
    ['1i_spread', 'points-all-1i-sp'],
    ['1h_moneyline', 'points-all-1h-ml3way'],
    ['player_batting_hits_ou', 'batting_hits-all-game-ou'],
    [null, 'firstToScore-all-game-ml'],
  ] as const) {
    assert.equal(mapOfferToFormMarketType(offer(alias, key)), null, key);
  }
});

test('a player price is listed only for the full-game stat it is really for', () => {
  const prop = (alias: string | null, key: string) => mapOfferToFormMarketType(offer(alias, key, 'JAYSON_TATUM_1_NBA'));
  assert.equal(prop('player_pra_ou', 'points+rebounds+assists-all-game-ou'), 'player-prop');
  assert.equal(prop('player_3pm_ou', 'threePointersMade-all-game-ou'), 'player-prop');
  // Production's alias table files these with the full-game market.
  assert.equal(prop('player_pra_ou', 'points+rebounds+assists-all-1h-ou'), null);
  assert.equal(prop('player_assists_ou', 'assists-all-1q-ou'), null);
  // It has no entry for these. The form used to save them as rebounds.
  assert.equal(prop(null, 'offensiveRebounds-all-game-ou'), null);
  assert.equal(prop(null, 'defensiveRebounds-all-game-ou'), null);
});
