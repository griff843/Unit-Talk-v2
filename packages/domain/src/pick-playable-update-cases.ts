import assert from 'node:assert/strict';
import test from 'node:test';
import { type CurrentBookOffer, type PublishedPickPosition } from './pick-line-update.js';
import { booksMovedTogether, evaluatePickPlayable, pickPlayableText } from './pick-playable-update.js';

const now = new Date('2026-12-29T22:00:00Z');
const offer = (book: string, line: number | null, over = -110, under = -110, minutes = 1): CurrentBookOffer => ({
  bookmakerKey: book, line, overOdds: over, underOdds: under, observedAt: new Date(now.getTime() - minutes * 60_000).toISOString() });
const pick = (marketType: PublishedPickPosition['marketType'], side: 'over' | 'under', line: number | null, odds = -110): PublishedPickPosition => ({ marketType, side, line, odds });
const points = { sport: 'NBA', providerMarketKey: 'points-all-game-ou' };
const state = (position: PublishedPickPosition, offers: CurrentBookOffer[], market = points) => evaluatePickPlayable(position, offers, now, market).state;
const two = (line: number | null, over = -110, under = -110) => [offer('draftkings', line, over, under), offer('fanduel', line, over, under)];

test('price and line are judged together, not by how far the line moved', () => {
  const over = pick('player_prop', 'over', 13.5);
  assert.equal(state(over, two(14.5)), 'late', 'one point at the same price costs about six wins in 100');
  assert.equal(state(over, two(14.5, 120, -145)), 'none', 'the better price pays for the point');
  assert.equal(state(over, two(13.5, -135, 110)), 'late', 'the line never moved, but the price did');
  assert.equal(state(over, two(13.5, -115, -105)), 'none');
  assert.equal(state(over, two(13.5, -120, 100)), 'late', 'ten cents at -110 is the whole edge of a good capper');
  assert.equal(state(over, two(13.5, 100, -120)), 'none', 'the same ten cents the other way is not a turn');
  assert.equal(state(pick('moneyline', 'over', null, 110), two(null, -115, -105)), 'late');
  assert.equal(state(pick('moneyline', 'over', null, -425), two(null, -445, 340)), 'none', 'twenty cents at -425 is nothing');
  assert.equal(state(pick('spread', 'over', -3.5), two(-3.5, -130, 110)), 'late', 'a game line at the same number is judged by price');
});

test('a bigger move never counts for less, even far from a low line', () => {
  const assists = { sport: 'NBA', providerMarketKey: 'assists-all-game-ou' };
  let last = 0;
  for (const line of [1.5, 2.5, 3.5, 4.5, 5.5, 9.5]) {
    const update = evaluatePickPlayable(pick('player_prop', 'over', 0.5), two(line), now, assists);
    assert.ok(update.state === 'late', `${line}`);
    assert.ok(update.change! >= last && update.change! <= 1, `${line}`);
    last = update.change!;
  }
});

test('a pick is still worth betting while one book has the number', () => {
  const over = pick('player_prop', 'over', 13.5);
  assert.equal(state(over, [offer('draftkings', 15.5), offer('betmgm', 15.5), offer('fanduel', 13.5)]), 'none');
  assert.equal(state(over, [offer('draftkings', 11.5), offer('betmgm', 11.5), offer('fanduel', 13.5)]), 'none', 'one book has not turned');
  assert.equal(state(over, [offer('draftkings', 15.5)].concat(offer('fanduel', 13.5, -110, -110, 60))), 'none', 'one current price, and another book lists it');
});

test('each side is read from its own side', () => {
  assert.equal(state(pick('player_prop', 'under', 13.5), two(11.5)), 'late');
  assert.equal(state(pick('player_prop', 'under', 13.5), two(15.5)), 'turned');
  assert.equal(state(pick('player_prop', 'over', 13.5), two(11.5)), 'turned');
});

test('a market nobody has measured needs a bigger move that every book agrees on', () => {
  // Home -7 posted. The away side is the stored home line with its sign changed.
  assert.equal(state(pick('spread', 'over', -7), two(-9.5)), 'late');
  assert.equal(state(pick('spread', 'under', -7), two(4.5)), 'turned');
  assert.equal(state(pick('spread', 'over', -7), two(-7.5)), 'none');
  assert.equal(state(pick('total', 'over', 220.5), [offer('a', 224.5), offer('b', 224.5), offer('c', 220.5)]), 'none', 'a book still has it');
  assert.equal(state(pick('total', 'under', 220.5), two(224.5)), 'turned');
});

test('the real December 31 picks: an unmeasured line stays quiet when the price may pay for it', () => {
  const nfl = (providerMarketKey: string) => ({ sport: 'NFL', providerMarketKey });
  const hill = [offer('betmgm', 37.5, -125, -105), offer('draftkings', 39.5, -113, -111), offer('fanduel', 38.5, -113, -113), offer('pinnacle', 38.5, -120, -104)];
  assert.equal(state(pick('player_prop', 'over', 35.5, -140), hill, nfl('rushing_yards-all-game-ou')), 'none');
  assert.equal(state(pick('player_prop', 'over', 35.5, -110), hill.map((quote) => ({ ...quote, overOdds: -113 })), nfl('rushing_yards-all-game-ou')), 'late', 'the same move at the same price');
  assert.equal(state(pick('player_prop', 'over', 8.5, -155), [offer('draftkings', 9.5, 104, -135)], nfl('defense_combinedTackles-all-game-ou')), 'none');
  // Spurs and Hornets over 208.5, which lost. Every book had gone below it at about the same price.
  const spurs = [offer('draftkings', 205.5, -108, -112), offer('fanduel', 206.5, -105, -115), offer('pinnacle', 206.5, -104, -108), offer('bovada', 206.5)];
  assert.equal(state(pick('total', 'over', 208.5), spurs), 'turned');
  assert.equal(state(pick('total', 'over', 208.5), spurs.map((quote) => ({ ...quote, overOdds: -125 }))), 'none', 'the easier line costs more');
});

test('a better price everywhere counts as turned only when the posted price no longer pays', () => {
  assert.equal(state(pick('moneyline', 'over', null, -110), two(null, 105, -125)), 'turned');
  assert.equal(state(pick('moneyline', 'over', null, 150), two(null, 190, -230)), 'turned');
  assert.equal(state(pick('moneyline', 'over', null, 150), two(null, 175, 175)), 'none', 'no fee in these prices, so the chance still covers +150');
});

test('a pick without a usable number is left alone', () => {
  assert.equal(state(pick('total', 'over', null), two(224.5)), 'none');
  assert.equal(state(pick('moneyline', 'over', null, 0), two(null, -200, 170)), 'none');
  assert.equal(state(pick('player_prop', 'over', 13.5), []), 'none');
});

test('the texts say what it costs and never promise a result', () => {
  const said = (position: PublishedPickPosition, offers: CurrentBookOffer[], market = points) => {
    const update = evaluatePickPlayable(position, offers, now, market);
    assert.ok(update.state !== 'none');
    return pickPlayableText('Payton Pritchard Over 13.5', update);
  };
  assert.deepEqual(said(pick('player_prop', 'over', 13.5), two(15.5)), {
    title: 'Too late to bet · Payton Pritchard Over 13.5',
    text: "Posted: Over 13.5 at -110. Best of 2 books now: Over 15.5 at -110 (DraftKings).\nHaven't bet it? Skip it. No book we checked still has the posted bet. "
      + "From the books' odds and past NBA results, we estimate betting it now costs 12 wins in 100.\n"
      + 'Already bet it? If you got the posted bet, we estimate it is better than any we found now.',
  });
  assert.match(said(pick('player_prop', 'over', 13.5), two(13.5, -150, 120)).text, /It now has to win 60 in 100 to break even, up from 52\.\nAlready bet it\? If you got the posted bet, your number is better/);
  assert.deepEqual(said(pick('player_prop', 'over', 13.5), two(11.5)), {
    title: 'Market turned · Payton Pritchard Over 13.5',
    text: 'Posted: Over 13.5 at -110. Both books we checked are easier now, such as Over 11.5 at -110 (FanDuel). '
      + "From the books' odds and past NBA results, we estimate the posted bet wins 38 in 100. At the posted price it needs 52 to break even.\n"
      + "Haven't bet it? Over 11.5 at -110 is an easier number than ours, but that alone isn't a reason to bet. Check the news first. We don't know why it moved.\n"
      + 'Already bet it? Ride it out, or get off it by betting Under 11.5 too. That makes a loss smaller if the other side wins, and takes away from a win if ours does. '
      + 'If it lands on 12 or 13, you lose both. At the prices we found, no split comes out ahead whichever side wins.',
  });
  const spread = said(pick('spread', 'over', -2.5), two(1.5)).text;
  assert.match(spread, /by betting the other side at -1\.5 too\..* If the margin lands between the two numbers, you lose both\./);
  assert.match(said(pick('moneyline', 'over', null, -110), two(null, 105, -125)).text, /From the books' odds, we estimate the posted bet wins 47 in 100\..*\n.*\nAlready bet it\? Ride it out, or get off it by betting the other side too\./);
  const tackles = { sport: 'NFL', providerMarketKey: 'defense_combinedTackles-all-game-ou' };
  assert.match(said(pick('player_prop', 'over', 8.5), [offer('draftkings', 9.5)], tackles).text, /Only DraftKings has this line, now Over 9\.5 at -110\.\nHaven't bet it\? Skip it\. No book we checked still has the posted bet\.\n/);
});

test('the way off a bet is a price a book really has, with its own line', () => {
  const sided = (book: string, line: number, over: number | null, under: number | null): CurrentBookOffer => ({ ...offer(book, line), overOdds: over, underOdds: under });
  const have = (position: PublishedPickPosition, offers: CurrentBookOffer[]) => {
    const update = evaluatePickPlayable(position, offers, now, points);
    assert.ok(update.state === 'turned');
    return pickPlayableText('Pick', update).text.split('\nAlready bet it? ')[1]!;
  };
  const over = pick('player_prop', 'over', 25.5);
  const ours = [sided('draftkings', 21.5, -110, null), sided('fanduel', 21.5, -110, null)];
  assert.equal(have(over, ours), 'No book we checked has a price on the other side now.');
  assert.match(have(over, [...ours, sided('betmgm', 23.5, null, -115), sided('caesars', 22.5, null, -105)]),
    /^Ride it out, or get off it by betting Under 23\.5 at BetMGM too\..* If it lands on 24 or 25, you lose both\./);
  assert.match(have(pick('spread', 'over', -2.5), [sided('draftkings', 1.5, -110, null), sided('fanduel', 1.5, -110, null), sided('betmgm', 0.5, null, -110)]),
    /betting the other side at -0\.5 at BetMGM too\..* If the margin lands between the two numbers, you lose both\./);
});

test('books moved together only when three or more made the same real move', () => {
  const over = pick('player_prop', 'over', 13.5);
  const at = (...lines: Array<[string, number, number?]>) => lines.map(([bookmakerKey, line, odds = -110]) => ({ bookmakerKey, line, odds, observedAt: now.toISOString() }));
  const before = at(['pinnacle', 13.5], ['draftkings', 13.5], ['fanduel', 13.5], ['bet365', 13.5]);
  const together = (after: ReturnType<typeof at>, direction: 'late' | 'turned' = 'late', from = before) => booksMovedTogether(over, from, after, direction, points);
  assert.equal(together(at(['pinnacle', 14.5], ['draftkings', 14.5], ['fanduel', 13.5, -130])), true);
  assert.equal(together(at(['bet365', 12.5], ['draftkings', 12.5], ['fanduel', 12.5]), 'turned'), true);
  assert.equal(together(at(['pinnacle', 14.5], ['draftkings', 14.5], ['fanduel', 13.5])), false, 'two books');
  assert.equal(together(at(['pinnacle', 14.5], ['draftkings', 14.5], ['fanduel', 12.5])), false, 'one went the other way');
  assert.equal(together(at(['pinnacle', 14.5, 120], ['draftkings', 14.5, 120], ['fanduel', 14.5, 120])), false, 'the price paid for the line');
  assert.equal(together(at(['pinnacle', 14.5], ['draftkings', 14.5], ['bovada', 14.5])), false, 'a book with no earlier price');
});
