import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_OPTIONS, gameInterval, runLab } from './evaluate.js';
import { createMarketAdjustedModel, createPlayerRateModel, fitLogistic, marketModel, overProbability } from './models.js';
import { runProbe, summarizeEvents } from './history-probe.js';
import { fairLine, hasLineMismatch } from './quotes.js';
import type { LabModel, Observation, PastResult, Quote } from './types.js';

const HOUR = 3600;
const DAY = 24 * HOUR;
const options = { ...DEFAULT_OPTIONS, bootstrapRuns: 200 };

function quotes(at: number, over = -110, under = -110, line = 5.5): Quote[] {
  return ['a', 'b', 'c'].map((book) => ({ book, line, over, under, at }));
}

function observation(overrides: Partial<Observation> = {}): Observation {
  const startsAt = overrides.startsAt ?? 100 * DAY;
  const decidedAt = startsAt - 2 * HOUR;
  return {
    eventId: 'e1', startsAt, decidedAt, participantId: 'p1', market: 'points',
    decision: quotes(decidedAt), close: quotes(startsAt), actual: 6, ...overrides,
  };
}

test('the consensus uses the line most books quote and removes the margin', () => {
  const at = 0;
  const fair = fairLine([
    ...quotes(at, -120, 100),
    { book: 'd', line: 6.5, over: 200, under: -260, at },
    { book: 'consensus', line: 6.5, over: 200, under: -260, at },
  ]);
  assert.equal(fair?.line, 5.5);
  assert.equal(fair?.books, 3);
  assert.ok(Math.abs(fair!.over - 0.5217) < 0.001);
});

test('a price stored on the wrong line is caught, two-sided or one-sided', () => {
  assert.equal(hasLineMismatch(quotes(0)), false);
  assert.equal(hasLineMismatch([...quotes(0), { book: 'd', line: 5.5, over: 295, under: -455, at: 0 }]), true);
  assert.equal(hasLineMismatch([...quotes(0), { book: 'd', line: 5.5, over: 245, under: null, at: 0 }]), true);
  assert.equal(hasLineMismatch([...quotes(0), { book: 'd', line: 5.5, over: null, under: -115, at: 0 }]), false);
  assert.equal(hasLineMismatch([...quotes(0), { book: 'd', line: 6.5, over: 295, under: -455, at: 0 }]), false);
});

test('prices from after the decision or after the start are refused', () => {
  const base = observation();
  assert.throws(() => runLab([{ ...base, decision: quotes(base.decidedAt + 1) }], [], [marketModel], options), /newer than the decision/);
  assert.throws(() => runLab([{ ...base, close: quotes(base.startsAt + 1) }], [], [marketModel], options), /newer than the start/);
  assert.throws(() => runLab([{ ...base, decidedAt: base.startsAt }], [], [marketModel], options), /not before the start/);
});

test('a model sees no result, no close, and only games finished before the decision', () => {
  const seen: Array<{ keys: string[]; history: string[]; settled: number }> = [];
  const spy: LabModel = {
    id: 'spy',
    predict(input, context) {
      seen.push({
        keys: Object.keys(input),
        history: context.playerHistory('p1', 'points').map((row) => row.eventId),
        settled: context.settled('points').length,
      });
      return 0.5;
    },
  };
  const past = (eventId: string, startsAt: number): PastResult => ({ eventId, startsAt, participantId: 'p1', market: 'points', value: 4 });
  const first = observation({ eventId: 'e1', startsAt: 100 * DAY });
  // Same evening: the first game has started but is not finished.
  const sameNight = observation({ eventId: 'e2', startsAt: 100 * DAY + 3 * HOUR });
  const nextDay = observation({ eventId: 'e3', startsAt: 101 * DAY });
  runLab([nextDay, first, sameNight], [
    past('future', 102 * DAY), past('e1', 100 * DAY), past('e2', 100 * DAY + 3 * HOUR), past('old', 90 * DAY),
  ], [spy], options);
  assert.deepEqual(seen.map((row) => row.history), [['old'], ['old'], ['old', 'e1', 'e2']]);
  assert.deepEqual(seen.map((row) => row.settled), [0, 0, 2]);
  assert.ok(seen.every((row) => !row.keys.includes('actual') && !row.keys.includes('close')));
});

test('profit and closing value are worked out from the price taken', () => {
  const sure: LabModel = { id: 'sure', predict: () => 0.9 };
  const row = observation({ close: quotes(100 * DAY, -150, 130) });
  const [result] = runLab([row], [], [sure], options).models;
  assert.equal(result?.bets, 1);
  assert.ok(Math.abs(result!.roi!.value - 100 / 110) < 1e-6);
  const closeOver = 0.6 / (0.6 + 100 / 230);
  assert.ok(Math.abs(result!.closingValue!.value - (closeOver * (1 + 100 / 110) - 1)) < 1e-5);
  assert.equal(result?.verdict, 'UNPROVEN');
});

test('a close on a different line is reported as missing, not compared', () => {
  const [result] = runLab([observation({ close: quotes(100 * DAY, -110, -110, 6.5) })], [], [{ id: 'sure', predict: () => 0.9 }], options).models;
  assert.equal(result?.gainOverClose, null);
  assert.equal(result?.closingValue, null);
  assert.equal(result?.closingValueCoverage, 0);
});

test('unusable rows are counted by reason', () => {
  const report = runLab([
    observation({ actual: null }),
    observation({ decision: quotes(100 * DAY - 2 * HOUR).slice(0, 2) }),
    observation({ decision: quotes(100 * DAY - 2 * HOUR, -110, -110, 6) }),
    observation(),
  ], [], [marketModel], options);
  assert.equal(report.observations, 1);
  assert.deepEqual(report.excluded, { 'no result recorded': 1, 'too few two-sided books': 1, push: 1 });
});

/** Three books on the main line of 6, one on 5 and one on 4. The feature `p` is the truth on each line. */
function everyLine(overrides: Partial<Observation> = {}): Observation {
  const truth: Record<string, number> = { 6: 0.5, 5: 0.6, 4: 0.7 };
  const row = observation(overrides);
  const at = row.decidedAt;
  return {
    ...row,
    decision: [...quotes(at, -110, -110, 6), { book: 'd', line: 5, over: -110, under: -110, at }, { book: 'e', line: 4, over: -110, under: -110, at }],
    featuresAtLine: (line) => ({ price: 0.5, p: truth[line]! }),
  };
}

test('a model built on another one uses its answer for the line being bet, not for the main line', () => {
  const base: LabModel = { id: 'base', predict: (input) => input.features!['p']! };
  const seen: Array<[number, number]> = [];
  const built: LabModel = {
    id: 'built',
    predict: (input, context) => { seen.push([input.line, context.current['base']!]); return context.current['base']!; },
  };
  const report = runLab([everyLine({ actual: 7 })], [], [base, built], { ...options, betEveryLine: true });
  assert.deepEqual([...new Set(seen.map(String))].sort(), ['4,0.7', '5,0.6', '6,0.5']);
  const books = report.betGroups.filter((group) => group.by === 'book').map((group) => [group.model, group.value]);
  assert.deepEqual(books, [['base', 'e'], ['built', 'e']]);
});

test('a result on the main line keeps the bets on other lines and leaves the prediction out', () => {
  const lines: LabModel = { id: 'lines', predict: (input) => input.features!['p']! };
  const mainOnly: LabModel = { id: 'main-only', predict: (input) => (input.line === 6 ? 0.9 : 0.5) };
  const settled: number[] = [];
  const spy: LabModel = { id: 'spy', predict: (_, context) => { settled.push(context.settled('points').length); return 0.5; } };
  const rows = [everyLine({ eventId: 'e1', actual: 6 }), everyLine({ eventId: 'e2', startsAt: 101 * DAY, actual: 3 })];
  const report = runLab(rows, [], [lines, mainOnly, spy], { ...options, betEveryLine: true });
  assert.deepEqual([report.observations, report.excluded], [1, { push: 1 }]);
  const of = (id: string) => report.models.find((model) => model.model === id)!;
  // At line 4 the exact hit of 6 wins and 3 loses.
  assert.deepEqual([of('lines').predictions, of('lines').bets], [1, 2]);
  assert.ok(Math.abs(of('lines').roi!.value - (100 / 110 - 1) / 2) < 1e-5);
  // A bet on the main line itself gets its stake back.
  assert.deepEqual([of('main-only').bets, of('main-only').roi!.value], [2, -0.5]);
  assert.deepEqual([of('main-only').typical.bets, of('main-only').typical.roi!.value], [2, -0.5]);
  assert.equal(Math.max(...settled), 0, 'an exact hit is not a result to learn from');
});

test('count probabilities match known values', () => {
  assert.ok(Math.abs(overProbability(1, 1, 0.5)! - (1 - Math.exp(-1))) < 1e-9);
  // Negative binomial with mean 2, variance 4: r = 2, P(0) = 0.25.
  assert.ok(Math.abs(overProbability(2, 4, 0.5)! - 0.75) < 1e-9);
  // Whole line 1, Poisson mean 1: P(>1) / (1 - P(1)).
  const e = Math.exp(-1);
  assert.ok(Math.abs(overProbability(1, 1, 1)! - (1 - 2 * e) / (1 - e)) < 1e-9);
});

test('player rates rank players and abstain without enough history', () => {
  const history: PastResult[] = [];
  for (let player = 0; player < 20; player += 1) {
    for (let game = 0; game < 20; game += 1) {
      history.push({ eventId: `h${game}`, startsAt: game * DAY, participantId: `p${player}`, market: 'points', value: player / 2 + (game % 3) });
    }
  }
  const model = createPlayerRateModel();
  const at = (participantId: string, rows: PastResult[]) => runLab([observation({ participantId })], rows, [{
    id: 'x', predict: (input, context) => { const p = model.predict(input, context); probabilities.push(p); return p; },
  }], options);
  const probabilities: Array<number | null> = [];
  at('p2', history);
  at('p18', history);
  at('unknown', history);
  at('p18', history.slice(0, 100));
  assert.ok(probabilities[0]! < 0.5 && probabilities[1]! > 0.5);
  assert.deepEqual(probabilities.slice(2), [null, null]);
});

test('the market correction learns a known bias and waits for enough results', () => {
  const rows = Array.from({ length: 2000 }, (_, i) => [1, (i % 5) / 5 - 0.4]);
  const outcomes = rows.map((row, i) => (((i * 7919) % 1000) / 1000 < 1 / (1 + Math.exp(-(-0.4 + row[1]!))) ? 1 : 0));
  const [bias, slope] = fitLogistic(rows, outcomes, [0, 1], 10);
  assert.ok(Math.abs(bias! + 0.4) < 0.1, `bias ${bias}`);
  assert.ok(Math.abs(slope! - 1) < 0.25, `slope ${slope}`);
  assert.equal(runLab([observation()], [], [createMarketAdjustedModel('corrected', null)], options).models.length, 0);
});

test('the range treats a game as one unit', () => {
  const oneGameEach = Array.from({ length: 40 }, (_, i) => ({ eventId: `g${i}`, v: i % 2 }));
  const copied = oneGameEach.flatMap((row) => Array.from({ length: 10 }, () => row));
  assert.deepEqual(gameInterval(copied, (row) => row.v, 500), gameInterval(oneGameEach, (row) => row.v, 500));
});

const pastGame = {
  odds: {
    'points-A-game-ou-over': {
      betTypeID: 'ou', playerID: 'A', score: 27,
      byBookmaker: {
        x: { openOdds: '-110', openOverUnder: '24.5', closeOdds: '-120', closeOverUnder: '25.5' },
        y: { closeOdds: '-115' },
      },
    },
    'points-B-game-ou-over': { betTypeID: 'ou', playerID: 'B', byBookmaker: { y: { closeOdds: '-115' } } },
    'points-all-game-ou-over': { betTypeID: 'ou', score: 220, byBookmaker: { x: { closeOdds: '-110', closeOverUnder: '221.5' } } },
  },
  results: { game: { A: { points: 27, minutesPlayed: 35 } } },
};

test('the history probe counts a close only when the same book gives price and line', () => {
  assert.deepEqual(summarizeEvents([pastGame]), {
    games: 1, playerSides: 2, withResult: 1, withClosingPrice: 2, withClosingPriceAndLine: 1,
    withOpeningPriceAndLine: 1, books: ['x'], minutesPlayed: true,
  });
});

test('the history probe is capped, keeps the key out of the address, and stops on a refusal', async () => {
  const calls: URL[] = [];
  const fake = (status: number) => (async (url: URL, init: RequestInit) => {
    calls.push(url);
    assert.equal(new Headers(init.headers).get('x-api-key'), 'secret');
    return new Response(JSON.stringify({ data: [pastGame] }), { status });
  }) as unknown as typeof fetch;
  assert.equal((await runProbe('secret', fake(200))).length, 3);
  assert.ok(calls.every((url) => url.searchParams.get('limit') === '1' && url.searchParams.get('finalized') === 'true' && !url.href.includes('secret')));
  calls.length = 0;
  const refused = await runProbe('secret', fake(403));
  assert.equal(calls.length, 1);
  assert.equal(refused[0]?.httpStatus, 403);
});
