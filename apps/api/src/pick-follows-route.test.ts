import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handlePickFollows } from './routes/pick-follows.js';
import type { ApiRuntimeDependencies } from './server.js';

const PICK = '11111111-2222-3333-4444-555555555555';
const MEMBER = '200000000000000001';
const CHANNEL = '300000000000000001';
const BOT = { role: 'submitter', identity: 'submitter:discord-bot:x' };

async function call(stop: boolean, body: unknown, auth: unknown = BOT, database = true) {
  const calls: unknown[][] = [];
  const personalAlerts = {
    follow: async (...args: unknown[]) => { calls.push(['follow', ...args]); return { state: 'on', selection: 'Over 220.5', odds: -110 }; },
    stop: async (...args: unknown[]) => { calls.push(['stop', ...args]); return 2; },
  };
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {}, auth }) as unknown as IncomingMessage;
  let status = 0;
  let text = '';
  const response = { writeHead: (code: number) => { status = code; return response; }, setHeader: () => response,
    set statusCode(code: number) { status = code; }, end: (part?: string) => { text += part ?? ''; } } as unknown as ServerResponse;
  await handlePickFollows(request, response,
    { bodyLimitBytes: 10_000, repositories: database ? { personalAlerts } : {} } as unknown as ApiRuntimeDependencies, stop);
  return { status, body: JSON.parse(text) as Record<string, unknown>, calls };
}

test('the bot can follow and stop, and gets what the database decided', async () => {
  const followed = await call(false, { discord_id: MEMBER, pick_id: PICK, channel_id: CHANNEL });
  assert.deepEqual([followed.status, followed.body], [200, { ok: true, state: 'on', selection: 'Over 220.5', odds: -110 }]);
  assert.deepEqual(followed.calls, [['follow', MEMBER, PICK, CHANNEL]]);
  for (const pick of [PICK, null]) {
    const stopped = await call(true, { discord_id: MEMBER, pick_id: pick, reason: 'member' });
    assert.deepEqual([stopped.body, stopped.calls], [{ ok: true, stopped: 2 }, [['stop', MEMBER, pick, 'member']]]);
  }
});

test('other callers, bad input and a missing database change nothing', async () => {
  const good = { discord_id: MEMBER, pick_id: PICK, channel_id: CHANNEL };
  for (const auth of [undefined, { role: 'submitter', identity: 'submitter:smart-form' }, { role: 'capper', identity: 'capper:x' }]) {
    const refused = await call(false, good, auth ?? null);
    assert.deepEqual([refused.status, refused.calls], [403, []]);
  }
  for (const body of [{ ...good, discord_id: 'me' }, { ...good, pick_id: null }, { ...good, channel_id: '1' }]) {
    const bad = await call(false, body);
    assert.deepEqual([bad.status, bad.calls], [400, []]);
  }
  for (const body of [{ discord_id: MEMBER, reason: 'member' }, { discord_id: MEMBER, pick_id: 'all', reason: 'member' }, { discord_id: MEMBER, pick_id: PICK }]) {
    const bad = await call(true, body);
    assert.deepEqual([bad.status, bad.calls], [400, []], 'a missing pick id must never mean every pick');
  }
  assert.equal((await call(false, good, BOT, false)).status, 503);
});
