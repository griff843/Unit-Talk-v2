import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DECEMBER_16, LAYOUT_SAMPLES, buildSample, queuedSample } from './official-pick-samples.js';
import { NoCard, readPickFacts } from './pick-facts.js';
import {
  byBestUnits,
  recapCapperCard,
  recapSummaryCard,
  recapTotals,
  type RecapCardResult,
  type RecapCardRow,
} from './recap-cards.js';
import type { Card } from './types.js';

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

/** As for pick cards: every text box inside the card, and no two boxes overlapping. */
function checkBoxes(card: Card, id: string): void {
  for (const [i, a] of card.boxes.entries()) {
    assert.ok(
      a.x >= 49 && a.y >= 20 && a.x + a.width <= 1200 && a.y + a.height <= card.height - 15,
      `${id} out of bounds ${JSON.stringify(a)}`,
    );
    for (const b of card.boxes.slice(i + 1))
      assert.ok(
        a.x + a.width <= b.x + 0.1 ||
          b.x + b.width <= a.x + 0.1 ||
          a.y + a.height <= b.y + 0.1 ||
          b.y + b.height <= a.y + 0.1,
        `${id} overlap ${JSON.stringify([a, b])}`,
      );
  }
}
const daily = { period: 'daily' as const, date: 'Wed, Dec 16' };
const row = async (sampleId: string, result: RecapCardResult): Promise<RecapCardRow> => {
  const sample = [...DECEMBER_16, ...LAYOUT_SAMPLES].find((s) => s.id === sampleId)!;
  return { view: (await buildSample(sample)).view, ...result };
};

test('a capper card with exactly 10 rows draws in full, with nothing overlapping', async () => {
  const rows = await Promise.all(
    Array.from({ length: 10 }, (_, i) => row(DECEMBER_16[i % DECEMBER_16.length]!.id, results[i % results.length]!)),
  );
  const card = recapCapperCard('griff843', rows, daily, { rightsPolicy: 'owner-accepted' });
  assert.ok(card, 'ten rows draw');
  assert.equal(card.height, 200 + 10 * 86 + 30);
  for (let i = 0; i < 10; i++)
    for (const part of ['bet', 'meta', 'result', 'units'])
      assert.ok(card.boxes.some((b) => b.id === `${part}${i}`), `row ${i} has its ${part}`);
  checkBoxes(card, 'ten rows');
});

test('the longest prop draws on a capper card in full, with nothing overlapping', async () => {
  // Shai Gilgeous-Alexander, Points + Rebounds + Assists: the longest name and stat of the samples.
  const longest = await row('prop-framed-long', { result: 'win', units: 2.17, stakeUnits: 2.5 });
  assert.equal(longest.view.name, 'Shai Gilgeous-Alexander');
  const props = await Promise.all(
    ['prop-photo', 'prop-accents', 'prop-short-accent'].map((id) => row(id, { result: 'loss', units: -1.5, stakeUnits: 1.5 })),
  );
  for (const [id, rows] of [
    ['one long prop', [longest]],
    ['ten long props', Array(10).fill(longest)],
    ['long and accented props', [longest, ...props]],
  ] as const) {
    const card = recapCapperCard('Sample Capper A', rows, daily, { rightsPolicy: 'owner-accepted' });
    assert.ok(card, `${id}: drawn with no text cut short`);
    assert.ok(card.boxes.some((b) => b.id === 'name0'), `${id}: the player's name is on the card`);
    checkBoxes(card, id);
  }
});
