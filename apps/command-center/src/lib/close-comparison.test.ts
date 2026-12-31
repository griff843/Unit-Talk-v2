import { test } from 'node:test';
import assert from 'node:assert/strict';

import { compareWithClose, countCloseOutcomes, renderCloseRecord } from './close-comparison';

function moved(key: string, pickLine: number, closingLine: number, over: number | null, under: number | null) {
  return {
    clvStatus: 'closing_line_moved',
    clvResolvedMarketKey: key,
    clvPickLine: pickLine,
    clvClosingLine: closingLine,
    clvClosingOverOdds: over,
    clvClosingUnderOdds: under,
  };
}
const SPREAD = 'points-all-game-sp';
const TOTAL = 'points-all-game-ou';
const team = (side: string) => ({
  participantResolution: {
    team: { participantId: side },
    home: { participantId: 'home' },
    away: { participantId: 'away' },
  },
});
const total = (selection: string, odds: number) => ({ selection, odds, metadata: {} });
const spread = (side: string, odds: number) => ({ selection: 'Team', odds, metadata: team(side) });

test('the three moved lines settled in December 2026', () => {
  assert.deepEqual(compareWithClose(moved(SPREAD, -7, -6.5, -102, -108), spread('home', -110)), {
    outcome: 'behind',
    text: 'Did not beat the close. Picked -7 (-110), closed -6.5 (-102): worse line, worse price.',
  });
  assert.deepEqual(compareWithClose(moved(TOTAL, 217.5, 222.5, -113, 100), total('O 217.5', -180)), {
    outcome: 'mixed',
    text: 'Mixed. Picked 217.5 (-180), closed 222.5 (-113): better line, worse price.',
  });
  assert.deepEqual(compareWithClose(moved(SPREAD, -4, -7.5, 102, -113), spread('home', -180)), {
    outcome: 'mixed',
    text: 'Mixed. Picked -4 (-180), closed -7.5 (+102): better line, worse price.',
  });
});

test('an under wants the higher line and is priced from the second column', () => {
  const close = moved(TOTAL, 222.5, 217.5, -300, -110);
  assert.equal(compareWithClose(close, total('U 222.5', -105)).outcome, 'beat');
  assert.equal(compareWithClose(close, total('Under 222.5', -110)).outcome, 'beat', 'same price, better line');
  assert.equal(compareWithClose(close, total('U 222.5', -130)).outcome, 'mixed');
  assert.equal(compareWithClose(moved(TOTAL, 210, 217.5, -300, -110), total('U 210', -120)).outcome, 'behind');
});

test('an away spread uses its own line and the second price', () => {
  assert.deepEqual(compareWithClose(moved(SPREAD, 7.5, 6, 150, -110), spread('away', 100)), {
    outcome: 'beat',
    text: 'Beat the close. Picked +7.5 (+100), closed +6 (-110): better line, better price.',
  });
});

test('-100 and +100 are the same price', () => {
  assert.match(compareWithClose(moved(TOTAL, 8, 8.5, 100, 100), total('O 8', -100)).text, /same price/);
});

test('at the same line the saved CLV decides, including a moneyline', () => {
  const saved = (clvPercent: number, pickOdds: number, closingOdds: number) => ({
    clvStatus: 'computed', closeTrusted: true, clvVersion: 2, clvPercent, clv: { pickOdds, closingOdds },
  });
  assert.deepEqual(compareWithClose(saved(-0.9524, -425, -400), null), {
    outcome: 'behind',
    text: 'Did not beat the close. Picked at -425, closed at -400.',
  });
  assert.equal(compareWithClose(saved(1.2, 110, 105), null).outcome, 'beat');
  assert.equal(compareWithClose(saved(0, -110, -110), null).outcome, 'matched');
});

test('anything it cannot know is no comparison, never a guess', () => {
  const cases: Array<[unknown, Parameters<typeof compareWithClose>[1]]> = [
    [null, null],
    [{ clvStatus: 'missing_closing_line' }, total('O 8', -110)],
    [{ clvStatus: 'stale_closing_line' }, total('O 8', -110)],
    // An older CLV without the trusted mark never counts.
    [{ clvStatus: 'computed', clvPercent: 4 }, total('O 8', -110)],
    [moved(TOTAL, 8, 9, -110, -110), null],
    [moved(TOTAL, 8, 9, null, -110), total('O 8', -110)],
    [moved(TOTAL, 8, 9, -110, -110), total('Lakers', -110)],
    [moved(SPREAD, -4, -5, -110, -110), spread('someone else', -110)],
    [moved(SPREAD, -4, -5, -110, -110), { selection: 'Lions -4', odds: -110, metadata: {} }],
  ];
  for (const [payload, pick] of cases) assert.equal(compareWithClose(payload, pick).outcome, 'none');
});

test('the record always states mixed and missing', () => {
  const counts = countCloseOutcomes(['beat', 'behind', 'matched', 'mixed', 'mixed', 'none']);
  assert.equal(renderCloseRecord(counts), 'Beat the close: 1 of 3. Matched: 1. Mixed: 2. No comparison: 1.');
  assert.equal(
    renderCloseRecord(countCloseOutcomes([])),
    'Beat the close: 0 of 0. Matched: 0. Mixed: 0. No comparison: 0.',
  );
});
