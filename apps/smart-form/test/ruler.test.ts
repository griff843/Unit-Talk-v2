import test from 'node:test';
import assert from 'node:assert/strict';
import { lineScale, nudge, oddsScale } from '../lib/ruler';

test('odds step in fives and skip everything between -100 and +100', () => {
  const scale = oddsScale(-110);
  assert.equal(nudge(scale, -110, 1), -105);
  assert.equal(nudge(scale, -105, 1), 100);
  assert.equal(nudge(scale, 100, -1), -105);
  assert.equal(nudge(scale, 100, 1), 105);
  for (let step = scale.min; step <= scale.max; step++) assert.ok(Math.abs(scale.toValue(step)) >= 100);
});

test('odds typed between two steps move to the nearest step in that direction', () => {
  assert.equal(nudge(oddsScale(-112), -112, 1), -110);
  assert.equal(nudge(oddsScale(-112), -112, -1), -115);
  assert.equal(nudge(oddsScale(264), 264, 1), 265);
});

test('a ruler always reaches the number it starts from', () => {
  for (const odds of [-5000, 2500]) {
    const scale = oddsScale(odds);
    assert.ok(scale.toStep(odds) >= scale.min && scale.toStep(odds) <= scale.max);
  }
  assert.ok(lineScale(245.5, false).max >= 491);
});

test('lines step in halves, and only a spread goes below zero', () => {
  assert.equal(nudge(lineScale(24.5, false), 24.5, 1), 25);
  assert.equal(nudge(lineScale(0.5, false), 0.5, -1), 0.5);
  assert.equal(nudge(lineScale(0.5, true), 0.5, -1), 0);
  assert.equal(nudge(lineScale(-3.5, true), -3.5, -1), -4);
});
