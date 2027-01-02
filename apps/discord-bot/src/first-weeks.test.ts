import assert from 'node:assert/strict';
import test from 'node:test';
import type { ButtonInteraction, Message, ModalSubmitInteraction } from 'discord.js';
import type { ApiClient } from './api-client.js';
import { createFirstWeeksHandlers } from './handlers/first-weeks.js';

const user = { id: '200000000000000001', username: 'sam', globalName: 'Sam', bot: false };
function setup(state: string | Error) {
  const asked: unknown[] = [], said: string[] = [], edits: unknown[] = [], modals: unknown[] = [];
  const api = { post: async (_path: string, body: unknown) => { asked.push(body); if (state instanceof Error) throw state; return { state }; } } as unknown as Pick<ApiClient, 'post'>;
  const handlers = createFirstWeeksHandlers(api, { error: () => undefined }, () => 1_000_000_000);
  const base = { user, deferReply: async () => undefined, editReply: async ({ content }: { content: string }) => { said.push(content); },
    showModal: async (modal: unknown) => { modals.push(modal); }, message: { edit: async (edit: unknown) => { edits.push(edit); } },
    fields: { getTextInputValue: () => 'hello' } };
  return { asked, said, edits, modals, handlers,
    tap: (customId: string) => handlers.button({ ...base, customId } as unknown as ButtonInteraction),
    submit: () => handlers.form({ ...base, customId: 'weeks:note-form' } as unknown as ModalSubmitInteraction) };
}

test('other buttons are left alone', async () => {
  const s = setup('on');
  for (const id of ['capper_handbook', 'weeks:', 'weeks:done:', 'weeks:done:0', 'weeks:yes:1']) assert.equal(await s.tap(id), false);
  assert.equal(s.asked.length, 0);
});

test('yes and stop are passed on with who tapped', async () => {
  const s = setup('on');
  assert.equal(await s.tap('weeks:yes'), true);
  assert.deepEqual(s.asked, [{ action: 'yes', discord_id: user.id, name: 'Sam' }]);
  assert.match(s.said[0]!, /private message/u);
});

test('Done removes the buttons only once it is saved', async () => {
  const s = setup('saved');
  await s.tap('weeks:done:7');
  assert.deepEqual([s.asked, s.edits], [[{ action: 'done', message_id: 7 }], [{ content: '**Done**', components: [] }]]);
  const broken = setup(new Error('down'));
  await broken.tap('weeks:later:7');
  assert.equal(broken.edits.length, 0);
  assert.match(broken.said[0]!, /did not work/u);
});

test('a note opens a form, and its words are passed on', async () => {
  const s = setup('passed-on');
  await s.tap('weeks:note');
  assert.equal(s.modals.length, 1);
  await s.submit();
  assert.deepEqual(s.asked, [{ action: 'note', discord_id: user.id, name: 'Sam', text: 'hello' }]);
});

test('typed private messages are passed on, at most ten an hour, and never from a server or a bot', async () => {
  const s = setup('passed-on');
  const reactions: string[] = [];
  const write = (more: object = {}) => s.handlers.privateMessage({ inGuild: () => false, author: user, content: 'hi',
    react: async (emoji: string) => { reactions.push(emoji); }, reply: async () => undefined, ...more } as unknown as Message);
  await write({ inGuild: () => true });
  await write({ author: { ...user, bot: true } });
  await write({ content: ' ' });
  assert.equal(s.asked.length, 0);
  for (let count = 0; count < 12; count += 1) await write();
  assert.deepEqual([s.asked.length, reactions.length], [10, 10]);
});
