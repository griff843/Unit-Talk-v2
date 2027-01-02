/**
 * WORK-2026122995 against a real PostgreSQL with every migration applied.
 *
 * Skipped unless PICK_NOTICES_TEST_DATABASE names a throwaway LOCAL database; psql reads the
 * rest from PGHOST, PGPORT and PGUSER. Picks go through the same functions the API and the
 * worker call. Discord is a local HTTP server.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { before, after, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import { isMemberVisibleDeliveryAudience } from '@unit-talk/contracts';
import { DatabasePickNoticeRepository, type PickNoticeRpcClient } from '@unit-talk/db';
import { sendPickNotices } from './pick-notices.js';

const database = process.env['PICK_NOTICES_TEST_DATABASE'];
const host = process.env['PGHOST'] ?? '';
const local = host.startsWith('/') || host === 'localhost' || host === '127.0.0.1';
const skip = database && local ? false : 'needs PICK_NOTICES_TEST_DATABASE on a local server';
const run = promisify(execFile);
const CHANNEL = '100000000000000001';
/** Where the migration sends updates until the setting is changed. */
const ALERTS = '1418224476004290620';

const literal = (value: unknown) => (value === null || value === undefined ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`);
async function sql(text: string, role?: string): Promise<string> {
  const { stdout } = await run('psql', ['-qXtA', '-v', 'ON_ERROR_STOP=1', '-d', database!, '-c', `${role ? `set role ${role}; ` : ''}${text}`]);
  return stdout.trim();
}
const json = async (text: string, role?: string) => JSON.parse((await sql(text, role)) || 'null') as unknown;
/** Calls run as service_role, as they do in production. */
const client: PickNoticeRpcClient = {
  rpc: async (name, args) => {
    const list = Object.entries(args).map(([key, value]) => `${key} => ${literal(value && typeof value === 'object' ? JSON.stringify(value) : value)}`).join(', ');
    try {
      const data = name === 'claim_pick_notice'
        ? await json(`select coalesce(jsonb_agg(to_jsonb(t)), '[]') from public.${name}(${list}) t`, 'service_role')
        : await json(`select to_jsonb(public.${name}(${list}))`, 'service_role');
      return { data, error: null };
    } catch (error) {
      return { data: null, error: { message: String((error as { stderr?: string }).stderr ?? error) } };
    }
  },
};
const notices = new DatabasePickNoticeRepository(client);

let posts: { channel: string; title: string }[] = [];
let answer: (count: number) => { status: number; hold?: Promise<void> } = () => ({ status: 200 });
let asked = 0;
const discord = createServer((request, response) => {
  let text = '';
  request.on('data', (part) => (text += part));
  request.on('end', async () => {
    const { status, hold } = answer((asked += 1));
    await hold;
    if (status === 200) posts.push({ channel: request.url!.split('/')[2]!, title: JSON.parse(text).embeds[0].title });
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ id: `m${asked}` }));
  });
});
const drain = (workerId = 'w1') => sendPickNotices({ notices, workerId, botToken: 't',
  apiBaseUrl: `http://127.0.0.1:${(discord.address() as AddressInfo).port}` });
const kinds = () => posts.map((post) => post.title.split(' ')[0]);
const statuses = async () => ((await sql('select status from pick_notices order by id')) || '').split('\n').filter(Boolean);

const authorized = { deliveryAuthorization: { version: 'human-capper-delivery/v1', decision: 'authorized', authority: 'server-allowlist', capperId: 'griff', allowlistSource: 'X', decidedAt: '2026-12-29T00:00:00Z' } };
async function pick(options: { metadata?: object; deliver?: boolean; receiptChannel?: string; target?: string } = {}): Promise<string> {
  const id = randomUUID();
  const submission = randomUUID();
  const metadata = options.metadata ?? { capper: 'griff', distributionMode: 'delivery-eligible', ...authorized };
  await sql(`select process_submission_atomic(
    ${literal(JSON.stringify({ id: submission, source: 'test', payload: {}, received_at: '2026-12-29T18:00:00Z' }))},
    ${literal(JSON.stringify({ submission_id: submission, event_name: 'submission.accepted', payload: {}, created_at: '2026-12-29T18:00:00Z' }))},
    ${literal(JSON.stringify({ id, submission_id: submission, market: 'NBA total', selection: 'Over 220.5', line: 220.5, odds: 150, stake_units: 2, source: 'test', metadata }))},
    ${literal(randomUUID())}, ${literal(JSON.stringify({ pick_id: id, to_state: 'validated', writer_role: 'submitter', reason: 'test' }))})`);
  if (options.deliver === false) {
    await sql(`select transition_pick_lifecycle('${id}','validated','queued','promoter','test'); select transition_pick_lifecycle('${id}','queued','posted','poster','test')`);
    return id;
  }
  const target = options.target ?? 'discord:official-picks';
  await sql(`select enqueue_distribution_atomic('${id}','validated','queued','promoter','test',now(),'${target}','{}','pick:${id}')`);
  const row = (await json(`select claim_next_outbox('${target}','w')`)) as { id: string };
  const channel = options.receiptChannel ?? CHANNEL;
  await sql(`select confirm_delivery_atomic('${row.id}','${id}','w','discord.message','sent',${literal(channel)},'m','${row.id}:r',
    ${literal(JSON.stringify({ channelId: channel }))},'queued','posted','poster','test','distribution.sent','{}')`);
  return id;
}
const settleSql = (id: string, result: string) =>
  `select settle_pick_atomic('${id}', '${JSON.stringify({ result, source: 'grading', confidence: 'confirmed', status: 'settled' })}','posted','settled','settler','test','settled','test','{}')`;
const correctSql = (id: string, result: string) =>
  `insert into settlement_records(pick_id,result,source,corrects_id) select pick_id,'${result}','operator',id from settlement_records where pick_id='${id}' order by created_at limit 1`;
const settle = (id: string, result: string) => sql(settleSql(id, result));
const correct = (id: string, result: string) => sql(correctSql(id, result));
const switchTo = (killed: boolean, ...targets: string[]) => sql(targets.map((target) =>
  `insert into delivery_kill_switch(target,killed) values('${target}',${killed}) on conflict(target) do update set killed=excluded.killed`).join(';'));
const own = (on: boolean) => sql(`update pick_notice_settings set owns_results = ${on}`);
const update = (id: string, key: string, minutes = 10) => notices.recordUpdate({
  key, kind: 'line', pickId: id, title: 'Line moved', text: 'Now 224.5, posted 220.5. This helps the pick.', expiresAt: new Date(Date.now() + minutes * 60_000).toISOString() });

if (!skip) {
  before(async () => {
    await new Promise<void>((resolve) => discord.listen(0, '127.0.0.1', resolve));
  });
  after(() => discord.close());
  beforeEach(async () => {
    posts = []; asked = 0; answer = () => ({ status: 200 });
    await sql(`set session_replication_role = replica; truncate pick_notices, pick_notice_facts, delivery_kill_switch, distribution_receipts, distribution_outbox, settlement_records, pick_lifecycle, picks, submission_events, submissions, events cascade`);
    await sql(`update pick_notice_settings set updates_channel_id = '${ALERTS}'`);
    await own(true);
    await switchTo(false, 'pick-updates', 'line-updates', 'hedge-updates', 'official-picks', 'human-capper-recaps');
  });
}

test('off by default: a settlement saves nothing and the direct request keeps it', { skip }, async () => {
  await own(false);
  const id = await pick();
  await settle(id, 'win');
  assert.deepEqual(await statuses(), []);
  assert.equal(await notices.ownsSettlement(await sql(`select id from settlement_records where pick_id='${id}'`)), false);
});

test('a result waits for every switch, then posts once in the pick\'s own channel', { skip }, async () => {
  const id = await pick();
  await switchTo(true, 'human-capper-recaps');
  await settle(id, 'win');
  assert.equal(await notices.ownsSettlement(await sql(`select id from settlement_records where pick_id='${id}'`)), true);
  await drain();
  assert.deepEqual(posts, []);
  await sql(`delete from delivery_kill_switch where target='pick-updates'`);
  await switchTo(false, 'human-capper-recaps');
  await drain();
  assert.deepEqual(posts, [], 'a missing switch row counts as closed');
  await switchTo(false, 'pick-updates');
  await drain();
  await drain();
  assert.deepEqual(posts, [{ channel: CHANNEL, title: 'Win · Over 220.5' }]);
});

test('a parlay with a dropped leg announces the price it was paid at', { skip }, async () => {
  const id = await pick();
  const legs = [{ selection: 'Over 220.5', eventName: 'A @ B', odds: -110 }, { selection: 'C to win', eventName: 'C @ D', odds: 150 }];
  await sql(`update picks set metadata = metadata || ${literal(JSON.stringify({ ticketType: 'parlay', legs }))}::jsonb where id='${id}'`);
  const payload = { settledOdds: 120, gradingContext: { legs: [{ outcome: 'push', line: 220.5 }, { outcome: 'win' }] } };
  await sql(`insert into settlement_records(pick_id,result,source,payload) values('${id}','win','grading',${literal(JSON.stringify(payload))})`);
  const single = await pick();
  await settle(single, 'win');
  const saved = JSON.parse(await sql(`select jsonb_agg(jsonb_build_array(body->'legs', body->'legOutcomes') order by id) from pick_notice_facts`)) as unknown;
  assert.deepEqual(saved, [[legs, ['push', 'win']], [null, null]]);
  assert.equal(await sql(`select string_agg(body->>'odds', ',' order by id) from pick_notice_facts`), '120,150');
});

test('a win whose paid price is corrected is announced, and one that changes nothing is not', { skip }, async () => {
  const id = await pick();
  const again = (result: string, payload: object) => sql(`insert into settlement_records(pick_id,result,source,corrects_id,payload)
    select '${id}', '${result}', 'operator', id, ${literal(JSON.stringify(payload))} from settlement_records where pick_id='${id}' order by created_at limit 1`);
  await sql(`insert into settlement_records(pick_id,result,source,payload) values('${id}','win','operator','{"settledOdds":600}')`);
  await again('win', { settledOdds: 300 });
  await again('win', { settledOdds: 300 });
  // The direct request announces this one, so the next is compared with it.
  await own(false);
  await again('win', { settledOdds: 200 });
  await own(true);
  await again('win', { settledOdds: 200 });
  await again('win', { settledOdds: 300 });
  await again('loss', { settledOdds: 300 });
  await again('loss', { settledOdds: 200 });
  const said = await sql(`select string_agg(concat_ws(' ', kind, body->>'was', body->>'wasOdds', body->>'result', body->>'odds'), ', ' order by id) from pick_notice_facts`);
  assert.equal(said, 'result win 600, correction win 600 win 300, repeat, repeat, correction win 200 win 300, correction win loss 300, repeat');
});

test('a correction is compared with what members saw last, even if the module was off then', { skip }, async () => {
  const saved = await pick();
  await settle(saved, 'win');
  await own(false);
  await correct(saved, 'loss');
  await own(true);
  await correct(saved, 'win');
  const before = await pick();
  await own(false);
  await settle(before, 'win');
  await correct(before, 'loss');
  await own(true);
  // Both corrections name the original win, as the operator path does.
  await correct(before, 'win');
  await correct(before, 'win');
  const said = await sql(`select string_agg(kind || ' ' || coalesce(body->>'was','') || '>' || coalesce(body->>'result',''), ', ' order by id) from pick_notice_facts`);
  assert.equal(said, 'result >win, correction loss>win, correction loss>win, repeat >');
});

test('a result still waiting is dropped once the direct request has sent a newer one', { skip }, async () => {
  const id = await pick();
  await switchTo(true, 'pick-updates');
  await settle(id, 'win');
  await own(false);
  await correct(id, 'loss');
  await own(true);
  await switchTo(false, 'pick-updates');
  await drain();
  assert.deepEqual(posts, []);
  assert.deepEqual(await statuses(), ['expired']);
});

test('a line update and a hedge each also wait for a switch of their own', { skip }, async () => {
  const id = await pick();
  await sql(`delete from delivery_kill_switch where target in ('line-updates','hedge-updates')`);
  assert.equal(await update(id, `${id}:line:worse`), true);
  assert.equal(await notices.recordUpdate({ key: `${id}:line:hedge`, kind: 'line', pickId: id, title: 'Both can win', text: 'Under 224.5.', details: { alert: 'hedge' }, expiresAt: new Date(Date.now() + 600_000).toISOString() }), true);
  assert.equal(await sql(`select string_agg(body::text, ' ' order by id) from pick_notice_facts where fact_key like '%:hedge'`), '{"text": "Under 224.5.", "title": "Both can win", "details": {"alert": "hedge"}}');
  assert.equal(await notices.recordUpdate({ key: `${id}:availability`, kind: 'availability', pickId: id, title: 'Player out', text: 'Out.', expiresAt: new Date(Date.now() + 600_000).toISOString() }), true);
  await drain();
  assert.deepEqual(posts.map((post) => post.title), ['Player out'], 'missing switches hold only lines and hedges');
  await switchTo(false, 'line-updates');
  await drain();
  assert.deepEqual(await statuses(), ['sent', 'pending', 'sent']);
  await switchTo(false, 'hedge-updates');
  await drain();
  assert.deepEqual(await statuses(), ['sent', 'sent', 'sent']);
});

test('updates go to the alerts channel, which is a setting, and results stay with the pick', { skip }, async () => {
  const id = await pick();
  await update(id, `${id}:line:worse`);
  await notices.recordUpdate({ key: `${id}:availability`, kind: 'availability', pickId: id, title: 'Player out', text: 'Out.', expiresAt: new Date(Date.now() + 600_000).toISOString() });
  await sql(`update pick_notice_settings set updates_channel_id = '200000000000000002'`);
  await update(id, `${id}:line:better`);
  await drain();
  await settle(id, 'win');
  await drain();
  assert.deepEqual(posts.map((post) => post.channel), [ALERTS, ALERTS, '200000000000000002', CHANNEL]);
  await assert.rejects(sql(`update pick_notice_settings set updates_channel_id = 'alerts-feed'`), /violates check constraint/);
});

test('an update on a pick outside the official feed never reaches the alerts channel', { skip }, async () => {
  for (const name of ['exclusive-insights', 'canary']) {
    await switchTo(false, name);
    const id = await pick({ target: `discord:${name}`, metadata: { capper: 'griff' } });
    assert.equal(await update(id, `${id}:line:worse`), true);
    const authorizedPick = await pick({ target: `discord:${name}` });
    assert.equal(await update(authorizedPick, `${authorizedPick}:line:worse`), true);
  }
  await drain();
  assert.deepEqual(posts.map((post) => post.channel), [CHANNEL, CHANNEL, CHANNEL, CHANNEL]);
});

test('a staff-only or unclear pick keeps its updates out of the alerts channel, by the same rule as the app', { skip }, async () => {
  const id = await pick();
  const base = JSON.parse(await sql(`select metadata from picks where id='${id}'`)) as Record<string, unknown>;
  const auth = authorized.deliveryAuthorization;
  const members = { deliveryDestination: { audience: 'members' } };
  const staff = { deliveryDestination: { audience: 'staff-canary' } };
  const cases: [string, unknown, unknown[], boolean][] = [
    ['an old pick with no marks', base, [{}], true],
    ['marked for members', { ...base, ...members, deliveryAuthorization: { ...auth, audience: 'members' } }, [members, members], true],
    ['a block without an audience', { ...base, deliveryDestination: {} }, [{ deliveryDestination: {} }], true],
    ['staff only', { ...base, ...staff }, [staff], false],
    ['staff only in the authorization', { ...base, deliveryAuthorization: { ...auth, audience: 'staff-canary' } }, [{}], false],
    ['two rows that disagree', { ...base, ...members }, [members, staff], false],
    ['an unknown audience', { ...base, deliveryDestination: { audience: 'vip' } }, [{}], false],
    ['a null audience', { ...base, deliveryDestination: { audience: null } }, [{}], false],
    ['a null block', { ...base, deliveryDestination: null }, [{}], false],
    ['a block that is a list', base, [{ deliveryDestination: ['members'] }], false],
    ['a payload that is text', base, ['members'], false],
  ];
  for (const [name, metadata, payloads, shown] of cases) {
    assert.equal(isMemberVisibleDeliveryAudience(metadata, payloads), shown, `app: ${name}`);
    await sql(`set session_replication_role = replica; update picks set metadata = ${literal(JSON.stringify(metadata))} where id='${id}';
      update distribution_outbox set payload = ${literal(JSON.stringify(payloads[0]))} where pick_id='${id}' and status='sent';
      delete from distribution_outbox where pick_id='${id}' and status<>'sent';
      ${payloads.slice(1).map((payload) => `insert into distribution_outbox(pick_id,target,status,payload,idempotency_key) values('${id}','discord:official-picks','pending',${literal(JSON.stringify(payload))},'${randomUUID()}');`).join('')}`);
    assert.equal(await sql(`select pick_notice_for_members('${id}')`), shown ? 't' : 'f', `database: ${name}`);
  }
  const test = await pick({ metadata: { ...base, ...staff } });
  await update(test, `${test}:line:worse`);
  await drain();
  assert.deepEqual(posts.map((post) => post.channel), [CHANNEL]);
});

test('an update is dropped once its game has started, even if the start moved after it was saved', { skip }, async () => {
  const id = await pick();
  const start = (text: string) => sql(`insert into events(sport_id, event_name, event_date, external_id, metadata) values((select id from sports limit 1), 'A @ B', current_date, 'game', ${literal(JSON.stringify({ starts_at: text }))})
    on conflict (external_id) do update set metadata = excluded.metadata`);
  const about = (key: string, eventId: string) => notices.recordUpdate({ key, kind: 'line', pickId: id, title: key, text: 'x', details: { eventId }, expiresAt: new Date(Date.now() + 600_000).toISOString() });
  await start(new Date(Date.now() + 3_600_000).toISOString());
  await about('before', 'game');
  await drain();
  await about('saved-before', 'game');
  await start(new Date(Date.now() - 1_000).toISOString());
  await drain();
  for (const text of ['2027-02-31T19:00:00Z', '2027-13-01T19:00:00Z', 'tomorrow']) {
    await start(text);
    assert.equal(await sql(`select pick_notice_game_started('{"details":{"eventId":"game"}}')`), 'f', text);
  }
  await start('soon');
  await about('unreadable-start', 'game');
  await about('unknown-game', 'other');
  await drain();
  assert.deepEqual([posts.map((post) => post.title), await statuses()], [['before', 'unreadable-start', 'unknown-game'], ['sent', 'expired', 'sent', 'sent']]);
});

test('closing a switch stops the very next update, and only one already on its way can still post', { skip }, async () => {
  const id = await pick();
  for (const key of ['first', 'second', 'third']) await update(id, key);
  let release = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  answer = () => ({ status: 200, hold });
  const sending = drain();
  while (asked === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await switchTo(true, 'line-updates');
  release();
  await sending;
  await drain();
  assert.deepEqual([posts.length, await statuses()], [1, ['sent', 'pending', 'pending']]);
});

test('"the line moved" never follows an update that said more', { skip }, async () => {
  for (const said of ['better', 'worse', 'past-limit', 'hedge']) {
    const id = await pick();
    assert.equal(await update(id, `${id}:line:${said}`), true);
    assert.equal(await update(id, `${id}:line:moved-harder`), false, said);
    assert.equal(await update(id, `${id}:line:steam-with`), false, said);
  }
  const steam = await pick();
  assert.equal(await update(steam, `${steam}:line:steam-with`), true);
  assert.equal(await update(steam, `${steam}:line:moved-harder`), false, 'books moving together');
  const hidden = await pick();
  await update(hidden, `${hidden}:line:hedge`);
  await sql(`update pick_notices set status = 'expired'`);
  assert.equal(await update(hidden, `${hidden}:line:moved-harder`), true, 'a hedge members never saw');
  assert.equal(await update(hidden, `${hidden}:line:moved-easier`), true);
  assert.equal(await update(hidden, `${hidden}:line:better`), true, 'the stronger update still follows');
});

test('a hedge members cannot see holds nothing back', { skip }, async () => {
  const id = await pick();
  await switchTo(true, 'hedge-updates');
  const hedge = (pickId: string) => notices.recordUpdate({ key: `${pickId}:line:hedge`, kind: 'line', pickId, title: 'Both can win', text: 'x', expiresAt: new Date(Date.now() + 600_000).toISOString() });
  await hedge(id);
  assert.equal(await update(id, `${id}:line:moved-harder`), true);
  await drain();
  assert.deepEqual(posts.map((post) => post.title), ['Line moved']);
});

test('a weaker update still waiting is dropped once a stronger one is saved', { skip }, async () => {
  await switchTo(true, 'line-updates');
  for (const [weak, strong] of [['moved-harder', 'better'], ['steam-with', 'worse'], ['moved-easier', 'steam-against'], ['moved-harder', 'hedge']]) {
    const id = await pick();
    await update(id, `${id}:line:${weak}`);
    await update(id, `${id}:line:${strong}`);
  }
  await switchTo(false, 'line-updates');
  await drain();
  assert.deepEqual(await statuses(), ['expired', 'sent', 'expired', 'sent', 'expired', 'sent', 'expired', 'sent']);
});

test('Track Only, undelivered, unauthorized and dry-run picks tell nobody', { skip }, async () => {
  const quiet = [
    await pick({ metadata: { distributionMode: 'track-only' }, deliver: false }),
    await pick({ deliver: false }),
    await pick({ metadata: { ...authorized, distributionMode: 'track-only' } }),
    await pick({ metadata: { capper: 'griff' } }),
    await pick({ receiptChannel: 'discord:official-picks' }),
  ];
  for (const id of quiet) {
    assert.equal(await update(id, `${id}:line`), false);
    await settle(id, 'win');
  }
  assert.deepEqual(await statuses(), []);
});

test('a correction names itself, repeats stay quiet, and history is kept', { skip }, async () => {
  const id = await pick();
  await settle(id, 'win');
  await correct(id, 'win');
  await Promise.all(Array.from({ length: 6 }, () => correct(id, 'loss')));
  await drain();
  assert.deepEqual(kinds(), ['Win', 'Correction']);
  assert.equal(await sql(`select count(*) from settlement_records where pick_id='${id}'`), '8');
});

test('a repeated result is still owned, so the direct request cannot send it', { skip }, async () => {
  const id = await pick();
  await settle(id, 'win');
  await correct(id, 'loss');
  await correct(id, 'loss');
  const settlements = (await sql(`select id from settlement_records where pick_id='${id}'`)).split('\n');
  assert.equal(settlements.length, 3);
  for (const settlement of settlements) assert.equal(await notices.ownsSettlement(settlement), true);
  assert.equal((await statuses()).length, 2);
});

test('a pick settled before the module took over gets only its correction', { skip }, async () => {
  await own(false);
  const id = await pick();
  await settle(id, 'win');
  await own(true);
  await correct(id, 'win');
  await correct(id, 'push');
  await drain();
  assert.deepEqual(kinds(), ['Correction']);
});

test('settled and corrected in one transaction: both, in order', { skip }, async () => {
  const id = await pick();
  await sql(`begin; ${settleSql(id, 'win')}; ${correctSql(id, 'loss')}; commit`);
  await drain();
  assert.deepEqual(kinds(), ['Win', 'Correction']);
});

test('two graders at once save one result', { skip }, async () => {
  const ids = await Promise.all(Array.from({ length: 10 }, () => pick()));
  await Promise.allSettled(ids.flatMap((id) => [settle(id, 'win'), settle(id, 'win')]));
  assert.equal((await statuses()).length, 10);
});

test('a correction never overtakes a result another worker is still sending', { skip }, async () => {
  const id = await pick();
  await settle(id, 'win');
  let release = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  answer = (count) => (count === 1 ? { status: 200, hold } : { status: 200 });
  const slow = drain('slow');
  while (asked === 0) await Promise.race([slow, new Promise((resolve) => setTimeout(resolve, 10))]);
  await correct(id, 'loss');
  await drain('fast');
  assert.deepEqual(posts, []);
  release();
  await slow;
  await drain('fast');
  assert.deepEqual(kinds(), ['Win', 'Correction']);
});

test('a correction waits ten minutes behind a result that may still arrive', { skip }, async () => {
  const id = await pick();
  await settle(id, 'win');
  await correct(id, 'loss');
  answer = (count) => ({ status: count === 1 ? 502 : 200 });
  await drain();
  await drain();
  assert.deepEqual([asked, await statuses()], [1, ['unresolved', 'pending']]);
  await sql(`update pick_notices set changed_at = now() - interval '11 minutes' where status = 'unresolved'`);
  await drain();
  assert.deepEqual(kinds(), ['Correction']);
});

test('an update still waiting when the pick settles is never sent', { skip }, async () => {
  const id = await pick();
  answer = (count) => ({ status: count === 1 ? 429 : 200 });
  await update(id, 'waiting');
  await drain();
  await settle(id, 'win');
  await sql('update pick_notices set next_attempt_at = null');
  await drain();
  assert.deepEqual([kinds(), await statuses()], [['Win'], ['expired', 'sent']]);
});

test('eight workers send forty results once each', { skip }, async () => {
  const ids = [];
  for (let i = 0; i < 40; i += 1) ids.push(await pick());
  for (const id of ids) await settle(id, 'win');
  await Promise.all(Array.from({ length: 8 }, (_, i) => drain(`w${i}`)));
  assert.equal(posts.length, 40);
  assert.deepEqual(new Set(await statuses()), new Set(['sent']));
});

test('a sender that stops after claiming is left for a person, and its late answer still counts', { skip }, async () => {
  await settle(await pick(), 'win');
  const claimed = await notices.claim('gone', 60);
  await sql(`update pick_notices set lease_until = now() - interval '1 second'`);
  await drain();
  assert.deepEqual([posts, await statuses()], [[], ['unresolved']]);
  assert.equal(await notices.finish(claimed!, 'someone-else', { outcome: 'sent', messageId: 'x' }), null);
  assert.equal(await notices.finish(claimed!, 'gone', { outcome: 'sent', messageId: 'm' }), 'sent');
});

test('a rate limit is tried again later and gives up after eight tries', { skip }, async () => {
  await settle(await pick(), 'win');
  answer = () => ({ status: 429 });
  await drain();
  assert.deepEqual(await statuses(), ['pending']);
  await drain();
  assert.equal(asked, 1, 'it waits before trying again');
  for (let i = 0; i < 8; i += 1) { await sql('update pick_notices set next_attempt_at = null'); await drain(); }
  assert.deepEqual([asked, await statuses()], [8, ['refused']]);
});

test('an update is saved once per key, expires instead of posting late, and stops at settlement', { skip }, async () => {
  const id = await pick();
  const saved = await Promise.all(Array.from({ length: 10 }, () => update(id, `${id}:line-move:notable`)));
  assert.equal(saved.filter(Boolean).length, 1);
  await update(id, `${id}:line-move:watch`);
  await sql(`update pick_notice_facts set expires_at = now() where fact_key like '%watch'`);
  await drain();
  assert.deepEqual([posts.map((p) => p.title), await statuses()], [['Line moved'], ['sent', 'expired']]);
  await settle(id, 'win');
  assert.equal(await update(id, `${id}:late`), false);
  assert.equal(await update(await pick(), 'already-old', -1), false);
});

test('updates do not wait on the results switch', { skip }, async () => {
  await switchTo(true, 'human-capper-recaps');
  await update(await pick(), 'k');
  await drain();
  assert.equal(posts.length, 1);
});

test('the browser roles can read and call nothing', { skip }, async () => {
  for (const role of ['anon', 'authenticated']) {
    for (const text of ['select * from pick_notices', 'select * from pick_notice_facts', 'select * from pick_notice_settings',
      `select * from claim_pick_notice('x', 60)`, `select pick_notice_owns_settlement(gen_random_uuid())`]) {
      await assert.rejects(sql(text, role), /permission denied/);
    }
  }
});
