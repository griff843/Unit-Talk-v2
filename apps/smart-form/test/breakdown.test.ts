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

test('no pick needs a breakdown, whatever its size', () => {
  for (const values of [{}, { units: 5 }, { breakdownWhy: '   ' }, { breakdownWhy: 'Short.' }, { breakdownWhy: WHY }, { units: 5, trackOnly: true }])
    assert.deepEqual(errors(values), []);
  assert.equal('breakdown' in (payload({ units: 5 }).metadata ?? {}), false);
});

test('the breakdown is saved trimmed, and a blank one is not saved', () => {
  assert.deepEqual(payload({ breakdownWhy: ` ${WHY} `, breakdownRisk: ' He sits. ' }).metadata?.breakdown, { why: WHY, risk: 'He sits.' });
  assert.deepEqual(payload({ breakdownWhy: WHY, breakdownRisk: ' ' }).metadata?.breakdown, { why: WHY });
  assert.equal('breakdown' in (payload({ units: 1, breakdownRisk: 'He sits.' }).metadata ?? {}), false);
});

test('a parlay carries one breakdown for the ticket, and its legs carry none', () => {
  const values = { ...base, breakdownWhy: undefined } as unknown as BetFormValues;
  const added = addLeg([], values, (leg) => buildSubmissionPayload(leg), () => 'leg-1');
  assert.equal(added.ok, true);
  const ticket = buildParlayPayload([...added.legs, ...added.legs], { units: 3, trackOnly: false, sportsbookOdds: 264, breakdownWhy: WHY });
  assert.deepEqual(ticket.metadata?.breakdown, { why: WHY });
  const without = buildParlayPayload([...added.legs, ...added.legs], { units: 5, trackOnly: false, sportsbookOdds: 264 });
  assert.equal('breakdown' in (without.metadata ?? {}), false);
  assert.equal(ticket.legs?.some((leg) => 'breakdown' in (leg.metadata ?? {})), false);
});
