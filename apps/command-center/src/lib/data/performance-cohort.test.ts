import assert from 'node:assert/strict';
import test from 'node:test';
import { withRequestContext } from '../test-support/request-context';
import { withLoopbackSupabaseTarget, withWorkspaceEnvDefaults } from '../test-support/workspace-env';

test('performance reconciles paginated operator records and complete correction chains', async (t) => {
  const restoreDefaults = withWorkspaceEnvDefaults();
  const restoreTarget = withLoopbackSupabaseTarget();
  const oldToken = process.env.COMMAND_CENTER_AUTH_TOKEN;
  process.env.COMMAND_CENTER_AUTH_TOKEN = 'performance-reader-test';
  const { getOperatorPerformance } = await import('./operator-performance');
  const { getPerformanceData, getLeaderboard } = await import('./analytics');
  const originalFetch = globalThis.fetch;
  const recent = new Date(Date.now() - 86_400_000).toISOString();
  const old = new Date(Date.now() - 180 * 86_400_000).toISOString();
  const pick = (id: string, capper: string, odds: number, stake: number, mode = 'member') => ({
    id, capper_id: capper, capper_display_name: capper, odds, stake_units: stake,
    source: 'smart-form', market: 'moneyline', selection: id,
    metadata: { distributionMode: mode }, status: 'validated', created_at: recent,
    review_decision: null, promotion_score: null, sport_display_name: 'NFL',
  });
  const picks = [pick('a', 'griff', 150, 2), pick('b', 'other', 100, 1), pick('c', 'griff', -110, 3, 'track-only'), pick('d', 'griff', -110, 1), pick('e', 'griff', 100, 1)];
  picks[0]!.created_at = old;
  // Segment diversity: a market, a missing sport, a blank market and the score-band edges.
  Object.assign(picks[0]!, { market: 'spread', promotion_score: 100 });
  Object.assign(picks[1]!, { sport_display_name: null, promotion_score: 65 });
  Object.assign(picks[2]!, { market: '  ', promotion_score: 40 });
  Object.assign(picks[3]!, { promotion_score: 39.9 });
  const settlement = (id: string, pickId: string, result: string, corrects: string | null = null, date = recent) => ({
    id, pick_id: pickId, result, status: 'settled', confidence: 'confirmed',
    corrects_id: corrects, created_at: date, settled_at: date, payload: {}, source: 'operator', settled_by: 'operator:test',
  });
  const records = [settlement('a-original', 'a', 'win', null, old), settlement('a-correction', 'a', 'loss', 'a-original'), settlement('b-record', 'b', 'win'), settlement('c-record', 'c', 'loss'), settlement('e-record', 'e', 'void')];
  let failure: 'none' | 'count' | 'change' | 'query' | 'orphan' = 'none';
  let pages = 0;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const params = url.searchParams;
    assert.match(request.headers.get('prefer') ?? '', /count=exact/);
    const from = Number(params.get('offset') ?? 0);
    if (from > 0) pages++;
    const isPicks = url.pathname.endsWith('/picks_current_state');
    if (isPicks) {
      assert.equal(params.get('metadata->distributionMode'), 'not.is.null');
      for (const key of ['testRun', 'proof_issue', 'proof_fixture_id', 'proof_script', 'test_key']) assert.equal(params.get(`metadata->>${key}`), 'is.null');
      assert.equal(params.get('or'), '(selection.is.null,selection.not.ilike.*proof*)');
    } else {
      assert.equal(url.pathname.endsWith('/settlement_records'), true);
      assert.equal(params.has('corrects_id'), false, 'corrections must not be excluded');
      assert.equal(params.has('status'), false, 'manual-review corrections must supersede an old result too');
      assert.match(params.get('pick_id') ?? '', /in\./);
    }
    if (failure === 'query') return Response.json({ message: 'private backend failure' }, { status: 503 });
    const data = isPicks ? picks : failure === 'orphan' ? records.slice(1) : records;
    const page = data.slice(from, from + 2); // Simulate a server cap below the requested page size.
    const count = data.length + (failure === 'change' && from > 0 ? 1 : 0);
    return Response.json(page, { headers: failure === 'count' ? {} : { 'content-range': `${from}-${from + page.length - 1}/${count}` } });
  };
  const run = () => withRequestContext({ authorization: 'Bearer performance-reader-test' }, () => getOperatorPerformance(null));
  try {
    await t.test('one effective result per pick, Track Only split, void and unsettled counts, capper sums', async () => {
      const result = await run();
      assert.equal(result.aggregate.total, 5);
      assert.equal(result.aggregate.wins, 1);
      assert.equal(result.aggregate.losses, 2);
      assert.equal(result.aggregate.voids, 1);
      assert.equal(result.aggregate.unsettled, 1);
      assert.equal(result.aggregate.corrections, 1);
      assert.equal(result.aggregate.unitsStaked, 6);
      assert.equal(result.aggregate.unitsNet, -4);
      assert.equal(result.aggregate.unitsReturned, 2);
      assert.equal(result.aggregate.refundUnits, 1);
      assert.equal(result.aggregate.flatBetRoiPct, -33.3);
      assert.equal(result.modes.find((mode) => mode.id === 'track-only')?.stats.losses, 1);
      assert.equal(result.cappers.reduce((sum, capper) => sum + capper.stats.total, 0), 5);
      assert.ok(pages >= 4, 'both picks and settlement history must traverse the server cap');
    });
    await t.test('segments by sport, market and score band partition the aggregate', async () => {
      const result = await run();
      const summary = (groups: Array<{ id: string; stats: { total: number; wins: number; losses: number; voids: number; unsettled: number } }>) =>
        Object.fromEntries(groups.map((group) => [group.id, [group.stats.total, group.stats.wins, group.stats.losses, group.stats.voids, group.stats.unsettled]]));
      assert.deepEqual(summary(result.segments.sport), { NFL: [4, 0, 2, 1, 1], 'Sport not recorded': [1, 1, 0, 0, 0] });
      assert.deepEqual(summary(result.segments.market), {
        'Market not recorded': [1, 0, 1, 0, 0], moneyline: [3, 1, 0, 1, 1], spread: [1, 0, 1, 0, 0],
      });
      assert.deepEqual(result.segments.scoreBand.map((group) => group.id), ['0–40', '40–60', '60–70', '80–100', 'No promotion score']);
      assert.deepEqual(summary(result.segments.scoreBand), {
        '0–40': [1, 0, 0, 0, 1], '40–60': [1, 0, 1, 0, 0], '60–70': [1, 1, 0, 0, 0], '80–100': [1, 0, 1, 0, 0], 'No promotion score': [1, 0, 0, 1, 0],
      });
      for (const groups of [result.segments.sport, result.segments.market, result.segments.scoreBand]) {
        assert.equal(groups.reduce((sum, group) => sum + group.stats.total, 0), result.aggregate.total);
        assert.ok(Math.abs(groups.reduce((sum, group) => sum + (group.stats.unitsNet ?? 0), 0) - (result.aggregate.unitsNet ?? 0)) < 1e-9);
      }
      assert.ok(result.segments.market.find((group) => group.id === 'Market not recorded')?.modes.some((mode) => mode.mode === 'track-only'));
    });
    await t.test('the existing published aggregate and leaderboard also use corrections', async () => {
      const performance = await withRequestContext({ authorization: 'Bearer performance-reader-test' }, getPerformanceData);
      assert.ok(performance);
      assert.equal(performance.unitTalkAggregate.wins, 1);
      assert.equal(performance.unitTalkAggregate.losses, 1);
      assert.equal(performance.trackOnly.stats.losses, 1);
      const board = await withRequestContext({ authorization: 'Bearer performance-reader-test' }, () => getLeaderboard(30));
      assert.equal(board.error, null);
      assert.equal(board.rows.find((row) => row.capper === 'griff')?.losses, 1);
      assert.equal(board.rows.find((row) => row.capper === 'griff')?.wins, 0);
    });
    for (const mode of ['count', 'change', 'query', 'orphan'] as const) {
      await t.test(`refuses ${mode} instead of presenting partial performance`, async () => {
        failure = mode;
        await assert.rejects(run());
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.COMMAND_CENTER_AUTH_TOKEN;
    else process.env.COMMAND_CENTER_AUTH_TOKEN = oldToken;
    restoreTarget(); restoreDefaults();
  }
});

test('a segment partition that loses a pick refuses instead of disagreeing with the record', async () => {
  const { assertPartitionReconciles, partitionPerformance, scoreBandFor, summarizeOperatorPerformance, NO_PROMOTION_SCORE, SCORE_OUT_OF_RANGE } = await import('./operator-performance');
  const rows = [
    { result: 'win', odds: 100, stake_units: 1, market: 'spread' },
    { result: 'loss', odds: -110, stake_units: 1, market: 'moneyline' },
    { result: null, odds: -110, stake_units: 1, market: 'moneyline' },
  ];
  const aggregate = summarizeOperatorPerformance(rows);
  const complete = partitionPerformance(rows, (row) => String(row.market));
  assert.doesNotThrow(() => assertPartitionReconciles('market', aggregate, complete));
  const missingRow = partitionPerformance(rows.slice(1), (row) => String(row.market));
  assert.throws(() => assertPartitionReconciles('market', aggregate, missingRow), /market partitions do not reconcile/);
  const unitsOff = complete.map((group) => group.id === 'spread' ? { ...group, stats: { ...group.stats, unitsNet: 0 } } : group);
  assert.throws(() => assertPartitionReconciles('market', aggregate, unitsOff), /market units do not reconcile/);
  assert.equal(scoreBandFor(100), '80–100');
  assert.equal(scoreBandFor(80), '80–100');
  assert.equal(scoreBandFor(79.99), '70–80');
  assert.equal(scoreBandFor(0), '0–40');
  for (const missing of [null, undefined, Number.NaN, '90']) assert.equal(scoreBandFor(missing), NO_PROMOTION_SCORE);
  for (const outside of [-1, 100.5]) assert.equal(scoreBandFor(outside), SCORE_OUT_OF_RANGE);
});
