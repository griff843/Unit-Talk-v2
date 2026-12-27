// Loaded by merge-gate-verdict.test.ts, which test:ops runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareDecision } from './approval-shadow.mjs';

const decision = (overrides = {}) => ({
  satisfied: false,
  basis: null,
  ownerRefusal: null,
  ownerVerdict: { valid: false, onlyStale: false },
  errors: ['needs the owner'],
  ...overrides,
});

test('the shadow report flags a PR that only the new rules would let through', () => {
  const review = decision({ satisfied: true, basis: 'independent_review' });
  assert.equal(compareDecision('T2', 'failure', review).newly_allowed, true);
  assert.equal(compareDecision('T2', 'success', review).newly_allowed, false);
  assert.equal(compareDecision('T1', 'failure', decision({ ownerVerdict: { valid: true, onlyStale: false } })).newly_allowed, true);
});

test('the shadow report counts an owner verdict for T1 only, and never past a refusal', () => {
  const valid = { ownerVerdict: { valid: true, onlyStale: false } };
  assert.equal(compareDecision('T1', 'success', decision(valid)).next, 'allow');
  assert.equal(compareDecision('T1', 'success', decision({ ...valid, ownerRefusal: 'changes requested' })).next, 'refuse');
  assert.equal(compareDecision('T2', 'success', decision(valid)).newly_refused, true);
  const stale = { ownerVerdict: { valid: false, onlyStale: true } };
  assert.equal(compareDecision('T1', 'success', decision(stale)).basis, 'owner_verdict_carried');
  assert.equal(compareDecision('T1', 'failure', decision(stale)).next, 'refuse');
});
