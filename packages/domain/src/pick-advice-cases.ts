/**
 * Every sentence of advice in the line and hedge updates, held to the math. Each bet is settled on
 * every result for even and uneven stakes, and the sentence must be true each time it is said.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { americanToImpliedProbability } from './hedge-detection.js';
import { evaluatePickHedge, pickHedgeText } from './pick-hedge-update.js';
import { evaluateGoodDownTo, pastGoodDownToText, type CurrentBookOffer, type PublishedPickPosition } from './pick-line-update.js';
import { evaluatePickPlayable, pickPlayableText } from './pick-playable-update.js';

const now = new Date('2026-12-31T22:00:00Z');
const STAKES = [5, 40, 90, 100, 110, 250, 900];
const PRICES = [-250, -160, -125, -110, 105, 130, 200];
const points = { sport: 'NBA', providerMarketKey: 'points-all-game-ou' };
const back = (odds: number) => (odds > 0 ? 1 + odds / 100 : 1 + 100 / -odds);
interface Bet { type: PublishedPickPosition['marketType']; side: 'over' | 'under'; line: number | null; odds: number }
/** Profit on a stake. The result is the total or stat, or our team's margin. `over` is our team. */
function profit(bet: Bet, stake: number, result: number): number {
  const edge = bet.type === 'moneyline' ? (bet.side === 'over' ? result : 0 - result)
    : bet.type === 'spread' ? (bet.side === 'over' ? result : 0 - result) + bet.line!
      : bet.side === 'over' ? result - bet.line! : bet.line! - result;
  return edge > 0 ? stake * (back(bet.odds) - 1) : edge === 0 ? 0 : 0 - stake;
}
interface Case { ours: PublishedPickPosition; offers: CurrentBookOffer[]; market: typeof points; results: number[]; other: (line: number | null, odds: number) => Bet }
/** Posted lines of each kind, each against a range of lines and prices at two books. */
function* cases(): Generator<Case> {
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
  for (const [type, side, posted, sport = 'NBA'] of [
    ['player_prop', 'over', 13.5], ['player_prop', 'under', 13.5], ['player_prop', 'over', 14], ['total', 'over', 208.5],
    ['total', 'under', 209], ['spread', 'over', -2.5], ['spread', 'over', 3], ['moneyline', 'over', null], ['moneyline', 'over', null, 'NFL'],
  ] as const)
    for (const odds of [-160, -110, 130])
      for (const move of posted === null ? [0] : [-4, -2, -1, -0.5, 0, 0.5, 1, 2, 4])
        for (const price of PRICES)
          for (const against of PRICES) {
            const line = posted === null ? null : posted + move;
            const [over, under] = side === 'over' ? [price, against] : [against, price];
            const offers = ['draftkings', 'fanduel'].map((bookmakerKey) => ({
              bookmakerKey, line, overOdds: over, underOdds: under, observedAt: now.toISOString(),
            }));
            yield {
              ours: { marketType: type, side, line: posted, odds }, offers, market: { ...points, sport },
              results: type === 'spread' || type === 'moneyline' ? range(-12, 12).filter((margin) => margin !== 0 || sport === 'NFL') : range(Math.round(posted!) - 12, Math.round(posted!) + 12),
              other: (at, paid) => ({ type, side: side === 'over' ? 'under' : 'over', line: at, odds: paid }),
            };
          }
}
const bet = (ours: PublishedPickPosition): Bet => ({ type: ours.marketType, side: ours.side, line: ours.line, odds: ours.odds });

test('advice: "too late" is said only when no book has the posted bet, and the break-even numbers are exact', () => {
  let said = 0;
  for (const { ours, offers, market } of cases()) {
    const update = evaluatePickPlayable(ours, offers, now, market);
    if (update.state !== 'late') continue;
    said += 1;
    const { text } = pickPlayableText('Pick', update);
    const quote = { line: offers[0]!.line, odds: (ours.side === 'over' ? offers[0]!.overOdds : offers[0]!.underOdds)! };
    const harder = ours.line === null ? 0
      : ours.marketType === 'spread' ? ours.line - quote.line! : ours.side === 'over' ? quote.line! - ours.line : ours.line - quote.line!;
    assert.match(text, /No book we checked still has the posted bet/);
    assert.ok(harder > 0 || back(quote.odds) < back(ours.odds), text);
    if (text.includes('your number is better')) assert.ok(harder > 0 || (harder === 0 && back(quote.odds) < back(ours.odds)), text);
    const even = /has to win (\d+) in 100 to break even, up from (\d+)/.exec(text);
    assert.equal(even !== null, harder === 0);
    if (even) assert.deepEqual([Number(even[1]), Number(even[2])], [Math.round(100 / back(quote.odds)), Math.round(100 / back(ours.odds))]);
    assert.equal(text.includes('we estimate'), even === null && update.change !== null, 'every estimate is called one');
  }
  assert.ok(said > 100, `${said}`);
});

test('advice: getting off a bet does what the words say, for any stake', () => {
  const seen = { both: 0, none: 0, split: 0 };
  for (const { ours, offers, market, results, other } of cases()) {
    const update = evaluatePickPlayable(ours, offers, now, market);
    if (update.state !== 'turned') continue;
    const { text } = pickPlayableText('Pick', update);
    const paid = (ours.side === 'over' ? offers[0]!.overOdds : offers[0]!.underOdds)!;
    const ourSideNow = { ...bet(ours), line: offers[0]!.line, odds: paid };
    const wins = (one: Bet) => results.filter((result) => profit(one, 1, result) > 0).length;
    if (text.includes('an easier number than ours')) assert.ok(results.every((result) => profit(ourSideNow, 1, result) >= Math.min(0, profit(bet(ours), 1, result))) && wins(ourSideNow) >= wins(bet(ours)), text);
    else assert.ok(text.includes('a better price than ours') && back(paid) > back(ours.odds), text);
    const found = update.otherSide!;
    const sold = other(ours.marketType === 'spread' ? offers[0]!.line : found.line, (ours.side === 'over' ? offers[0]!.underOdds : offers[0]!.overOdds)!);
    // `other` reads a spread from our team, so the other side's line is turned round.
    if (sold.type === 'spread') sold.line = 0 - sold.line!;
    assert.equal(sold.line, found.line);
    const [mine, theirs] = [(result: number) => profit(bet(ours), 100, result), (stake: number, result: number) => profit(sold, stake, result)];
    for (const result of results)
      for (const stake of STAKES) {
        if (mine(result) < 0 && theirs(stake, result) > 0) assert.ok(mine(result) + theirs(stake, result) > mine(result));
        if (mine(result) > 0 && theirs(stake, result) < 0) assert.ok(mine(result) + theirs(stake, result) < mine(result));
      }
    const lost = results.filter((result) => mine(result) < 0 && theirs(100, result) < 0);
    if (ours.marketType === 'spread') {
      assert.equal(/you lose both/.test(text), lost.length > 0, text);
      if (lost.length > 0) assert.deepEqual(found.bothLose, [lost[0], lost.at(-1)], text);
    } else {
      const words = /lands on (\d+)(?: (?:or|to) (\d+))?, you lose both/.exec(text);
      assert.deepEqual(words ? [Number(words[1]), Number(words[2] ?? words[1])] : [], lost.length ? [lost[0], lost.at(-1)] : [], text);
    }
    seen[lost.length > 0 ? 'both' : 'none'] += 1;
    if (text.includes('no split comes out ahead')) {
      seen.split += 1;
      for (let stake = 1; stake <= 900; stake += 7)
        assert.ok(Math.min(...results.map((result) => mine(result) + theirs(stake, result))) <= 1e-9, `${text} ${stake}`);
    }
    if (update.fair !== null) assert.match(text, /From the books' odds(?: and past NBA results)?, we estimate/);
  }
  assert.ok(seen.both > 50 && seen.none > 50 && seen.split > 50, JSON.stringify(seen));
});

test('advice: a moneyline names a draw unless the sport is known to return or avoid one', () => {
  const offers = ['draftkings', 'fanduel'].map((bookmakerKey) => ({ bookmakerKey, line: null, overOdds: 130, underOdds: -160, observedAt: now.toISOString() }));
  const text = (sport: string) => {
    const update = evaluatePickPlayable({ marketType: 'moneyline', side: 'over', line: null, odds: -110 }, offers, now, { sport, providerMarketKey: 'points-home-game-ml' });
    assert.ok(update.state === 'turned');
    return pickPlayableText('Pick', update).text;
  };
  assert.match(text('EPL'), /A draw can lose both/);
  assert.doesNotMatch(text('NBA'), /draw/);
});

test('advice: both can win, and both sides covered, hold on every result', () => {
  const seen = { both: 0, covered: 0 };
  for (const { ours, offers, market, results, other } of cases()) {
    const hedge = evaluatePickHedge(ours, offers, now, market);
    if (hedge.state === 'none') continue;
    seen[hedge.state] += 1;
    const { text } = pickHedgeText('Pick', hedge);
    const line = offers[0]!.line;
    const odds = (ours.side === 'over' ? offers[0]!.underOdds : offers[0]!.overOdds)!;
    const sold = other(ours.marketType === 'spread' ? 0 - line! : line, odds);
    const ends = (stake: number, result: number) => profit(bet(ours), 100, result) + profit(sold, stake, result);
    if (hedge.state === 'both') {
      assert.deepEqual(hedge.wins, results.filter((result) => profit(bet(ours), 100, result) > 0 && profit(sold, 100, result) > 0));
      const same = (100 * back(ours.odds)) / back(odds);
      for (const result of results.filter((value) => !hedge.wins.includes(value))) {
        assert.equal(profit(bet(ours), 1, result) > 0, profit(sold, 1, result) < 0, 'one wins and one loses');
        const share = ends(same, result) / (100 + same);
        assert.ok(text.includes('a small loss') ? share < 0 && share > -0.1 : text.includes('a loss') ? share < 0 : Math.abs(share) < 0.02, `${text} ${share}`);
      }
      assert.match(text, /From past NBA results, we estimate/);
    } else {
      for (const result of results) {
        const pushed = profit(bet(ours), 1, result) === 0 && profit(sold, 1, result) === 0;
        assert.equal(pushed && !hedge.push, false);
        if (!pushed) assert.ok(ends(hedge.against, result) >= hedge.ahead - 1e-9, `${text} ${result} ${ends(hedge.against, result)}`);
      }
    }
  }
  assert.ok(seen.both > 5 && seen.covered > 50, JSON.stringify(seen));
});

test("advice: past the capper's limit, the posted number beats every price found", () => {
  let said = 0;
  for (const { ours, offers } of cases()) {
    const status = evaluateGoodDownTo(ours, { line: ours.line, odds: ours.odds }, offers, now);
    if (status.state !== 'past') continue;
    said += 1;
    const quote = offers[0]!;
    const odds = (ours.side === 'over' ? quote.overOdds : quote.underOdds)!;
    const harder = ours.line === null ? 0 : ours.marketType === 'spread' ? ours.line - quote.line! : ours.side === 'over' ? quote.line! - ours.line : ours.line - quote.line!;
    assert.match(pastGoodDownToText('Pick', status, 'x').text, /No book we checked still has the posted bet\..*limit was/);
    assert.ok(harder > 0 || (harder === 0 && americanToImpliedProbability(odds)! > americanToImpliedProbability(ours.odds)!));
  }
  assert.ok(said > 50);
});
