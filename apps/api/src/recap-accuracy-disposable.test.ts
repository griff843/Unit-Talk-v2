/**
 * Recap accuracy against settled picks, on a disposable database only.
 *
 * Expected totals are computed in SQL by Postgres straight from `picks`,
 * `settlement_records` and `distribution_outbox`. They share no code with
 * `recap-service.ts`. Discord is a fake `fetch`: nothing leaves the machine.
 *
 * It refuses to run unless the database is an opted-in loopback one, so it can
 * never read or write staging or production.
 *
 * Run (after scripts/ci/ephemeral-db/start-stack.sh and write-local-env.sh):
 *   UNIT_TALK_DB_PROOF_TARGET=ephemeral-loopback tsx --test apps/api/src/recap-accuracy-disposable.test.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  EPHEMERAL_PROOF_OPT_IN_VALUE,
  EPHEMERAL_PROOF_OPT_IN_VAR,
  isLoopbackTarget,
  transitionPickLifecycle,
  type RepositoryBundle,
} from '@unit-talk/db';
import {
  computeRecapSummary,
  getRecapWindow,
  postRecapSummary,
  type RecapPeriod,
  type RecapSummary,
  type RecapWindow,
} from './recap-service.js';
import { recordPickSettlement } from './settlement-service.js';

function readDisposableTarget(): { repositories: RepositoryBundle; dbUrl: string } | null {
  if (process.env[EPHEMERAL_PROOF_OPT_IN_VAR] !== EPHEMERAL_PROOF_OPT_IN_VALUE) return null;
  const env = loadEnvironment();
  if (!isLoopbackTarget(env.SUPABASE_URL)) return null;
  // `loadEnvironment` does not carry the Postgres address. write-local-env.sh saves it.
  const dbUrl =
    process.env['SUPABASE_DB_URL'] ??
    /^SUPABASE_DB_URL=(.+)$/mu.exec(readFileSync('local.env', 'utf8'))?.[1] ??
    '';
  // An opted-in run without a loopback Postgres address is an error, not a skip.
  assert.match(dbUrl, /@(127\.0\.0\.1|localhost):\d+\//u, 'SUPABASE_DB_URL must be the disposable database');
  return {
    repositories: createDatabaseRepositoryBundle(createServiceRoleDatabaseConnectionConfig(env)),
    dbUrl,
  };
}

const target = readDisposableTarget();
const skip = target ? false : 'runs only on an opted-in disposable loopback database';
const run = randomUUID().slice(0, 8);

function sql(statement: string): string {
  assert.ok(target);
  return execFileSync('psql', [target.dbUrl, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

interface Totals {
  picks: number;
  wins: number;
  losses: number;
  pushes: number;
  voids: number;
  net: number;
  risked: number;
  roi: number;
}

/** RECAP_CONTRACT.md sections 4 and 6, written a second time in SQL. */
function expectedTotals(window: Pick<RecapWindow, 'startsAt' | 'endsAt'>): Totals {
  return JSON.parse(
    sql(`
      with settled as (
        select * from settlement_records where status = 'settled'
      ), first_result as (
        select pick_id, min(created_at) as at from settled group by pick_id
      ), newest as (
        select distinct on (pick_id) pick_id, result from settled
        order by pick_id, created_at desc, id desc
      ), counted as (
        select p.id, p.odds, p.stake_units as stake,
               case newest.result when 'cancelled' then 'void' else newest.result end as result
        from picks p
        join first_result f on f.pick_id = p.id
        join newest on newest.pick_id = p.id
        where f.at >= '${window.startsAt}' and f.at < '${window.endsAt}'
          and coalesce(p.metadata->>'distributionMode', '') <> 'track-only'
          and exists (
            select 1 from distribution_outbox o
            where o.pick_id = p.id and o.status = 'sent'
              and coalesce(o.idempotency_key, '') not like 'recap:%'
          )
      ), money as (
        select result, stake,
               case result
                 when 'loss' then -stake
                 when 'win' then case when odds > 0 then stake * odds / 100.0 else stake * 100.0 / abs(odds) end
                 else 0 end as profit,
               case result when 'void' then 0 else stake end as risked
        from counted
      )
      select json_build_object(
        'picks', count(*),
        'wins', count(*) filter (where result = 'win'),
        'losses', count(*) filter (where result = 'loss'),
        'pushes', count(*) filter (where result = 'push'),
        'voids', count(*) filter (where result = 'void'),
        'net', coalesce(round(sum(profit), 2), 0),
        'risked', coalesce(round(sum(risked), 2), 0),
        'roi', coalesce(round(sum(profit) / nullif(sum(risked), 0) * 100, 2), 0)
      ) from money;`),
  ) as Totals;
}

function shownTotals(summary: RecapSummary | null): Totals {
  return {
    picks: summary?.totalPicks ?? 0,
    wins: summary?.wins ?? 0,
    losses: summary?.losses ?? 0,
    pushes: summary?.pushes ?? 0,
    voids: summary?.voids ?? 0,
    net: summary?.netUnits ?? 0,
    risked: summary?.totalRiskedUnits ?? 0,
    roi: summary?.roiPercent ?? 0,
  };
}

/** Settled picks spread evenly inside a window, never on its edge, with every kind of result. */
function seedPopulation(input: {
  label: string;
  count: number;
  startsAt: string;
  endsAt: string;
}) {
  sql(`
    begin;
    create temp table seeded on commit drop as
      select n, gen_random_uuid() as pick_id, gen_random_uuid() as settlement_id,
             timestamptz '${input.startsAt}' +
               (timestamptz '${input.endsAt}' - timestamptz '${input.startsAt}') * ((n + 0.5) / ${input.count})::float8 as at
      from generate_series(0, ${input.count - 1}) n;
    insert into picks (id, market, selection, line, odds, stake_units, source, status, metadata, created_at)
      select pick_id, 'game_total_ou', '${input.label} ' || n, 200.5,
             (array[-110, 145, -105, 100, -250, 320, -118])[1 + n % 7],
             (array[1, 0.5, 2, 1.25, 3])[1 + n % 5],
             'api', 'settled',
             case when n % 13 = 5 then '{"distributionMode":"track-only"}'::jsonb else '{}'::jsonb end,
             at - interval '6 hours'
      from seeded;
    insert into settlement_records (id, pick_id, status, result, source, confidence, evidence_ref, settled_by, settled_at, created_at)
      select settlement_id, pick_id, 'settled',
             (array['win','loss','win','loss','push','win','loss','void','cancelled','loss','win'])[1 + n % 11],
             'operator', 'confirmed', 'proof://${input.label}/' || n, 'recap-proof', at, at
      from seeded;
    -- Every 17th result is corrected two days later, often in a later daily window.
    insert into settlement_records (pick_id, status, result, source, confidence, evidence_ref, settled_by, settled_at, created_at, corrects_id)
      select pick_id, 'settled', case when n % 2 = 0 then 'loss' else 'win' end,
             'operator', 'confirmed', 'proof://${input.label}/correction/' || n, 'recap-proof',
             at + interval '2 days', at + interval '2 days', settlement_id
      from seeded where n % 17 = 3;
    -- Every 19th pick was never delivered, so no member saw it.
    insert into distribution_outbox (pick_id, target, status, idempotency_key)
      select pick_id, 'discord:best-bets', 'sent', 'proof:${run}:${input.label}:' || n
      from seeded where n % 19 <> 7;
    commit;`);
}

function fakeDiscord() {
  const embeds: { title: string; fields: { name: string; value: string }[] }[] = [];
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    embeds.push(...(JSON.parse(String(init?.body)) as { embeds: typeof embeds }).embeds);
    return new Response(JSON.stringify({ id: String(1000 + embeds.length) }), { status: 200 });
  }) as typeof fetch;
  return { embeds, fetchImpl };
}

test('a posted recap shows the totals of the picks the settlement service settled', { skip }, async () => {
  assert.ok(target);
  const { repositories } = target;
  const startsAt = new Date().toISOString();
  const cases = [
    { odds: -110, stake: 1, results: ['win'] },
    { odds: 145, stake: 2, results: ['win'] },
    { odds: -105, stake: 1.5, results: ['loss'] },
    { odds: 320, stake: 0.5, results: ['loss', 'win'] },
    { odds: -118, stake: 3, results: ['win', 'loss'] },
    { odds: 100, stake: 1, results: ['push'] },
    { odds: -250, stake: 5, results: ['void'] },
  ] as const;
  for (const [index, entry] of cases.entries()) {
    const id = randomUUID();
    const submissionId = randomUUID();
    const createdAt = new Date().toISOString();
    const bet = {
      source: 'api' as const,
      market: 'game_total_ou',
      selection: `Accuracy ${run} ${index}`,
      line: 200.5,
      odds: entry.odds,
      stakeUnits: entry.stake,
      metadata: {},
    };
    await repositories.submissions.saveSubmission({ id: submissionId, payload: bet, receivedAt: createdAt });
    await repositories.picks.savePick({
      ...bet,
      id,
      submissionId,
      approvalStatus: 'approved',
      promotionStatus: 'not_eligible',
      lifecycleState: 'queued',
      createdAt,
    });
    const row = await repositories.outbox.enqueue({
      pickId: id,
      target: 'discord:best-bets',
      payload: {},
      idempotencyKey: `proof:${run}:${index}`,
    });
    await repositories.outbox.markSent(row.id);
    await transitionPickLifecycle(repositories.picks, id, 'posted', 'recap accuracy proof', 'poster');
    for (const result of entry.results) {
      await recordPickSettlement(
        id,
        {
          status: 'settled',
          result,
          source: 'operator',
          confidence: 'confirmed',
          evidenceRef: `proof://${run}/${index}/${result}`,
          settledBy: 'recap-proof',
        },
        repositories,
      );
    }
  }

  const now = new Date(Date.now() + 1000);
  const window: RecapWindow = { startsAt, endsAt: now.toISOString(), label: `Accuracy ${run}` };
  const discord = fakeDiscord();
  const previousToken = process.env['DISCORD_BOT_TOKEN'];
  process.env['DISCORD_BOT_TOKEN'] = 'fake-token';
  try {
    const post = () =>
      postRecapSummary('daily', repositories, {
        now,
        window,
        channel: '123456789012345678',
        dryRun: false,
        fetchImpl: discord.fetchImpl,
      });
    const posted = await post();
    assert.ok(posted.ok, JSON.stringify(posted));
    const expected = expectedTotals(window);
    assert.deepEqual(shownTotals(posted.summary), expected);

    // By hand: 0.909 + 2.9 - 1.5 + 1.6 - 3 + 0 + 0 on 9 units risked.
    assert.deepEqual(expected, {
      picks: 7, wins: 3, losses: 2, pushes: 1, voids: 1, net: 0.91, risked: 9, roi: 10.1,
    });
    const field = (name: string) =>
      discord.embeds[0]?.fields.find((entry) => entry.name === name)?.value;
    assert.equal(field('Record'), '3-2-1 (1 void)');
    assert.equal(field('Net Units'), '+0.91u');
    assert.equal(field('ROI'), '+10.1%');

    // The same window again: the saved row says sent, so nothing is posted.
    const before = discord.embeds.length;
    const again = await post();
    assert.ok(again.ok);
    assert.equal(again.postsCount, 0);
    assert.equal(discord.embeds.length, before);
  } finally {
    if (previousToken === undefined) delete process.env['DISCORD_BOT_TOKEN'];
    else process.env['DISCORD_BOT_TOKEN'] = previousToken;
  }
});

test('daily, weekly and monthly recaps match SQL over a month, and the dailies add up to the weekly', { skip }, async () => {
  assert.ok(target);
  const { repositories } = target;
  // July 2025, so rows from other suites sharing this database fall outside every window.
  const month = getRecapWindow('monthly', new Date('2025-08-01T20:00:00Z'));
  seedPopulation({ label: `month-${run}`, count: 400, startsAt: month.startsAt, endsAt: month.endsAt });

  const check = async (period: RecapPeriod, now: Date) => {
    const window = getRecapWindow(period, now);
    const shown = shownTotals(await computeRecapSummary(period, repositories, now, window));
    assert.deepEqual(shown, expectedTotals(window), `${period} ${window.startsAt}`);
    return { window, shown };
  };

  const monthly = await check('monthly', new Date('2025-08-02T00:00:00Z'));
  assert.ok(monthly.shown.picks > 300, 'the month must not be empty');

  const weekly = await check('weekly', new Date('2025-07-21T22:00:00Z'));
  const dailies = [];
  for (let day = 15; day <= 21; day++) {
    dailies.push(await check('daily', new Date(`2025-07-${day}T15:00:00Z`)));
  }
  assert.equal(dailies[0]!.window.startsAt, weekly.window.startsAt);
  assert.equal(dailies[6]!.window.endsAt, weekly.window.endsAt);
  for (const key of ['picks', 'wins', 'losses', 'pushes', 'voids'] as const) {
    assert.equal(
      dailies.reduce((sum, daily) => sum + daily.shown[key], 0),
      weekly.shown[key],
      `the seven dailies add up to the weekly: ${key}`,
    );
  }
});

test('a pick settled on the exact window boundary is counted once', { skip }, async () => {
  assert.ok(target);
  // The contract gives this instant to the window that opens. The service compares the
  // database's text form of the time and gives it to the window that closes. Either way it
  // is one recap, for every period. This pins "once", not which side.
  const boundary = getRecapWindow('daily', new Date('2025-03-05T17:00:00Z')).endsAt;
  const pickId = randomUUID();
  sql(`
    insert into picks (id, market, selection, line, odds, stake_units, source, status, created_at)
      values ('${pickId}', 'game_total_ou', 'Boundary ${pickId}', 200.5, -110, 1, 'api', 'settled', timestamptz '${boundary}' - interval '1 hour');
    insert into settlement_records (pick_id, status, result, source, confidence, evidence_ref, settled_at, created_at)
      values ('${pickId}', 'settled', 'win', 'operator', 'confirmed', 'proof://boundary', '${boundary}', '${boundary}');
    insert into distribution_outbox (pick_id, target, status, idempotency_key)
      values ('${pickId}', 'discord:best-bets', 'sent', 'proof:boundary:${pickId}');`);
  let shown = 0;
  for (const now of ['2025-03-05T17:00:00Z', '2025-03-06T17:00:00Z']) {
    const summary = await computeRecapSummary('daily', target.repositories, new Date(now));
    shown += summary?.picks.filter((pick) => pick.selection === `Boundary ${pickId}`).length ?? 0;
  }
  assert.equal(shown, 1);
});

test('a month with more settlement rows than one database page still counts every pick', { skip, timeout: 120_000 }, async () => {
  assert.ok(target);
  // January 2024. The database API returns at most 1,000 rows for one read.
  const now = new Date('2024-02-02T00:00:00Z');
  const window = getRecapWindow('monthly', now);
  seedPopulation({ label: `busy-${run}`, count: 1200, startsAt: window.startsAt, endsAt: window.endsAt });
  const rows = Number(sql(`select count(*) from settlement_records where created_at >= '${window.startsAt}'`));
  assert.ok(rows > 1000, 'more than one page');
  // Each local re-run adds rows. Past the recap's own limit this case proves nothing.
  assert.ok(rows < 5000, `${rows} rows reach the recap's 5,000-row limit: start from a fresh disposable database`);
  const expected = expectedTotals(window);
  assert.deepEqual(
    shownTotals(await computeRecapSummary('monthly', target.repositories, now, window)),
    expected,
  );
});
