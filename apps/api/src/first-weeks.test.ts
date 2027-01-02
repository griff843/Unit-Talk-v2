import './first-weeks-database-cases.js';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import type { FirstWeeksMessage, FirstWeeksOutcome, MemberWeeksRepository, PaidMember } from '@unit-talk/db';
import { answerYes, cleanName, passOn, readFirstWeeksSettings, runFirstWeeks, type FirstWeeksOptions } from './first-weeks.js';
import { dayFiveWords, dayTwoOpener, dayTwentyBanner, runKind, welcomeWords, type MemberRun } from './first-weeks-words.js';
import { handleFirstWeeks } from './routes/first-weeks.js';
import type { ApiRuntimeDependencies } from './server.js';

const SAM = '200000000000000001', DM = '300000000000000001', OWNER = '400000000000000001', GUILD = '600000000000000001';
const VIP = '700000000000000001', PLUS = '700000000000000002', TRIAL = '700000000000000003', CAPPER = '700000000000000004';
const won: MemberRun = { wins: 5, losses: 3, pushes: 0, units: 2.4 };
const lost: MemberRun = { wins: 3, losses: 5, pushes: 0, units: -3.1 };
const few: MemberRun = { wins: 1, losses: 1, pushes: 0, units: -0.1 };
const none: MemberRun = { wins: 0, losses: 0, pushes: 0, units: 0 };
const due = (more: Partial<FirstWeeksMessage> = {}): FirstWeeksMessage => ({
  id: 7, day: 5, attempt: 1, channelId: DM, discordId: SAM, name: 'Sam', plan: 'vip', joinedAt: '2027-02-01T15:00:00Z', reminded: 0, ...more });

interface Sent { method: string; path: string; body: Record<string, unknown>; picture: boolean }
function setup(change: { open?: string[]; queue?: FirstWeeksMessage[]; run?: MemberRun | Error; answer?: (sent: Sent) => Response | Error; members?: unknown; yes?: boolean; png?: boolean } = {}) {
  const sent: Sent[] = [], outcomes: FirstWeeksOutcome[] = [], permissions: unknown[][] = [];
  let read: readonly PaidMember[] | null = null;
  const queue = [...(change.queue ?? [])];
  const weeks: MemberWeeksRepository = {
    isOpen: async (name) => (change.open ?? ['member-reminders', 'member-day-five']).includes(name),
    rooms: async () => ({ owner: OWNER, cappers: '500000000000000001', recaps: '500000000000000002', help: '500000000000000003' }),
    read: async (members) => { read = members; return 0; },
    claim: async () => queue.shift() ?? null,
    finish: async (_message, _worker, outcome) => { outcomes.push(outcome); return outcome.outcome; },
    answer: async () => true,
    setPermission: async (...args) => { permissions.push(args); },
    saidYes: async () => change.yes ?? true,
  };
  const options: FirstWeeksOptions = {
    botToken: 't', guildId: GUILD, planRoles: [[PLUS, 'vip-plus'], [VIP, 'vip'], [TRIAL, 'trial']], staffRoleIds: [CAPPER],
    weeks, workerId: 'w',
    countRun: async () => { if (change.run instanceof Error) throw change.run; return change.run ?? won; },
    draw: async () => (change.png === false ? null : Buffer.from('png')),
    fetchImpl: (async (url: string, init: RequestInit) => {
      const path = url.replace('https://discord.com/api/v10', '');
      if (path.includes('/members?')) {
        return Response.json(change.members ?? [{ user: { id: SAM, username: 'sam' }, roles: [VIP] }]);
      }
      const form = init.body instanceof FormData ? init.body : null;
      const item: Sent = { method: init.method!, path, picture: Boolean(form?.get('files[0]')),
        body: JSON.parse(form ? String(form.get('payload_json')) : String(init.body)) as Record<string, unknown> };
      sent.push(item);
      const answer = change.answer?.(item) ?? Response.json({ id: path.startsWith('/users') ? DM : 'm1' });
      if (answer instanceof Error) throw answer;
      return answer;
    }) as unknown as typeof fetch,
  };
  return { options, sent, outcomes, permissions, readMembers: () => read };
}

test('with both switches off nothing is read, recorded or sent', async () => {
  const s = setup({ open: [], queue: [due()] });
  assert.deepEqual(await runFirstWeeks(s.options), {});
  assert.equal(s.readMembers(), null);
  assert.equal(s.sent.length, 0);
});

test('reading members keeps the highest plan, marks staff, skips bots, and never saves a broken list', async () => {
  const user = (id: string, roles: string[], more = {}) => ({ user: { id, username: `u${id.at(-1)}`, ...more }, roles });
  const s = setup({ members: [user('200000000000000001', [TRIAL, VIP]), user('200000000000000002', [PLUS, CAPPER]),
    user('200000000000000003', []), user('200000000000000004', [VIP], { bot: true }), { ...user('200000000000000005', [TRIAL]), nick: '**Al**<@1>' }] });
  await runFirstWeeks(s.options);
  assert.deepEqual(s.readMembers(), [
    { id: '200000000000000001', plan: 'vip', name: 'u1', staff: false },
    { id: '200000000000000002', plan: 'vip-plus', name: 'u2', staff: true },
    { id: '200000000000000005', plan: 'trial', name: 'Al1', staff: false }]);
  for (const members of [[], { message: 'no' }, [{ user: {}, roles: [] }]]) {
    const broken = setup({ members });
    await assert.rejects(runFirstWeeks(broken.options));
    assert.equal(broken.readMembers(), null);
  }
});

test('day 5 goes to the private chat with the picture, the words and three buttons', async () => {
  const s = setup({ queue: [due()] });
  assert.deepEqual(await runFirstWeeks(s.options), { sent: 1 });
  const [message] = s.sent;
  assert.equal(message!.path, `/channels/${DM}/messages`);
  assert.equal(message!.picture, true);
  const [box] = message!.body['components'] as { components: Record<string, unknown>[] }[];
  assert.deepEqual(box!.components.map((part) => part['type']), [12, 10, 1]);
  assert.match(String(box!.components[1]!['content']), /This is just the beginning, Sam\./u);
  assert.deepEqual((box!.components[2]!['components'] as { label: string }[]).map((b) => b.label), ['Meet the cappers', 'See every pick', 'Message Adavius']);
  assert.deepEqual(message!.body['allowed_mentions'], { parse: [] });
  assert.ok(String(message!.body['nonce']).length <= 25);
});

test('without a picture the words still go out', async () => {
  const s = setup({ queue: [due()], png: false });
  await runFirstWeeks(s.options);
  const [box] = s.sent[0]!.body['components'] as { components: { type: number }[] }[];
  assert.deepEqual(box!.components.map((part) => part.type), [10, 1]);
});

test('reminders go to the owner with Done and Tomorrow, and day 20 carries the record', async () => {
  const s = setup({ queue: [due({ day: 2, channelId: OWNER }), due({ id: 8, day: 20, channelId: OWNER, reminded: 1 })] });
  assert.deepEqual(await runFirstWeeks(s.options), { sent: 2 });
  const [two, twenty] = s.sent.map((item) => JSON.stringify(item.body));
  assert.ok(s.sent.every((item) => item.path === `/channels/${OWNER}/messages`));
  assert.match(two!, /weeks:done:7.*weeks:later:7/u);
  assert.doesNotMatch(two!, /5 won/u);
  assert.match(twenty!, /5 won, 3 lost, up 2\.4 units/u);
  assert.match(twenty!, /Second reminder/u);
  assert.deepEqual(s.sent.map((item) => item.picture), [false, true]);
});

test('each answer from Discord gets the right outcome', async () => {
  const outcome = async (answer: Response | Error, more: Partial<FirstWeeksMessage> = {}) => {
    const s = setup({ queue: [due(more)], answer: () => answer });
    await runFirstWeeks(s.options);
    return s.outcomes[0]!.outcome;
  };
  assert.equal(await outcome(Response.json({ code: 50007 }, { status: 403 })), 'blocked');
  assert.equal(await outcome(Response.json({}, { status: 400 })), 'refused');
  assert.equal(await outcome(Response.json({}, { status: 429, headers: { 'retry-after': '3' } })), 'retry');
  assert.equal(await outcome(Response.json({}, { status: 502 })), 'unresolved');
  assert.equal(await outcome(new Error('reset')), 'unresolved');
  assert.equal(await outcome(Response.json({})), 'unresolved');
  // A reminder the owner's channel refuses is tried again. It is ours to fix.
  assert.equal(await outcome(Response.json({ code: 50001 }, { status: 403 }), { day: 2, channelId: OWNER }), 'retry');
});

test('when the record cannot be read, nothing is sent and it is tried again', async () => {
  const s = setup({ queue: [due()], run: new Error('db') });
  await runFirstWeeks(s.options);
  assert.equal(s.sent.length, 0);
  assert.equal(s.outcomes[0]!.outcome, 'retry');
});

test('a yes opens the chat, saves it and sends the welcome', async () => {
  const s = setup();
  assert.equal(await answerYes(SAM, 'Sam', s.options), 'on');
  assert.deepEqual(s.permissions, [[SAM, 'Sam', DM]]);
  assert.deepEqual(s.sent.map((item) => item.path), ['/users/@me/channels', `/channels/${DM}/messages`]);
  assert.match(JSON.stringify(s.sent[1]!.body), /You're in, Sam\..*weeks:stop/u);

  const blocked = setup({ answer: (item) => (item.path.startsWith('/users') ? Response.json({ id: DM }) : Response.json({ code: 50007 }, { status: 403 })) });
  assert.equal(await answerYes(SAM, 'Sam', blocked.options), 'blocked');
  assert.deepEqual(blocked.permissions.at(-1), [SAM, 'Sam', null]);

  const off = setup({ open: ['member-reminders'] });
  assert.equal(await answerYes(SAM, 'Sam', off.options), 'off');
  assert.equal(off.sent.length + off.permissions.length, 0);
});

test('a note reaches the owner only from someone who said yes', async () => {
  const s = setup();
  assert.equal(await passOn(SAM, 'Sam', 'Love it @everyone', s.options), 'passed-on');
  assert.equal(s.sent[0]!.path, `/channels/${OWNER}/messages`);
  assert.deepEqual(s.sent[0]!.body['allowed_mentions'], { parse: [] });
  const stranger = setup({ yes: false });
  assert.equal(await passOn(SAM, 'Sam', 'hi', stranger.options), 'off');
  assert.equal(stranger.sent.length, 0);
});

test('the real numbers pick the words', () => {
  assert.deepEqual([won, lost, few, none, { ...won, units: 0.9 }, { ...lost, units: -1 }, { wins: 2, losses: 0, pushes: 0, units: 4 }].map(runKind),
    ['winning', 'losing', 'even', 'even', 'even', 'losing', 'even']);
  const text = (run: MemberRun, trial: string | null = null) => dayFiveWords('Sam', run, trial).text;
  assert.match(text(won), /5 won, 3 lost, up 2\.4 units/u);
  assert.match(text(lost), /8 picks, 3 won, 5 lost/u);
  assert.match(text(few), /2 picks have settled since you joined: 1 won, 1 lost, down 0\.1 units/u);
  assert.match(text(none), /no picks have settled/u);
  assert.match(text({ wins: 4, losses: 3, pushes: 1, units: 1 }), /1 pushed, up 1 unit\./u);
  assert.match(text(won, 'February 8'), /Your trial ends on February 8, and it won't charge you again\./u);
  assert.doesNotMatch(text(won), /trial/u);
});

test('no message mentions a price, argues, promises or presses', () => {
  const rooms = { cappers: '1', recaps: '2', help: '3' };
  const all = [won, lost, few, none].map((run) => dayFiveWords('Sam', run, null).text).concat(welcomeWords('Sam', rooms).text);
  for (const text of all) {
    assert.match(text, /let the units talk/u);
    assert.doesNotMatch(text, /\$|price|upgrade|argue|guarante|last chance|risk-free|win it back|NBA|NFL/iu);
    assert.doesNotMatch(text, /[\u2013\u2014]/u);
    assert.ok(text.length < 1_500);
  }
});

test('openers differ from one member to the next', () => {
  assert.equal(new Set([0, 1, 2, 3].map((seed) => dayTwoOpener('Sam', seed))).size, 4);
});

test('a name cannot format, mention or link', () => {
  assert.equal(cleanName('<@123> **Sam** [x](http://y)'), '123 Sam xhttpy');
  assert.equal(cleanName('***'), 'there');
});

test('settings need the server and both paid roles', () => {
  const env = { DISCORD_BOT_TOKEN: 't', DISCORD_GUILD_ID: GUILD, DISCORD_VIP_ROLE_ID: VIP, DISCORD_VIP_PLUS_ROLE_ID: PLUS };
  assert.deepEqual(readFirstWeeksSettings(env)?.planRoles, [[PLUS, 'vip-plus'], [VIP, 'vip']]);
  for (const key of Object.keys(env)) assert.equal(readFirstWeeksSettings({ ...env, [key]: '0' })?.guildId, key === 'DISCORD_BOT_TOKEN' ? GUILD : undefined);
  assert.equal(readFirstWeeksSettings({ ...env, DISCORD_BOT_TOKEN: '' }), null);
});

test('every banner draws as a real picture', async () => {
  const cards = await import('@unit-talk/presentation-cards');
  const wide: MemberRun = { wins: 38, losses: 41, pushes: 12, units: -128.4 };
  for (const text of [won, lost, few, none, wide].flatMap((run) => [dayFiveWords('Sam', run, null).banner, dayTwentyBanner(run)])) {
    const card = cards.goldBanner(text, { rightsPolicy: 'owner-accepted' });
    assert.ok(card, JSON.stringify(text));
    assert.ok(card.boxes.every((box) => box.x + box.width <= 1160), JSON.stringify(text));
  }
});

test('the route answers the bot and nobody else', async () => {
  const ask = async (body: unknown, auth: unknown = { role: 'submitter', identity: 'submitter:discord-bot:x' }, options: FirstWeeksOptions | null = setup().options) => {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {}, auth }) as unknown as IncomingMessage;
    let status = 0, text = '';
    const response = { writeHead: (code: number) => { status = code; return response; }, setHeader: () => response,
      set statusCode(code: number) { status = code; }, end: (part?: string) => { text += part ?? ''; } } as unknown as ServerResponse;
    await handleFirstWeeks(request, response, { bodyLimitBytes: 10_000, repositories: {} } as unknown as ApiRuntimeDependencies, options);
    return [status, (JSON.parse(text) as { state?: string }).state];
  };
  const who = { discord_id: SAM, name: 'Sam' };
  assert.deepEqual(await ask({ action: 'yes', ...who }), [200, 'on']);
  assert.deepEqual(await ask({ action: 'stop', ...who }), [200, 'stopped']);
  assert.deepEqual(await ask({ action: 'note', ...who, text: 'hi' }), [200, 'passed-on']);
  assert.deepEqual(await ask({ action: 'done', message_id: 7 }), [200, 'saved']);
  assert.deepEqual(await ask({ action: 'yes', ...who }, undefined, null), [200, 'off']);
  for (const auth of [null, { role: 'submitter', identity: 'submitter:x' }, { role: 'capper', identity: 'capper:x' }]) {
    assert.equal((await ask({ action: 'yes', ...who }, auth))[0], 403);
  }
  for (const body of [{}, { action: 'yes', name: 'Sam', discord_id: 'x' }, { action: 'note', ...who, text: ' ' }, { action: 'done', message_id: '7' }]) {
    assert.equal((await ask(body))[0], 400);
  }
});
