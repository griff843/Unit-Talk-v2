/** The cards for line and hedge updates, imported by worker-runtime.test.ts so CI runs them. No test uses the network. */
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { OutboxRecord, PickNoticeOutcome } from '@unit-talk/db';
import {
  currentQuotes, evaluateGoodDownTo, evaluatePickHedge, evaluatePickMove, evaluatePickPlayable, findSteam, pastGoodDownToText, pickHedgeText, pickMoveText, pickPlayableText, pickSteam, pickSteamText, showQuote,
  type CurrentBookOffer, type PublishedPickPosition,
} from '@unit-talk/domain';
import { DECEMBER_16, LAYOUT_SAMPLES, queuedSample } from '@unit-talk/presentation-cards';
import { createCardDrawers } from './pick-card.js';
import { createPostFinder, sendPickNotices } from './pick-notices.js';

type Json = Record<string, unknown>;
const PICK = '11111111-1111-4111-8111-111111111111';
const now = new Date();
const offer = (bookmakerKey: string, line: number | null, overOdds = -110, underOdds = -110): CurrentBookOffer =>
  ({ bookmakerKey, line, overOdds, underOdds, observedAt: now.toISOString() });
const two = (line: number | null, over?: number, under?: number) => [offer('draftkings', line, over, under), offer('fanduel', line, over, under)];
const points = { sport: 'NBA', providerMarketKey: 'points-all-game-ou' };
const tatum: PublishedPickPosition = { marketType: 'player_prop', side: 'over', line: 27.5, odds: -115 };
const mavericks: PublishedPickPosition = { marketType: 'moneyline', side: 'over', line: null, odds: -190 };

/** An update as the API saves it and the database returns it: record_pick_notice drops empty fields with jsonb_strip_nulls. */
function saved(position: PublishedPickPosition, offers: CurrentBookOffer[], kind: 'line' | 'hedge' | 'limit' | 'move'): Json {
  const numbers = {
    pickId: PICK, startsAt: '2027-01-03T00:30:00Z', position, quotes: currentQuotes(position, offers, now),
    otherQuotes: currentQuotes({ ...position, side: position.side === 'over' ? 'under' : 'over' }, offers, now),
  };
  const body = (said: { title: string; text: string }, details: Json) =>
    JSON.parse(JSON.stringify({ ...said, details: { ...numbers, ...details } }, (_, value: unknown) => value ?? undefined)) as Json;
  if (kind === 'hedge') {
    const hedge = evaluatePickHedge(position, offers, now, points);
    assert.ok(hedge.state !== 'none');
    return body(pickHedgeText('The pick', hedge, true), { alert: 'hedge', hedge, late: true });
  }
  if (kind === 'move') {
    const move = evaluatePickMove(position, offers, now, points);
    assert.ok(move.state === 'moved');
    return body(pickMoveText('The pick', move), { alert: 'moved', move });
  }
  const playable = evaluatePickPlayable(position, offers, now, points);
  if (kind === 'limit') {
    const limit = { line: 28.5, odds: -115 };
    const goodDownTo = evaluateGoodDownTo(position, limit, offers, now);
    assert.ok(goodDownTo.state === 'past');
    return body(pastGoodDownToText('The pick', goodDownTo, showQuote(position, position)), { alert: 'past-limit', playable, limit, goodDownTo, together: false });
  }
  assert.ok(playable.state !== 'none');
  return body(pickPlayableText('The pick', playable), { alert: playable.state, playable, together: false });
}

/** Three of four books moved together and one did not. */
function steamed(position: PublishedPickPosition, before: number | null, after: number | null, odds: [number, number]): Json {
  const all = (line: number | null, over?: number, under?: number) => ['draftkings', 'fanduel', 'fanatics'].map((book) => offer(book, line, over, under));
  const behind = offer('bovada', before, position.odds, position.marketType === 'moneyline' ? 165 : -110);
  const first = [...all(before, position.odds, position.marketType === 'moneyline' ? 165 : -110), behind], offers = [...all(after, ...odds), behind];
  const market = position.marketType === 'moneyline' ? { ...points, providerMarketKey: 'points-all-game-ml' } : points;
  const steam = findSteam({ ...market, marketType: position.marketType }, { offers: first, at: now }, { offers, at: now });
  assert.ok(steam);
  const quotes = currentQuotes(position, offers, now), said = pickSteam(position, steam, quotes, market)!;
  return JSON.parse(JSON.stringify({ ...pickSteamText('The pick', said), details: { pickId: PICK, startsAt: '2027-01-03T00:30:00Z', position, quotes, alert: 'steam', steam: { ...said, size: steam.size } } },
    (_, value: unknown) => value ?? undefined)) as Json;
}

async function rig(pick: 'tatum' | 'mavericks', rows: Partial<OutboxRecord>[] = [{}]) {
  const sample = [...DECEMBER_16, ...LAYOUT_SAMPLES].find((entry) => entry.id === (pick === 'tatum' ? 'prop-no-photo' : 'mavericks-ml'))!;
  const logs: Json[] = [];
  const outbox = { id: 'o1', pick_id: PICK, target: 'discord:official-picks', status: 'sent', payload: queuedSample(sample) } as unknown as OutboxRecord;
  const drawers = createCardDrawers({
    repositories: {
      participants: { findById: async (id: string) => {
        const key = id.replace(/^team:/u, '');
        return { id, participant_type: 'team', sport: 'NBA', external_id: key, metadata: {} };
      } },
      referenceData: {},
      outbox: { listByPickId: async () => rows.map((row) => ({ ...outbox, ...row })) },
    } as never,
    cacheDir: await mkdtemp(join(tmpdir(), 'alert-card-')),
    log: (line) => void logs.push(line),
    limits: { makeMs: 30_000, drawMs: 20_000 },
  });
  return { drawers, logs, outbox };
}
const isPng = (picture: { png: Uint8Array } | null) => Buffer.from(picture?.png.subarray(1, 4) ?? []).toString() === 'PNG';

test('update cards: every kind of saved update becomes a picture that says the saved words', async () => {
  const cases: [pick: 'tatum' | 'mavericks', body: Json, title: RegExp][] = [
    ['tatum', saved(tatum, two(29.5), 'line'), /^Too late to bet/],
    ['tatum', saved(tatum, two(25.5), 'line'), /^Market turned/],
    ['tatum', saved(tatum, two(29.5, -120, -102), 'limit'), /^Too late to bet/],
    ['tatum', saved(tatum, two(29.5, 105, -130), 'move'), /^Line moved/],
    ['tatum', saved(tatum, two(31.5), 'hedge'), /^Both can win/],
    ['tatum', steamed(tatum, 27.5, 28.5, [-115, -110]), /^Several books moved/],
    ['mavericks', steamed(mavericks, null, null, [-230, 195]), /^Several books moved/],
    ['mavericks', saved(mavericks, two(null, -230, 190), 'line'), /^Too late to bet/],
    ['mavericks', saved(mavericks, two(null, -260, 220), 'hedge'), /^Both sides covered/],
  ];
  for (const [pick, body, title] of cases) {
    const { drawers, logs } = await rig(pick);
    const picture = await drawers.update(1, body);
    assert.ok(isPng(picture), `${String(body['title'])} ${JSON.stringify(logs)}`);
    assert.match(picture!.altText, title);
    assert.ok(picture!.altText.includes('Posted: ') && / Pick by [^.]+\. Game starts Sat, Jan 2 · 7:30 PM ET\.$/u.test(picture!.altText) && !picture!.altText.includes('\n'));
  }
});

test('update cards: numbers that are missing or do not belong to the posted pick give no picture', async () => {
  const good = saved(tatum, two(29.5), 'line');
  const details = good['details'] as Json;
  const changed = (over: Json): Json => ({ ...good, details: { ...details, ...over } });
  const cases: [Json, string | undefined, Partial<OutboxRecord>[]?][] = [
    [{ title: good['title'], text: good['text'] }, undefined],
    [changed({ position: { ...tatum, odds: -110 } }), 'update-unclear'],
    [changed({ position: { ...tatum, line: 26.5 } }), 'update-unclear'],
    [changed({ position: { ...tatum, side: 'under' } }), 'update-unclear'],
    [changed({ position: null }), 'update-unclear'],
    [changed({ quotes: [] }), 'update-unclear'],
    [changed({ playable: { ...(details['playable'] as Json), now: 'Over 99.5 at -110' } }), 'update-unclear'],
    [changed({ alert: 'something new' }), 'update-unclear'],
    [good, 'pick-not-posted', []],
    [good, 'pick-not-posted', [{ status: 'pending' }, { target: 'discord:best-bets' }]],
  ];
  for (const [body, reason, rows] of cases) {
    const { drawers, logs } = await rig('tatum', rows);
    assert.equal(await drawers.update(1, body), null);
    assert.deepEqual(logs.map((line) => line['reason']), reason ? [reason] : [], reason);
  }
});

test('update cards: a pick and an update at the same moment take turns, and both get a picture', async () => {
  const { drawers, logs, outbox } = await rig('tatum');
  const body = saved(tatum, two(29.5), 'line');
  const made = await Promise.all([drawers.update(1, body), drawers.pick(outbox), drawers.update(2, body)]);
  assert.ok(made.every(isPng), JSON.stringify(logs));
});

test('update cards: a turn that never comes leaves a pick as text within its own limit', async () => {
  const { outbox } = await rig('tatum');
  const slow = createCardDrawers({
    repositories: { outbox: { listByPickId: () => new Promise(() => {}) } } as never,
    limits: { makeMs: 60 }, log: () => {},
  });
  const keepAwake = setTimeout(() => {}, 5_000);
  const start = performance.now();
  const both = await Promise.all([slow.update(1, saved(tatum, two(29.5), 'line')), slow.pick(outbox)]);
  clearTimeout(keepAwake);
  assert.deepEqual(both, [null, null]);
  assert.ok(performance.now() - start < 2_000);
});

const picture = { png: Buffer.from('made-up image'), altText: 'Too late to bet · A_B. Posted.' };
const LINK = 'https://discord.com/channels/100000000000000009/100000000000000002/100000000000000003';
async function send(answers: (() => Response | Promise<Response>)[], kind = 'line', post: { capper: string; url: string | null } | null = null) {
  const outcomes: PickNoticeOutcome[] = [], bodies: unknown[] = [], drawn: number[] = [];
  const waiting = [{ id: 7, channelId: '100000000000000001', kind, body: { title: 'Too late to bet · A_B', text: 'Posted.', details: { pickId: PICK, ...(post ? { startsAt: '2027-01-03T00:30:00Z' } : {}) } }, attempt: 1 }];
  await sendPickNotices({
    workerId: 'w', botToken: 't',
    findPost: async (id) => (assert.equal(id, PICK), post),
    drawUpdate: async (id) => (drawn.push(id), picture),
    notices: {
      ownsSettlement: async () => false, recordUpdate: async () => false,
      claim: async () => waiting.shift() ?? null,
      finish: async (_notice, _worker, outcome) => { outcomes.push(outcome); return outcome.outcome; },
    },
    fetchImpl: (async (_url: string, init: RequestInit) => { bodies.push(init.body); return answers.shift()!(); }) as typeof fetch,
  });
  return { outcomes, bodies, drawn };
}

test('update cards: the post is a bold title over the picture, pings nobody and keeps the words for screen readers', async () => {
  const { outcomes, bodies } = await send([() => Response.json({ id: 'm1' })]);
  assert.deepEqual(outcomes, [{ outcome: 'sent', messageId: 'm1' }]);
  const form = bodies[0] as FormData;
  const json = JSON.parse(String(form.get('payload_json'))) as Json;
  assert.equal(json['content'], '**Too late to bet** · A\\_B');
  assert.deepEqual(json['allowed_mentions'], { parse: [] });
  assert.deepEqual([json['nonce'], json['enforce_nonce']], ['notice-7', true]);
  assert.deepEqual(json['attachments'], [{ id: 0, filename: 'pick-update.png', description: picture.altText }]);
  assert.equal(await (form.get('files[0]') as File).text(), 'made-up image');
});

test('update cards: a refused picture is posted once as words, and an uncertain one never again', async () => {
  const refused = await send([() => new Response('Missing Permissions', { status: 403 }), () => Response.json({ id: 'm2' })]);
  assert.deepEqual(refused.outcomes, [{ outcome: 'sent', messageId: 'm2' }]);
  assert.ok(refused.bodies[0] instanceof FormData && typeof refused.bodies[1] === 'string' && refused.bodies[1].includes('embeds'));
  for (const answer of [() => new Response('', { status: 502 }), () => Promise.reject(new Error('socket closed'))]) {
    const uncertain = await send([answer]);
    assert.equal(uncertain.outcomes[0]?.outcome, 'unresolved');
    assert.equal(uncertain.bodies.length, 1);
  }
  const closed = await send([
    () => Response.json({ code: 50083 }, { status: 400 }), () => Response.json({}), () => Response.json({ id: 'm3' }),
  ]);
  assert.deepEqual(closed.outcomes, [{ outcome: 'sent', messageId: 'm3' }]);
  assert.ok(closed.bodies[2] instanceof FormData, 'the picture is kept after the thread is reopened');
});

test('update cards: player updates stay words', async () => {
  const { drawn, bodies } = await send([() => Response.json({ id: 'm1' })], 'availability');
  assert.deepEqual([drawn.length, typeof bodies[0]], [0, 'string']);
});

test('update cards: away from the pick, the picture and the words both name the capper and link to the post', async () => {
  const post = { capper: 'J_Doe [VIP]', url: LINK };
  const { bodies } = await send([() => new Response('no files', { status: 400 }), () => Response.json({ id: 'm1' })], 'line', post);
  const content = (JSON.parse(String((bodies[0] as FormData).get('payload_json'))) as Json)['content'];
  assert.equal(content, `**Too late to bet** · A\\_B\nGame starts <t:1798936200:f>\nPick by J\\_Doe \\[VIP\\] · [See the original pick](${LINK})`);
  const fields = (JSON.parse(String(bodies[1])) as { embeds: { fields: { name: string; value: string }[] }[] }).embeds[0]!.fields;
  assert.deepEqual(fields.map(({ name, value }) => [name, value]), [['Game starts', '<t:1798936200:f>'], ['Pick by', 'J_Doe [VIP]'], ['Original pick', `[See the post](${LINK})`]]);
  const player = await send([() => Response.json({ id: 'm1' })], 'availability', { ...post, url: null });
  assert.ok(String(player.bodies[0]).includes('Pick by') && !String(player.bodies[0]).includes('Original pick'));
});

test('update cards: the link is the post on its receipt, and a missing part leaves only the link out', async () => {
  const { outbox } = await rig('tatum');
  const receipt = { channel: '100000000000000002', external_id: '100000000000000003', payload: { guildId: '100000000000000009' } };
  const find = (rows: unknown[], read: () => Promise<unknown>, ms?: number) =>
    createPostFinder({ outbox: { listByPickId: async () => rows }, receipts: { findLatestByOutboxId: read } } as never, ms)(PICK);
  const capper = ((outbox.payload as Json)['metadata'] as Json)['capper'];
  assert.deepEqual(await find([{ ...outbox, status: 'pending' }, outbox], async () => receipt), { capper, url: LINK });
  for (const bad of [null, { ...receipt, payload: {} }, { ...receipt, external_id: null }, { ...receipt, channel: 'discord:official-picks' }])
    assert.deepEqual(await find([outbox], async () => bad), { capper, url: null });
  assert.deepEqual(await find([outbox], async () => { throw new Error('offline'); }), { capper, url: null });
  assert.equal(await find([{ ...outbox, target: 'discord:best-bets' }], async () => receipt), null);
  assert.equal(await find([outbox], () => new Promise(() => {}), 20), null);
});
