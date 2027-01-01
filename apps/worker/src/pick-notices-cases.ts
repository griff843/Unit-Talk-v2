import assert from 'node:assert/strict';
import test from 'node:test';
import { renderPickNotice } from '@unit-talk/domain';
import type { ClaimedPickNotice, PickNoticeOutcome, PickNoticeRepository } from '@unit-talk/db';
import { readPersonalAlertSettings } from './personal-alerts.js';
import { pickNoticesEnabled, sendPickNotices } from './pick-notices.js';

const body = { result: 'win', market: 'NBA total', selection: 'Over 220.5', odds: 150, stakeUnits: 2, capper: 'griff' };
const notice = (id: number, over: Partial<ClaimedPickNotice> = {}): ClaimedPickNotice =>
  ({ id, channelId: '100000000000000001', kind: 'result', body, attempt: 1, ...over });

/** Hands out the given notices in order and remembers each outcome. */
function queue(...waiting: ClaimedPickNotice[]) {
  const outcomes: PickNoticeOutcome[] = [];
  const notices: PickNoticeRepository = {
    ownsSettlement: async () => false,
    recordUpdate: async () => false,
    claim: async () => waiting.shift() ?? null,
    finish: async (_notice, _worker, outcome) => { outcomes.push(outcome); return outcome.outcome; },
  };
  return { notices, outcomes, waiting };
}
const send = (q: ReturnType<typeof queue>, answer: () => Response | Promise<Response>, calls: RequestInit[] = []) =>
  sendPickNotices({ notices: q.notices, workerId: 'w', botToken: 't', fetchImpl: (async (_url: string, init: RequestInit) => {
    calls.push(init);
    return answer();
  }) as typeof fetch });

test('it is off unless the setting is exactly true and the worker really posts', () => {
  const live = { adapterKind: 'discord', dryRun: false, simulationMode: false, persistenceMode: 'database' };
  assert.equal(pickNoticesEnabled({ UNIT_TALK_PICK_NOTICES_ENABLED: 'true' }, live), true);
  for (const value of [undefined, '', 'TRUE', '1', 'false']) {
    assert.equal(pickNoticesEnabled({ UNIT_TALK_PICK_NOTICES_ENABLED: value }, live), false);
  }
  for (const off of [{ dryRun: true }, { simulationMode: true }, { adapterKind: 'stub' }, { persistenceMode: 'in_memory' }]) {
    assert.equal(pickNoticesEnabled({ UNIT_TALK_PICK_NOTICES_ENABLED: 'true' }, { ...live, ...off }), false);
  }
});

test('a sent notice records the message id, pings nobody and carries a nonce', async () => {
  const q = queue(notice(7));
  const calls: RequestInit[] = [];
  const pass = await send(q, () => Response.json({ id: 'm1' }), calls);
  assert.deepEqual(q.outcomes, [{ outcome: 'sent', messageId: 'm1' }]);
  assert.equal(pass.sent, 1);
  const sent = JSON.parse(String(calls[0]!.body));
  assert.deepEqual(sent.allowed_mentions, { parse: [] });
  assert.deepEqual([sent.nonce, sent.enforce_nonce], ['notice-7', true]);
});

test('a rate limit waits as long as Discord asks and stops the pass', async () => {
  const q = queue(notice(1), notice(2));
  await send(q, () => new Response('', { status: 429, headers: { 'retry-after': '12.4' } }));
  assert.deepEqual(q.outcomes, [{ outcome: 'retry', reason: 'Discord rate limit', retrySeconds: 13 }]);
  assert.equal(q.waiting.length, 1);
});

test('a refusal does not hold up the next notice', async () => {
  const q = queue(notice(1), notice(2));
  let first = true;
  await send(q, () => {
    if (!first) return Response.json({ id: 'm2' });
    first = false;
    return new Response('Missing Access', { status: 403 });
  });
  assert.deepEqual(q.outcomes.map((o) => o.outcome), ['refused', 'sent']);
});

test('anything that may have been posted is left for a person', async () => {
  const answers: (() => Response | Promise<Response>)[] = [
    () => Promise.reject(new Error('socket closed')),
    () => new Response('', { status: 502 }),
    () => Response.json({}),
    () => new Response('not json', { status: 200 }),
  ];
  for (const answer of answers) {
    const q = queue(notice(1));
    await send(q, answer);
    assert.equal(q.outcomes[0]?.outcome, 'unresolved');
  }
});

test('a hung request is ended by its own limit', async () => {
  const q = queue(notice(1));
  await sendPickNotices({ notices: q.notices, workerId: 'w', botToken: 't', requestTimeoutMs: 20,
    fetchImpl: ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      // Keeps the test process awake: the abort timer alone would not.
      const awake = setTimeout(() => {}, 5_000);
      init.signal!.addEventListener('abort', () => { clearTimeout(awake); reject(init.signal!.reason as Error); });
    })) as typeof fetch });
  assert.equal(q.outcomes[0]?.outcome, 'unresolved');
});

test('a correction names both results; a cancelled bet reads as a void', () => {
  const rendered = renderPickNotice('correction', { ...body, result: 'loss', was: 'win' });
  assert.ok(rendered.ok);
  const field = (name: string) => rendered.embed.fields.find((f) => f.name === name)?.value;
  assert.deepEqual([field('Previous result'), field('Corrected result')], ['Win', 'Loss']);
  assert.match(field('P/L') ?? '', /-2/);
  const repriced = renderPickNotice('correction', { ...body, stakeUnits: 2, result: 'win', was: 'win', odds: 300, wasOdds: 600 });
  assert.ok(repriced.ok);
  const shown = (name: string) => repriced.embed.fields.find((f) => f.name === name)?.value;
  assert.deepEqual([shown('Previous result'), shown('Corrected result'), shown('Odds'), shown('P/L')], ['Win at +600', 'Win', '+300', '+6.0u']);
  const cancelled = renderPickNotice('result', { ...body, result: 'cancelled' });
  assert.ok(cancelled.ok && cancelled.embed.title.startsWith('Void'));
});

test('a parlay lists every leg, with how each ended when that is known', () => {
  const legs = [{ selection: 'Over 220.5', eventName: 'A @ B', odds: -110 }, { selection: 'C to win', odds: 150 }];
  const shown = (over: object) => {
    const rendered = renderPickNotice('result', { ...body, market: 'parlay', legs, ...over });
    assert.ok(rendered.ok);
    return rendered.embed.fields.find((f) => f.name === 'Legs')?.value;
  };
  assert.equal(shown({ legOutcomes: ['win', 'push'] }), '1. Over 220.5 (-110) · A @ B · Won\n2. C to win (+150) · Push, dropped out');
  assert.equal(shown({ legOutcomes: [] }), '1. Over 220.5 (-110) · A @ B\n2. C to win (+150)');
  assert.equal(shown({ legs: undefined }), undefined);
});

test('a fact that cannot be shown truthfully is refused, not guessed', async () => {
  for (const bad of [{ stakeUnits: undefined }, { stakeUnits: 0 }, { result: 'maybe' }, { selection: ' ' }]) {
    assert.equal(renderPickNotice('result', { ...body, ...bad }).ok, false);
  }
  const q = queue(notice(1, { body: {} }));
  await send(q, () => assert.fail('nothing should be sent'));
  assert.equal(q.outcomes[0]?.outcome, 'refused');
});

test('an archived thread is reopened once, keeping its lock, and the notice is sent', async () => {
  const archived = () => Response.json({ message: 'Thread is archived', code: 50083 }, { status: 400 });
  const run = async (...answers: (() => Response | Promise<Response>)[]) => {
    const q = queue(notice(1));
    const calls: RequestInit[] = [];
    await send(q, () => answers.shift()!(), calls);
    return { outcome: q.outcomes[0], calls };
  };
  const good = await run(archived, () => Response.json({}), () => Response.json({ id: 'm1' }));
  assert.deepEqual(good.outcome, { outcome: 'sent', messageId: 'm1' });
  assert.deepEqual(good.calls.map((call) => call.method), ['POST', 'PATCH', 'POST']);
  assert.deepEqual(JSON.parse(String(good.calls[1]!.body)), { archived: false });

  const locked = () => Response.json({ message: 'Thread is locked', code: 160005 }, { status: 400 });
  assert.equal((await run(locked, () => Response.json({}), () => Response.json({ id: 'm2' }))).outcome?.outcome, 'sent');

  assert.equal((await run(archived, () => new Response('Missing Permissions', { status: 403 }))).outcome?.outcome, 'refused');
  assert.equal((await run(archived, () => new Response('', { status: 502 }))).outcome?.outcome, 'retry');
  assert.equal((await run(archived, () => Promise.reject(new Error('socket closed')))).outcome?.outcome, 'retry');
  assert.equal((await run(archived, () => Response.json({}), archived)).outcome?.outcome, 'refused', 'it does not loop');
});

test('personal alerts are off by default and never run without a way to check membership', () => {
  const live = { adapterKind: 'discord', dryRun: false, simulationMode: false, persistenceMode: 'database' };
  const on = { UNIT_TALK_PERSONAL_ALERTS_ENABLED: 'true', UNIT_TALK_PICK_NOTICES_ENABLED: 'true', DISCORD_GUILD_ID: '9', DISCORD_VIP_ROLE_ID: 'v', DISCORD_VIP_PLUS_ROLE_ID: 'p' };
  assert.deepEqual(readPersonalAlertSettings({ ...on, DISCORD_TRIAL_ROLE_ID: 't' }, live), { guildId: '9', accessRoleIds: ['v', 'p', 't'] });
  for (const key of Object.keys(on)) assert.equal(readPersonalAlertSettings({ ...on, [key]: undefined }, live), null, key);
  assert.equal(readPersonalAlertSettings(on, { ...live, dryRun: true }), null);
});
