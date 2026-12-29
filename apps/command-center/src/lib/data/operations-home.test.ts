import assert from 'node:assert/strict';
import test from 'node:test';
import { withRequestContext } from '../test-support/request-context';
import { withLoopbackSupabaseTarget, withWorkspaceEnvDefaults } from '../test-support/workspace-env';

test('operations home counts real operator states and reads bounded lifecycle activity', async (t) => {
  const restoreDefaults = withWorkspaceEnvDefaults();
  const restoreTarget = withLoopbackSupabaseTarget();
  const oldToken = process.env.COMMAND_CENTER_AUTH_TOKEN;
  process.env.COMMAND_CENTER_AUTH_TOKEN = 'operations-home-test';
  const { getOperationsMetrics, getOperationsActivity } = await import('./operations-home');
  const { searchPicks } = await import('./queues');
  const originalFetch = globalThis.fetch;
  let failCount = false;
  let expectedDistributionMode: string | null = null;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const params = url.searchParams;
    const lifecycle = url.pathname.endsWith('/pick_lifecycle');
    const settlements = url.pathname.endsWith('/settlement_records');
    const currentReviewCandidates =
      url.pathname.endsWith('/picks_current_state') &&
      params.get('settlement_status') === 'eq.manual_review';
    const prefix = lifecycle ? 'pick.' : '';
    if (currentReviewCandidates) {
      assert.equal(params.get('metadata->distributionMode'), 'not.is.null');
      assert.equal(params.get('order'), 'id.asc');
      assert.equal(params.get('limit'), '250');
      return Response.json([{ id: 'review-pick' }], {
        headers: failCount ? {} : { 'content-range': '0-0/1' },
      });
    }
    if (settlements) {
      if (params.get('pick_id') === 'in.(pick-1)') {
        return Response.json([], { headers: { 'content-range': '*/0' } });
      }
      assert.equal(params.get('pick.metadata->distributionMode'), 'not.is.null');
      assert.equal(params.get('order'), 'created_at.asc,id.asc');
      assert.equal(params.get('pick_id'), 'in.(review-pick)');
      const rows = [
        { id: 'old-settlement', pick_id: 'review-pick', status: 'settled', result: 'loss', source: 'operator', confidence: 'confirmed', review_reason: null, settled_by: 'operator', corrects_id: null, settled_at: '2026-09-22T00:00:00Z', created_at: '2026-09-22T00:00:00Z', payload: {} },
        { id: 'current-review', pick_id: 'review-pick', status: 'manual_review', result: null, source: 'operator', confidence: 'pending', review_reason: 'review', settled_by: 'operator', corrects_id: 'old-settlement', settled_at: '2026-09-23T00:00:00Z', created_at: '2026-09-23T00:00:00Z', payload: {} },
      ];
      return Response.json(rows, { headers: failCount ? {} : { 'content-range': '0-1/2' } });
    }
    assert.equal(params.get(`${prefix}metadata->distributionMode`), 'not.is.null');
    if (expectedDistributionMode) {
      assert.equal(params.get(`${prefix}metadata->>distributionMode`), `eq.${expectedDistributionMode}`);
    }
    for (const key of ['testRun', 'proof_issue', 'proof_fixture_id', 'proof_script', 'test_key']) assert.equal(params.get(`${prefix}metadata->>${key}`), 'is.null');
    assert.ok(params.getAll(`${prefix}or`).includes('(selection.is.null,selection.not.ilike.*proof*)'));
    if (lifecycle) {
      assert.equal(params.get('limit'), '10');
      assert.match(params.get('select') ?? '', /pick:picks!inner/);
      return Response.json([{ id: 'event-1', pick_id: 'pick-1', from_state: 'queued', to_state: 'posted', writer_role: 'worker', reason: 'receipt persisted', created_at: '2026-09-20T00:00:00Z', pick: { id: 'pick-1', selection: 'A real selection' } }]);
    }
    if (request.method === 'HEAD') {
      assert.match(request.headers.get('prefer') ?? '', /count=exact/);
      let count = 1250;
      if (params.has('created_at')) count = 2;
      if (params.has('posted_at')) {
        assert.equal(params.has('created_at'), false, 'age uses posting time');
        assert.equal(params.get('settlement_recorded_at'), 'is.null'); count = 4;
      }
      if (params.has('metadata->deliveryAuthorization->>decision')) {
        assert.equal(params.get('status'), 'eq.posted');
        assert.equal(params.get('settlement_recorded_at'), 'is.null'); count = 5;
      }
      return new Response(null, { headers: failCount ? {} : { 'content-range': `*/${count}` } });
    }
    assert.equal(params.get('limit'), '10');
    assert.equal(params.get('offset'), '10');
    assert.equal(params.get('order'), 'created_at.desc,id.desc');
    assert.ok(request.signal, 'pick reads have a bounded cancellation signal');
    assert.ok(params.getAll('or').some((filter) => filter.includes('Lions')), 'search and fixture filters both survive');
    return Response.json([{ id: 'pick-1', selection: 'Lions', metadata: { distributionMode: 'track-only' } }]);
  };
  const run = () => withRequestContext({ authorization: 'Bearer operations-home-test' }, getOperationsMetrics);
  try {
    await t.test('exact counts are independent and manual review reads the current state', async () => {
      const result = await run();
      assert.equal(result.total, 1250);
      assert.equal(result.submittedToday, 2);
      assert.equal(result.manualReview, 1);
      assert.equal(result.agedPosted, 4);
      assert.equal(result.awaitingSettlement, 5);
      const activity = await withRequestContext({ authorization: 'Bearer operations-home-test' }, getOperationsActivity);
      assert.equal(activity.length, 1);
      assert.equal(activity[0]?.to_state, 'posted');
    });
    await t.test('pick search rows and totals use the same fixture exclusion before pagination', async () => {
      expectedDistributionMode = 'track-only';
      try {
        const result = await withRequestContext({ authorization: 'Bearer operations-home-test' }, () => searchPicks({ q: 'Lions', distributionMode: 'track-only', limit: '10', offset: '10' }));
        assert.equal(result.total, 1250);
        assert.equal(result.picks.length, 1);
      } finally {
        expectedDistributionMode = null;
      }
    });
    await t.test('a missing count cannot produce a reassuring zero', async () => {
      failCount = true;
      await assert.rejects(run(), /authoritative count unavailable/);
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.COMMAND_CENTER_AUTH_TOKEN;
    else process.env.COMMAND_CENTER_AUTH_TOKEN = oldToken;
    restoreTarget(); restoreDefaults();
  }
});

test('Settlement, Exceptions, overview, and dashboard agree on effective manual-review truth', async () => {
  const restoreDefaults = withWorkspaceEnvDefaults();
  const restoreTarget = withLoopbackSupabaseTarget();
  const oldToken = process.env.COMMAND_CENTER_AUTH_TOKEN;
  process.env.COMMAND_CENTER_AUTH_TOKEN = 'cross-surface-settlement-test';
  const [{ getResultsOpsSnapshot }, { getOperationsMetrics }, { getExceptionQueues }, { getDashboardData }] = await Promise.all([
    import('./results-ops'), import('./operations-home'), import('./picks'), import('./dashboard'),
  ]);
  const originalFetch = globalThis.fetch;
  const rows = [
    { id: 'historical-review', pick_id: 'resolved-pick', status: 'manual_review', result: null, source: 'operator', confidence: 'pending', review_reason: 'old review', settled_by: 'operator', corrects_id: null, settled_at: '2026-09-20T00:00:00Z', created_at: '2026-09-20T00:00:00Z', payload: {} },
    { id: 'resolved-tip', pick_id: 'resolved-pick', status: 'settled', result: 'win', source: 'operator', confidence: 'confirmed', review_reason: null, settled_by: 'operator', corrects_id: null, settled_at: '2026-09-21T00:00:00Z', created_at: '2026-09-21T00:00:00Z', payload: {} },
    { id: 'settled-root', pick_id: 'open-review-pick', status: 'settled', result: 'loss', source: 'operator', confidence: 'confirmed', review_reason: null, settled_by: 'operator', corrects_id: null, settled_at: '2026-09-22T00:00:00Z', created_at: '2026-09-22T00:00:00Z', payload: {} },
    { id: 'open-review-tip', pick_id: 'open-review-pick', status: 'manual_review', result: null, source: 'operator', confidence: 'pending', review_reason: 'current review', settled_by: 'operator', corrects_id: 'settled-root', settled_at: '2026-09-23T00:00:00Z', created_at: '2026-09-23T00:00:00Z', payload: {} },
  ];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const table = url.pathname.split('/').at(-1);
    const select = url.searchParams.get('select') ?? '';
    if (table === 'settlement_records') {
      const pickFilter = url.searchParams.get('pick_id');
      if (pickFilter === 'in.(open-review-pick)') {
        const currentRows = rows.filter((row) => row.pick_id === 'open-review-pick');
        return Response.json(currentRows, { headers: { 'content-range': '0-1/2' } });
      }
      if (pickFilter !== null) {
        assert.equal(pickFilter, 'in.(resolved-pick,open-review-pick)');
        return Response.json(rows);
      }
      if (select.includes('pick:picks!inner')) {
        return Response.json(rows, { headers: { 'content-range': '0-3/4' } });
      }
      return Response.json(rows);
    }
    if (
      table === 'picks_current_state' &&
      url.searchParams.get('settlement_status') === 'eq.manual_review'
    ) {
      assert.equal(url.searchParams.get('order'), 'id.asc');
      return Response.json([{ id: 'open-review-pick' }], {
        headers: { 'content-range': '0-0/1' },
      });
    }
    if (request.method === 'HEAD') return new Response(null, { headers: { 'content-range': '*/0' } });
    return Response.json([]);
  };
  const context = { authorization: 'Bearer cross-surface-settlement-test' };
  try {
    const [settlementView, overview, exceptions, dashboard] = await Promise.all([
      withRequestContext(context, getResultsOpsSnapshot),
      withRequestContext(context, getOperationsMetrics),
      withRequestContext(context, getExceptionQueues),
      withRequestContext(context, getDashboardData),
    ]);
    const dashboardReviews = dashboard.exceptions.filter((row) => row.title === 'Pending manual review');
    assert.equal(settlementView.counts.manualReviewOpen, 1);
    assert.equal(overview.manualReview, 1);
    assert.equal(exceptions.data.counts.pendingManualReview, 1);
    assert.equal(dashboardReviews.length, 1);
    assert.equal(settlementView.manualReview[0]?.pickId, 'open-review-pick');
    assert.equal(exceptions.data.pendingManualReview[0]?.['pick_id'], 'open-review-pick');
    assert.equal(dashboardReviews[0]?.pickId, 'open-review-pick');
    assert.equal(settlementView.manualReview.some((row) => row.pickId === 'resolved-pick'), false);
    assert.match(dashboard.signals.find((signal) => signal.signal === 'settlement')?.detail ?? '', /1 pending manual review/);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.COMMAND_CENTER_AUTH_TOKEN;
    else process.env.COMMAND_CENTER_AUTH_TOKEN = oldToken;
    restoreTarget(); restoreDefaults();
  }
});

test('Home reads complete scoped projections once and falls back on truncation or review', async (t) => {
  const restoreDefaults = withWorkspaceEnvDefaults();
  const restoreTarget = withLoopbackSupabaseTarget();
  const oldToken = process.env.COMMAND_CENTER_AUTH_TOKEN;
  process.env.COMMAND_CENTER_AUTH_TOKEN = 'operations-home-test';
  const { getHomeMetrics, getHomeOutbox } = await import('./operations-home');
  const context = { authorization: 'Bearer operations-home-test' };
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  let mode = 'normal';
  const old = '2021-01-01T00:00:00Z';
  const recent = new Date().toISOString();
  const pick = { created_at: old, status: 'posted', posted_at: old, decision: 'authorized', settlement_recorded_at: null, settlement_status: null };
  const picks = [
    { ...pick, id: '1' },
    { ...pick, id: '2', decision: null, created_at: recent, posted_at: recent },
    { ...pick, id: '3', settlement_recorded_at: recent },
    { ...pick, id: '4', status: 'queued' },
  ];
  const outbox = ['sent', 'dead_letter', 'failed', 'pending', 'processing'].map((status, index) => ({
    id: String(index), status, created_at: index < 2 ? old : recent,
  }));
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const params = url.searchParams;
    const isQueue = url.pathname.endsWith('/distribution_outbox');
    const prefix = isQueue ? 'pick.' : '';
    calls.push(request.method);
    assert.equal(params.get(prefix + 'metadata->distributionMode'), 'not.is.null');
    assert.equal(params.get(prefix + 'metadata->>testRun'), 'is.null');
    assert.match(params.get(prefix + 'or') ?? '', /selection.not.ilike/);
    if (params.get('limit') === '100') {
      assert.match(request.headers.get('prefer') ?? '', /count=exact/);
      if (isQueue) {
        assert.match(params.get('target') ?? '', /discord:official-picks/);
        assert.equal(params.get('order'), 'created_at.asc');
      } else {
        assert.match(params.get('select') ?? '', /decision:metadata->deliveryAuthorization->>decision/);
      }
      const data = isQueue ? outbox : mode === 'review' ? [{ ...picks[0], settlement_status: 'manual_review' }] : picks;
      const count = mode === 'truncated' ? 101 : data.length;
      return Response.json(data, { headers: mode === 'missing' ? {} : { 'content-range': '0-' + (data.length - 1) + '/' + count } });
    }
    if (params.has('settlement_status') && mode === 'review') {
      return Response.json({ message: 'review unavailable' }, { status: 400 });
    }
    const count = params.get('status') === 'eq.sent' || url.pathname.endsWith('/picks') ? 101 : 0;
    return new Response(request.method === 'HEAD' ? null : '[]', { headers: { 'content-range': '*/' + count } });
  };
  try {
    const metrics = () => withRequestContext(context, getHomeMetrics);
    const queue = () => withRequestContext(context, getHomeOutbox);
    await t.test('two reads, exact populations and no double-counting settled or unauthorized picks', async () => {
      const m = await metrics();
      const q = await queue();
      assert.deepEqual(calls, ['GET', 'GET']);
      assert.deepEqual([m.total, m.submittedToday, m.manualReview, m.awaitingSettlement, m.agedPosted], [4, 1, 0, 1, 1]);
      assert.deepEqual(q.counts, { sent: 1, pending: 1, failed: 1, processing: 1, dead_letter: 1 });
      assert.equal(q.oldestUnsentCreatedAt, recent);
    });
    mode = 'truncated';
    assert.equal((await metrics()).total, 101);
    assert.equal((await queue()).counts.sent, 101);
    mode = 'review';
    await assert.rejects(metrics(), /review unavailable/);
    mode = 'missing';
    await assert.rejects(metrics(), /authoritative count unavailable/);
    await assert.rejects(queue(), /authoritative count unavailable/);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.COMMAND_CENTER_AUTH_TOKEN;
    else process.env.COMMAND_CENTER_AUTH_TOKEN = oldToken;
    restoreTarget(); restoreDefaults();
  }
});
