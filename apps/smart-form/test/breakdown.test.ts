import assert from 'node:assert/strict';
import test from 'node:test';
import { addLeg, buildParlayPayload } from '../lib/bet-slip.ts';
import { betFormSchema, type BetFormValues } from '../lib/form-schema.ts';
import { buildSubmissionPayload } from '../lib/form-utils.ts';

const WHY = 'Their bullpen threw seven innings last night.';
const base = {
  sport: 'NBA', eventName: 'Knicks vs Heat', odds: -110, units: 3, capperConviction: 8, marketType: 'moneyline', team: 'Knicks',
  capper: 'griff843', gameDate: '2027-01-02', sportsbook: 'DraftKings', trackOnly: false,
};
const errors = (values: Record<string, unknown>) => {
  const result = betFormSchema.safeParse({ ...base, ...values });
  return result.success ? [] : result.error.issues.map((issue) => issue.path[0]);
};
const payload = (values: Record<string, unknown>) =>
  buildSubmissionPayload(betFormSchema.parse({ ...base, ...values }) as BetFormValues);

test('an official pick needs a breakdown from 3 units, and no other pick does', () => {
  assert.deepEqual(errors({}), ['breakdownWhy']);
  assert.deepEqual(errors({ units: 5, breakdownWhy: '   ' }), ['breakdownWhy']);
  assert.deepEqual(errors({ breakdownWhy: 'Too short.' }), ['breakdownWhy']);
  assert.deepEqual(errors({ breakdownWhy: WHY }), []);
  assert.deepEqual(errors({ units: 2.5 }), []);
  assert.deepEqual(errors({ units: 5, trackOnly: true }), []);
});

test('the breakdown is saved trimmed, and a blank one is not saved', () => {
  assert.deepEqual(payload({ breakdownWhy: ` ${WHY} `, breakdownRisk: ' He sits. ' }).metadata?.breakdown, { why: WHY, risk: 'He sits.' });
  assert.deepEqual(payload({ breakdownWhy: WHY, breakdownRisk: ' ' }).metadata?.breakdown, { why: WHY });
  assert.equal('breakdown' in (payload({ units: 1, breakdownRisk: 'He sits.' }).metadata ?? {}), false);
});

test('a parlay carries one breakdown for the ticket, and its legs are never asked for one', () => {
  const values = { ...base, breakdownWhy: undefined } as unknown as BetFormValues;
  const added = addLeg([], values, (leg) => buildSubmissionPayload(leg), () => 'leg-1');
  assert.equal(added.ok, true);
  const ticket = buildParlayPayload([...added.legs, ...added.legs], { units: 3, trackOnly: false, sportsbookOdds: 264, breakdownWhy: WHY });
  assert.deepEqual(ticket.metadata?.breakdown, { why: WHY });
  assert.equal(ticket.legs?.some((leg) => 'breakdown' in (leg.metadata ?? {})), false);
});
