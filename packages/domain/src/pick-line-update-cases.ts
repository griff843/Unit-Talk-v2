import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePickLine, pickLineUpdateText, type CurrentBookOffer, type PublishedPickPosition } from './pick-line-update.js';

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

test('the text gives both numbers and no advice', () => {
  const update = evaluatePickLine(pick('total', 'over', 220.5), books(224.5), now);
  assert.ok(update.state === 'moved');
  assert.deepEqual(pickLineUpdateText('Over 220.5', update), {
    title: 'Line moved · Over 220.5',
    text: 'Now Over 224.5. Posted at Over 220.5.\nThe posted number is better than what most books offer now.',
  });
});
