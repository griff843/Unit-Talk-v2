import assert from 'node:assert/strict';
import test from 'node:test';
import { humanCapperDeliveryAuthorizationVersion } from '@unit-talk/contracts';
import { DECEMBER_16, queuedSample } from '@unit-talk/presentation-cards';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { postSettlementRecapIfPossible } from './grading-service.js';
import {
  RESULT_TICKET_RUN,
  RESULT_TICKETS_CONTROL,
  RESULTS_CHANNEL_ID,
  resultTicketsDone,
  resultTicketTestHooks,
  type DrawTicket,
  type ResultTicket,
} from './result-ticket.js';

type Call = Parameters<typeof postSettlementRecapIfPossible>;
type Settlement = Partial<Call[1]> & { id: string };
const PICK = 'pick-ticket-1';
const OFFICIAL = {
  submittedBy: 'sample',
  deliveryAuthorization: {
    version: humanCapperDeliveryAuthorizationVersion,
    decision: 'authorized',
    capperId: 'sample',
    authority: 'server-allowlist',
    allowlistSource: 'UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST',
    decidedAt: '2026-12-16T14:00:00.000Z',
  },
};

/** A delivered official pick with its settlements, and a stand-in for Discord's results channel. */
async function world(
  options: {
    metadata?: Record<string, unknown>;
    target?: string | null;
    tickets?: () => boolean | Promise<boolean> | undefined;
    stopped?: boolean;
    ownedElsewhere?: boolean;
    /** Discord's answers in order. Then 200. */
    answers?: (number | 'dropped')[];
    draw?: DrawTicket;
    stakeUnits?: number | null;
  } = {},
) {
  const repositories = createInMemoryRepositoryBundle();
  const target = options.target === undefined ? 'discord:official-picks' : options.target;
  if (target) {
    const row = await repositories.outbox.enqueue({ pickId: PICK, target, payload: {}, idempotencyKey: 'd1' });
    await repositories.outbox.markSent(row.id);
  }
  const settlements: Call[1][] = [];
  const tickets = options.tickets ?? (() => false);
  Object.assign(repositories, {
    killSwitch: {
      isKilled: async (name: string) =>
        name === RESULT_TICKETS_CONTROL ? tickets() : options.stopped === true,
    },
    settlements: { listByPick: async () => settlements },
    ...(options.ownedElsewhere ? { pickNotices: { ownsSettlement: async () => true } } : {}),
  });
  const pick = {
    id: PICK,
    status: 'posted',
    market: 'moneyline',
    selection: 'Sample Team ML',
    odds: 150,
    stake_units: options.stakeUnits === undefined ? 2 : options.stakeUnits,
    metadata: { ...OFFICIAL, ...options.metadata },
  } as unknown as Call[0];
  const sent: { method: string | undefined; content?: string; payload: Record<string, unknown>; file: boolean }[] = [];

  async function settle(...rows: Settlement[]) {
    for (const row of rows) {
      const known = settlements.find((saved) => saved.id === row.id);
      const settlement = known ?? ({
        pick_id: PICK, status: 'settled', result: 'win', corrects_id: null, payload: {}, ...row,
      } as unknown as Call[1]);
      if (!known) settlements.push(settlement);
      const before = { fetch: globalThis.fetch, token: process.env.DISCORD_BOT_TOKEN };
      process.env.DISCORD_BOT_TOKEN = 'test-token';
      globalThis.fetch = (async (url: unknown, init: RequestInit = {}) => {
        // The result on the pick itself isn't what these tests are about.
        if (!String(url).includes(RESULTS_CHANNEL_ID)) return new Response('{}', { status: 200 });
        assert.ok(String(url).endsWith(`/channels/${RESULTS_CHANNEL_ID}/messages`));
        const form = init.body instanceof FormData ? init.body : null;
        const payload = JSON.parse(String(form ? form.get('payload_json') : init.body));
        sent.push({ method: init.method, content: payload.content, payload, file: !!form?.get('files[0]') });
        const answer = options.answers?.[sent.length - 1] ?? 200;
        if (answer === 'dropped') throw new Error('socket hang up');
        return new Response(JSON.stringify({ id: '100000000000000009' }), {
          status: answer, headers: { 'retry-after': '0.01' },
        });
      }) as typeof fetch;
      if (options.draw) resultTicketTestHooks.draw = options.draw;
      try {
        await postSettlementRecapIfPossible(pick, settlement, repositories, {});
        await resultTicketsDone();
      } finally {
        globalThis.fetch = before.fetch;
        if (before.token === undefined) delete process.env.DISCORD_BOT_TOKEN;
        else process.env.DISCORD_BOT_TOKEN = before.token;
        delete resultTicketTestHooks.draw;
      }
    }
  }
  const runs = async () =>
    (await repositories.runs.listByType(RESULT_TICKET_RUN)).map((run) => ({
      status: run.status, ...(run.details as Record<string, unknown>),
    })) as { status: string; reason?: string; messageId?: string; picture?: boolean }[];
  return { settle, sent, runs, pick, repositories };
}
const picture: DrawTicket = async () => ({ png: new Uint8Array([1, 2]), altText: 'A winning ticket' });

test('a finished official pick gets one ticket, with its picture', async () => {
  const w = await world({ draw: picture });
  await w.settle({ id: 's1' });
  assert.deepEqual(w.sent.map(({ method, file, content }) => [method, file, content]), [['POST', true, undefined]]);
  assert.deepEqual(w.sent[0]!.payload['allowed_mentions'], { parse: [] });
  const [run] = await w.runs();
  assert.deepEqual([run!.status, run!.messageId, run!.picture], ['succeeded', '100000000000000009', true]);
});

test('the same settlement never gets a second ticket', async () => {
  const w = await world({ draw: picture });
  await w.settle({ id: 's1' }, { id: 's1' }, { id: 's1' });
  assert.equal(w.sent.length, 1);
});

test('the ticket is posted once whoever posts the result on the pick', async () => {
  const w = await world({ ownedElsewhere: true });
  await w.settle({ id: 's1' }, { id: 's1' });
  assert.equal(w.sent.length, 1);
});

test('tickets are off without a switch row, on a failed read and when it is turned off', async () => {
  for (const tickets of [
    () => true,
    () => undefined,
    () => Promise.reject(new Error('read failed')),
  ]) {
    const w = await world({ tickets });
    await w.settle({ id: 's1' });
    assert.deepEqual([w.sent.length, (await w.runs()).length], [0, 0]);
  }
  const fresh = createInMemoryRepositoryBundle();
  assert.equal(await fresh.killSwitch!.isKilled(RESULT_TICKETS_CONTROL), true, 'it starts off');
});

test('a switch turned off while the ticket is drawn stops it', async () => {
  let off = false;
  const w = await world({
    tickets: () => off,
    draw: async () => {
      off = true;
      return null;
    },
  });
  await w.settle({ id: 's1' });
  assert.equal(w.sent.length, 0);
  assert.equal((await w.runs())[0]!.status, 'cancelled');
});

test('Track Only, private, undelivered and other picks never get a ticket', async () => {
  for (const options of [
    { metadata: { distributionMode: 'track-only' } },
    { metadata: { deliveryAuthorization: null } },
    { metadata: { deliveryAuthorization: { ...OFFICIAL.deliveryAuthorization, audience: 'staff-canary' } } },
    { target: null },
    { target: 'discord:canary' },
    { target: 'discord:best-bets' },
    { stopped: true },
    { stakeUnits: null },
  ]) {
    const w = await world(options);
    await w.settle({ id: 's1' });
    assert.equal(w.sent.length, 0, JSON.stringify(options));
  }
  const w = await world();
  await w.settle({ id: 's1', payload: { evidencePlane: true } as never });
  await w.settle({ id: 's2', status: 'manual_review', result: null });
  assert.equal(w.sent.length, 0);
});

test('a correction is a new ticket, and the first one is never touched', async () => {
  const tickets: ResultTicket[] = [];
  const w = await world({
    draw: async (ticket) => {
      tickets.push(ticket);
      return null;
    },
  });
  await w.settle({ id: 's1' }, { id: 's2', result: 'loss', corrects_id: 's1' });
  assert.deepEqual(w.sent.map(({ method, content }) => [method, content]), [
    ['POST', '✅ **WIN** +3 units · Sample Team ML'],
    ['POST', '✏️ **CORRECTION** Posted as WIN, now ❌ **LOSS** -2 units · Sample Team ML'],
  ]);
  assert.deepEqual(tickets.map(({ result, profitLossUnits, correction }) => [result, profitLossUnits, correction]), [
    ['win', 3, undefined],
    ['loss', -2, { was: 'win' }],
  ]);
  // Then only the note changes, which the ticket doesn't show.
  await w.settle({ id: 's3', result: 'loss', corrects_id: 's2' });
  assert.equal(w.sent.length, 2);
});

test('a first result after a review is no correction, and an unreadable past is said to be one', async () => {
  const w = await world();
  await w.settle({ id: 's1', status: 'manual_review', result: null }, { id: 's2', corrects_id: 's1' });
  assert.deepEqual(w.sent.map((s) => s.content), ['✅ **WIN** +3 units · Sample Team ML']);
  const lost = await world();
  await lost.settle({ id: 's2', corrects_id: 'gone' });
  assert.match(lost.sent[0]!.content!, /CORRECTION/u);
});

test('an unclear answer is never sent again, now or later', async () => {
  for (const answer of ['dropped', 500, 408] as const) {
    const w = await world({ answers: [answer], draw: picture });
    await w.settle({ id: 's1' }, { id: 's1' });
    assert.equal(w.sent.length, 1, String(answer));
    const [run] = await w.runs();
    assert.equal(run!.status, 'failed');
    assert.match(run!.reason!, /^discord_answer_unknown/u);
  }
});

test('a refusal means nothing is up: too fast waits, and a refused picture becomes a line', async () => {
  const fast = await world({ answers: [429], draw: picture });
  await fast.settle({ id: 's1' });
  assert.deepEqual(fast.sent.map((s) => s.file), [true, true]);
  const refused = await world({ answers: [413], draw: picture });
  await refused.settle({ id: 's1' });
  assert.deepEqual(refused.sent.map((s) => s.file), [true, false]);
  const closed = await world({ answers: [403, 403, 403], draw: picture });
  await closed.settle({ id: 's1' });
  assert.equal(closed.sent.length, 2);
  assert.equal((await closed.runs())[0]!.reason, 'discord_refused_403');
});

test('a picture that fails or takes too long becomes a line, and the pick keeps its result', async () => {
  resultTicketTestHooks.limits = { drawMs: 20 };
  try {
    for (const draw of [
      (() => new Promise(() => undefined)) as DrawTicket,
      (() => Promise.reject(new Error('no'))) as DrawTicket,
    ]) {
      const w = await world({ draw });
      await w.settle({ id: 's1' });
      assert.deepEqual(w.sent.map((s) => s.file), [false]);
    }
  } finally {
    delete resultTicketTestHooks.limits;
  }
});

test('with the real drawing, the grading call posts a picture that says what happened', async () => {
  const sample = queuedSample(DECEMBER_16[0]!) as Record<string, unknown> & { metadata: Record<string, unknown> };
  const w = await world({ metadata: sample.metadata });
  Object.assign(w.pick, sample, { metadata: w.pick.metadata, stake_units: 2, capper_id: 'sample' });
  Object.assign(w.repositories, {
    cappers: { findById: async (id: string) => ({ id, display_name: 'Sample Capper' }) },
    participants: {
      findById: async (id: string) =>
        id.startsWith('team:') ? { id, participant_type: 'team', sport: 'NBA', external_id: id.slice(5) } : null,
    },
  });
  await w.settle({ id: 's1' }, { id: 's2', result: 'loss', corrects_id: 's1' });
  assert.deepEqual(w.sent.map(({ method, file }) => [method, file]), [['POST', true], ['POST', true]]);
  const says = w.sent.map((s) => (s.payload['attachments'] as { description: string }[])[0]!.description);
  assert.match(says[0]!, /won/iu);
  assert.doesNotMatch(says[0]!, /correct/iu);
  assert.match(says[1]!, /correct/iu);
  assert.match(says[1]!, /lost/iu);
});
