import assert from 'node:assert/strict';
import test from 'node:test';
import type { CurrentBookOffer, PublishedPickPosition } from './pick-line-update.js';
import { discordGameTime, gameTimeLabel } from './game-time.js';
import { evaluatePickMove, pickMoveText } from './pick-move-update.js';

const now = new Date('2026-12-31T22:00:00Z');
const pick = (marketType: PublishedPickPosition['marketType'], side: 'over' | 'under', line: number | null): PublishedPickPosition => ({ marketType, side, line, odds: -110 });
const at = (...lines: (number | null)[]): CurrentBookOffer[] => lines.map((line, index) => ({
  bookmakerKey: ['draftkings', 'fanduel', 'pinnacle'][index]!, line, overOdds: -110, underOdds: -110, observedAt: now.toISOString() }));
const moved = (position: PublishedPickPosition, offers: CurrentBookOffer[]) => {
  const move = evaluatePickMove(position, offers, now);
  return move.state === 'moved' ? [move.direction, move.by, move.now] : move.state;
};

test('a line moved only when every book is at least that far away, on the same side', () => {
  const over = pick('total', 'over', 211.5);
  assert.deepEqual(moved(over, at(214.5, 213.5)), ['harder', 2, 'Over 213.5 at -110'], 'the closest book is shown');
  assert.deepEqual(moved(over, at(206.5, 207.5, 208)), ['easier', 3.5, 'Over 208 at -110']);
  assert.equal(moved(over, at(214.5, 213)), 'none', 'one book is still close');
  assert.equal(moved(over, at(214.5, 208.5)), 'none', 'the books went different ways');
  assert.equal(moved(over, at(215.5)), 'none', 'one book');
  assert.deepEqual(moved(pick('total', 'under', 211.5), at(214.5, 214.5)), ['easier', 3, 'Under 214.5 at -110']);
  assert.deepEqual(moved(pick('spread', 'over', -2.5), at(1.5, 1.5)), ['easier', 4, '+1.5 at -110']);
  // The stored line is the home team's, so the away side of it is the other way round.
  assert.deepEqual(moved(pick('spread', 'under', 5.5), at(-2.5, -3.5)), ['harder', 2, '+3.5 at -110']);
  assert.equal(moved(pick('moneyline', 'over', null), at(null, null)), 'none', 'a moneyline has no line');
});

test('the line-moved text holds to the facts for every result', () => {
  for (const [side, posted, lines] of [['over', 27.5, [29.5, 30.5]], ['over', 27.5, [25.5, 24]], ['under', 27.5, [29.5, 31]], ['under', 27.5, [25, 24.5]]] as const) {
    const move = evaluatePickMove(pick('player_prop', side, posted), at(...lines), now);
    assert.ok(move.state === 'moved');
    const { title, text } = pickMoveText('Tatum', move);
    assert.equal(title, 'Line moved · Tatum');
    assert.ok(lines.every((line) => Math.abs(line - posted) >= move.by) && text.includes(`at least ${move.by} from our line`));
    const wins = (line: number) => Array.from({ length: 60 }, (_, result) => result).filter((result) => (side === 'over' ? result > line : result < line)).length;
    for (const line of lines) assert.equal(text.includes('The line is harder to beat now'), wins(line) < wins(posted));
    assert.equal(text.includes('it is easier to beat than any'), wins(lines[0]) < wins(posted));
  }
});

test('a stat with its own size uses it, in its own sport only', () => {
  const state = (sport: string, providerMarketKey: string, posted: number, lines: number[]) =>
    evaluatePickMove(pick('player_prop', 'over', posted), at(...lines), now, { sport, providerMarketKey }).state;
  assert.equal(state('NBA', 'rebounds-all-game-ou', 8.5, [9.5, 9.5]), 'moved');
  assert.equal(state('NBA', 'points-all-game-ou', 27.5, [28.5, 28.5]), 'none');
  assert.equal(state('NCAAB', 'rebounds-all-game-ou', 8.5, [9.5, 9.5]), 'none');
  assert.equal(state('NFL', 'passing_yards-all-game-ou', 249.5, [240.5, 240.5]), 'none');
  assert.equal(state('NFL', 'passing_yards-all-game-ou', 249.5, [239.5, 239.5]), 'moved');
});

test('a game time names its day and zone, and an unclear one is left out', () => {
  assert.equal(gameTimeLabel('2027-01-03T00:30:00Z'), 'Sat, Jan 2 · 7:30 PM ET');
  assert.equal(gameTimeLabel('2027-07-04T17:05:00+00:00'), 'Sun, Jul 4 · 1:05 PM ET', 'summer time');
  assert.equal(discordGameTime('2027-01-03T00:30:00.000Z'), '<t:1798936200:f>');
  for (const unclear of [null, '', 'soon', '2027-01-03', '2027-01-03T00:30:00', 5]) assert.deepEqual([gameTimeLabel(unclear), discordGameTime(unclear)], [null, null]);
});
