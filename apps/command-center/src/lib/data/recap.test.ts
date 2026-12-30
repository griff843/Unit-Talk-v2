import assert from 'node:assert/strict';
import test from 'node:test';
import { withRequestContext } from '../test-support/request-context';
import { withLoopbackSupabaseTarget, withWorkspaceEnvDefaults } from '../test-support/workspace-env';

test('recap reads isolate the exact pick and effective settlement and refuse partial evidence', async () => {
  const restoreDefaults = withWorkspaceEnvDefaults();
  const restoreTarget = withLoopbackSupabaseTarget();
  const oldToken = process.env.COMMAND_CENTER_AUTH_TOKEN;
  process.env.COMMAND_CENTER_AUTH_TOKEN = 'recap-test';
  const originalFetch = globalThis.fetch;
  const { getSettlementRecapStatus } = await import('./recap');
  let missingCount = false;
  let count = 0;
  let runOwner = 'correction-2';
  let notice = () => Response.json([]);
  globalThis.fetch = async (input, init) => {
    count++;
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === '/rest/v1/pick_notice_facts') {
      assert.equal(url.searchParams.get('fact_key'), 'in.(settlement:correction-2,settlement:original-1)');
      assert.equal(url.searchParams.get('pick_id'), 'eq.pick-1');
      return notice();
    }
    assert.equal(url.pathname, '/rest/v1/system_runs');
    assert.equal(url.searchParams.get('run_type'), 'eq.recap.post');
    assert.equal(url.searchParams.get('details->>recapKind'), 'eq.settlement-pick');
    assert.equal(url.searchParams.get('details->>pickId'), 'eq.pick-1');
    assert.equal(url.searchParams.get('details->>settlementRecordId'), `eq.${runOwner}`);
    return Response.json([{ id: 'run-1', status: 'succeeded', started_at: '2026-09-20T00:00:00Z', finished_at: '2026-09-20T00:00:01Z', details: { posted: true, channel: 'channel-1' } }], { headers: missingCount ? {} : { 'content-range': '0-0/1' } });
  };
  const saved = (id: string, kind: string, status?: string) => ({ fact_key: `settlement:${id}`, kind,
    pick_notices: status ? [{ id: 1, status, channel_id: '9', message_id: null, error: null, changed_at: '2026-12-30T20:00:00Z' }] : [] });
  const read = () => withRequestContext({ authorization: 'Bearer recap-test' }, () => getSettlementRecapStatus('pick-1', ['correction-2', 'original-1'], false));
  try {
    const outcome = await read();
    assert.equal(outcome.state, 'posted');
    assert.equal(count, 2);
    missingCount = true;
    await assert.rejects(read(), /authoritative count unavailable/);
    missingCount = false;

    // The settlement's saved message decides, whatever its run record says.
    notice = () => Response.json([saved('correction-2', 'correction', 'pending')]);
    assert.equal((await read()).state, 'waiting');
    // A repeat keeps the outcome of the message it repeats, wherever that is recorded.
    notice = () => Response.json([saved('correction-2', 'repeat'), saved('original-1', 'result', 'unresolved')]);
    const repeated = await read();
    assert.equal(repeated.state, 'unavailable');
    assert.match(repeated.description, /Check the channel before.*repeats this result/);
    runOwner = 'original-1';
    notice = () => Response.json([saved('correction-2', 'repeat')]);
    assert.equal((await read()).state, 'posted', 'the original went out by the direct request');
    notice = () => Response.json([saved('correction-2', 'repeat'), saved('original-1', 'repeat')]);
    await assert.rejects(read(), /repeats is missing/);
    runOwner = 'correction-2';
    // Before the tables exist there is nothing saved; any other failure is not read as "nothing saved".
    notice = () => Response.json({ code: 'PGRST205', message: 'no table' }, { status: 404 });
    assert.equal((await read()).state, 'posted');
    notice = () => Response.json({ code: '42501', message: 'denied' }, { status: 403 });
    await assert.rejects(read(), /could not be read/);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.COMMAND_CENTER_AUTH_TOKEN; else process.env.COMMAND_CENTER_AUTH_TOKEN = oldToken;
    restoreTarget(); restoreDefaults();
  }
});
