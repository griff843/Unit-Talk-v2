import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyPublishedPickLineMove,
  isPublishedPickUpdatesLive,
  readPublishedPickDestination,
  type PublishedPickPosition,
} from './published-pick-update.js';

const total = (side: 'over' | 'under', line = 7.5): PublishedPickPosition => ({ marketType: 'total', side, line, odds: -110 });
const move = (marketType: PublishedPickPosition['marketType'], oldLine: number, newLine: number, movedSide?: 'over' | 'under') =>
  ({ marketType, oldLine, newLine, movedSide });

test('WORK-2026122105: Over 7.5 is helped by a move to 8.5 and hurt by a move to 6.5; Under mirrors it', () => {
  assert.equal(classifyPublishedPickLineMove(total('over'), move('total', 7.5, 8.5)).kind, 'helps');
  assert.equal(classifyPublishedPickLineMove(total('over'), move('total', 7.5, 6.5)).kind, 'hurts');
  assert.equal(classifyPublishedPickLineMove(total('under'), move('total', 7.5, 8.5)).kind, 'hurts');
  assert.equal(classifyPublishedPickLineMove(total('under'), move('total', 7.5, 6.5)).kind, 'helps');
  // Compared with the pick's own line, not the old market line.
  assert.equal(classifyPublishedPickLineMove(total('over', 9.5), move('total', 7.5, 8.5)).kind, 'hurts');
  assert.equal(classifyPublishedPickLineMove(total('over'), move('total', 6.5, 7.5)).kind, 'no-update');
  const prop: PublishedPickPosition = { marketType: 'player_prop', side: 'over', line: 24.5, odds: -115 };
  assert.equal(classifyPublishedPickLineMove(prop, move('player_prop', 24.5, 26.5)).kind, 'helps');
});

test('WORK-2026122105: spreads compare from the pick team side, with stored lines from the home side', () => {
  const home: PublishedPickPosition = { marketType: 'spread', side: 'over', line: -3.5, odds: -110 };
  const away: PublishedPickPosition = { marketType: 'spread', side: 'under', line: 3.5, odds: -110 };
  // Home now -4.5: the market asks more of home, so home -3.5 holds the better number.
  assert.deepEqual(
    [classifyPublishedPickLineMove(home, move('spread', -3.5, -4.5)).kind, classifyPublishedPickLineMove(away, move('spread', -3.5, -4.5)).kind],
    ['helps', 'hurts'],
  );
  assert.deepEqual(
    [classifyPublishedPickLineMove(home, move('spread', -3.5, -2.5)).kind, classifyPublishedPickLineMove(away, move('spread', -3.5, -2.5)).kind],
    ['hurts', 'helps'],
  );
  const verdict = classifyPublishedPickLineMove(away, move('spread', -3.5, -2.5));
  assert.equal(verdict.kind === 'helps' && verdict.marketLineForPick, 2.5);
});

test('WORK-2026122105: moneylines compare price, on the pick side or the other side', () => {
  const home: PublishedPickPosition = { marketType: 'moneyline', side: 'over', line: null, odds: -110 };
  const away: PublishedPickPosition = { marketType: 'moneyline', side: 'under', line: null, odds: 120 };
  // Home shortened -110 to -140: toward home.
  assert.equal(classifyPublishedPickLineMove(home, move('moneyline', -110, -140, 'over')).kind, 'helps');
  assert.equal(classifyPublishedPickLineMove(away, move('moneyline', -110, -140, 'over')).kind, 'hurts');
  // Away drifted +120 to +150: away from away.
  assert.equal(classifyPublishedPickLineMove(away, move('moneyline', 120, 150, 'under')).kind, 'hurts');
  assert.equal(classifyPublishedPickLineMove(home, move('moneyline', 120, 150, 'under')).kind, 'helps');
  // Crossing even money: +105 to -105 is toward that side.
  assert.equal(classifyPublishedPickLineMove(home, move('moneyline', 105, -105, 'over')).kind, 'helps');
  assert.equal(classifyPublishedPickLineMove(home, move('moneyline', -110, -140)).kind, 'no-update', 'no moved side');
});

test('WORK-2026122105: a move on another market type, or a pick with no line, gives no update', () => {
  assert.equal(classifyPublishedPickLineMove(total('over'), move('spread', -3.5, -4.5)).kind, 'no-update');
  assert.equal(classifyPublishedPickLineMove({ ...total('over'), line: null }, move('total', 7.5, 8.5)).kind, 'no-update');
  assert.equal(classifyPublishedPickLineMove(total('over'), move('total', Number.NaN, 8.5)).kind, 'no-update');
});

test('WORK-2026122105: only exactly "true" turns the switch on', () => {
  assert.deepEqual(
    [undefined, null, '', 'false', 'TRUE', 'True', '1', 'yes', ' true', 'true '].map(isPublishedPickUpdatesLive),
    Array(10).fill(false),
  );
  assert.equal(isPublishedPickUpdatesLive('true'), true);
});

test('WORK-2026122105: a malformed pin reads as no destination', () => {
  const pin = {
    version: 'capper-discord-routing/v1', audience: 'staff-canary', guildId: '123456789012345678',
    channelId: '223456789012345678', capperId: 'capper-a', source: 'capper-metadata',
  };
  assert.equal(readPublishedPickDestination({ deliveryDestination: pin })?.audience, 'staff-canary');
  assert.equal(readPublishedPickDestination({ deliveryDestination: { ...pin, channelId: 'general' } }), null);
  assert.equal(readPublishedPickDestination({}), null);
  assert.equal(readPublishedPickDestination(null), null);
});
