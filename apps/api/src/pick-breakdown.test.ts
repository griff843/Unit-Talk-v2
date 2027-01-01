import assert from 'node:assert/strict';
import test from 'node:test';
import type { SubmissionPayload } from '@unit-talk/contracts';
import { evaluateCapperDeliveryAuthorization } from './capper-delivery-authorization.js';
import { withCheckedBreakdown } from './pick-breakdown.js';

const WHY = 'Their bullpen threw seven innings last night.';
const pick = (stakeUnits: number, metadata: Record<string, unknown>): SubmissionPayload => ({
  source: 'smart-form', market: 'moneyline', selection: 'Knicks ML', odds: -110, stakeUnits, metadata,
});
const official = {
  distributionMode: 'delivery-eligible',
  deliveryAuthorization: evaluateCapperDeliveryAuthorization({
    capperId: 'griff843',
    isAuthenticatedCapper: true,
    env: { UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: 'true', UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'griff843' },
  }),
};

test('a pick of any size is accepted without a breakdown, and unchanged', () => {
  for (const allowed of [pick(3, official), pick(5, official), pick(5, { distributionMode: 'track-only' }), pick(5, {})]) {
    assert.equal(withCheckedBreakdown(allowed), allowed);
  }
});

test('a short breakdown is kept, and one too long to post is refused', () => {
  const given = (why: string) => withCheckedBreakdown(pick(3, { ...official, breakdown: { why } }));
  assert.deepEqual(given('Too short.').metadata?.['breakdown'], { why: 'Too short.' });
  assert.throws(() => given('x'.repeat(601)), { code: 'BREAKDOWN_TOO_LONG' });
});

test('only the trimmed words are kept', () => {
  const checked = withCheckedBreakdown(pick(4, { ...official, breakdown: { why: ` ${WHY}`, risk: 7, extra: true } }));
  assert.deepEqual(checked.metadata, { ...official, breakdown: { why: WHY } });
  assert.deepEqual(withCheckedBreakdown(pick(1, { breakdown: 'text' })).metadata, {});
});
