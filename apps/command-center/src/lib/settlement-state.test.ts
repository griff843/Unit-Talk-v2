import test from 'node:test';
import assert from 'node:assert/strict';

import { isPickAlreadySettled } from './settlement-state.js';

import { checkSettlementScore } from './settlement-score-check.js';

const review = { id: 'review', status: 'manual_review', result: null, correctsId: null, confidence: 'pending', settledAt: null };
const win = { ...review, id: 'win', status: 'settled', result: 'win', confidence: 'confirmed' };
const loss = { ...win, id: 'loss', result: 'loss', correctsId: 'win' };
type Rows = Parameters<typeof isPickAlreadySettled>[1];

function state(status: string, rows: Rows, tip = rows[0]) {
  const pick = { id: 'pick', status };
  return isPickAlreadySettled(pick, rows, {
    ...pick, settlement: tip ? { ...tip, result: tip.result ?? 'unknown', source: 'operator' } : null,
  });
}

test('a posted review opens initial settlement', () => {
  assert.equal(state('posted', [review]), false);
});

test('an initial settlement linked to review is eligible for correction', () => {
  assert.equal(state('settled', [{ ...win, correctsId: review.id }, review]), true);
});

test('Track Only remains validated before and after its first outcome', () => {
  assert.equal(state('validated', []), false);
  assert.equal(state('validated', [win]), true);
});

test('a corrected outcome uses the effective record regardless of row order', () => {
  assert.equal(state('settled', [win, loss], loss), true);
  assert.equal(state('settled', [win, loss], win), null);
});

test('unsettled posted picks remain actionable', () => {
  assert.equal(state('posted', []), false);
});

test('incomplete or contradictory evidence disables action', () => {
  assert.equal(state('settled', []), null);
  assert.equal(state('settled', [review]), null);
  assert.equal(state('settled', [loss]), null);
  assert.equal(state('settled', [win, { ...win, id: 'other' }]), null);
  assert.equal(state('settled', [{ ...win, result: null }]), null);
  assert.equal(isPickAlreadySettled({ id: 'pick', status: 'posted' }, [], null), null);
});

test('voided and unknown lifecycles never enable settlement', () => {
  assert.equal(state('voided', []), null);
  assert.equal(state('future', [win]), null);
});

test('Wichita State score suggests a win only for an unambiguous selection', () => {
  const score = { eventName: 'Wichita State at Kansas State', market: 'spread', line: -6.5, awayScore: 78, homeScore: 69 };
  assert.equal(checkSettlementScore({ ...score, selection: 'Wichita State -6.5' }).result, 'win');
  for (const selection of ['Shockers', 'Wichita State Kansas State']) {
    assert.equal(checkSettlementScore({ ...score, selection }).result, 'unsupported');
  }
});

test('no operator surface decides settlement state for itself', async () => {
  // Acceptance 2, enforced mechanically rather than in prose. These two pages
  // had already drifted once: `/settlement` derived the fact and `/picks/[id]`
  // passed a literal `false`. A future edit that hard-codes the prop, or
  // re-derives the predicate inline, fails here instead of silently telling an
  // operator that a settled pick is unsettled.
  const { readFile } = await import('node:fs/promises');
  const surfaces = [
    new URL('../app/picks/[id]/page.tsx', import.meta.url),
    new URL('../app/settlement/page.tsx', import.meta.url),
  ];

  for (const surface of surfaces) {
    const source = await readFile(surface, 'utf8');
    assert.ok(
      source.includes('isPickAlreadySettled'),
      `${surface.pathname} must obtain settlement state from isPickAlreadySettled()`,
    );
    assert.doesNotMatch(
      source,
      /isAlreadySettled=\{(true|false)\}/,
      `${surface.pathname} must not hard-code isAlreadySettled`,
    );
    assert.doesNotMatch(
      source,
      /status === 'settled'\s*\|\|/,
      `${surface.pathname} must not re-derive the settled predicate inline`,
    );
  }
});
