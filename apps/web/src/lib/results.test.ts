import assert from 'node:assert/strict';
import test from 'node:test';
import {
  byCapper,
  createResultsReader,
  parseResultsRecord,
  summarize,
  type ResultRow,
} from './results';
import {
  formatMarket,
  formatSelection,
  formatUnits,
  rowNote,
} from './results-format';

const row: ResultRow = {
  capper: 'Griff',
  capperSlug: 'griff',
  sport: 'NBA',
  eventName: 'Hawks @ Nuggets',
  market: 'moneyline',
  selection: 'Heat',
  line: null,
  odds: 150,
  stakeUnits: 2,
  postedAt: '2026-12-17T20:00:00.000Z',
  settledAt: '2026-12-18T11:00:00.000Z',
  result: 'win',
  corrected: false,
  previousResult: null,
  changedAfterPosting: false,
  profitLossUnits: 3,
  riskedUnits: 2,
};
const loss: ResultRow = { ...row, result: 'loss', profitLossUnits: -2 };
const push: ResultRow = { ...row, result: 'push', profitLossUnits: 0 };
const voided: ResultRow = {
  ...row,
  result: 'void',
  profitLossUnits: 0,
  riskedUnits: 0,
};
const answer = (rows: unknown[] = [row]) => ({
  ok: true,
  data: {
    observedAt: '2026-12-20T12:00:00.000Z',
    heldForReview: 0,
    awaitingResult: 1,
    rows,
  },
});

test('a push is risked, a void is not, and both stay in the record', () => {
  const summary = summarize([row, loss, push, voided]);
  assert.deepEqual(
    [summary.picks, summary.wins, summary.losses, summary.pushes, summary.voids],
    [4, 1, 1, 1, 1],
  );
  assert.equal(summary.netUnits, 1);
  assert.equal(summary.roiPercent, (1 / 6) * 100);
});

test('one pick without units is disclosed and does not hide the rest', () => {
  const unpriced = { ...loss, profitLossUnits: null, riskedUnits: null };
  const summary = summarize([row, unpriced]);
  assert.equal(summary.losses, 1);
  assert.equal(summary.netUnits, 3);
  assert.equal(summary.withoutUnits, 1);
  assert.equal(summarize([unpriced]).netUnits, null);
  assert.equal(summarize([]).netUnits, null);
});

test('cappers with the same name stay apart and are not ranked by profit', () => {
  const cappers = byCapper([
    { ...row, capper: 'Zed', capperSlug: 'zed' },
    { ...loss, capperSlug: 'griff-2' },
    loss,
  ]);
  assert.deepEqual(
    cappers.map(({ slug }) => slug),
    ['griff', 'griff-2', 'zed'],
  );
});

test('an unclear answer is refused whole, never shown with a pick missing', () => {
  assert.equal(parseResultsRecord(answer()).rows.length, 1);
  for (const bad of [
    null,
    { ok: false },
    answer([{ ...row, result: 'won' }]),
    answer([row, { ...row, settledAt: 'soon' }]),
    answer([{ ...row, capperSlug: '../admin' }]),
    answer([{ ...row, profitLossUnits: '3' }]),
  ])
    assert.throws(() => parseResultsRecord(bad));
});

test('visitors share one copy, and a failed refresh keeps it until it is a day old', async () => {
  let now = 0;
  let calls = 0;
  let broken = false;
  const errors: unknown[] = [];
  const read = createResultsReader({
    url: 'http://api.test/results',
    fetch: async () => {
      calls++;
      return broken
        ? new Response('', { status: 503 })
        : Response.json(answer());
    },
    now: () => now,
    report: (error) => errors.push(error),
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const first = await Promise.all([read(), read(), read()]);
  assert.ok(first.every((record) => record?.rows.length === 1));
  assert.equal(calls, 1);
  broken = true;
  now = 6 * 60_000;
  assert.equal((await read())?.rows.length, 1);
  await settle();
  await read();
  assert.equal(calls, 2, 'a failure is not retried by every visitor');
  assert.equal(errors.length, 1);
  now = 25 * 60 * 60_000;
  assert.equal(await read(), null);
});

test('nothing is read while the record is switched off', async () => {
  const read = createResultsReader({
    url: undefined,
    fetch: () => assert.fail('must not be called'),
    now: () => 0,
    report: () => {},
  });
  assert.equal(await read(), null);
});

test('saved bet names read as plain words', () => {
  assert.equal(formatMarket('player_points_ou'), 'Player points');
  assert.equal(formatMarket('rebounds-all-game-ou'), 'Player rebounds');
  assert.equal(formatMarket('game_total_ou'), 'Game total');
  assert.equal(formatMarket('moneyline'), 'Moneyline');
  assert.equal(formatUnits(-3), '−3u');
  assert.equal(formatUnits(1.8181818), '+1.82u');
});

test('a correction and a changed pick are said on the pick itself', () => {
  assert.equal(rowNote(row), null);
  assert.equal(
    rowNote({ ...loss, corrected: true, previousResult: 'win' }),
    'Corrected, was win',
  );
  assert.match(
    rowNote({ ...loss, changedAfterPosting: true, profitLossUnits: null })!,
    /Changed after posting/,
  );
});

test('the posted line is shown once, whether or not the selection repeats it', () => {
  for (const [market, selection, line, shown] of [
    ['spread', 'Lakers', -3.5, 'Lakers -3.5'],
    ['spread', 'Lakers', 3.5, 'Lakers +3.5'],
    ['spread', 'Knicks -7', -7, 'Knicks -7'],
    ['spread', '76ers', -7, '76ers -7'],
    ['game_total_ou', 'O 212.5', 212.5, 'Over 212.5'],
    ['player_points_ou', 'Booker Points U', 29.5, 'Booker Points Under 29.5'],
    ['moneyline', 'Heat', null, 'Heat'],
  ] as const)
    assert.equal(formatSelection({ market, selection, line }), shown);
});
