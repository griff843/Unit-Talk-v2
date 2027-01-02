import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePickHedge, pickHedgeText } from './pick-hedge-update.js';
import type { CurrentBookOffer, PublishedPickPosition } from './pick-line-update.js';

const now = new Date('2026-12-31T22:00:00Z');
const offer = (book: string, line: number | null, over: number | null, under: number | null, minutes = 1): CurrentBookOffer => ({
  bookmakerKey: book, line, overOdds: over, underOdds: under, observedAt: new Date(now.getTime() - minutes * 60_000).toISOString() });
const pick = (marketType: PublishedPickPosition['marketType'], side: 'over' | 'under', line: number | null, odds = -110): PublishedPickPosition => ({ marketType, side, line, odds });
const points = { sport: 'NBA', providerMarketKey: 'points-all-game-ou' };
const two = (line: number | null, over = -110, under = -110) => [offer('draftkings', line, over, under), offer('fanduel', line, over, under)];
const state = (position: PublishedPickPosition, offers: CurrentBookOffer[], market = points) => evaluatePickHedge(position, offers, now, market).state;

test('a hedge is worth a message when both can win often enough to pay the fees', () => {
  const over = pick('player_prop', 'over', 13.5);
  const hedge = evaluatePickHedge(over, two(16.5), now, points);
  assert.ok(hedge.state === 'both');
  assert.deepEqual([hedge.wins, Math.round(hedge.chance * 100), Math.round(hedge.cost * 100)], [[14, 15, 16], 18, 5]);
  assert.equal(state(over, two(14.5)), 'none', 'one point: both win too rarely');
  assert.equal(state(over, two(16.5, -110, -200)), 'none', 'the price takes it back');
  assert.equal(state(over, two(10.5)), 'none', 'the market moved against the pick, so both could lose');
  const under = evaluatePickHedge(pick('player_prop', 'under', 16.5), two(13.5), now, points);
  assert.ok(under.state === 'both');
  assert.deepEqual(under.wins, [14, 15, 16]);
});

test('a very low line gives no "both can win": the estimate is far too high there', () => {
  const threes = { sport: 'NBA', providerMarketKey: 'threePointersMade-all-game-ou' };
  assert.equal(state(pick('player_prop', 'over', 0.5, 120), two(1.5, 120, -150), threes), 'none');
  assert.equal(state(pick('player_prop', 'under', 1.5, 120), two(0.5, -150, 120), threes), 'none');
  assert.equal(state(pick('player_prop', 'over', 1.5, 120), two(2.5, 200, -130), threes), 'both', 'from 1.5 it holds up');
});

test('a cheap enough other side covers the pick whatever happens', () => {
  const knicks = pick('moneyline', 'under', null, 150);
  assert.equal(state(knicks, two(null, 100, -120)), 'covered');
  assert.equal(state(knicks, two(null, -150, 130)), 'none', 'the two prices cost what they pay');
  assert.equal(state(knicks, two(null, 100, -120), { sport: 'EPL', providerMarketKey: 'points-all-game-ml' }), 'none', 'a draw loses both');
  // Home -5.5 posted. The stored home line is -5.5, so the away side is +5.5.
  assert.equal(state(pick('spread', 'over', -5.5, 120), two(-5.5, -110, 100)), 'covered');
  assert.equal(state(pick('spread', 'over', -5.5, 120), two(-3.5, -110, 100)), 'none', 'away +3.5: a win by four or five loses both');
});

test('no hedge from one book, an old price, or a stat whose results are not measured', () => {
  const over = pick('player_prop', 'over', 13.5);
  assert.equal(state(over, [offer('draftkings', 16.5, -110, -110), offer('fanduel', 13.5, -110, -110)]), 'none');
  assert.equal(state(over, [offer('draftkings', 16.5, -110, -110), offer('fanduel', 16.5, -110, -110, 16)]), 'none');
  assert.equal(state(over, [offer('draftkings', 16.5, -110, null), offer('fanduel', 16.5, -110, -110)]), 'none', 'the other side has no price');
  assert.equal(state(over, two(16.5), { sport: 'NCAAB', providerMarketKey: 'points-all-game-ou' }), 'none');
  assert.equal(state(pick('player_prop', 'over', 14), two(16.5)), 'none', 'a whole number can push');
});

test('the December 31 picks where both sides won were not worth their price', () => {
  // Justice Hill over 35.5 at -140, under 39.5 at -112 and -114: 11% in fees.
  assert.equal(state(pick('player_prop', 'over', 35.5, -140), [offer('draftkings', 39.5, -113, -111), offer('bovada', 39.5, -115, -115)],
    { sport: 'NFL', providerMarketKey: 'rushing_yards-all-game-ou' }), 'none');
  // Roquan Smith over 8.5 at -155, under 9.5 at -135: 18% in fees, for exactly nine tackles.
  assert.equal(state(pick('player_prop', 'over', 8.5, -155), [offer('draftkings', 9.5, 104, -135)],
    { sport: 'NFL', providerMarketKey: 'defense_combinedTackles-all-game-ou' }), 'none');
});

test('the text says what wins and gives no advice', () => {
  const both = evaluatePickHedge(pick('player_prop', 'over', 13.5), two(16.5), now, points);
  assert.ok(both.state !== 'none');
  assert.deepEqual(pickHedgeText('Darius Acuff Points O 13.5', both), {
    title: 'Both can win · Darius Acuff Points O 13.5',
    text: 'Posted: Over 13.5 at -110. Other side now: Under 16.5 at -110 (DraftKings).\n14 to 16 wins both. From past NBA results, we estimate that happens 18 times in 100. Any other result: one wins, one loses. With stakes that would pay back the same, that\'s a small loss.\nThis needs the posted bet.',
  });
  const covered = evaluatePickHedge(pick('moneyline', 'under', null, 150), two(null, 100, -120), now, points);
  assert.ok(covered.state !== 'none');
  assert.deepEqual(pickHedgeText('Knicks', covered), {
    title: 'Both sides covered · Knicks',
    text: 'Posted: +150. Other side now: +100 (DraftKings).\nIf you got the posted price and the other side is still there, $125 on it for each $100 ends at least $25 up, whichever side wins.\nThis needs the posted bet.',
  });
  assert.match(pickHedgeText('Knicks', covered, true).text, /\nThis needs the posted bet\. It's too late for that side now\.$/);
});

test('the split never promises more than either side pays, and a push is named', () => {
  const back = (odds: number) => (odds > 0 ? 1 + odds / 100 : 1 + 100 / -odds);
  for (const [posted, other] of [[120, 105], [-900, 1400], [1400, -900], [-105, 115], [300, -250], [-2000, 5000]] as const) {
    const found = evaluatePickHedge(pick('moneyline', 'over', null, posted), two(null, -5000, other), now, points);
    assert.ok(found.state === 'covered', `${posted} ${other}`);
    const ends = [100 * back(posted), found.against * back(other)].map((paid) => paid - 100 - found.against);
    assert.ok(found.ahead >= 1 && ends.every((value) => value >= found.ahead), `${posted} ${other} ${found.against} ${ends}`);
  }
  const total = evaluatePickHedge(pick('total', 'over', 220, 110), two(220, -130, 110), now, points);
  assert.ok(total.state === 'covered' && total.push);
  assert.match(pickHedgeText('Over 220', total).text, /A push returns both bets\./);
  const winner = (sport: string) => {
    const found = evaluatePickHedge(pick('moneyline', 'over', null, 110), two(null, -130, 110), now, { ...points, sport });
    assert.ok(found.state === 'covered');
    return [found.push, / A push returns both bets\./.test(pickHedgeText('Pick', found).text)];
  };
  assert.deepEqual(winner('NFL'), [true, true], 'an NFL game can end tied');
  assert.deepEqual(winner('NBA'), [false, false]);
});
