import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateGoodDownTo, evaluatePickLine, pastGoodDownToText, pickLineUpdateText, readGoodDownTo, type CurrentBookOffer, type PickMarket, type PublishedPickPosition,
} from './pick-line-update.js';

const now = new Date('2026-12-29T22:00:00Z');
const offer = (book: string | null, line: number | null, over = -110, under = -110, minutes = 1): CurrentBookOffer => ({
  bookmakerKey: book, line, overOdds: over, underOdds: under, observedAt: new Date(now.getTime() - minutes * 60_000).toISOString() });
const pick = (marketType: PublishedPickPosition['marketType'], side: 'over' | 'under', line: number | null, odds = -110): PublishedPickPosition => ({ marketType, side, line, odds });
const books = (line: number | null, over = -110, under = -110) => ['a', 'b', 'c'].map((book) => offer(book, line, over, under));
const verdict = (position: PublishedPickPosition, offers: CurrentBookOffer[]) => {
  const update = evaluatePickLine(position, offers, now);
  return update.state === 'moved' ? [update.pickNumber, update.marketNumber, update.postedNumber] : update.state;
};

test('totals and props: an over wants a low number, an under a high one', () => {
  assert.deepEqual(verdict(pick('total', 'over', 220.5), books(224.5)), ['better', 'Over 224.5', 'Over 220.5']);
  assert.deepEqual(verdict(pick('total', 'under', 220.5), books(224.5)), ['worse', 'Under 224.5', 'Under 220.5']);
  assert.deepEqual(verdict(pick('player_prop', 'over', 10), books(9.5)), ['worse', 'Over 9.5', 'Over 10']);
  assert.equal(verdict(pick('total', 'over', 220.5), books(221.5)), 'none');
});

test('spreads are stored from the home side and read from the pick side', () => {
  // Home -7 posted, home now -9.5: the pick lays fewer points.
  assert.deepEqual(verdict(pick('spread', 'over', -7), books(-9.5)), ['better', '-9.5', '-7']);
  // Away -7 posted; the stored home line is now +4.5, so the away team is -4.5.
  assert.deepEqual(verdict(pick('spread', 'under', -7), books(4.5)), ['worse', '-4.5', '-7']);
  assert.deepEqual(verdict(pick('spread', 'under', 2.5), books(0)), ['better', 'PK', '+2.5']);
});

test('a moneyline is judged by chance, across the even-money gap', () => {
  assert.equal(verdict(pick('moneyline', 'over', null, -425), books(null, -445, 340)), 'none', 'twenty cents at -425 is nothing');
  assert.deepEqual(verdict(pick('moneyline', 'over', null, 110), books(null, -115, -105)), ['better', '-115', '+110']);
  assert.deepEqual(verdict(pick('moneyline', 'under', null, -120), books(null, -140, 120)), ['worse', '+120', '-120']);
  assert.equal(verdict(pick('moneyline', 'over', null, 102), books(null, -102, -118)), 'none');
});

test('books that differ by half a point: the middle one counts, and one odd book does not', () => {
  const over = pick('total', 'over', 220.5);
  const lines = (...values: number[]) => values.map((line, index) => offer(`b${index}`, line));
  assert.deepEqual(verdict(over, lines(224, 224.5, 224, 225, 224.5, 223.5, 224.5)), ['better', 'Over 224.5', 'Over 220.5']);
  assert.deepEqual(verdict(over, lines(225.5, 224.5)), ['better', 'Over 224.5', 'Over 220.5'], 'the closer of two');
  assert.equal(verdict(over, lines(226, 220.5, 221)), 'none', 'one odd book');
  assert.equal(verdict(over, lines(226, 220.5)), 'none', 'half have not moved');
});

test('no claim without two current books', () => {
  const over = pick('total', 'over', 220.5);
  assert.equal(verdict(over, [offer('a', 224.5)]), 'none', 'one book');
  assert.equal(verdict(over, [offer('a', 224.5), offer(null, 224.5)]), 'none', 'an average is not a book');
  assert.equal(verdict(over, [offer('a', 224.5), offer('b', 224.5, -110, -110, 16)]), 'none', 'an old price');
  assert.equal(verdict(over, [offer('a', 224.5, 0), offer('b', 224.5)]), 'none', 'no usable price on the side');
  assert.equal(verdict(over, [offer('a', 224.5, -110, -110, 9), offer('a', 220.5), offer('b', 220.5)]), 'none', 'the newest number of a book counts');
  assert.equal(verdict(pick('total', 'over', null), books(224.5)), 'none', 'a pick with no line');
});

const nba = (providerMarketKey: string) => ({ sport: 'NBA', providerMarketKey });
const moves = (position: PublishedPickPosition, line: number, market?: PickMarket) =>
  evaluatePickLine(position, books(line), now, market).state === 'moved';

test('a player line counts as moved by what is a real move for that stat', () => {
  const cases: Array<[string, number, number, number]> = [
    // market, posted line, a move that stays quiet, a move that counts
    ['points-all-game-ou', 13.5, 1, 2],
    ['points-all-game-ou', 29.5, 2, 3],
    ['points+rebounds+assists-all-game-ou', 20.5, 1, 2],
    ['rebounds-all-game-ou', 5.5, 0.5, 1],
    ['assists-all-game-ou', 3.5, 0.5, 1],
  ];
  for (const [key, line, quiet, counts] of cases) {
    for (const side of ['over', 'under'] as const) for (const way of [1, -1]) {
      const label = `${key} ${side} ${line} ${way}`;
      assert.equal(moves(pick('player_prop', side, line), line + way * quiet, nba(key)), false, label);
      assert.equal(moves(pick('player_prop', side, line), line + way * counts, nba(key)), true, label);
    }
  }
});

test('an unmeasured player line needs five in a hundred, and never less than half a point', () => {
  const rushing = { sport: 'NFL', providerMarketKey: 'rushing_yards-all-game-ou' };
  assert.equal(moves(pick('player_prop', 'over', 35.5), 37, rushing), false);
  assert.equal(moves(pick('player_prop', 'over', 35.5), 38.5, rushing), true);
  assert.equal(moves(pick('player_prop', 'over', 8.5), 9, { sport: 'NFL', providerMarketKey: 'defense_combinedTackles-all-game-ou' }), true);
  // The NBA sizes are the NBA's only, even where another sport uses the same market name.
  assert.equal(moves(pick('player_prop', 'over', 13.5), 14.5, { sport: 'NCAAB', providerMarketKey: 'points-all-game-ou' }), true);
});

test('one book is enough only for a player line no other book lists, and only for twice the move', () => {
  const over = pick('player_prop', 'over', 8.5);
  const tackles = { sport: 'NFL', providerMarketKey: 'defense_combinedTackles-all-game-ou' };
  const state = (offers: CurrentBookOffer[], position = over) => evaluatePickLine(position, offers, now, tackles);
  const update = state([offer('draftkings', 9.5, 104, -135)]);
  assert.ok(update.state === 'moved');
  assert.deepEqual(pickLineUpdateText('Roquan Smith Over 8.5', update).text.split('\n'), [
    'Now Over 9.5. Posted at Over 8.5.',
    'The posted number is better than what DraftKings offers now.',
    'Only DraftKings has this line among the books we check.',
  ]);
  assert.equal(state([offer('draftkings', 9, 104, -135)]).state, 'none', 'one step is not enough');
  assert.equal(state([offer('draftkings', 9.5), offer('fanduel', 8.5, -110, -110, 60)]).state, 'none', 'another book lists it, with an old price');
  assert.equal(state([offer('draftkings', 9.5, -110, -110, 16)]).state, 'none', 'an old price');
  assert.equal(state([offer('draftkings', 226)], pick('total', 'over', 220.5)).state, 'none', 'a game line has many books');
});

test('the text gives both numbers and no advice', () => {
  const update = evaluatePickLine(pick('total', 'over', 220.5), books(224.5), now);
  assert.ok(update.state === 'moved');
  assert.deepEqual(pickLineUpdateText('Over 220.5', update), {
    title: 'Line moved · Over 220.5',
    text: 'Now Over 224.5. Posted at Over 220.5.\nThe posted number is better than what most books offer now.',
  });
});

const goodDownTo = (position: PublishedPickPosition, line: number | null, odds: number, offers: CurrentBookOffer[]) => {
  const limit = readGoodDownTo(position, { goodDownTo: { line, odds } });
  assert.ok(limit);
  const status = evaluateGoodDownTo(position, limit, offers, now);
  return status.state === 'unknown' ? 'unknown' : [status.state, status.limit, status.best, status.book];
};

test('good down to: within while one book still offers the limit, past only when every book is worse', () => {
  const home = pick('spread', 'over', -3.5);
  assert.deepEqual(goodDownTo(home, -4.5, -115, [offer('fanduel', -4.5, -115), offer('b', -6)]), ['within', '-4.5 at -115', '-4.5 at -115', 'FanDuel']);
  assert.deepEqual(goodDownTo(home, -4.5, -115, [offer('betmgm', -5, -110 - 6), offer('b', -6, -120)]), ['past', '-4.5 at -115', '-5 at -116', 'BetMGM']);
  assert.deepEqual(goodDownTo(home, -4.5, -115, [offer('a', -4.5, -116), offer('b', -4.5, -120)]), ['past', '-4.5 at -115', '-4.5 at -116', 'a'], 'the same line at a worse price');
  // Away +3.5 posted, good down to +2.5. The stored home line is -2, so the away team is +2.
  assert.deepEqual(goodDownTo(pick('spread', 'under', 3.5), 2.5, -110, [offer('a', -2, 100, -120), offer('b', -1.5, 100, -120)]), ['past', '+2.5 at -110', '+2 at -120', 'a']);
  assert.deepEqual(goodDownTo(pick('total', 'over', 220.5), 222.5, -110, books(223, -110)), ['past', 'Over 222.5 at -110', 'Over 223 at -110', 'a']);
  assert.deepEqual(goodDownTo(pick('player_prop', 'under', 28.5), 27.5, -110, books(27.5)), ['within', 'Under 27.5 at -110', 'Under 27.5 at -110', 'a']);
  assert.deepEqual(goodDownTo(pick('moneyline', 'over', null, 110), null, -105, books(null, -106)), ['past', '-105', '-106', 'a']);
  assert.deepEqual(goodDownTo(pick('moneyline', 'over', null, 110), null, -105, books(null, 100)), ['within', '-105', '+100', 'a']);
});

test('good down to: no claim when line and price moved in opposite ways, or without two current books', () => {
  const home = pick('spread', 'over', -3.5);
  assert.equal(goodDownTo(home, -4.5, -115, [offer('a', -5, 120), offer('b', -6, -120)]), 'unknown');
  assert.equal(goodDownTo(home, -4.5, -115, [offer('a', -6, -120)]), 'unknown', 'one book');
  assert.equal(goodDownTo(home, -4.5, -115, [offer('a', -6, -120), offer('b', -6, -120, -110, 16)]), 'unknown', 'an old price');
  // A book's older price does not count once it has a newer one, in either order.
  const [old, fresh] = [offer('a', -4, -110, -110, 9), offer('a', -6, -120)];
  for (const offers of [[old, fresh], [fresh, old]]) assert.equal(goodDownTo(home, -4.5, -115, [...offers, offer('b', -6, -120)])[0], 'past');
  // The posted number is still good, even when the limit trades line for price.
  assert.deepEqual(goodDownTo(home, -4.5, 100, [offer('a', -3.5, -110), offer('b', -6, -120)]), ['within', '-4.5 at +100', '-3.5 at -110', 'a']);
});

test('good down to is only what the capper saved: missing, malformed or easier than the pick is no limit', () => {
  const over = pick('total', 'over', 220.5);
  for (const metadata of [null, {}, { goodDownTo: null }, { goodDownTo: 'Over 222' }, { goodDownTo: { line: 222.5 } },
    { goodDownTo: { line: '222.5', odds: -110 } }, { goodDownTo: { line: 222.5, odds: 50 } }, { goodDownTo: { line: null, odds: -110 } },
    { goodDownTo: { line: 219.5, odds: -110 } }, { goodDownTo: { line: 220.5, odds: 100 } }]) {
    assert.equal(readGoodDownTo(over, metadata), null, JSON.stringify(metadata));
  }
  assert.deepEqual(readGoodDownTo(over, { goodDownTo: { line: 220.5, odds: -120 } }), { line: 220.5, odds: -120 });
  assert.equal(readGoodDownTo(pick('moneyline', 'over', null), { goodDownTo: { line: null, odds: 105 } }), null);
});

test('the good down to text names the limit and a price, and gives no advice', () => {
  assert.deepEqual(pastGoodDownToText('Knicks -3.5', { limit: '-4.5 at -115', best: '-5 at -110', book: 'FanDuel', books: 3 }), {
    title: "Past the capper's limit · Knicks -3.5",
    text: 'Good down to -4.5 at -115. The best of 3 books we checked is now -5 at -110 (FanDuel).',
  });
});
