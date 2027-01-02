/**
 * The first-weeks rules against a real PostgreSQL. Skipped unless FIRST_WEEKS_TEST_DATABASE names a
 * throwaway LOCAL database that has delivery_kill_switch and the member_first_weeks migration.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { beforeEach, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { DatabaseMemberWeeksRepository, type MemberWeeksClient, type PaidMember } from '@unit-talk/db';

const database = process.env['FIRST_WEEKS_TEST_DATABASE'];
const host = process.env['PGHOST'] ?? '';
const local = host.startsWith('/') || host === 'localhost' || host === '127.0.0.1';
const skip = database && local ? false : 'needs FIRST_WEEKS_TEST_DATABASE on a local server';
const run = promisify(execFile);
const literal = (value: unknown): string =>
  value === null || value === undefined ? 'NULL'
    : typeof value === 'object' ? literal(JSON.stringify(value)) : `'${String(value).replaceAll("'", "''")}'`;
async function sql(text: string, role?: string): Promise<string> {
  const { stdout } = await run('psql', ['-qXtA', '-v', 'ON_ERROR_STOP=1', '-d', database!, '-c', `${role ? `set role ${role}; ` : ''}${text}`]);
  return stdout.trim();
}
/** Calls run as service_role, as they do in production. */
const client: MemberWeeksClient = {
  rpc: async (name, args) => {
    const list = Object.entries(args).map(([key, value]) => `${key} => ${literal(value)}`).join(', ');
    try {
      const text = name === 'member_weeks_claim'
        ? `select coalesce(jsonb_agg(to_jsonb(t)), '[]') from public.${name}(${list}) t`
        : `select coalesce(to_jsonb(public.${name}(${list})), 'null')`;
      return { data: JSON.parse((await sql(text, 'service_role')) || 'null') as unknown, error: null };
    } catch (error) {
      return { data: null, error: { message: String((error as { stderr?: string }).stderr ?? error) } };
    }
  },
  from: (table) => ({
    select: (columns) => ({
      eq: (column, value) => ({
        maybeSingle: async () => ({
          data: JSON.parse((await sql(`select to_jsonb(t) from (select ${columns} from public.${table} where ${column} = ${literal(value)}) t`, 'service_role')) || 'null') as unknown,
          error: null,
        }),
      }),
    }),
  }),
};
const weeks = new DatabaseMemberWeeksRepository(client);

const SAM = '200000000000000001', ALEX = '200000000000000002', DM = '300000000000000001', OWNER = '400000000000000001';
const member = (id: string, more: Partial<PaidMember> = {}): PaidMember => ({ id, name: 'Sam', plan: 'vip', staff: false, ...more });
const open = (name: string, on = true) =>
  sql(`insert into delivery_kill_switch(target,killed) values('${name}',${!on}) on conflict(target) do update set killed=excluded.killed`);
/** Moves the join date so that the message for this day fell due at the last 1 PM Eastern. */
const joinedFor = (id: string, day: number, extra = 0) => sql(
  `update member_weeks_people set joined_at = member_weeks_one_pm(now(), -${day + extra} - case when member_weeks_one_pm(now(),0) <= now() then 0 else 1 end) where discord_id='${id}'`);
const statuses = () => sql(`select string_agg(day || ':' || status, ',' order by day) from member_weeks_messages`);
const claim = (worker = 'w1') => weeks.claim(worker, 60);
/** Someone who joined after reading started. */
async function newcomer(id = SAM, more: Partial<PaidMember> = {}) {
  await weeks.read([]);
  await weeks.read([member(id, more)]);
}

describe('first weeks on a real database', () => {
  if (!skip) {
    beforeEach(async () => {
      await sql(`truncate member_weeks_messages, member_weeks_people, delivery_kill_switch;
        update member_weeks_settings set last_read_at = null, owner_channel_id = '${OWNER}', cappers_channel_id = '500000000000000001', recaps_channel_id = '500000000000000002', help_channel_id = '500000000000000003'`);
      await open('member-reminders');
      await open('member-day-five');
    });
  }

  test('a closed or missing switch, or a missing channel, sends nothing', { skip }, async () => {
    await newcomer();
    await joinedFor(SAM, 2);
    await open('member-reminders', false);
    assert.equal(await weeks.isOpen('member-reminders'), false);
    assert.equal(await claim(), null);
    await sql(`delete from delivery_kill_switch`);
    assert.equal(await weeks.isOpen('member-reminders'), false);
    assert.equal(await claim(), null);
    await open('member-reminders');
    await sql(`update member_weeks_settings set owner_channel_id = null`);
    assert.equal(await claim(), null);
    await sql(`update member_weeks_settings set owner_channel_id = '${OWNER}', help_channel_id = null`);
    await open('member-day-five');
    assert.equal(await weeks.isOpen('member-day-five'), false);
    assert.equal((await claim())?.channelId, OWNER);
  });

  test('people who were here before reading started get nothing, also after a gap', { skip }, async () => {
    assert.equal(await weeks.read([member(SAM)]), 0);
    assert.equal(await weeks.read([member(SAM), member(ALEX)]), 1);
    assert.equal(await sql(`select string_agg(was_here || ':' || (joined_at is not null), ',' order by discord_id) from member_weeks_people`), 'true:false,false:true');
    await sql(`truncate member_weeks_people cascade; update member_weeks_settings set last_read_at = now() - interval '2 days'`);
    assert.equal(await weeks.read([member(SAM)]), 0);
    assert.equal(await sql(`select was_here from member_weeks_people`), 't');
  });

  test('a yes before joining is kept, and joining later starts the count once', { skip }, async () => {
    await weeks.read([]);
    await weeks.setPermission(SAM, 'Sam', DM);
    assert.equal(await weeks.read([member(SAM)]), 1);
    const joined = await sql(`select joined_at from member_weeks_people`);
    assert.equal(await weeks.read([]), 0);
    assert.equal(await weeks.read([member(SAM, { plan: 'vip-plus' })]), 0);
    assert.equal(await sql(`select joined_at from member_weeks_people`), joined);
    assert.equal(await weeks.saidYes(SAM), true);
    assert.equal(await weeks.saidYes(ALEX), false);
  });

  test('a reminder goes out once, repeats once the next day, and Done ends it', { skip }, async () => {
    await newcomer();
    await joinedFor(SAM, 2);
    const [first, second] = [await claim(), await claim('w2')];
    assert.deepEqual([first?.day, first?.channelId, first?.name, first?.reminded, second], [2, OWNER, 'Sam', 0, null]);
    assert.equal(await weeks.finish(first!, 'w2', { outcome: 'sent', messageId: 'm' }), null);
    assert.equal(await weeks.finish(first!, 'w1', { outcome: 'sent', messageId: 'm' }), 'sent');
    assert.equal(await claim(), null);
    const nextDay = () => sql(`update member_weeks_messages set due_at = due_at - interval '1 day'`);
    await nextDay();
    const again = await claim();
    assert.equal(again?.reminded, 1);
    await weeks.finish(again!, 'w1', { outcome: 'sent', messageId: 'm2' });
    await nextDay();
    assert.equal(await claim(), null);
    assert.equal(await weeks.answer(again!.id, 'done'), true);
    assert.equal(await weeks.answer(again!.id, 'done'), false);
    assert.equal(await statuses(), '2:answered');
  });

  test('Tomorrow brings a reminder back at 1 PM the next day', { skip }, async () => {
    await newcomer();
    await joinedFor(SAM, 2);
    const first = await claim();
    await weeks.finish(first!, 'w1', { outcome: 'sent', messageId: 'm' });
    assert.equal(await weeks.answer(first!.id, 'later'), true);
    assert.equal(await sql(`select status || to_char(due_at at time zone 'America/New_York', ' HH24:MI ') || ((due_at at time zone 'America/New_York')::date - (now() at time zone 'America/New_York')::date) from member_weeks_messages`), 'pending 13:00 1');
    assert.equal(await claim(), null);
  });

  test('day 5 needs a yes, and is never sent twice', { skip }, async () => {
    await newcomer();
    await joinedFor(SAM, 5);
    await open('member-reminders', false);
    assert.equal(await claim(), null);
    await weeks.setPermission(SAM, 'Sam', DM);
    const [one, two] = await Promise.all([claim('w1'), claim('w2')]);
    assert.equal([one, two].filter(Boolean).length, 1);
    const message = (one ?? two)!;
    assert.deepEqual([message.day, message.channelId, message.plan], [5, DM, 'vip']);
    // The sender dies. Discord may have the message, so nobody sends it again.
    await sql(`update member_weeks_messages set lease_until = now() - interval '1 second'`);
    assert.equal(await claim(), null);
    assert.equal(await statuses(), '5:unresolved');
  });

  test('day 5 is skipped after a stop, a day late, a lost role, and for staff', { skip }, async () => {
    const again = async (more: Partial<PaidMember> = {}) => {
      await sql(`truncate member_weeks_messages, member_weeks_people; update member_weeks_settings set last_read_at = null`);
      await newcomer(SAM, more);
      await weeks.setPermission(SAM, 'Sam', DM);
      await joinedFor(SAM, 5);
    };
    await open('member-reminders', false);
    await again();
    await weeks.setPermission(SAM, 'Sam', null);
    assert.equal(await claim(), null);
    await again();
    await joinedFor(SAM, 5, 1);
    assert.equal(await claim(), null);
    await again();
    await sql(`select pg_sleep(0.01)`);
    await weeks.read([]);
    assert.equal(await claim(), null);
    await again({ staff: true });
    assert.equal(await claim(), null);
    await again();
    await sql(`update member_weeks_settings set last_read_at = now() - interval '1 hour'; update member_weeks_people set last_seen_at = (select last_read_at from member_weeks_settings)`);
    assert.equal(await claim(), null);
    await again();
    assert.equal((await claim())?.day, 5);
  });

  test('a block stops later messages, and a retry waits its time', { skip }, async () => {
    await newcomer();
    await open('member-reminders', false);
    await weeks.setPermission(SAM, 'Sam', DM);
    await joinedFor(SAM, 5);
    const first = await claim();
    assert.equal(await weeks.finish(first!, 'w1', { outcome: 'retry', reason: 'r', retrySeconds: 60 }), 'pending');
    assert.equal(await claim(), null);
    await sql(`update member_weeks_messages set next_attempt_at = now()`);
    const next = await claim();
    assert.equal(next?.attempt, 2);
    assert.equal(await weeks.finish(next!, 'w1', { outcome: 'blocked', reason: 'b' }), 'refused');
    assert.equal(await sql(`select stopped_at is not null from member_weeks_people`), 't');
  });

  test('1 PM stays 1 PM across a clock change', { skip }, async () => {
    assert.equal(await sql(`select to_char(member_weeks_one_pm('2027-03-12 23:30-05', 2) at time zone 'UTC', 'MM-DD HH24:MI')`), '03-14 17:00');
    assert.equal(await sql(`select to_char(member_weeks_one_pm('2027-01-02 23:30-05', 2) at time zone 'UTC', 'MM-DD HH24:MI')`), '01-04 18:00');
  });

  test('the browser roles can read and call nothing', { skip }, async () => {
    for (const role of ['anon', 'authenticated']) {
      await assert.rejects(sql('select * from member_weeks_people', role));
      await assert.rejects(sql('select member_weeks_read(\'[]\')', role));
    }
  });
});
