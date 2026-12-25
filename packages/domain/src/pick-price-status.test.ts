import assert from 'node:assert/strict';
import test from 'node:test';

import {
  comparePickQuotes,
  evaluatePickPrice,
  formatPickPriceStatus,
  type CurrentBookPrice,
  type EvaluatePickPriceInput,
} from './pick-price-status.js';
import type { PublishedPickPosition } from './published-pick-update.js';

const NOW = new Date('2026-06-01T22:00:00.000Z');
const over: PublishedPickPosition = { marketType: 'total', side: 'over', line: 7.5, odds: -110 };
const under: PublishedPickPosition = { ...over, side: 'under' };
const home: PublishedPickPosition = { marketType: 'spread', side: 'over', line: -3.5, odds: -110 };
const away: PublishedPickPosition = { marketType: 'spread', side: 'under', line: 3.5, odds: -110 };
const homeMl: PublishedPickPosition = { marketType: 'moneyline', side: 'over', line: null, odds: 120 };

function price(line: number | null, overOdds: number | null, underOdds: number | null, extra: Partial<CurrentBookPrice> = {}): CurrentBookPrice {
  return { bookmakerKey: 'fanduel', line, overOdds, underOdds, observedAt: '2026-06-01T21:58:00.000Z', ...extra };
}

function evaluate(position: PublishedPickPosition, prices: CurrentBookPrice[], extra: Partial<EvaluatePickPriceInput> = {}) {
  return evaluatePickPrice({
    position, prices, limit: null, startsAt: '2026-06-01T23:00:00.000Z', now: NOW, maxAgeMs: 10 * 60_000, ...extra,
  });
}

test('WORK-2026122531: the same or a better number is still good, a worse one has moved', () => {
  for (const [position, line, overOdds, underOdds, state] of [
    [over, 7.5, -110, -110, 'still-good'],
    [over, 7, -110, -110, 'still-good'],
    [over, 7.5, -125, 105, 'moved'],
    [over, 8, -110, -110, 'moved'],
    [under, 8, -110, -110, 'still-good'],
    [under, 7, -110, -110, 'moved'],
    [home, -3, -110, -110, 'still-good'],
    [home, -4.5, -110, -110, 'moved'],
    [away, -4.5, -110, -110, 'still-good'],
    [away, -3, -110, -110, 'moved'],
    [homeMl, null, 125, -145, 'still-good'],
    [homeMl, null, -105, -115, 'moved'],
  ] as const) {
    assert.equal(evaluate(position, [price(line, overOdds, underOdds)]).state, state, `${position.marketType} ${position.side} ${line} ${overOdds}`);
  }
});

test('WORK-2026122531: prices compare by payout across even money', () => {
  assert.equal(comparePickQuotes(over, { line: 7.5, odds: 100 }, { line: 7.5, odds: -105 }), 'better');
  assert.equal(comparePickQuotes(over, { line: 7.5, odds: 100 }, { line: 7.5, odds: -100 }), 'same');
  assert.throws(() => comparePickQuotes(over, { line: null, odds: -110 }, { line: 7.5, odds: -110 }), RangeError);
});

test('WORK-2026122531: an easier line at a worse price is unclear, never still good', () => {
  assert.equal(evaluate(over, [price(7, -140, 115)]).state, 'unclear');
  assert.equal(evaluate(over, [price(8, 105, -130)]).state, 'unclear');
});

test("WORK-2026122531: the capper's limit widens what is still good, and stops there", () => {
  const limit = { line: 7.5, odds: -120 };
  const at = (odds: number) => evaluate(over, [price(7.5, odds, 100)], { limit });
  assert.deepEqual([at(-120).state, at(-121).state], ['still-good', 'moved']);
  const status = at(-120);
  assert.equal(status.state === 'still-good' && status.basis, 'limit');
  assert.equal(evaluate(over, [price(8, -110, -110)], { limit }).state, 'moved', 'worse than posted is not unclear');
  assert.equal(evaluate(over, [price(7.5, -110, -110)], { limit: { line: 7.5, odds: 0 } }).state, 'unavailable');
});

test('WORK-2026122531: one book still at the number is enough, and the best price at the posted line is shown', () => {
  const status = evaluate(over, [
    price(8, -110, -110, { bookmakerKey: 'betmgm' }),
    price(7.5, -108, -112, { bookmakerKey: 'draftkings' }),
    price(7.5, -105, -115, { bookmakerKey: 'pinnacle' }),
    price(7, -110, -110, { bookmakerKey: 'bovada' }),
  ]);
  assert.equal(status.state === 'still-good' && status.best.bookmakerKey, 'pinnacle');
});

test('WORK-2026122531: old, future, undated and unusable prices are never current', () => {
  for (const bad of [
    price(7.5, -110, -110, { observedAt: '2026-06-01T21:49:59.000Z' }),
    price(7.5, -110, -110, { observedAt: '2026-06-01T22:05:00.000Z' }),
    price(7.5, -110, -110, { observedAt: 'soon' }),
    price(7.5, null, -110),
    price(null, -110, -110),
    price(7.5, 0, -110),
  ]) {
    assert.equal(evaluate(over, [bad]).state, 'unavailable');
  }
  assert.equal(evaluate(over, []).state, 'unavailable');
});

test('WORK-2026122531: a started game is closed and an unknown start makes no claim', () => {
  const prices = [price(7.5, -110, -110)];
  assert.equal(evaluate(over, prices, { startsAt: NOW.toISOString() }).state, 'closed');
  assert.equal(evaluate(over, prices, { startsAt: null }).state, 'unavailable');
  assert.equal(evaluate(over, prices, { startsAt: 'tonight' }).state, 'unavailable');
});

test('WORK-2026122531: the text shows the price now, the posted price, the limit and the age', () => {
  const limit = { line: 3, odds: -115 };
  const prices = [price(-3, -108, -112)];
  assert.equal(
    formatPickPriceStatus(away, limit, evaluate(away, prices, { limit })),
    'Still good: +3 (-112) at FanDuel\nPosted: +3.5 (-110)\nGood down to: +3 (-115)\nPrice seen <t:1780351080:R>',
  );
  assert.equal(
    formatPickPriceStatus(homeMl, null, evaluate(homeMl, [price(null, -105, -115)])),
    'Price moved: now -105 at FanDuel\nPosted: +120\nPrice seen <t:1780351080:R>',
  );
  assert.equal(formatPickPriceStatus(over, null, evaluate(over, [])), 'Current price unavailable.');
  assert.equal(formatPickPriceStatus(over, null, { state: 'closed' }), 'Closed: the game has started.');
});
