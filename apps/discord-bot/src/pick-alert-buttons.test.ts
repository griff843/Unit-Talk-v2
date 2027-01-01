import assert from 'node:assert/strict';
import test from 'node:test';
import type { ButtonInteraction, Interaction } from 'discord.js';
import { createPickAlertButtons } from './handlers/pick-alert-buttons.js';
import { createInteractionHandler } from './router.js';

const PICK = '11111111-2222-3333-4444-555555555555';

function tap(customId: string, options: {
  state?: string; roles?: string[]; openCode?: number; sendCode?: number; apiFails?: boolean; lateAnswer?: boolean;
} = {}) {
  const log: string[] = [];
  const errors: string[] = [];
  const calls: { path: string; body: unknown }[] = [];
  const messages: { embeds: { title: string }[]; components: { components: { custom_id: string }[] }[] }[] = [];
  let reply = '';
  const api = {
    post: async <T,>(path: string, body: unknown) => {
      log.push('api');
      calls.push({ path, body });
      if (options.apiFails) throw new Error('down');
      return (path.endsWith('/stop') ? { stopped: 1 } : { state: options.state ?? 'on', selection: 'Over 220.5', odds: -110 }) as T;
    },
  };
  const roles = new Set(options.roles ?? ['vip']);
  const interaction = {
    isButton: () => true, isChatInputCommand: () => false, customId, guildId: '9', member: { roles: { cache: roles } },
    deferReply: async () => { log.push('answer'); if (options.lateAnswer) throw new Error('Unknown interaction'); },
    editReply: async (message: { content: string }) => { reply = message.content; },
    user: {
      id: '200000000000000001',
      createDM: async () => {
        if (options.openCode) throw Object.assign(new Error('no'), { code: options.openCode });
        return {
          id: '300000000000000001',
          send: async (message: never) => {
            log.push('message');
            if (options.sendCode) throw Object.assign(new Error('no'), { code: options.sendCode });
            messages.push(message);
          },
        };
      },
    },
  };
  const logger = { error: (message: string) => { errors.push(message); } };
  const handle = createInteractionHandler({ get: () => undefined } as never, logger,
    createPickAlertButtons(api, ['vip', 'trial'], logger));
  return { run: () => handle(interaction as unknown as Interaction), log, calls, messages, errors, reply: () => reply,
    interaction: interaction as unknown as ButtonInteraction };
}

test('a tap saves the follow, then sends one private message with both stop buttons', async () => {
  const it = tap(`alerts:on:${PICK}`);
  await it.run();
  assert.deepEqual(it.log, ['answer', 'api', 'message'], 'Discord is answered before any other work');
  assert.deepEqual(it.calls, [{ path: '/api/member/pick-follows', body: { discord_id: '200000000000000001', pick_id: PICK, channel_id: '300000000000000001' } }]);
  assert.equal(it.messages[0]!.embeds[0]!.title, "You're on Over 220.5");
  assert.deepEqual(it.messages[0]!.components[0]!.components.map((button) => button.custom_id), [`alerts:off:${PICK}`, 'alerts:off-all']);
  assert.match(it.reply(), /You're on it/u);
});

test('a member who blocks messages is told how to fix it, and the follow is taken back', async () => {
  const refused = tap(`alerts:on:${PICK}`, { sendCode: 50007 });
  await refused.run();
  assert.match(refused.reply(), /this alert is not on.*Privacy Settings/u);
  assert.deepEqual(refused.calls[1], { path: '/api/member/pick-follows/stop', body: { discord_id: '200000000000000001', pick_id: PICK, reason: 'blocked' } });
  assert.deepEqual(refused.errors, []);
  const unopened = tap(`alerts:on:${PICK}`, { openCode: 50007 });
  await unopened.run();
  assert.match(unopened.reply(), /this alert is not on/u);
  assert.deepEqual(unopened.calls, [], 'nothing was saved');
});

test('no role, a settled pick, an unavailable one and a second tap send no message', async () => {
  const outsider = tap(`alerts:on:${PICK}`, { roles: ['free'] });
  await outsider.run();
  assert.deepEqual([outsider.calls, outsider.messages], [[], []]);
  assert.match(outsider.reply(), /for members who can see it/u);
  for (const [state, words] of [['closed', /already settled/u], ['unavailable', /not available/u], ['already', /already on this one/u]] as const) {
    const it = tap(`alerts:on:${PICK}`, { state });
    await it.run();
    assert.deepEqual(it.messages, [], state);
    assert.match(it.reply(), words);
  }
});

test('stopping works without a role, for one pick or all', async () => {
  for (const [id, pick] of [[`alerts:off:${PICK}`, PICK], ['alerts:off-all', null]] as const) {
    const it = tap(id, { roles: [] });
    await it.run();
    assert.deepEqual(it.calls, [{ path: '/api/member/pick-follows/stop', body: { discord_id: '200000000000000001', pick_id: pick, reason: 'member' } }]);
    assert.match(it.reply(), /^Stopped\./u);
  }
});

test('a failure says so and never claims the alert is on', async () => {
  for (const options of [{ apiFails: true }, { sendCode: 50013 }]) {
    const it = tap(`alerts:on:${PICK}`, options);
    await it.run();
    assert.match(it.reply(), /did not work/u);
    assert.equal(it.errors.length, 1);
  }
  const late = tap(`alerts:on:${PICK}`, { lateAnswer: true });
  await late.run();
  assert.deepEqual(late.calls, [], 'a tap Discord gave up on does nothing');
});

test('any other button is left to the router', async () => {
  for (const id of ['capper_handbook', 'alerts:on:not-a-pick', `alerts:on:${PICK}x`, 'alerts:off-all:x']) {
    const it = tap(id);
    await it.run();
    assert.deepEqual(it.log, [], id);
  }
});
