import assert from 'node:assert/strict';
import test from 'node:test';
import { isTicketField, selectionIssues } from '../lib/phone-steps';

const names = (values: Parameters<typeof selectionIssues>[0]) => selectionIssues(values).map((issue) => issue.name);
const spread = { sport: 'NBA', marketType: 'spread', eventName: 'A @ B', gameDate: '2026-04-02', team: 'A', line: -3.5 } as const;

test('a complete selection opens the ticket, whatever the ticket still asks for', () => {
  assert.deepEqual(names(spread), []);
  assert.deepEqual(names({ ...spread, odds: 7, goodDownToLine: 99 }), []);
});

test('the fields checked only once everything else is valid are still named before the ticket', () => {
  assert.deepEqual(names({ ...spread, team: '', line: undefined }), ['team', 'line']);
  assert.deepEqual(names({ ...spread, eventName: '' }), ['eventName']);
  assert.ok(names({ ...spread, marketType: 'player-prop' }).includes('playerName'));
});

test('no field of the selection belongs to the ticket', () => {
  for (const name of ['team', 'line', 'eventName', 'playerName', 'statType', 'direction', 'marketType']) assert.equal(isTicketField(name), false);
  for (const name of ['odds', 'units', 'capperConviction', 'trackOnly']) assert.equal(isTicketField(name), true);
});
