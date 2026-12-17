import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DECEMBER_16, queuedSample } from './official-pick-samples.js';
import { NoCard, readPickFacts } from './pick-facts.js';
import {
  byBestUnits,
  recapCapperCard,
  recapSummaryCard,
  recapTotals,
  type RecapCardResult,
} from './recap-cards.js';

const results: RecapCardResult[] = [
  { result: 'loss', units: -3, stakeUnits: 3 },
  { result: 'loss', units: -3, stakeUnits: 3 },
  { result: 'win', units: 2.1052631578947367, stakeUnits: 2 },
  { result: 'loss', units: -5, stakeUnits: 5 },
  { result: 'loss', units: -4, stakeUnits: 4 },
];

test('recap totals add unrounded numbers and round once', () => {
  const totals = recapTotals(results);
  assert.equal(totals.record, '1-4');
  // −12.894736842105263u over 17u risked, unrounded: −75.85%, not −75.88% from a rounded net.
  const net = results.reduce((sum, r) => sum + r.units, 0);
  assert.equal(totals.roiPercent, (net / 17) * 100);
  assert.equal(totals.roiPercent.toFixed(2), "-75.85");
  assert.equal(recapTotals([...results, { result: 'push', units: 0, stakeUnits: 1 }]).record, '1-4-1');
});

test('cappers are ordered by unrounded units, then by name', () => {
  const ordered = byBestUnits([
    { name: 'b', results: [{ result: 'win', units: 1.004, stakeUnits: 1 }] },
    { name: 'a', results: [{ result: 'win', units: 1.004, stakeUnits: 1 }] },
    { name: 'c', results: [{ result: 'win', units: 1.006, stakeUnits: 1 }] },
  ]);
  assert.deepEqual(ordered.map((c) => c.name), ['c', 'a', 'b']);
});

test('a summary takes 1 to 12 cappers, and a capper card at most 10 rows', () => {
  const head = { period: 'weekly' as const, date: 'Dec 7-13' };
  const capper = { name: 'x', results };
  assert.equal(recapSummaryCard([], head, { rightsPolicy: 'owner-accepted' }), null);
  assert.equal(recapSummaryCard(Array(13).fill(capper), head, { rightsPolicy: 'owner-accepted' }), null);
  const row = { view: readPickFacts({ payload: queuedSample(DECEMBER_16[0]!) }), ...results[0]! };
  assert.equal(
    recapCapperCard('x', Array(11).fill(row), { period: 'daily', date: 'Wed, Dec 16' }, { rightsPolicy: 'owner-accepted' }),
    null,
  );
});

test('the pick card rules refuse a parlay and accept the December 16 samples', () => {
  for (const sample of DECEMBER_16) assert.ok(readPickFacts({ payload: queuedSample(sample) }));
  const parlay = queuedSample(DECEMBER_16[0]!) as { metadata: Record<string, unknown> };
  assert.throws(
    () => readPickFacts({ payload: { ...parlay, metadata: { ...parlay.metadata, ticketType: 'parlay' } } }),
    (error: unknown) => error instanceof NoCard,
  );
});
