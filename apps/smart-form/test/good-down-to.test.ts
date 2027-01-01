import assert from 'node:assert/strict';
import test from 'node:test';
import { betFormSchema, type BetFormValues } from '../lib/form-schema.ts';
import { buildSubmissionPayload } from '../lib/form-utils.ts';
import { formatGoodDownTo, resolveGoodDownTo } from '../lib/good-down-to.ts';

const base = {
  sport: 'NBA', eventName: 'Knicks vs Heat', odds: -110, units: 1, capperConviction: 8,
  capper: 'griff843', gameDate: '2026-12-25', sportsbook: 'DraftKings', trackOnly: true,
};
const over = { ...base, marketType: 'player-prop', playerName: 'Jalen Brunson', statType: 'Points', direction: 'over', line: 24.5 };
const under = { ...over, direction: 'under' };
const spread = { ...base, marketType: 'spread', team: 'Knicks', line: -3.5 };
const moneyline = { ...base, marketType: 'moneyline', team: 'Knicks', odds: 130 };

const parse = (values: Record<string, unknown>) => betFormSchema.safeParse(values);
const saved = (values: Record<string, unknown>) =>
  buildSubmissionPayload(betFormSchema.parse(values) as BetFormValues).metadata?.goodDownTo;
const errorFields = (values: Record<string, unknown>) => {
  const result = parse(values);
  return result.success ? [] : result.error.issues.map((issue) => String(issue.path[0]));
};

test('a blank limit is valid, is never read as zero and is not saved', () => {
  for (const blank of [undefined, null, '', ' ']) {
    const values = { ...over, goodDownToLine: blank, goodDownToOdds: blank };
    const parsed = betFormSchema.parse(values);
    assert.equal(parsed.goodDownToLine, undefined);
    assert.equal(parsed.goodDownToOdds, undefined);
    assert.equal('goodDownTo' in (buildSubmissionPayload(parsed).metadata ?? {}), false);
  }
});

test('the limit is saved as entered, and a blank half is the pick itself', () => {
  assert.deepEqual(saved({ ...over, goodDownToLine: 25.5, goodDownToOdds: -120 }), { line: 25.5, odds: -120 });
  assert.deepEqual(saved({ ...over, goodDownToLine: '25.5' }), { line: 25.5, odds: -110 });
  assert.deepEqual(saved({ ...over, goodDownToOdds: -125 }), { line: 24.5, odds: -125 });
  assert.deepEqual(saved({ ...spread, line: 1.5, goodDownToLine: 0 }), { line: 0, odds: -110 });
  assert.deepEqual(saved({ ...moneyline, goodDownToOdds: 110 }), { line: null, odds: 110 });
});

test('a moneyline limit has no line, even if one is left over', () => {
  assert.deepEqual(resolveGoodDownTo({ marketType: 'moneyline', odds: 130, goodDownToLine: 5, goodDownToOdds: 110 }), { line: null, odds: 110 });
  assert.equal(resolveGoodDownTo({ marketType: 'moneyline', odds: 130, goodDownToLine: 5 }), null);
});

test('a limit line better than the pick is refused in the direction of the pick', () => {
  assert.deepEqual(errorFields({ ...over, goodDownToLine: 23.5 }), ['goodDownToLine']);
  assert.deepEqual(errorFields({ ...over, goodDownToLine: 25.5 }), []);
  assert.deepEqual(errorFields({ ...under, goodDownToLine: 25.5 }), ['goodDownToLine']);
  assert.deepEqual(errorFields({ ...under, goodDownToLine: 23.5 }), []);
  assert.deepEqual(errorFields({ ...spread, goodDownToLine: -2.5 }), ['goodDownToLine']);
  assert.deepEqual(errorFields({ ...spread, goodDownToLine: 4.5, goodDownToOdds: -120 }), ['goodDownToLine']);
  assert.deepEqual(errorFields({ ...spread, goodDownToLine: -4.5 }), []);
});

test('limit odds better than the pick are refused only when the line is the same', () => {
  assert.deepEqual(errorFields({ ...over, goodDownToOdds: 100 }), ['goodDownToOdds']);
  assert.deepEqual(errorFields({ ...over, goodDownToLine: 25.5, goodDownToOdds: 100 }), []);
  assert.deepEqual(errorFields({ ...moneyline, goodDownToOdds: 140 }), ['goodDownToOdds']);
  assert.deepEqual(errorFields({ ...moneyline, goodDownToOdds: -105 }), []);
  assert.deepEqual(errorFields({ ...over, odds: 100, goodDownToOdds: -100 }), []);
});

test('limit numbers follow the same ranges as the pick', () => {
  assert.deepEqual(errorFields({ ...over, goodDownToOdds: -50 }), ['goodDownToOdds']);
  assert.deepEqual(errorFields({ ...over, goodDownToOdds: -110.5 }), ['goodDownToOdds']);
  assert.deepEqual(errorFields({ ...over, goodDownToOdds: '-' }), ['goodDownToOdds']);
  assert.deepEqual(errorFields({ ...over, goodDownToLine: 1000 }), ['goodDownToLine']);
});

test('the limit is shown with signs where they matter', () => {
  assert.equal(formatGoodDownTo({ line: 3.5, odds: 105 }, 'spread'), '+3.5 at +105');
  assert.equal(formatGoodDownTo({ line: 25.5, odds: -120 }, 'player-prop'), '25.5 at -120');
  assert.equal(formatGoodDownTo({ line: null, odds: 110 }, 'moneyline'), '+110');
});
