import assert from 'node:assert/strict';
import test from 'node:test';
import { withRequestContext } from '../test-support/request-context';
import { withLoopbackSupabaseTarget, withWorkspaceEnvDefaults } from '../test-support/workspace-env';

const DAY_MS = 24 * 60 * 60 * 1000;

function settlement(id: string, result: string, daysAgo: number, payload: Record<string, unknown>) {
  const at = new Date(Date.now() - daysAgo * DAY_MS).toISOString();
  return {
    id, pick_id: `pick-${id}`, status: 'settled', result, source: 'grading', confidence: 'confirmed',
    review_reason: null, settled_by: 'grading', corrects_id: null, settled_at: at, created_at: at,
    payload, pick: { id: `pick-${id}` },
  };
}

test('the settlement snapshot compares moved lines and counts the last 30 days', async () => {
  const restoreDefaults = withWorkspaceEnvDefaults();
  const restoreTarget = withLoopbackSupabaseTarget();
  const oldToken = process.env.COMMAND_CENTER_AUTH_TOKEN;
  process.env.COMMAND_CENTER_AUTH_TOKEN = 'close-record-test';
  const { getResultsOpsSnapshot } = await import('./results-ops');
  const originalFetch = globalThis.fetch;
  const originalError = console.error;

  const moved = {
    clvStatus: 'closing_line_moved', clvResolvedMarketKey: 'points-all-game-ou',
    clvPickLine: 8, clvClosingLine: 8.5, clvClosingOverOdds: -120, clvClosingUnderOdds: 100,
  };
  const sameLine = {
    clvStatus: 'computed', closeTrusted: true, clvVersion: 2, clvPercent: -1,
    clv: { pickOdds: -120, closingOdds: -115 },
  };
  const rows = [
    settlement('moved', 'win', 1, moved),
    settlement('same', 'loss', 2, sameLine),
    settlement('missing', 'push', 3, { clvStatus: 'missing_closing_line' }),
    settlement('void', 'void', 1, moved),
    settlement('cancelled', 'cancelled', 1, moved),
    settlement('old', 'win', 40, sameLine),
  ];
  let failPicks = false;
  let pickReads: string[] = [];

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const table = url.pathname.split('/').at(-1);
    if (table === 'settlement_records') {
      return Response.json(rows, { headers: { 'content-range': `0-${rows.length - 1}/${rows.length}` } });
    }
    if (table === 'picks') {
      pickReads.push(url.searchParams.get('id') ?? '');
      if (failPicks) return Response.json({ message: 'down' }, { status: 503 });
      return Response.json(
        ['moved', 'void', 'cancelled'].map((id) => ({ id: `pick-${id}`, selection: 'O 8', odds: -110, metadata: {} })),
      );
    }
    return request.method === 'HEAD'
      ? new Response(null, { headers: { 'content-range': '*/0' } })
      : Response.json([]);
  };
  const run = () => withRequestContext({ authorization: 'Bearer close-record-test' }, () => getResultsOpsSnapshot());

  try {
    const snapshot = await run();
    assert.deepEqual(snapshot.closeRecord, { beat: 1, behind: 1, matched: 0, mixed: 0, none: 1 });
    assert.equal(
      snapshot.closeComparisons['moved']?.text,
      'Beat the close. Picked 8 (-110), closed 8.5 (-120): better line, better price.',
    );
    assert.equal(snapshot.closeComparisons['old']?.outcome, 'behind', 'an older settlement is shown but not counted');
    assert.equal(pickReads.length, 1, 'one read for every moved line together');
    assert.doesNotMatch(pickReads[0]!, /pick-same|pick-missing|pick-old/);

    failPicks = true;
    pickReads = [];
    console.error = () => {};
    const degraded = await run();
    assert.deepEqual(degraded.closeRecord, { beat: 0, behind: 1, matched: 0, mixed: 0, none: 2 });
    assert.equal(degraded.recentSettlements.length, rows.length, 'the settlement page stays up');
  } finally {
    console.error = originalError;
    globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.COMMAND_CENTER_AUTH_TOKEN;
    else process.env.COMMAND_CENTER_AUTH_TOKEN = oldToken;
    restoreTarget();
    restoreDefaults();
  }
});
