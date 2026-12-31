import assert from 'node:assert/strict';
import test from 'node:test';
import { resultsRecordUnits } from './results-record.js';

const pick = {
  result: 'win' as const,
  stakeUnits: 2,
  odds: 150,
  changedAfterPosting: false,
};

test('units follow the posted price, a push is risked and a void is not', () => {
  assert.deepEqual(resultsRecordUnits(pick), { risked: 2, net: 3 });
  assert.deepEqual(resultsRecordUnits({ ...pick, odds: -200 }), { risked: 2, net: 1 });
  assert.deepEqual(resultsRecordUnits({ ...pick, result: 'loss' }), { risked: 2, net: -2 });
  assert.deepEqual(resultsRecordUnits({ ...pick, result: 'push' }), { risked: 2, net: 0 });
  assert.deepEqual(resultsRecordUnits({ ...pick, result: 'void', odds: null }), {
    risked: 0,
    net: 0,
  });
});

test('units are unknown, never guessed, without a usable price or stake', () => {
  for (const change of [
    { odds: null },
    { odds: 99 },
    { odds: NaN },
    { stakeUnits: null },
    { stakeUnits: 0 },
    { changedAfterPosting: true },
  ])
    for (const result of ['win', 'loss', 'push'] as const)
      assert.equal(resultsRecordUnits({ ...pick, result, ...change }), null);
});
