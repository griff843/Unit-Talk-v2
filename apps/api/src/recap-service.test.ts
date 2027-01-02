import assert from 'node:assert/strict';
import {
  humanCapperDeliveryAuthorizationVersion,
  humanCapperRecapControl,
  humanDeliveryTargets,
} from '@unit-talk/contracts';
test('recap pages retain every loss and retry only unsent pages after a delivery failure', async () => {
  const repositories = createInMemoryRepositoryBundle();
  for (let index = 0; index < 30; index++)
    await createSettledPick(repositories, {
      selection: `LOSS-${index}-${'x'.repeat(120)}`,
      market: 'points-all-game-ou',
      odds: -110,
      stakeUnits: 1,
      submittedBy: 'canonical-capper',
      result: 'loss',
      settledAt: '2026-03-27T19:00:00.000Z',
    });
  const previous = {
    DISCORD_BOT_TOKEN: process.env.DISCORD_BOT_TOKEN,
    RECAP_DRY_RUN: process.env.RECAP_DRY_RUN,
    UNIT_TALK_DISCORD_TARGET_MAP: process.env.UNIT_TALK_DISCORD_TARGET_MAP,
  };
  Object.assign(process.env, {
    DISCORD_BOT_TOKEN: 'fixture-token',
    RECAP_DRY_RUN: 'false',
    UNIT_TALK_DISCORD_TARGET_MAP: JSON.stringify({
      'discord:recaps': '1300411261854547968',
    }),
  });
  const successfulBodies: string[] = [];
  let attempts = 0;
  const options = {
    now: new Date('2026-03-28T16:00:00.000Z'),
    fetchImpl: async (_input: string | URL | Request, init?: RequestInit) => {
      attempts++;
      if (attempts === 2)
        return new Response('rate limited', { status: 429 });
      successfulBodies.push(String(init?.body));
      return new Response(JSON.stringify({ id: `message-${attempts}` }), {
        status: 200,
      });
    },
  };
  try {
    const interrupted = await postRecapSummary('daily', repositories, options);
    assert.equal(interrupted.ok, false);
    const recovered = await postRecapSummary('daily', repositories, options);
    assert.equal(recovered.ok, true);
    assert.ok(successfulBodies.length > 1);
    const rendered = successfulBodies.join('');
    for (let index = 0; index < 30; index++)
      assert.ok(rendered.includes(`LOSS-${index}-`));
    for (const body of successfulBodies) {
      const payload = JSON.parse(body) as {
        embeds: Array<{
          title: string;
          fields: Array<{ name: string; value: string }>;
          footer: { text: string };
        }>;
      };
      const embed = payload.embeds[0]!;
      assert.ok(embed.fields.length <= 6);
      assert.ok(embed.fields.every((field) => field.value.length <= 1024));
      assert.ok(
        embed.title.length +
          embed.footer.text.length +
          embed.fields.reduce(
            (sum, field) => sum + field.name.length + field.value.length,
            0,
          ) <=
          6000,
      );
    }
    const sent = successfulBodies.length;
    const duplicate = await postRecapSummary('daily', repositories, options);
    assert.equal(duplicate.ok ? duplicate.postsCount : null, 0);
    assert.equal(successfulBodies.length, sent);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
import test from 'node:test';
import './recap-card-cases.js';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { processSubmission } from './submission-service.js';
import { transitionPickLifecycle } from './lifecycle-service.js';
import { recordPickSettlement } from './settlement-service.js';
import {
  buildRecapEmbed,
  computeRecapSummary,
  getRecapWindow,
  recapPostedAt,
  postRecapSummary,
  buildRecapIdempotencyKey,
  easternWallTimeToUtc,
  RECAP_SENDER_ID,
  type RecapPeriod,
} from './recap-service.js';
import { readReplacedResult } from './settlement-correction.js';
import {
  checkForMissedRecapsForTests,
  checkAndPostRecapsForTests,
  markRecapPostedForTests,
  resetRecapSchedulerStateForTests,
  shouldPostRecap,
  startRecapScheduler,
  RECAP_DAILY_POST_HOUR_ET,
  RECAP_MONTHLY_POST_HOUR_ET,
  RECAP_WEEKLY_POST_HOUR_ET,
  detectDueRecapPeriods,
  findLatestTriggerForPeriod,
  resolveRecapPostPlan,
} from './recap-scheduler.js';

test('getRecapWindow returns the previous 11:00 ET to 11:00 ET day for daily recaps', () => {
  // 2026-03-28T16:00Z is 12:00 EDT; the latest daily boundary is 11:00 EDT (15:00Z).
  const window = getRecapWindow('daily', new Date('2026-03-28T16:00:00.000Z'));

  assert.deepEqual(window, {
    startsAt: '2026-03-27T15:00:00.000Z',
    endsAt: '2026-03-28T15:00:00.000Z',
    label: 'Daily Recap - Mar 27',
  });
});

test('getRecapWindow returns the previous Monday 11:00 ET to this Monday 11:00 ET for weekly recaps', () => {
  const window = getRecapWindow('weekly', new Date('2026-03-30T22:00:00.000Z'));

  assert.deepEqual(window, {
    startsAt: '2026-03-23T15:00:00.000Z',
    endsAt: '2026-03-30T15:00:00.000Z',
    label: 'Weekly Recap - Mar 23-Mar 29',
  });
});

test('shouldPostRecap: a Monday carries the daily at 11:00 ET and the weekly at 18:00 ET, never combined', () => {
  resetRecapSchedulerStateForTests();
  // 2026-06-01 is the first Monday of June (EDT): daily 11:00, weekly 18:00, monthly 20:00.
  assert.deepEqual(shouldPostRecap(new Date('2026-06-01T15:00:00.000Z')), ['daily']);
  assert.deepEqual(shouldPostRecap(new Date('2026-06-01T22:00:00.000Z')), ['weekly']);
  assert.deepEqual(shouldPostRecap(new Date('2026-06-02T00:00:00.000Z')), ['monthly']);
  assert.deepEqual(shouldPostRecap(new Date('2026-06-08T15:00:00.000Z')), ['daily']);
  assert.deepEqual(shouldPostRecap(new Date('2026-06-08T22:00:00.000Z')), ['weekly']);
  assert.deepEqual(shouldPostRecap(new Date('2026-06-09T15:00:00.000Z')), ['daily']);
  // The old 16:00Z slot is 12:00 EDT: nothing fires.
  assert.deepEqual(shouldPostRecap(new Date('2026-06-09T16:00:00.000Z')), []);
  assert.deepEqual(shouldPostRecap(new Date('2026-06-09T15:01:00.000Z')), []);
});

test('computeRecapSummary returns record, net units, ROI, and top play for settled picks in the window', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await createSettledPick(repositories, {
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Under 8.5',
    market: 'assists-all-game-ou',
    odds: -110,
    stakeUnits: 2,
    submittedBy: 'dalton',
    result: 'loss',
    settledAt: '2026-03-28T01:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Over 4.5',
    market: 'rebounds-all-game-ou',
    odds: -105,
    stakeUnits: 1,
    submittedBy: 'locke',
    result: 'push',
    settledAt: '2026-03-28T09:00:00.000Z',
  });

  const summary = await computeRecapSummary(
    'daily',
    repositories,
    new Date('2026-03-28T16:00:00.000Z'),
  );

  assert.ok(summary);
  assert.equal(summary?.record, '1-1-1');
  assert.equal(summary?.settledCount, 3);
  assert.equal(summary?.knownStakeCount, 3);
  assert.equal(summary?.unknownStakeCount, 0);
  assert.equal(summary?.netUnits, -0.5);
  assert.equal(summary?.totalRiskedUnits, 4);
  assert.equal(summary?.roiPercent, -12.5);
  assert.equal(summary?.totalPicks, 3);
  assert.equal(summary?.windowDescription, 'Daily (last 24h)');
  assert.equal(summary?.sampleContext, '3 picks over 1 day');
  assert.equal(summary?.topPlay.selection, 'Over 24.5');
  assert.equal(summary?.topPlay.profitLossUnits, 1.5);
  assert.equal(summary?.topPlay.submittedBy, 'griff843');
});

test('computeRecapSummary returns null when no settlements land inside the requested window', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await createSettledPick(repositories, {
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: -110,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T13:00:00.000Z',
  });

  const summary = await computeRecapSummary(
    'daily',
    repositories,
    new Date('2026-03-28T16:00:00.000Z'),
  );

  assert.equal(summary, null);
});

test('computeRecapSummary excludes evidence-plane settlements from public recap stats', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const evidencePickId = await createSettledPick(repositories, {
    selection: 'Evidence Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'ops',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
    evidencePlane: true,
  });

  const summary = await computeRecapSummary(
    'daily',
    repositories,
    new Date('2026-03-28T16:00:00.000Z'),
  );

  assert.equal(summary, null);
  const internalSettlements =
    await repositories.settlements.listByPick(evidencePickId);
  assert.equal(internalSettlements.length, 1);
  assert.equal(
    (internalSettlements[0]?.payload as Record<string, unknown> | null)
      ?.evidencePlane,
    true,
  );
});

test('computeRecapSummary includes regular public settlements after evidence-plane filtering', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const publicPickId = await createSettledPick(repositories, {
    selection: 'Public Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
  });

  const summary = await computeRecapSummary(
    'daily',
    repositories,
    new Date('2026-03-28T16:00:00.000Z'),
  );

  assert.ok(summary);
  assert.equal(summary.settledCount, 1);
  assert.equal(summary.record, '1-0-0');
  assert.equal(summary.topPlay.pickId, publicPickId);
  assert.equal(summary.picks.length, 1);
  assert.equal(summary.picks[0]?.selection, 'Public Over 24.5');
});

test('computeRecapSummary mixed window reports only non-evidence-plane settlements', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const publicPickId = await createSettledPick(repositories, {
    selection: 'Public Under 8.5',
    market: 'assists-all-game-ou',
    odds: -110,
    stakeUnits: 2,
    submittedBy: 'dalton',
    result: 'loss',
    settledAt: '2026-03-28T01:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Evidence Over 30.5',
    market: 'points-all-game-ou',
    odds: 300,
    stakeUnits: 5,
    submittedBy: 'ops',
    result: 'win',
    settledAt: '2026-03-28T03:00:00.000Z',
    evidencePlane: true,
  });

  const summary = await computeRecapSummary(
    'daily',
    repositories,
    new Date('2026-03-28T16:00:00.000Z'),
  );

  assert.ok(summary);
  assert.equal(summary.settledCount, 1);
  assert.equal(summary.knownStakeCount, 1);
  assert.equal(summary.record, '0-1-0');
  assert.equal(summary.netUnits, -2);
  assert.equal(summary.totalRiskedUnits, 2);
  assert.equal(summary.topPlay.pickId, publicPickId);
  assert.deepEqual(
    summary.picks.map((pick) => pick.selection),
    ['Public Under 8.5'],
  );
});

test('computeRecapSummary excludes historical unknown stake rows from ROI and classifies them explicitly', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const knownPickId = await createSettledPick(repositories, {
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 2,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
  });
  const unknownPickId = await createSettledPick(repositories, {
    selection: 'Under 8.5',
    market: 'assists-all-game-ou',
    odds: -110,
    stakeUnits: 1,
    submittedBy: 'dalton',
    result: 'loss',
    settledAt: '2026-03-28T01:00:00.000Z',
  });

  const unknownPick = await repositories.picks.findPickById(unknownPickId);
  assert.ok(unknownPick);
  unknownPick!.stake_units = null;

  const summary = await computeRecapSummary(
    'daily',
    repositories,
    new Date('2026-03-28T16:00:00.000Z'),
  );

  assert.ok(summary);
  assert.equal(summary.knownStakeCount, 1);
  assert.equal(summary.unknownStakeCount, 1);
  assert.equal(summary.totalRiskedUnits, 2);
  assert.equal(summary.netUnits, 3);
  assert.equal(summary.roiPercent, 150);
  assert.equal(summary.topPlay.pickId, knownPickId);

  const embed = buildRecapEmbed(summary);
  const integrityField = embed.fields.find(
    (field) => field.name === 'Stake Integrity',
  );
  assert.ok(integrityField);
  assert.match(
    integrityField!.value,
    /1 historical pick\(s\) excluded from ROI/,
  );
  assert.notEqual(summary.topPlay.pickId, unknownPickId);
});

test('computeRecapSummary includes totalPicks, windowDescription, and sampleContext', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await createSettledPick(repositories, {
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Under 8.5',
    market: 'assists-all-game-ou',
    odds: -110,
    stakeUnits: 2,
    submittedBy: 'dalton',
    result: 'loss',
    settledAt: '2026-03-28T01:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Over 4.5',
    market: 'rebounds-all-game-ou',
    odds: -105,
    stakeUnits: 1,
    submittedBy: 'locke',
    result: 'push',
    settledAt: '2026-03-28T09:00:00.000Z',
  });

  const summary = await computeRecapSummary(
    'daily',
    repositories,
    new Date('2026-03-28T16:00:00.000Z'),
  );

  assert.ok(summary);
  assert.equal(summary.totalPicks, 3);
  assert.equal(summary.windowDescription, 'Daily (last 24h)');
  assert.equal(summary.sampleContext, '3 picks over 1 day');
});

test('buildRecapEmbed includes Sample field with small-sample caution for fewer than 20 picks', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await createSettledPick(repositories, {
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
  });

  const summary = await computeRecapSummary(
    'daily',
    repositories,
    new Date('2026-03-28T16:00:00.000Z'),
  );

  assert.ok(summary);
  const embed = buildRecapEmbed(summary);
  const sampleField = embed.fields.find(
    (f: { name: string }) => f.name === 'Sample',
  );
  assert.ok(sampleField, 'embed must include a Sample field');
  assert.ok(sampleField.value.includes('1 pick over 1 day'));
  assert.ok(
    sampleField.value.includes('Small sample'),
    'small sample caution must appear for < 20 picks',
  );
});

test('computeRecapSummary weekly window produces correct windowDescription and sampleContext', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // Create picks across the week of Mar 23-29
  for (let day = 23; day <= 29; day++) {
    await createSettledPick(repositories, {
      selection: `Pick ${day}`,
      market: 'points-all-game-ou',
      odds: -110,
      stakeUnits: 1,
      submittedBy: 'griff843',
      result: day % 2 === 0 ? 'win' : 'loss',
      settledAt: `2026-03-${day}T20:00:00.000Z`,
    });
  }

  const summary = await computeRecapSummary(
    'weekly',
    repositories,
    new Date('2026-03-30T16:00:00.000Z'),
  );

  assert.ok(summary);
  assert.equal(summary.totalPicks, 7);
  assert.equal(summary.windowDescription, 'Weekly (Mar 23-Mar 29)');
  assert.equal(summary.sampleContext, '7 picks over 7 days');
});

test('postRecapSummary defaults recap posts to discord:recaps', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await createSettledPick(repositories, {
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
  });

  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousTargetMap = process.env.UNIT_TALK_DISCORD_TARGET_MAP;
  const previousDryRun = process.env.RECAP_DRY_RUN;
  let capturedUrl = '';
  let capturedBody = '';

  process.env.DISCORD_BOT_TOKEN = 'test-token';
  process.env.RECAP_DRY_RUN = 'false';
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = JSON.stringify({
    'discord:recaps': '1300411261854547968',
  });

  try {
    const result = await postRecapSummary('daily', repositories, {
      now: new Date('2026-03-28T16:00:00.000Z'),
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        capturedBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ id: 'message-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.ok ? result.channel : null, 'discord:recaps');
    assert.equal(result.ok ? result.dryRun : null, false);
    assert.equal(result.ok ? result.postsCount : null, 1);
    assert.equal(
      capturedUrl,
      'https://discord.com/api/v10/channels/1300411261854547968/messages',
    );
    assert.ok(result.ok);
    const recapOutboxRows = await recapRows(repositories, result.summary.topPlay.pickId);
    assert.equal(recapOutboxRows.length, 1);
    assert.equal(recapOutboxRows[0]?.target, 'discord:recaps');
    assert.equal(recapOutboxRows[0]?.status, 'sent');
    assert.equal(
      recapOutboxRows[0]?.idempotency_key,
      'recap:daily:discord:recaps:2026-03-28T15:00:00.000Z',
    );

    const receipt = await repositories.receipts.findLatestByOutboxId(
      recapOutboxRows[0]!.id,
      'discord.message',
    );
    assert.ok(receipt);
    assert.equal(receipt?.channel, 'discord:1300411261854547968');
    assert.equal(receipt?.external_id, 'message-1');

    const payload = JSON.parse(capturedBody) as {
      embeds?: Array<{
        title?: string;
        fields?: Array<{ name: string; value: string }>;
      }>;
    };
    assert.equal(
      payload.embeds?.[0]?.title?.startsWith('Daily Recap - '),
      true,
    );
    assert.ok(
      payload.embeds?.[0]?.fields?.some(
        (field) => field.name === 'Record' && field.value === '1-0-0',
      ),
    );

    const auditRecords = (
      repositories.audit as unknown as {
        records: Array<{
          entity_ref: string | null;
          action: string;
          payload: Record<string, unknown>;
        }>;
      }
    ).records;
    const recapAudit = auditRecords.find(
      (record) => record.action === 'distribution.sent',
    );
    assert.ok(recapAudit);
    assert.equal(recapAudit?.entity_ref, result.summary.topPlay.pickId);
  } finally {
    if (previousToken === undefined) {
      delete process.env.DISCORD_BOT_TOKEN;
    } else {
      process.env.DISCORD_BOT_TOKEN = previousToken;
    }
    if (previousTargetMap === undefined) {
      delete process.env.UNIT_TALK_DISCORD_TARGET_MAP;
    } else {
      process.env.UNIT_TALK_DISCORD_TARGET_MAP = previousTargetMap;
    }
    if (previousDryRun === undefined) {
      delete process.env.RECAP_DRY_RUN;
    } else {
      process.env.RECAP_DRY_RUN = previousDryRun;
    }
  }
});

test('postRecapSummary dry run computes recap without posting to Discord', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const pickId = await createSettledPick(repositories, {
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
  });

  const previousDryRun = process.env.RECAP_DRY_RUN;
  const previousTargetMap = process.env.UNIT_TALK_DISCORD_TARGET_MAP;
  let fetchCalled = false;

  process.env.RECAP_DRY_RUN = 'true';
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = JSON.stringify({
    'discord:recaps': '1300411261854547968',
  });

  try {
    const result = await postRecapSummary('daily', repositories, {
      now: new Date('2026-03-28T16:00:00.000Z'),
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('dry run must not call fetch');
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.ok ? result.channel : null, 'discord:recaps');
    assert.equal(result.ok ? result.postsCount : null, 0);
    assert.equal(result.ok ? result.dryRun : null, true);
    assert.equal(fetchCalled, false);
    const recapOutboxRows = await recapRows(repositories, pickId);
    assert.equal(recapOutboxRows.length, 0);
  } finally {
    if (previousDryRun === undefined) {
      delete process.env.RECAP_DRY_RUN;
    } else {
      process.env.RECAP_DRY_RUN = previousDryRun;
    }
    if (previousTargetMap === undefined) {
      delete process.env.UNIT_TALK_DISCORD_TARGET_MAP;
    } else {
      process.env.UNIT_TALK_DISCORD_TARGET_MAP = previousTargetMap;
    }
  }
});

test('postRecapSummary does not enqueue a recap whose topPlay comes from an evidence-plane settlement', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const publicPickId = await createSettledPick(repositories, {
    selection: 'Public Over 7.5',
    market: 'rebounds-all-game-ou',
    odds: 100,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
  });
  const evidencePickId = await createSettledPick(repositories, {
    selection: 'Evidence Over 30.5',
    market: 'points-all-game-ou',
    odds: 400,
    stakeUnits: 5,
    submittedBy: 'ops',
    result: 'win',
    settledAt: '2026-03-27T20:00:00.000Z',
    evidencePlane: true,
  });

  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousTargetMap = process.env.UNIT_TALK_DISCORD_TARGET_MAP;
  const previousDryRun = process.env.RECAP_DRY_RUN;

  process.env.DISCORD_BOT_TOKEN = 'test-token';
  process.env.RECAP_DRY_RUN = 'false';
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = JSON.stringify({
    'discord:recaps': '1300411261854547968',
  });

  try {
    const result = await postRecapSummary('daily', repositories, {
      now: new Date('2026-03-28T16:00:00.000Z'),
      fetchImpl: async () =>
        new Response(JSON.stringify({ id: 'message-public-only' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    assert.equal(result.ok, true);
    assert.ok(result.ok);
    assert.equal(result.summary.topPlay.pickId, publicPickId);
    assert.equal(result.summary.topPlay.selection, 'Public Over 7.5');

    const publicOutboxRows =
      await recapRows(repositories, publicPickId);
    assert.equal(publicOutboxRows.length, 1);
    assert.equal(publicOutboxRows[0]?.target, 'discord:recaps');

    const evidenceOutboxRows =
      await recapRows(repositories, evidencePickId);
    assert.equal(evidenceOutboxRows.length, 0);
  } finally {
    if (previousToken === undefined) {
      delete process.env.DISCORD_BOT_TOKEN;
    } else {
      process.env.DISCORD_BOT_TOKEN = previousToken;
    }
    if (previousTargetMap === undefined) {
      delete process.env.UNIT_TALK_DISCORD_TARGET_MAP;
    } else {
      process.env.UNIT_TALK_DISCORD_TARGET_MAP = previousTargetMap;
    }
    if (previousDryRun === undefined) {
      delete process.env.RECAP_DRY_RUN;
    } else {
      process.env.RECAP_DRY_RUN = previousDryRun;
    }
  }
});

// ---------------------------------------------------------------------------
// Send once: one window is posted to Discord at most once (RECAP_SEND_ONCE_GUARD)
// ---------------------------------------------------------------------------

/** A seeded window, recap env, and a recorded stand-in for Discord. Nothing leaves the process. */
async function sendOnceFixture(t: { after: (fn: () => void) => void }) {
  const previous = {
    DISCORD_BOT_TOKEN: process.env.DISCORD_BOT_TOKEN,
    RECAP_DRY_RUN: process.env.RECAP_DRY_RUN,
    UNIT_TALK_DISCORD_TARGET_MAP: process.env.UNIT_TALK_DISCORD_TARGET_MAP,
  };
  Object.assign(process.env, {
    DISCORD_BOT_TOKEN: 'fixture-token',
    RECAP_DRY_RUN: 'false',
    UNIT_TALK_DISCORD_TARGET_MAP: JSON.stringify({ 'discord:recaps': '1300411261854547968' }),
  });
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetRecapSchedulerStateForTests();
  });
  const repositories = createInMemoryRepositoryBundle();
  const pickId = await createSettledPick(repositories, {
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
  });
  const posts: string[] = [];
  /** Runs while Discord is "handling" the post, before it answers. */
  const hooks: { duringPost?: () => Promise<void> } = {};
  const fetchImpl = async (_input: string | URL | Request, init?: RequestInit) => {
    posts.push(String(init?.body ?? ''));
    const duringPost = hooks.duringPost;
    delete hooks.duringPost;
    await duringPost?.();
    return new Response(JSON.stringify({ id: `90000000000000000${posts.length}` }), {
      status: 200,
    });
  };
  return {
    repositories,
    pickId,
    posts,
    hooks,
    fetchImpl,
    options: { now: new Date('2026-03-28T15:00:00.000Z'), fetchImpl },
  };
}

test('send once: a second sender that arrives while the first post is in flight does not post', async (t) => {
  const f = await sendOnceFixture(t);
  let second: Awaited<ReturnType<typeof postRecapSummary>> | undefined;
  f.hooks.duringPost = async () => {
    const [row] = await recapRows(f.repositories, f.pickId);
    assert.equal(row?.status, 'processing');
    assert.equal(row?.claimed_by, RECAP_SENDER_ID);
    second = await postRecapSummary('daily', f.repositories, f.options);
  };

  const first = await postRecapSummary('daily', f.repositories, f.options);

  assert.equal(first.ok && first.postsCount, 1);
  assert.equal(second?.ok, false);
  assert.equal(second?.ok === false && second.reason, 'recap send in doubt');
  assert.equal(f.posts.length, 1);
  const rows = await recapRows(f.repositories, f.pickId);
  assert.deepEqual(rows.map((row) => row.status), ['sent']);
});

test('send once: Discord accepts the post and the transport throws before the response; no retry posts it again', async (t) => {
  const f = await sendOnceFixture(t);
  const accepted: string[] = [];
  const lost = await postRecapSummary('daily', f.repositories, {
    ...f.options,
    fetchImpl: async (_input, init) => {
      accepted.push(String(init?.body ?? '')); // Discord has the message
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    },
  });

  assert.equal(lost.ok === false && lost.reason, 'recap send in doubt');
  assert.equal(lost.ok === false && lost.cause, 'fetch failed (ECONNRESET)');
  const [row] = await recapRows(f.repositories, f.pickId);
  assert.equal(row?.status, 'processing', 'the row keeps its claim; it is not released for retry');
  assert.equal(row?.attempt_count, 0);

  for (let attempt = 0; attempt < 3; attempt++) {
    const retry = await postRecapSummary('daily', f.repositories, f.options);
    assert.equal(retry.ok === false && retry.reason, 'recap send in doubt');
  }
  assert.equal(accepted.length + f.posts.length, 1, 'the accepted post is the only one');

  // The uncertainty is on record against the row, without the pick's selection.
  const doubt =
    (await f.repositories.audit.listByEntity?.('distribution_outbox', row!.id, 'distribution.send_in_doubt')) ?? [];
  assert.equal(doubt.length, 1);
  assert.ok(!JSON.stringify(doubt[0]?.payload).includes('Over 24.5'));
});

test('send once: a stale-claim sweep that puts the row back to pending does not get it posted again', async (t) => {
  const f = await sendOnceFixture(t);
  // The sender stopped after Discord accepted: the receipt write failed.
  const record = f.repositories.receipts.record.bind(f.repositories.receipts);
  f.repositories.receipts.record = async () => {
    throw new Error('receipt insert failed');
  };
  await assert.rejects(postRecapSummary('daily', f.repositories, f.options), /receipt insert failed/);
  f.repositories.receipts.record = record;
  assert.equal(f.posts.length, 1);

  // A worker whose targets include the recap channel sweeps the stale claim.
  const reaped = await f.repositories.outbox.reapStaleClaims(
    'discord:recaps',
    new Date(Date.now() + 60_000).toISOString(),
    'stale claim reaped by worker-1',
  );
  assert.equal(reaped.length, 1);
  const [row] = await recapRows(f.repositories, f.pickId);
  assert.equal(row?.status, 'pending');
  assert.equal(row?.attempt_count, 1);

  const retry = await postRecapSummary('daily', f.repositories, f.options);

  assert.equal(retry.ok === false && retry.reason, 'recap send in doubt');
  assert.equal(f.posts.length, 1);
});

test('send once: a delayed reader cannot post after another sender lost its response and the claim was swept', async (t) => {
  const f = await sendOnceFixture(t);
  const outbox = f.repositories.outbox;
  assert.ok(outbox.claimForSend);
  const claim = outbox.claimForSend.bind(outbox);
  let delayFirst = true;
  outbox.claimForSend = async (...args) => {
    if (delayFirst) {
      delayFirst = false;
      // A has read pending attempt 0. B wins, Discord accepts, and the response is lost.
      f.hooks.duringPost = async () => {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      };
      const b = await postRecapSummary('daily', f.repositories, f.options);
      assert.equal(b.ok === false && b.reason, 'recap send in doubt');
      assert.equal(f.posts.length, 1);
      const swept = await outbox.reapStaleClaims(
        'discord:recaps',
        new Date(Date.now() + 60_000).toISOString(),
        'stale claim reaped by worker-1',
      );
      assert.equal(swept.length, 1);
      assert.equal(swept[0]?.attempt_count, 1);
    }
    return claim(...args);
  };

  const a = await postRecapSummary('daily', f.repositories, f.options);
  assert.equal(f.posts.length, 1, 'the delayed claim must not trigger a second post');
  assert.equal(a.ok === false && a.reason, 'recap send in doubt');
  const [row] = await recapRows(f.repositories, f.pickId);
  assert.equal(row?.status, 'pending');
  assert.equal(row?.attempt_count, 1);
  assert.equal(row?.claimed_by, null);
});

test('send once: a connection that was never made is a plain failure, and the retry posts once', async (t) => {
  const f = await sendOnceFixture(t);
  const refused = await postRecapSummary('daily', f.repositories, {
    ...f.options,
    fetchImpl: async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    },
  });
  assert.equal(refused.ok === false && refused.reason, 'discord post failed');

  const retry = await postRecapSummary('daily', f.repositories, f.options);

  assert.equal(retry.ok && retry.postsCount, 1);
  assert.equal(f.posts.length, 1);
});

test('send once: a permanent rejection (HTTP 403) dead-letters the row and leaves no claim behind', async (t) => {
  const f = await sendOnceFixture(t);
  const rejected = await postRecapSummary('daily', f.repositories, {
    ...f.options,
    fetchImpl: async () => new Response('forbidden', { status: 403 }),
  });

  assert.equal(rejected.ok === false && rejected.reason, 'discord post failed');
  assert.equal(rejected.ok === false && rejected.cause, 'HTTP 403');
  const rows = await recapRows(f.repositories, f.pickId);
  assert.deepEqual(rows.map((row) => row.status), ['dead_letter']);
  assert.equal(f.posts.length, 0);
});

test('send once: the delivery stop still wins; a stopped window posts nothing and claims nothing', async (t) => {
  const f = await sendOnceFixture(t);
  await f.repositories.killSwitch!.setKilled({ target: 'best-bets', killed: true, actor: 'test' });

  const result = await postRecapSummary('daily', f.repositories, f.options);

  assert.equal(result.ok === false && result.reason, 'no settled picks in window');
  assert.equal(f.posts.length, 0);
  assert.equal((await recapRows(f.repositories, f.pickId)).length, 0);
});

test('mutation control: removing RECAP_TRANSPORT_DOUBT_GUARD releases an accepted post for a second send', async (t) => {
  const sourcePath = fileURLToPath(new URL('./recap-service.ts', import.meta.url));
  const source = await readFile(sourcePath, 'utf8');
  const guard = /\s*\/\/ RECAP_TRANSPORT_DOUBT_GUARD_START[\s\S]*?\/\/ RECAP_TRANSPORT_DOUBT_GUARD_END\r?\n/u;
  assert.match(source, guard, 'RECAP_TRANSPORT_DOUBT_GUARD markers are missing');
  const mutatedPath = sourcePath.replace(/recap-service\.ts$/u, `recap-service.transport-mutant-${process.pid}.ts`);
  await writeFile(mutatedPath, source.replace(guard, '\n'));
  t.after(() => unlink(mutatedPath).catch(() => undefined));
  const mutant = (await import(pathToFileURL(mutatedPath).href)) as typeof import('./recap-service.js');

  const f = await sendOnceFixture(t);
  let accepted = 0;
  await mutant.postRecapSummary('daily', f.repositories, {
    ...f.options,
    fetchImpl: async () => {
      accepted++;
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    },
  });
  await mutant.postRecapSummary('daily', f.repositories, f.options);

  assert.equal(accepted + f.posts.length, 2, 'without the guard the accepted post is sent again');
});

test('send once: Discord accepts, the receipt write fails, and no later attempt posts again', async (t) => {
  const f = await sendOnceFixture(t);
  const record = f.repositories.receipts.record.bind(f.repositories.receipts);
  let failures = 1;
  f.repositories.receipts.record = async (input) => {
    if (failures-- > 0) throw new Error('receipt insert failed');
    return record(input);
  };

  await assert.rejects(postRecapSummary('daily', f.repositories, f.options), /receipt insert failed/);
  assert.equal(f.posts.length, 1);
  const [stranded] = await recapRows(f.repositories, f.pickId);
  assert.equal(stranded?.status, 'processing');

  for (let attempt = 0; attempt < 3; attempt++) {
    const retry = await postRecapSummary('daily', f.repositories, f.options);
    assert.equal(retry.ok === false && retry.reason, 'recap send in doubt');
  }
  assert.equal(f.posts.length, 1);
});

test('send once: Discord accepts and the receipt is recorded, but marking the row sent fails; the next attempt finishes the row without posting', async (t) => {
  const f = await sendOnceFixture(t);
  const markSent = f.repositories.outbox.markSent.bind(f.repositories.outbox);
  let failures = 1;
  f.repositories.outbox.markSent = async (id) => {
    if (failures-- > 0) throw new Error('mark sent failed');
    return markSent(id);
  };

  await assert.rejects(postRecapSummary('daily', f.repositories, f.options), /mark sent failed/);
  const retry = await postRecapSummary('daily', f.repositories, f.options);

  assert.equal(retry.ok && retry.postsCount, 0);
  assert.equal(f.posts.length, 1);
  const rows = await recapRows(f.repositories, f.pickId);
  assert.deepEqual(rows.map((row) => row.status), ['sent']);
});

for (const status of [408, 500, 502, 503, 504]) {
  test(`send once: HTTP ${status} after acceptance keeps the claim and prevents a second post`, async (t) => {
    const f = await sendOnceFixture(t);
    let accepted = 0;
    const first = await postRecapSummary('daily', f.repositories, {
      ...f.options,
      fetchImpl: async () => {
        accepted++;
        return new Response('gateway failure', { status });
      },
    });

    assert.equal(first.ok === false && first.reason, 'recap send in doubt');
    assert.equal(first.ok === false && first.cause, `HTTP ${status}`);
    const [row] = await recapRows(f.repositories, f.pickId);
    assert.equal(row?.status, 'processing');
    assert.equal(row?.attempt_count, 0);

    const retry = await postRecapSummary('daily', f.repositories, f.options);
    assert.equal(retry.ok === false && retry.reason, 'recap send in doubt');
    assert.equal(accepted + f.posts.length, 1);
  });
}

test('send once: HTTP 429 is retried and the retry posts once', async (t) => {
  const f = await sendOnceFixture(t);
  const refused = await postRecapSummary('daily', f.repositories, {
    ...f.options,
    fetchImpl: async () => new Response('rate limited', { status: 429 }),
  });
  assert.equal(refused.ok === false && refused.reason, 'discord post failed');

  const retry = await postRecapSummary('daily', f.repositories, f.options);

  assert.equal(retry.ok && retry.postsCount, 1);
  assert.equal(f.posts.length, 1);
});

test('send once: a refusal before a lost reply does not make the row safe to send again', async (t) => {
  const f = await sendOnceFixture(t);
  await postRecapSummary('daily', f.repositories, {
    ...f.options,
    fetchImpl: async () => new Response('rate limited', { status: 429 }),
  });
  let accepted = 0;
  const lost = await postRecapSummary('daily', f.repositories, {
    ...f.options,
    fetchImpl: async () => {
      accepted++;
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    },
  });
  assert.equal(lost.ok === false && lost.reason, 'recap send in doubt');

  // Someone releases the claim by hand and leaves the rest of the row alone.
  const [row] = await recapRows(f.repositories, f.pickId);
  Object.assign(row!, { status: 'pending', claimed_at: null, claimed_by: null });

  const retry = await postRecapSummary('daily', f.repositories, f.options);
  assert.equal(retry.ok === false && retry.reason, 'recap send in doubt');
  assert.equal(accepted + f.posts.length, 1);
});

test('send once: a repository without the claim refuses to send', async (t) => {
  const f = await sendOnceFixture(t);
  // An older repository without the method: shadow the class method on this instance.
  Object.defineProperty(f.repositories.outbox, 'claimForSend', { value: undefined });

  const result = await postRecapSummary('daily', f.repositories, f.options);

  assert.equal(result.ok === false && result.reason, 'recap send claim unavailable');
  assert.equal(f.posts.length, 0);
});

test('send once, scheduler: after a receipt failure the tick records no run, and a restart does not post the window again', async (t) => {
  const f = await sendOnceFixture(t);
  t.mock.method(globalThis, 'fetch', f.fetchImpl as typeof fetch);
  const record = f.repositories.receipts.record.bind(f.repositories.receipts);
  let failures = 1;
  f.repositories.receipts.record = async (input) => {
    if (failures-- > 0) throw new Error('receipt insert failed');
    return record(input);
  };
  const lines: Array<Record<string, unknown>> = [];
  const logger = {
    error: (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>),
    info: (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>),
  };
  const dailyPosts = () => f.posts.filter((body) => body.includes('Daily')).length;
  const dailyRuns = async () =>
    (await f.repositories.runs.listByType('recap.post', 50)).filter(
      (run) => (run.details as { period?: string } | null)?.period === 'daily',
    ).length;

  resetRecapSchedulerStateForTests();
  await checkAndPostRecapsForTests(f.repositories, logger, () => new Date('2026-03-28T15:00:10.000Z'));
  assert.equal(dailyPosts(), 1);
  assert.equal(await dailyRuns(), 0);

  // Restart: the in-memory guard is gone and the catch-up looks at the same window.
  resetRecapSchedulerStateForTests();
  await checkForMissedRecapsForTests(f.repositories, logger, () => new Date('2026-03-28T15:30:00.000Z'));

  assert.equal(dailyPosts(), 1);
  assert.equal(await dailyRuns(), 0);
  const inDoubt = lines.find((line) => line.event === 'catchup.post_failed' && line.period === 'daily');
  assert.equal(inDoubt?.reason, 'recap send in doubt');
});

test('mutation control: removing RECAP_SEND_ONCE_GUARD lets a second sender post the same window', async (t) => {
  const sourcePath = fileURLToPath(new URL('./recap-service.ts', import.meta.url));
  const source = await readFile(sourcePath, 'utf8');
  const guard = /\s*\/\/ RECAP_SEND_ONCE_GUARD_START[\s\S]*?\/\/ RECAP_SEND_ONCE_GUARD_END\r?\n/u;
  assert.match(source, guard, 'RECAP_SEND_ONCE_GUARD markers are missing');
  const mutated = source.replace(
    guard,
    `
  const outbox =
    existingOutbox && (existingOutbox.status === 'pending' || existingOutbox.status === 'processing')
      ? existingOutbox
      : await repositories.outbox.enqueue({
          pickId: summary.topPlay.pickId,
          target: channel,
          idempotencyKey,
          payload: buildRecapOutboxPayload(summary, channel, channelId, embed),
        });
`,
  );
  const mutatedPath = sourcePath.replace(/recap-service\.ts$/u, `recap-service.send-once-mutant-${process.pid}.ts`);
  await writeFile(mutatedPath, mutated);
  t.after(() => unlink(mutatedPath).catch(() => undefined));
  const mutant = (await import(pathToFileURL(mutatedPath).href)) as typeof import('./recap-service.js');

  const f = await sendOnceFixture(t);
  f.hooks.duringPost = async () => {
    await mutant.postRecapSummary('daily', f.repositories, f.options);
  };
  await mutant.postRecapSummary('daily', f.repositories, f.options);

  assert.equal(f.posts.length, 2, 'without the guard the window is posted twice');
});

test('shouldPostRecap suppresses reposts after the current window is marked as posted', () => {
  resetRecapSchedulerStateForTests();
  const now = new Date('2026-06-09T15:00:00.000Z');

  const first = shouldPostRecap(now);
  markRecapPostedForTests('daily', now);
  const second = shouldPostRecap(now);

  assert.deepEqual(first, ['daily']);
  assert.deepEqual(second, []);
});

test('checkAndPostRecaps logs structured error when postRecapSummary throws, does not propagate', async () => {
  resetRecapSchedulerStateForTests();

  const errorLogs: string[] = [];
  const logger = {
    error: (msg: string) => {
      errorLogs.push(msg);
    },
  };

  const brokenRepositories = {
    settlements: {
      listRecent: () => Promise.reject(new Error('db connection lost')),
    },
    picks: { findPickById: () => Promise.resolve(null) },
    runs: { listByType: () => Promise.resolve([]) },
  } as unknown as ReturnType<typeof createInMemoryRepositoryBundle>;

  // 11:00 EDT: a time that triggers the daily recap
  const postingTime = new Date('2026-06-09T15:00:00.000Z');

  // Must not throw
  await checkAndPostRecapsForTests(
    brokenRepositories,
    logger,
    () => postingTime,
  );

  assert.ok(errorLogs.length > 0, 'expected at least one error log entry');
  const parsed = JSON.parse(errorLogs[0] as string) as Record<string, unknown>;
  assert.equal(parsed['service'], 'recap-scheduler');
  assert.ok(
    String(parsed['event']).startsWith('tick.'),
    `expected tick.* event, got: ${parsed['event']}`,
  );
});

test('checkAndPostRecaps dry run logs summary and does not set the idempotency mark', async () => {
  resetRecapSchedulerStateForTests();

  const repositories = createInMemoryRepositoryBundle();
  await createSettledPick(repositories, {
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-06-08T19:00:00.000Z',
  });

  const previousDryRun = process.env.RECAP_DRY_RUN;
  const previousTargetMap = process.env.UNIT_TALK_DISCORD_TARGET_MAP;
  const infoLogs: string[] = [];
  const logger = {
    error: (_msg: string) => {},
    info: (msg: string) => {
      infoLogs.push(msg);
    },
  };
  const postingTime = new Date('2026-06-09T15:00:00.000Z');

  process.env.RECAP_DRY_RUN = 'true';
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = JSON.stringify({
    'discord:recaps': '1300411261854547968',
  });

  try {
    await checkAndPostRecapsForTests(repositories, logger, () => postingTime);

    assert.equal(infoLogs.length, 1);
    const parsed = JSON.parse(infoLogs[0] as string) as Record<string, unknown>;
    assert.equal(parsed['service'], 'recap-scheduler');
    assert.equal(parsed['event'], 'tick.dry_run');
    assert.equal(parsed['period'], 'daily');
    assert.deepEqual(shouldPostRecap(postingTime), ['daily']);
  } finally {
    if (previousDryRun === undefined) {
      delete process.env.RECAP_DRY_RUN;
    } else {
      process.env.RECAP_DRY_RUN = previousDryRun;
    }
    if (previousTargetMap === undefined) {
      delete process.env.UNIT_TALK_DISCORD_TARGET_MAP;
    } else {
      process.env.UNIT_TALK_DISCORD_TARGET_MAP = previousTargetMap;
    }
  }
});

test('startRecapScheduler registers a 60 second polling interval and cleanup clears it', () => {
  const repositories = createInMemoryRepositoryBundle();
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  let capturedDelay = 0;
  let clearedHandle: ReturnType<typeof setInterval> | null = null;
  const fakeHandle = { id: 'recap-interval' } as unknown as ReturnType<
    typeof setInterval
  >;

  globalThis.setInterval = ((callback: () => void, delay?: number) => {
    void callback;
    capturedDelay = delay ?? 0;
    return fakeHandle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle?: ReturnType<typeof setInterval>) => {
    clearedHandle = handle ?? null;
  }) as typeof clearInterval;

  try {
    const cleanup = startRecapScheduler(repositories);
    cleanup();

    assert.equal(capturedDelay, 60_000);
    assert.equal(clearedHandle, fakeHandle);
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test('DB-backed idempotency prevents duplicate post after in-memory state is reset (simulates process restart)', async () => {
  resetRecapSchedulerStateForTests();

  // Empty repositories — no settled picks means "no settled picks in window" which
  // still marks as posted and writes a system_runs record (no Discord fetch needed)
  const repositories = createInMemoryRepositoryBundle();

  const infoLogs: string[] = [];
  const logger = {
    error: (_msg: string) => {},
    info: (msg: string) => {
      infoLogs.push(msg);
    },
  };
  const postingTime = new Date('2026-06-09T15:00:00.000Z');

  // First tick — "no settled picks in window" triggers markPosted + recordRecapRun
  await checkAndPostRecapsForTests(repositories, logger, () => postingTime);

  // Verify the system_runs record was written
  const runs = await repositories.runs.listByType('recap.post', 10);
  assert.equal(
    runs.length,
    1,
    'expected exactly one recap.post system_runs record',
  );
  assert.equal(runs[0]!.status, 'succeeded');
  const details = runs[0]!.details as Record<string, unknown>;
  assert.equal(details['period'], 'daily');
  assert.equal(details['windowEndsAt'], '2026-06-09T15:00:00.000Z');

  // Simulate process restart: clear in-memory state
  resetRecapSchedulerStateForTests();

  // Second attempt — in-memory guard is gone, but DB guard should catch it
  await checkAndPostRecapsForTests(repositories, logger, () => postingTime);

  // Verify DB dedup was triggered (tick.db_dedup_skip logged)
  const dbDedupLog = infoLogs.find((log) => {
    const parsed = JSON.parse(log) as Record<string, unknown>;
    return parsed['event'] === 'tick.db_dedup_skip';
  });
  assert.ok(
    dbDedupLog,
    'expected a tick.db_dedup_skip log entry after simulated restart',
  );

  // Verify no additional system_runs records were written
  const runsAfter = await repositories.runs.listByType('recap.post', 10);
  assert.equal(
    runsAfter.length,
    1,
    'DB guard should prevent writing a second recap.post record',
  );
});

test('checkForMissedRecaps posts catch-up recap for a missed daily trigger after restart', async () => {
  resetRecapSchedulerStateForTests();

  const repositories = createInMemoryRepositoryBundle();
  await createSettledPick(repositories, {
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
  });

  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousTargetMap = process.env.UNIT_TALK_DISCORD_TARGET_MAP;
  const previousDryRun = process.env.RECAP_DRY_RUN;
  const previousFetch = globalThis.fetch;
  const infoLogs: string[] = [];

  process.env.DISCORD_BOT_TOKEN = 'test-token';
  process.env.RECAP_DRY_RUN = 'false';
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = JSON.stringify({
    'discord:recaps': '1300411261854547968',
  });
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ id: 'catchup-message-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  try {
    await checkForMissedRecapsForTests(
      repositories,
      {
        error: (_msg: string) => {},
        info: (msg: string) => {
          infoLogs.push(msg);
        },
      },
      () => new Date('2026-03-28T17:00:00.000Z'),
    );

    const runs = await repositories.runs.listByType('recap.post', 10);
    const dailyRun = runs.find((entry) => {
      const details = entry.details as Record<string, unknown>;
      return details['period'] === 'daily';
    });
    assert.ok(dailyRun, 'expected a daily recap.post run');
    const details = dailyRun.details as Record<string, unknown>;
    assert.equal(details['windowEndsAt'], '2026-03-28T15:00:00.000Z');

    const catchupLog = infoLogs.find((entry) => {
      const parsed = JSON.parse(entry) as Record<string, unknown>;
      return parsed['event'] === 'catchup.posted';
    });
    assert.ok(catchupLog, 'expected catchup.posted log entry');
  } finally {
    if (previousToken === undefined) {
      delete process.env.DISCORD_BOT_TOKEN;
    } else {
      process.env.DISCORD_BOT_TOKEN = previousToken;
    }
    if (previousTargetMap === undefined) {
      delete process.env.UNIT_TALK_DISCORD_TARGET_MAP;
    } else {
      process.env.UNIT_TALK_DISCORD_TARGET_MAP = previousTargetMap;
    }
    if (previousDryRun === undefined) {
      delete process.env.RECAP_DRY_RUN;
    } else {
      process.env.RECAP_DRY_RUN = previousDryRun;
    }
    globalThis.fetch = previousFetch;
  }
});

test('checkForMissedRecaps skips duplicate catch-up when the matching system run already exists', async () => {
  resetRecapSchedulerStateForTests();

  const repositories = createInMemoryRepositoryBundle();
  const run = await repositories.runs.startRun({
    runType: 'recap.post',
    actor: 'recap-scheduler',
    details: {
      period: 'daily',
      windowEndsAt: '2026-03-28T15:00:00.000Z',
    },
  });
  await repositories.runs.completeRun({
    runId: run.id,
    status: 'succeeded',
    details: {
      period: 'daily',
      windowEndsAt: '2026-03-28T15:00:00.000Z',
    },
  });

  const infoLogs: string[] = [];
  await checkForMissedRecapsForTests(
    repositories,
    {
      error: (_msg: string) => {},
      info: (msg: string) => {
        infoLogs.push(msg);
      },
    },
    () => new Date('2026-03-28T17:00:00.000Z'),
  );

  const dedupLog = infoLogs.find((entry) => {
    const parsed = JSON.parse(entry) as Record<string, unknown>;
    return (
      parsed['event'] === 'catchup.db_dedup_skip' &&
      parsed['period'] === 'daily'
    );
  });
  assert.ok(dedupLog, 'expected catchup.db_dedup_skip log entry');

  const runs = await repositories.runs.listByType('recap.post', 10);
  const dailyRuns = runs.filter((entry) => {
    const details = entry.details as Record<string, unknown>;
    return details['period'] === 'daily';
  });
  assert.equal(dailyRuns.length, 1);
});

test('checkAndPostRecaps writes system_runs record after recap completion', async () => {
  resetRecapSchedulerStateForTests();

  const repositories = createInMemoryRepositoryBundle();
  const logger = { error: (_msg: string) => {}, info: (_msg: string) => {} };
  const postingTime = new Date('2026-06-09T15:00:00.000Z');

  // Before posting, no recap runs should exist
  const runsBefore = await repositories.runs.listByType('recap.post', 10);
  assert.equal(runsBefore.length, 0);

  // Post with no settled picks — still writes the system_runs record
  await checkAndPostRecapsForTests(repositories, logger, () => postingTime);

  // After posting, exactly one recap run should exist with correct details
  const runsAfter = await repositories.runs.listByType('recap.post', 10);
  assert.equal(runsAfter.length, 1);
  assert.equal(runsAfter[0]!.status, 'succeeded');
  assert.equal(runsAfter[0]!.run_type, 'recap.post');
});

test('computeRecapSummary uses batched pick lookup instead of N+1 queries', async () => {
  const repositories = createInMemoryRepositoryBundle();

  // Create multiple settled picks to exercise the batch path
  await createSettledPick(repositories, {
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Under 8.5',
    market: 'assists-all-game-ou',
    odds: -110,
    stakeUnits: 2,
    submittedBy: 'dalton',
    result: 'loss',
    settledAt: '2026-03-28T01:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Over 4.5',
    market: 'rebounds-all-game-ou',
    odds: -105,
    stakeUnits: 1,
    submittedBy: 'locke',
    result: 'push',
    settledAt: '2026-03-28T09:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Over 30.5',
    market: 'points-all-game-ou',
    odds: -120,
    stakeUnits: 3,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-28T11:00:00.000Z',
  });

  // Wrap the picks repository to count calls
  let findByIdCalls = 0;
  let findByIdsCalls = 0;
  const originalFindPickById = repositories.picks.findPickById.bind(
    repositories.picks,
  );
  const originalFindPicksByIds = repositories.picks.findPicksByIds.bind(
    repositories.picks,
  );

  repositories.picks.findPickById = async (pickId: string) => {
    findByIdCalls++;
    return originalFindPickById(pickId);
  };
  repositories.picks.findPicksByIds = async (pickIds: string[]) => {
    findByIdsCalls++;
    return originalFindPicksByIds(pickIds);
  };

  const summary = await computeRecapSummary(
    'daily',
    repositories,
    new Date('2026-03-28T16:00:00.000Z'),
  );

  assert.ok(summary);
  assert.equal(summary.settledCount, 4);
  assert.equal(summary.record, '2-1-1');

  // The optimization: findPicksByIds should be called exactly once (batch),
  // and findPickById should NOT be called at all
  assert.equal(
    findByIdsCalls,
    1,
    'findPicksByIds should be called exactly once',
  );
  assert.equal(
    findByIdCalls,
    0,
    'findPickById should not be called (N+1 eliminated)',
  );
});

/**
 * A recap holds only picks that were delivered to a target whose switch is on. These
 * fixtures go to best-bets with its switch on, so they do not depend on the human-capper
 * switches; an authorized pick goes to official-picks, whose switches each test sets.
 */
async function deliverForRecap(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  pickId: string,
  target = 'discord:best-bets',
) {
  const row = await repositories.outbox.enqueue({
    pickId,
    target,
    payload: {},
    idempotencyKey: `delivery:${pickId}:${target}`,
  });
  await repositories.outbox.markSent(row.id);
  if (target === 'discord:best-bets') {
    await repositories.killSwitch!.setKilled({ target: 'best-bets', killed: false, actor: 'test' });
  }
}

/** Only the rows a recap filed, not the pick's own delivery. */
async function recapRows(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  pickId: string,
) {
  return (await repositories.outbox.listByPickId(pickId)).filter((row) =>
    row.idempotency_key?.startsWith('recap:'),
  );
}

function changeMetadata(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  pickId: string,
  extra: Record<string, unknown>,
) {
  const { picks } = repositories.picks as unknown as {
    picks: Map<string, { metadata: Record<string, unknown> }>;
  };
  const pick = picks.get(pickId);
  assert.ok(pick);
  picks.set(pickId, { ...pick, metadata: { ...pick.metadata, ...extra } });
}

async function createSettledPick(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  input: {
    selection: string;
    market: string;
    odds: number;
    stakeUnits: number;
    submittedBy: string;
    result: 'win' | 'loss' | 'push';
    settledAt: string;
    evidencePlane?: boolean;
    trackOnly?: boolean;
    audience?: unknown;
  },
) {
  const created = await processSubmission(
    {
      source: 'api',
      market: input.market,
      selection: input.selection,
      odds: input.odds,
      stakeUnits: input.stakeUnits,
      submittedBy: input.submittedBy,
      metadata: {
        submittedBy: input.submittedBy,
        ...(input.audience === undefined ? {} : { deliveryAuthorization: { audience: input.audience } }),
      },
    },
    repositories,
  );

  await deliverForRecap(repositories, created.pick.id);
  if (input.trackOnly) {
    // Set afterwards: the outbox refuses to deliver a pick that is already Track Only.
    changeMetadata(repositories, created.pick.id, { distributionMode: 'track-only' });
  }
  await repositories.settlements.record({
    pickId: created.pick.id,
    status: 'settled',
    result: input.result,
    source: 'operator',
    confidence: 'confirmed',
    evidenceRef: `test://${created.pick.id}`,
    settledBy: 'recap-test',
    settledAt: input.settledAt,
    payload: input.evidencePlane ? { evidencePlane: true } : {},
  });

  return created.pick.id;
}

test('WORK-2026103005: daily, weekly and monthly aggregates exclude canary/unknown pins and keep normal results', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const ids = new Map<unknown, string>();
  for (const audience of [undefined, 'members', 'staff-canary', 'unknown', null]) {
    ids.set(audience, await createSettledPick(repositories, {
      selection: `audience-${String(audience)}`, market: 'moneyline', odds: 100, stakeUnits: 1,
      submittedBy: 'canonical-capper', result: 'win', settledAt: '2026-06-01T03:00:00.000Z', audience,
    }));
  }
  const mismatched = await createSettledPick(repositories, {
    selection: 'mismatched', market: 'moneyline', odds: 100, stakeUnits: 1,
    submittedBy: 'canonical-capper', result: 'win', settledAt: '2026-06-01T03:00:00.000Z', audience: 'members',
  });
  await repositories.outbox.enqueue({ pickId: mismatched, target: 'discord:official-picks',
    idempotencyKey: mismatched, payload: { deliveryDestination: { audience: 'staff-canary' } } });
  for (const period of ['daily', 'weekly', 'monthly'] as const) {
    const summary = await computeRecapSummary(period, repositories, new Date('2026-06-01T16:00:00.000Z'));
    assert.ok(summary);
    assert.equal(summary.wins, 2, period);
    assert.equal(summary.netUnits, 2, period);
    assert.equal(summary.totalRiskedUnits, 2, period);
    assert.ok([ids.get(undefined), ids.get('members')].includes(summary.topPlay.pickId));
  }
});

// ---------------------------------------------------------------------------
// UTV2-1672: Track Only picks are excluded from recaps.
//
// Two reasons, and the second is an availability regression rather than a
// product preference. A Track Only pick is internal tracking, so it does not
// belong in member-facing W/L or ROI. And postRecapSummary enqueues the top
// play by pick id *outside* its try block, so if a Track Only pick were ever
// selected as topPlay the outbox chokepoint's refusal would propagate and fail
// the entire recap instead of skipping one pick.
// ---------------------------------------------------------------------------

test('computeRecapSummary excludes Track Only picks from recap stats and from top play', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // The Track Only pick has by far the best result, so without the exclusion it
  // would be topPlay -- the exact case that breaks the recap post.
  await createSettledPick(repositories, {
    selection: 'Track Only Monster',
    market: 'points-all-game-ou',
    odds: 900,
    stakeUnits: 5,
    submittedBy: 'capper-track-only',
    result: 'win',
    settledAt: '2026-03-27T19:00:00.000Z',
    trackOnly: true,
  });
  await createSettledPick(repositories, {
    selection: 'Ordinary Play',
    market: 'assists-all-game-ou',
    odds: 100,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-28T01:00:00.000Z',
  });

  const summary = await computeRecapSummary(
    'daily',
    repositories,
    new Date('2026-03-28T16:00:00.000Z'),
  );

  assert.ok(summary);
  assert.equal(
    summary?.settledCount,
    1,
    'the Track Only pick must not be counted',
  );
  assert.equal(summary?.topPlay.selection, 'Ordinary Play');
  assert.equal(summary?.netUnits, 1);
});

test('mutation control: removing RECAP_TRACK_ONLY_EXCLUSION_GUARD makes a Track Only pick the recap top play', async () => {
  const seed = async (
    repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  ) => {
    await createSettledPick(repositories, {
      selection: 'Track Only Monster',
      market: 'points-all-game-ou',
      odds: 900,
      stakeUnits: 5,
      submittedBy: 'capper-track-only',
      result: 'win',
      settledAt: '2026-03-27T19:00:00.000Z',
      trackOnly: true,
    });
    await createSettledPick(repositories, {
      selection: 'Ordinary Play',
      market: 'assists-all-game-ou',
      odds: 100,
      stakeUnits: 1,
      submittedBy: 'griff843',
      result: 'win',
      settledAt: '2026-03-28T01:00:00.000Z',
    });
  };

  const sourcePath = fileURLToPath(
    new URL('./recap-service.ts', import.meta.url),
  );
  const suffix = `__mutant_recap_track_only_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const mutantPath = sourcePath.replace(/\.ts$/u, `${suffix}.ts`);
  const source = await readFile(sourcePath, 'utf8');
  const mutantSource = source.replace(
    /[ ]*\/\/ UTV2-1672 RECAP_TRACK_ONLY_EXCLUSION_GUARD_START[\s\S]*?\/\/ UTV2-1672 RECAP_TRACK_ONLY_EXCLUSION_GUARD_END\r?\n/u,
    '',
  );
  assert.notEqual(
    mutantSource,
    source,
    'mutation control could not remove the guard',
  );
  await writeFile(mutantPath, mutantSource, 'utf8');
  try {
    const mutant = (await import(
      `${pathToFileURL(mutantPath).href}?mutation=recap-track-only`
    )) as Record<string, unknown>;
    const mutantCompute = mutant[
      'computeRecapSummary'
    ] as typeof computeRecapSummary;
    const repositories = createInMemoryRepositoryBundle();
    await seed(repositories);
    const summary = await mutantCompute(
      'daily',
      repositories,
      new Date('2026-03-28T16:00:00.000Z'),
    );
    assert.equal(
      summary?.topPlay.selection,
      'Track Only Monster',
      'mutant must promote the Track Only pick to top play',
    );
    assert.equal(
      summary?.settledCount,
      2,
      'mutant must count the Track Only pick',
    );
  } finally {
    await unlink(mutantPath).catch(() => undefined);
  }
});

/**
 * WORK-2026121254: scheduled Discord recaps run on US Eastern time
 * (America/New_York, DST-aware), with windows aligned to the 11:00 ET post.
 *
 *   daily   posts 11:00 ET every day        window [prev day 11:00 ET, today 11:00 ET)
 *   weekly  posts Monday 18:00 ET           window [prev Mon 11:00 ET, this Mon 11:00 ET)
 *   monthly posts 20:00 ET, first Monday    window [prev 1st 11:00 ET, this 1st 11:00 ET)
 *
 * EST = UTC-5 (11:00 ET = 16:00Z, 18:00 ET = 23:00Z).
 * EDT = UTC-4 (11:00 ET = 15:00Z, 18:00 ET = 22:00Z).
 */

type Repositories = ReturnType<typeof createInMemoryRepositoryBundle>;

const at = (iso: string) => new Date(iso);

function quietLogger(lines: Array<Record<string, unknown>> = []) {
  return {
    lines,
    error: (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>),
    info: (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>),
  };
}

async function seedRun(repositories: Repositories, period: RecapPeriod, windowEndsAt: string) {
  const run = await repositories.runs.startRun({
    runType: 'recap.post',
    actor: 'recap-scheduler',
    details: { period, windowEndsAt },
  });
  await repositories.runs.completeRun({
    runId: run.id,
    status: 'succeeded',
    details: { period, windowEndsAt },
  });
}

async function recordedWindows(repositories: Repositories, period: RecapPeriod) {
  const runs = await repositories.runs.listByType('recap.post', 100);
  return runs
    .map((run) => run.details as Record<string, unknown>)
    .filter((details) => details['period'] === period)
    .map((details) => ({
      startsAt: details['windowStartsAt'] as string | undefined,
      endsAt: details['windowEndsAt'] as string,
    }))
    .sort((a, b) => a.endsAt.localeCompare(b.endsAt));
}

async function settle(
  repositories: Repositories,
  selection: string,
  settledAt: string,
  extraMetadata: Record<string, unknown> = {},
) {
  const created = await processSubmission(
    {
      source: 'api',
      market: 'points-all-game-ou',
      selection,
      odds: 100,
      stakeUnits: 1,
      submittedBy: 'griff843',
      metadata: { submittedBy: 'griff843', ...extraMetadata },
    },
    repositories,
  );
  await deliverForRecap(
    repositories,
    created.pick.id,
    extraMetadata['deliveryAuthorization'] ? 'discord:official-picks' : undefined,
  );
  await repositories.settlements.record({
    pickId: created.pick.id,
    status: 'settled',
    result: 'win',
    source: 'operator',
    confidence: 'confirmed',
    evidenceRef: `test://${created.pick.id}`,
    settledBy: 'recap-et-test',
    settledAt,
    payload: {},
  });
}

async function selectionsIn(
  repositories: Repositories,
  period: RecapPeriod,
  now: Date,
  window = getRecapWindow(period, now),
) {
  const summary = await computeRecapSummary(period, repositories, now, window);
  return (summary?.picks.map((line) => line.selection) ?? []).sort();
}

/** Run every scheduler tick minute by minute over [from, to), like the 60s interval. */
async function runTicks(repositories: Repositories, from: string, to: string) {
  const logger = quietLogger();
  for (let ms = Date.parse(from); ms < Date.parse(to); ms += 60_000) {
    await checkAndPostRecapsForTests(repositories, logger, () => new Date(ms));
  }
  return logger.lines;
}

// ---------------------------------------------------------------------------
// Post slots
// ---------------------------------------------------------------------------

test('post-time constants: daily 11:00 ET, weekly Monday 18:00 ET, monthly 20:00 ET', () => {
  assert.equal(RECAP_DAILY_POST_HOUR_ET, 11);
  assert.equal(RECAP_WEEKLY_POST_HOUR_ET, 18);
  assert.equal(RECAP_MONTHLY_POST_HOUR_ET, 20);
});

test('EST: the daily slot is 16:00Z (11:00 EST); 15:00Z and 17:00Z post nothing', () => {
  assert.deepEqual(detectDueRecapPeriods(at('2026-12-15T16:00:00.000Z')), ['daily']);
  assert.deepEqual(detectDueRecapPeriods(at('2026-12-15T16:00:59.000Z')), ['daily']);
  assert.deepEqual(detectDueRecapPeriods(at('2026-12-15T15:00:00.000Z')), []);
  assert.deepEqual(detectDueRecapPeriods(at('2026-12-15T17:00:00.000Z')), []);
});

test('EDT: the daily slot is 15:00Z (11:00 EDT); the old 16:00Z slot posts nothing', () => {
  assert.deepEqual(detectDueRecapPeriods(at('2026-06-10T15:00:00.000Z')), ['daily']);
  assert.deepEqual(detectDueRecapPeriods(at('2026-06-10T16:00:00.000Z')), []);
});

test('Monday: the daily posts at 11:00 ET and the weekly separately at 18:00 ET', () => {
  // 2026-12-14 is a Monday (EST), not the first Monday of the month.
  assert.deepEqual(detectDueRecapPeriods(at('2026-12-14T16:00:00.000Z')), ['daily']);
  assert.deepEqual(detectDueRecapPeriods(at('2026-12-14T23:00:00.000Z')), ['weekly']);
  // Monday under EDT: 2026-06-08.
  assert.deepEqual(detectDueRecapPeriods(at('2026-06-08T15:00:00.000Z')), ['daily']);
  assert.deepEqual(detectDueRecapPeriods(at('2026-06-08T22:00:00.000Z')), ['weekly']);
  // Weekly never fires on another weekday.
  assert.deepEqual(detectDueRecapPeriods(at('2026-12-15T23:00:00.000Z')), []);
});

test('first Monday of a month: daily at 11:00, weekly at 18:00 and monthly at 20:00 ET, no combined post', () => {
  // 2027-02-01 is a Monday and the 1st (EST).
  assert.deepEqual(detectDueRecapPeriods(at('2027-02-01T16:00:00.000Z')), ['daily']);
  assert.deepEqual(detectDueRecapPeriods(at('2027-02-01T23:00:00.000Z')), ['weekly']);
  assert.deepEqual(detectDueRecapPeriods(at('2027-02-02T01:00:00.000Z')), ['monthly']);
});

test('the monthly waits for the first Monday and still covers the month that closed on the 1st', () => {
  // 2027-01-01 is a Friday (EST), so the first Monday is the 4th.
  assert.deepEqual(detectDueRecapPeriods(at('2027-01-01T16:00:00.000Z')), ['daily']);
  assert.deepEqual(detectDueRecapPeriods(at('2027-01-02T01:00:00.000Z')), []);
  assert.deepEqual(detectDueRecapPeriods(at('2027-01-05T01:00:00.000Z')), ['monthly']);
  assert.deepEqual(detectDueRecapPeriods(at('2027-01-12T01:00:00.000Z')), [], 'not the second Monday');
  // EDT: Apr 5, 2027. The latest it can be is the 7th: Jun 7, 2027.
  assert.deepEqual(detectDueRecapPeriods(at('2027-04-06T00:00:00.000Z')), ['monthly']);
  assert.deepEqual(detectDueRecapPeriods(at('2027-06-08T00:00:00.000Z')), ['monthly']);

  assert.deepEqual(getRecapWindow('daily', at('2027-01-01T16:00:00.000Z')), {
    startsAt: '2026-12-31T16:00:00.000Z',
    endsAt: '2027-01-01T16:00:00.000Z',
    label: 'Daily Recap - Dec 31',
  });
  // Posting days later doesn't move the window: it still closes at 11:00 ET on the 1st.
  assert.deepEqual(getRecapWindow('monthly', at('2027-01-05T01:00:00.000Z')), {
    startsAt: '2026-12-01T16:00:00.000Z',
    endsAt: '2027-01-01T16:00:00.000Z',
    label: 'Monthly Recap - Dec 2026',
  });
});

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

test('EST daily window: previous 11:00 EST to today 11:00 EST, labelled with the ET day', () => {
  assert.deepEqual(getRecapWindow('daily', at('2026-12-15T16:00:00.000Z')), {
    startsAt: '2026-12-14T16:00:00.000Z',
    endsAt: '2026-12-15T16:00:00.000Z',
    label: 'Daily Recap - Dec 14',
  });
  // One minute before the boundary the window is still the previous one.
  assert.equal(
    getRecapWindow('daily', at('2026-12-15T15:59:00.000Z')).endsAt,
    '2026-12-14T16:00:00.000Z',
  );
});

test('EDT daily window: previous 11:00 EDT to today 11:00 EDT', () => {
  assert.deepEqual(getRecapWindow('daily', at('2026-06-10T15:00:00.000Z')), {
    startsAt: '2026-06-09T15:00:00.000Z',
    endsAt: '2026-06-10T15:00:00.000Z',
    label: 'Daily Recap - Jun 9',
  });
});

test('DST start (Sun 2027-03-14): the daily fires at 11:00 EDT (15:00Z) and its window is 23 hours', () => {
  assert.deepEqual(detectDueRecapPeriods(at('2027-03-14T15:00:00.000Z')), ['daily']);
  assert.deepEqual(detectDueRecapPeriods(at('2027-03-14T16:00:00.000Z')), []);
  // Saturday 11:00 EST (16:00Z) -> Sunday 11:00 EDT (15:00Z).
  assert.deepEqual(getRecapWindow('daily', at('2027-03-14T15:00:00.000Z')), {
    startsAt: '2027-03-13T16:00:00.000Z',
    endsAt: '2027-03-14T15:00:00.000Z',
    label: 'Daily Recap - Mar 13',
  });
  // The next day is a normal 24-hour EDT window.
  assert.deepEqual(getRecapWindow('daily', at('2027-03-15T15:00:00.000Z')), {
    startsAt: '2027-03-14T15:00:00.000Z',
    endsAt: '2027-03-15T15:00:00.000Z',
    label: 'Daily Recap - Mar 14',
  });
  // Monday after the change: the weekly fires at 18:00 EDT (22:00Z) and spans the change.
  assert.deepEqual(detectDueRecapPeriods(at('2027-03-15T22:00:00.000Z')), ['weekly']);
  assert.deepEqual(getRecapWindow('weekly', at('2027-03-15T22:00:00.000Z')), {
    startsAt: '2027-03-08T16:00:00.000Z',
    endsAt: '2027-03-15T15:00:00.000Z',
    label: 'Weekly Recap - Mar 8-Mar 14',
  });
});

test('DST end (Sun 2026-11-01): the daily fires at 11:00 EST (16:00Z), the monthly on Monday at 20:00 EST; the daily window is 25 hours', () => {
  assert.deepEqual(detectDueRecapPeriods(at('2026-11-01T16:00:00.000Z')), ['daily']);
  assert.deepEqual(detectDueRecapPeriods(at('2026-11-03T01:00:00.000Z')), ['monthly']);
  assert.deepEqual(detectDueRecapPeriods(at('2026-11-01T15:00:00.000Z')), []);
  // Saturday 11:00 EDT (15:00Z) -> Sunday 11:00 EST (16:00Z).
  assert.deepEqual(getRecapWindow('daily', at('2026-11-01T16:00:00.000Z')), {
    startsAt: '2026-10-31T15:00:00.000Z',
    endsAt: '2026-11-01T16:00:00.000Z',
    label: 'Daily Recap - Oct 31',
  });
  assert.deepEqual(getRecapWindow('monthly', at('2026-11-01T16:00:00.000Z')), {
    startsAt: '2026-10-01T15:00:00.000Z',
    endsAt: '2026-11-01T16:00:00.000Z',
    label: 'Monthly Recap - Oct 2026',
  });
  // Monday after: the weekly fires at 18:00 EST (23:00Z).
  assert.deepEqual(detectDueRecapPeriods(at('2026-11-02T23:00:00.000Z')), ['weekly']);
  assert.deepEqual(detectDueRecapPeriods(at('2026-11-02T22:00:00.000Z')), []);
});

test('the weekly window is exactly the union of that week\'s seven daily windows (EST, EDT and both DST weeks)', () => {
  for (const mondayEleven of [
    '2026-12-14T16:00:00.000Z', // EST
    '2026-06-15T15:00:00.000Z', // EDT
    '2027-03-15T15:00:00.000Z', // week containing DST start
    '2026-11-02T16:00:00.000Z', // week containing DST end
  ]) {
    const weekly = getRecapWindow('weekly', at(mondayEleven));
    const dailies: Array<{ startsAt: string; endsAt: string }> = [];
    let cursor = weekly.endsAt;
    for (let i = 0; i < 7; i++) {
      const daily = getRecapWindow('daily', at(cursor));
      assert.equal(daily.endsAt, cursor, `daily ${i} ends at the cursor (${mondayEleven})`);
      dailies.unshift(daily);
      cursor = daily.startsAt;
    }
    assert.equal(dailies[0]!.startsAt, weekly.startsAt, `no gap at the week start (${mondayEleven})`);
    for (let i = 1; i < 7; i++) {
      assert.equal(dailies[i]!.startsAt, dailies[i - 1]!.endsAt, 'dailies are contiguous: no gap, no overlap');
    }
  }
});

test('weekly window posted Monday 18:00 ET ends at that Monday 11:00 ET', () => {
  assert.deepEqual(getRecapWindow('weekly', at('2026-12-14T23:00:00.000Z')), {
    startsAt: '2026-12-07T16:00:00.000Z',
    endsAt: '2026-12-14T16:00:00.000Z',
    label: 'Weekly Recap - Dec 7-Dec 13',
  });
});

test('a settlement at 23:30 ET lands in the next morning\'s daily, not the one already posted', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // Tue 2026-12-15 23:30 EST = 2026-12-16T04:30Z.
  await settle(repositories, 'Late game Over 41.5', '2026-12-16T04:30:00.000Z');
  // Under the old UTC-midnight boundary this would have been Dec 16's settlement;
  // under EDT the same wall clock is 03:30Z, checked below too.
  await settle(repositories, 'EDT late game', '2026-06-10T03:30:00.000Z');

  assert.deepEqual(await selectionsIn(repositories, 'daily', at('2026-12-15T16:00:00.000Z')), []);
  assert.deepEqual(
    await selectionsIn(repositories, 'daily', at('2026-12-16T16:00:00.000Z')),
    ['Late game Over 41.5'],
  );
  assert.equal(getRecapWindow('daily', at('2026-12-16T16:00:00.000Z')).label, 'Daily Recap - Dec 15');

  assert.deepEqual(
    await selectionsIn(repositories, 'daily', at('2026-06-10T15:00:00.000Z')),
    ['EDT late game'],
  );
});

test('a settlement recorded before the 11:00 ET post is in that post; one at 11:00 ET exactly is in the next', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await settle(repositories, 'Before post', '2026-12-16T15:59:59.000Z');
  await settle(repositories, 'At boundary', '2026-12-16T16:00:00.000Z');
  assert.deepEqual(
    await selectionsIn(repositories, 'daily', at('2026-12-16T16:00:00.000Z')),
    ['Before post'],
  );
  assert.deepEqual(
    await selectionsIn(repositories, 'daily', at('2026-12-17T16:00:00.000Z')),
    ['At boundary'],
  );
});

// ---------------------------------------------------------------------------
// Scheduler ticks and catch-up
// ---------------------------------------------------------------------------

test('a Monday run of ticks records the daily at 11:00 ET and the weekly at 18:00 ET', async () => {
  resetRecapSchedulerStateForTests();
  const repositories = createInMemoryRepositoryBundle();
  // Steady state: the previous ET windows are already recorded.
  await seedRun(repositories, 'daily', '2026-12-13T16:00:00.000Z');
  await seedRun(repositories, 'weekly', '2026-12-07T16:00:00.000Z');

  // Mon 2026-12-14, 10:00 to 19:00 EST.
  await runTicks(repositories, '2026-12-14T15:00:00.000Z', '2026-12-15T00:00:00.000Z');
  resetRecapSchedulerStateForTests();

  assert.deepEqual(
    (await recordedWindows(repositories, 'daily')).map((w) => w.endsAt),
    ['2026-12-13T16:00:00.000Z', '2026-12-14T16:00:00.000Z'],
  );
  assert.deepEqual(await recordedWindows(repositories, 'weekly'), [
    { startsAt: undefined, endsAt: '2026-12-07T16:00:00.000Z' },
    { startsAt: '2026-12-07T16:00:00.000Z', endsAt: '2026-12-14T16:00:00.000Z' },
  ]);
  assert.deepEqual(await recordedWindows(repositories, 'monthly'), []);
});

test('findLatestTriggerForPeriod returns the latest ET post slot at or before now', () => {
  // Tue 2026-12-15 10:00 EST: today\'s daily has not fired yet.
  const now = at('2026-12-15T15:00:00.000Z');
  assert.equal(findLatestTriggerForPeriod('daily', now).toISOString(), '2026-12-14T16:00:00.000Z');
  assert.equal(findLatestTriggerForPeriod('weekly', now).toISOString(), '2026-12-14T23:00:00.000Z');
  assert.equal(findLatestTriggerForPeriod('monthly', now).toISOString(), '2026-12-08T01:00:00.000Z');
  // Mon 2026-12-14 17:59 EST: the weekly has not fired yet, so the latest is last Monday.
  assert.equal(
    findLatestTriggerForPeriod('weekly', at('2026-12-14T22:59:00.000Z')).toISOString(),
    '2026-12-07T23:00:00.000Z',
  );
  // EDT.
  assert.equal(
    findLatestTriggerForPeriod('daily', at('2026-06-10T15:00:00.000Z')).toISOString(),
    '2026-06-10T15:00:00.000Z',
  );
  // On a DST day the slot is still 11:00 local.
  assert.equal(
    findLatestTriggerForPeriod('daily', at('2027-03-14T20:00:00.000Z')).toISOString(),
    easternWallTimeToUtc({ year: 2027, month: 3, day: 14 }, 11).toISOString(),
  );
});

test('missed-run catch-up: after a restart that missed the 11:00 ET daily, the latest daily is posted once', async () => {
  resetRecapSchedulerStateForTests();
  const repositories = createInMemoryRepositoryBundle();
  await seedRun(repositories, 'daily', '2026-12-14T16:00:00.000Z');
  await seedRun(repositories, 'weekly', '2026-12-14T16:00:00.000Z');
  await seedRun(repositories, 'monthly', '2026-12-01T16:00:00.000Z');

  // Process down across Tue 11:00 EST; restarts at 13:30 EST.
  const lines: Array<Record<string, unknown>> = [];
  await checkForMissedRecapsForTests(repositories, quietLogger(lines), () => at('2026-12-15T18:30:00.000Z'));
  resetRecapSchedulerStateForTests();
  // A second restart the same day posts nothing more.
  await checkForMissedRecapsForTests(repositories, quietLogger(lines), () => at('2026-12-15T19:30:00.000Z'));
  resetRecapSchedulerStateForTests();

  assert.deepEqual(
    (await recordedWindows(repositories, 'daily')).map((w) => w.endsAt),
    ['2026-12-14T16:00:00.000Z', '2026-12-15T16:00:00.000Z'],
  );
  assert.equal((await recordedWindows(repositories, 'weekly')).length, 1);
  assert.equal((await recordedWindows(repositories, 'monthly')).length, 1);
  assert.equal(lines.filter((line) => line['event'] === 'catchup.posted').length, 1);
});

// ---------------------------------------------------------------------------
// UTC -> ET transition (first run after deploy)
// ---------------------------------------------------------------------------

/**
 * What the deployed UTC scheduler (a6c561b5a) will have recorded by Monday
 * 2026-12-14 16:00Z: the Sun Dec 13 daily (UTC day Dec 12), the Mon Dec 14
 * weekly (UTC week Dec 7-13) and the Dec 1 monthly (UTC November). No Monday
 * daily: the old schedule had none.
 */
async function seedUtcEraRuns(repositories: Repositories) {
  await seedRun(repositories, 'daily', '2026-12-12T00:00:00.000Z');
  await seedRun(repositories, 'daily', '2026-12-13T00:00:00.000Z');
  await seedRun(repositories, 'weekly', '2026-12-07T00:00:00.000Z');
  await seedRun(repositories, 'weekly', '2026-12-14T00:00:00.000Z');
  await seedRun(repositories, 'monthly', '2026-12-01T00:00:00.000Z');
}

test('transition: catch-up at deploy never re-posts a window the UTC scheduler already covered', async () => {
  resetRecapSchedulerStateForTests();
  const repositories = createInMemoryRepositoryBundle();
  await seedUtcEraRuns(repositories);

  // Deploy Mon 2026-12-14 15:00 EST (20:00Z): after the old 16:00Z weekly, before 18:00 ET.
  const lines: Array<Record<string, unknown>> = [];
  await checkForMissedRecapsForTests(repositories, quietLogger(lines), () => at('2026-12-14T20:00:00.000Z'));
  resetRecapSchedulerStateForTests();

  // Weekly (latest slot Mon Dec 7 18:00 ET) and monthly (Dec 1 20:00 ET) are covered by UTC-era posts.
  const skips = lines.filter((line) => line['event'] === 'catchup.db_dedup_skip');
  assert.deepEqual(
    skips.map((line) => [line['period'], line['reason']]).sort(),
    [
      ['monthly', 'overlaps_utc_era_post'],
      ['weekly', 'covered_by_earlier_post'],
    ],
  );
  assert.equal((await recordedWindows(repositories, 'weekly')).length, 2);
  assert.equal((await recordedWindows(repositories, 'monthly')).length, 1);

  // Daily: the UTC era never posted Sunday (UTC Dec 13). The catch-up posts the
  // Monday 11:00 ET daily, bridged back to where the last UTC daily ended.
  const daily = await recordedWindows(repositories, 'daily');
  assert.deepEqual(daily.at(-1), {
    startsAt: '2026-12-13T00:00:00.000Z',
    endsAt: '2026-12-14T16:00:00.000Z',
  });
});

test('transition: the first post of each period after deploy continues exactly where the UTC era stopped', async () => {
  resetRecapSchedulerStateForTests();
  const repositories = createInMemoryRepositoryBundle();
  await seedUtcEraRuns(repositories);

  // Deploy Mon 2026-12-14 20:00Z; startup catch-up, then ticks to Mon Jan 4 20:30 EST.
  await checkForMissedRecapsForTests(repositories, quietLogger(), () => at('2026-12-14T20:00:00.000Z'));
  await runTicks(repositories, '2026-12-14T20:01:00.000Z', '2026-12-15T17:00:00.000Z');
  await runTicks(repositories, '2026-12-21T15:00:00.000Z', '2026-12-22T00:00:00.000Z');
  await runTicks(repositories, '2027-01-05T00:30:00.000Z', '2027-01-05T01:30:00.000Z');
  resetRecapSchedulerStateForTests();

  const daily = await recordedWindows(repositories, 'daily');
  const weekly = await recordedWindows(repositories, 'weekly');
  const monthly = await recordedWindows(repositories, 'monthly');

  // Daily: UTC era ended at Dec 13 00:00Z -> bridged Monday daily -> normal Tuesday daily.
  assert.deepEqual(daily.slice(2, 4), [
    { startsAt: '2026-12-13T00:00:00.000Z', endsAt: '2026-12-14T16:00:00.000Z' },
    { startsAt: '2026-12-14T16:00:00.000Z', endsAt: '2026-12-15T16:00:00.000Z' },
  ]);

  // Weekly: Mon Dec 14 18:00 ET is skipped (the 16:00Z UTC weekly already covered
  // Dec 7-13 UTC); Mon Dec 21 18:00 ET covers from the UTC weekly's end. One weekly
  // post per Monday, nothing double counted, nothing dropped.
  assert.deepEqual(weekly.slice(2), [
    { startsAt: '2026-12-14T00:00:00.000Z', endsAt: '2026-12-21T16:00:00.000Z' },
  ]);

  // Monthly: Jan 4 covers from the UTC monthly's end (Dec 1 00:00Z).
  assert.deepEqual(monthly.slice(1), [
    { startsAt: '2026-12-01T00:00:00.000Z', endsAt: '2027-01-01T16:00:00.000Z' },
  ]);
});

test('transition: no settlement is counted twice or dropped across the UTC -> ET cutover', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedUtcEraRuns(repositories);
  // Sat Dec 12 18:00 EST (23:00Z): UTC day Dec 12, already in the Sun Dec 13 UTC daily.
  await settle(repositories, 'already-posted-saturday', '2026-12-12T23:00:00.000Z');
  // Sat Dec 12 20:30 EST (01:30Z Dec 13): UTC day Dec 13, which the old schedule never posted.
  await settle(repositories, 'saturday-night', '2026-12-13T01:30:00.000Z');
  // Sun Dec 13 23:30 EST (04:30Z Dec 14): Sunday night game.
  await settle(repositories, 'sunday-night', '2026-12-14T04:30:00.000Z');
  // Mon Dec 14 10:30 EST: settled before the Monday 11:00 ET post.
  await settle(repositories, 'monday-morning', '2026-12-14T15:30:00.000Z');

  const trigger = at('2026-12-14T16:00:00.000Z');
  const plan = await resolveRecapPostPlan(repositories, 'daily', trigger);
  assert.equal(plan.kind, 'post');
  assert.ok(plan.kind === 'post');
  assert.equal(plan.bridgedFrom, '2026-12-13T16:00:00.000Z');
  assert.equal(plan.window.label, 'Daily Recap - Dec 12-Dec 13');
  assert.deepEqual(await selectionsIn(repositories, 'daily', trigger, plan.window), [
    'monday-morning',
    'saturday-night',
    'sunday-night',
  ]);
});

test('transition rules stop once an ET window is recorded (steady state uses exact keys)', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedUtcEraRuns(repositories);
  await seedRun(repositories, 'daily', '2026-12-14T16:00:00.000Z');

  const next = await resolveRecapPostPlan(repositories, 'daily', at('2026-12-15T16:00:00.000Z'));
  assert.deepEqual(next, { kind: 'post', window: getRecapWindow('daily', at('2026-12-15T16:00:00.000Z')) });

  const again = await resolveRecapPostPlan(repositories, 'daily', at('2026-12-14T16:00:00.000Z'));
  assert.deepEqual(again, {
    kind: 'skip',
    reason: 'already_posted',
    postedWindowEndsAt: '2026-12-14T16:00:00.000Z',
  });
});

test('per-pick settlement recap rows (same run_type, no period) do not hide the scheduled rows', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedUtcEraRuns(repositories);
  for (let i = 0; i < 120; i++) {
    const run = await repositories.runs.startRun({
      runType: 'recap.post',
      actor: 'grading-service',
      details: { recapKind: 'settlement-pick', pickId: `pick-${i}`, posted: true },
    });
    await repositories.runs.completeRun({
      runId: run.id,
      status: 'succeeded',
      details: { recapKind: 'settlement-pick', pickId: `pick-${i}`, posted: true },
    });
  }

  const daily = await resolveRecapPostPlan(repositories, 'daily', at('2026-12-14T16:00:00.000Z'));
  assert.ok(daily.kind === 'post');
  assert.equal(daily.window.startsAt, '2026-12-13T00:00:00.000Z');

  const monthly = await resolveRecapPostPlan(repositories, 'monthly', at('2026-12-01T16:00:00.000Z'));
  assert.equal(monthly.kind, 'skip');
});

test('an old UTC-era post far in the past does not stretch a window (bridge is bounded to one window length)', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedRun(repositories, 'daily', '2026-12-01T00:00:00.000Z');
  const plan = await resolveRecapPostPlan(repositories, 'daily', at('2026-12-15T16:00:00.000Z'));
  assert.deepEqual(plan, { kind: 'post', window: getRecapWindow('daily', at('2026-12-15T16:00:00.000Z')) });
});

// ---------------------------------------------------------------------------
// Owner case, 2026-12-13/14, and the missed UTC-era weekly (Dec 7-13)
// ---------------------------------------------------------------------------

/** Run `body` with live posting enabled and Discord replaced by a recorder. */
async function withRecordedDiscord(body: (posts: Array<{ title: string; text: string }>) => Promise<void>) {
  const names = ['DISCORD_BOT_TOKEN', 'RECAP_DRY_RUN', 'UNIT_TALK_DISCORD_TARGET_MAP'] as const;
  const previous = names.map((name) => [name, process.env[name]] as const);
  const previousFetch = globalThis.fetch;
  const posts: Array<{ title: string; text: string }> = [];
  process.env.DISCORD_BOT_TOKEN = 'fixture-token';
  process.env.RECAP_DRY_RUN = 'false';
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = JSON.stringify({ 'discord:recaps': '100000000000000001' });
  globalThis.fetch = async (_input, init) => {
    const text = String(init?.body);
    const payload = JSON.parse(text) as { embeds: Array<{ title: string }> };
    posts.push({ title: payload.embeds[0]!.title, text });
    return new Response(JSON.stringify({ id: `message-${posts.length}` }), { status: 200 });
  };
  resetRecapSchedulerStateForTests();
  try {
    await body(posts);
  } finally {
    resetRecapSchedulerStateForTests();
    globalThis.fetch = previousFetch;
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const SUNDAY_0002_ET = '2026-12-13T05:02:00.000Z';
const SUNDAY_EVENING_ET = '2026-12-14T01:15:00.000Z'; // 20:15 ET Sunday

test('owner case: settled 00:02 ET Sunday posts in Sunday\'s daily, Sunday evening in Monday\'s daily, weekly separate', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedRun(repositories, 'daily', '2026-12-12T16:00:00.000Z');
  await seedRun(repositories, 'weekly', '2026-12-07T16:00:00.000Z');
  await settle(repositories, 'SUN-0002', SUNDAY_0002_ET);
  await settle(repositories, 'SUN-EVENING', SUNDAY_EVENING_ET);

  await withRecordedDiscord(async (posts) => {
    await runTicks(repositories, '2026-12-13T15:55:00.000Z', '2026-12-13T16:05:00.000Z');
    assert.deepEqual(posts.map((post) => post.title), ['Daily Recap - Dec 12']);
    assert.ok(posts[0]!.text.includes('SUN-0002'));
    assert.ok(!posts[0]!.text.includes('SUN-EVENING'));

    await runTicks(repositories, '2026-12-14T15:55:00.000Z', '2026-12-14T16:05:00.000Z');
    assert.deepEqual(posts.slice(1).map((post) => post.title), ['Daily Recap - Dec 13']);
    assert.ok(posts[1]!.text.includes('SUN-EVENING'));
    assert.ok(!posts[1]!.text.includes('SUN-0002'));

    await runTicks(repositories, '2026-12-14T22:55:00.000Z', '2026-12-14T23:05:00.000Z');
    assert.deepEqual(posts.slice(2).map((post) => post.title), ['Weekly Recap - Dec 7-Dec 13']);
    assert.ok(posts[2]!.text.includes('SUN-0002') && posts[2]!.text.includes('SUN-EVENING'));
  });
});

/** Deploy Wed 2026-12-16 15:00 ET, with both picks settled in the missed week. */
const DEPLOY = at('2026-12-16T20:00:00.000Z');
async function missedWeekly() {
  const repositories = createInMemoryRepositoryBundle();
  await seedRun(repositories, 'weekly', '2026-12-07T00:00:00.000Z');
  await seedRun(repositories, 'daily', '2026-12-16T00:00:00.000Z');
  await seedRun(repositories, 'monthly', '2026-12-01T00:00:00.000Z');
  await settle(repositories, 'SUN-0002', SUNDAY_0002_ET);
  await settle(repositories, 'SUN-LATER', '2026-12-13T22:00:00.000Z');
  return repositories;
}

test('missed weekly never posted: the startup catch-up posts it once, and a second start posts nothing', async () => {
  const repositories = await missedWeekly();
  await withRecordedDiscord(async (posts) => {
    await checkForMissedRecapsForTests(repositories, quietLogger(), () => DEPLOY);
    resetRecapSchedulerStateForTests();
    await checkForMissedRecapsForTests(repositories, quietLogger(), () => DEPLOY);
    assert.equal(posts.length, 1);
    assert.ok(posts[0]!.title.startsWith('Weekly Recap - '));
    assert.ok(posts[0]!.text.includes('SUN-0002') && posts[0]!.text.includes('SUN-LATER'));
  });
  assert.deepEqual((await recordedWindows(repositories, 'weekly')).at(-1), {
    startsAt: '2026-12-07T00:00:00.000Z',
    endsAt: '2026-12-14T16:00:00.000Z',
  });
});

test('missed weekly already posted and recorded by the UTC scheduler: the catch-up posts nothing', async () => {
  const repositories = await missedWeekly();
  await seedRun(repositories, 'weekly', '2026-12-14T00:00:00.000Z');
  await withRecordedDiscord(async (posts) => {
    await checkForMissedRecapsForTests(repositories, quietLogger(), () => DEPLOY);
    assert.deepEqual(posts, []);
  });
  assert.equal((await recordedWindows(repositories, 'weekly')).length, 2);
});

for (const [state, reposts] of [['sent', 0], ['unresolved', 0], ['failed', 1]] as const) {
  test(`missed weekly with a UTC-era outbox row (${state}) and no run row: ${reposts} new post(s)`, async () => {
    const repositories = await missedWeekly();
    const [settlement] = await repositories.settlements.listRecent(1);
    const row = await repositories.outbox.enqueue({
      pickId: settlement!.pick_id,
      target: 'discord:recaps',
      idempotencyKey: buildRecapIdempotencyKey('weekly', 'discord:recaps', '2026-12-14T00:00:00.000Z'),
      payload: {},
    });
    if (state === 'sent') await repositories.outbox.markSent(row.id);
    if (state === 'failed') await repositories.outbox.markDeadLetter(row.id, 'HTTP 403');

    await withRecordedDiscord(async (posts) => {
      await checkForMissedRecapsForTests(repositories, quietLogger(), () => DEPLOY);
      assert.equal(posts.length, reposts);
    });

    // The next weekly still starts where the UTC-era post ended: no 16-hour hole.
    if (reposts === 0) {
      const next = await resolveRecapPostPlan(repositories, 'weekly', at('2026-12-21T23:00:00.000Z'));
      assert.ok(next.kind === 'post');
      assert.equal(next.window.startsAt, '2026-12-14T00:00:00.000Z');
    }
  });
}

test('a retryable failed UTC-era attempt (pending with a recorded error) does not count as posted', async () => {
  const repositories = await missedWeekly();
  const [settlement] = await repositories.settlements.listRecent(1);
  const row = await repositories.outbox.enqueue({
    pickId: settlement!.pick_id,
    target: 'discord:recaps',
    idempotencyKey: buildRecapIdempotencyKey('weekly', 'discord:recaps', '2026-12-14T00:00:00.000Z'),
    payload: {},
  });
  await repositories.outbox.markFailed(row.id, 'HTTP 503');
  const plan = await resolveRecapPostPlan(repositories, 'weekly', at('2026-12-14T23:00:00.000Z'));
  assert.ok(plan.kind === 'post');
  assert.equal(plan.window.startsAt, '2026-12-07T00:00:00.000Z');
});

// ---------------------------------------------------------------------------
// Delivery stop: a window that comes due while the stop is on is skipped for
// good (PM ruling, 2026-12-15). Uses authorized human-capper picks, the only
// picks the stop applies to.
// ---------------------------------------------------------------------------

const HUMAN_CAPPER_METADATA = {
  deliveryAuthorization: {
    version: humanCapperDeliveryAuthorizationVersion,
    decision: 'authorized',
    capperId: 'griff843',
    authority: 'server-allowlist',
    allowlistSource: 'UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST',
    decidedAt: '2026-12-12T20:00:00.000Z',
  },
};

async function setSwitches(repositories: Repositories, killed: boolean) {
  for (const target of [humanDeliveryTargets[0], humanCapperRecapControl]) {
    await repositories.killSwitch!.setKilled({ target, killed, actor: 'test:recap-et' });
  }
}

async function missedHumanWeekly() {
  const repositories = createInMemoryRepositoryBundle();
  await seedRun(repositories, 'weekly', '2026-12-07T00:00:00.000Z');
  await seedRun(repositories, 'daily', '2026-12-16T00:00:00.000Z');
  await seedRun(repositories, 'monthly', '2026-12-01T00:00:00.000Z');
  await settle(repositories, 'SUN-0002', SUNDAY_0002_ET, HUMAN_CAPPER_METADATA);
  await settle(repositories, 'SUN-LATER', '2026-12-13T22:00:00.000Z', HUMAN_CAPPER_METADATA);
  return repositories;
}

async function weeklyRunDetails(repositories: Repositories) {
  return (await repositories.runs.listByType('recap.post', 100))
    .map((run) => run.details as Record<string, unknown>)
    .filter((details) => details['period'] === 'weekly' && details['windowEndsAt'] === '2026-12-14T16:00:00.000Z');
}

test('switches off at deploy, then on, then a restart: the missed weekly is never posted', async () => {
  const repositories = await missedHumanWeekly();
  await setSwitches(repositories, true);
  const lines: Array<Record<string, unknown>> = [];
  await withRecordedDiscord(async (posts) => {
    await checkForMissedRecapsForTests(repositories, quietLogger(lines), () => DEPLOY);
    const recorded = await weeklyRunDetails(repositories);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]!['outcome'], 'skipped_delivery_stop');
    assert.equal(recorded[0]!['excludedByDeliveryStop'], 2);
    const warned = lines.find((line) => line['event'] === 'catchup.picks_excluded_by_delivery_stop');
    assert.equal(warned?.['excludedByDeliveryStop'], 2);

    await setSwitches(repositories, false);
    resetRecapSchedulerStateForTests();
    await checkForMissedRecapsForTests(repositories, quietLogger(), () => at('2026-12-16T21:00:00.000Z'));
    assert.deepEqual(posts, []);
  });
  assert.equal((await weeklyRunDetails(repositories)).length, 1);
});

test('control: the same missed weekly does post when both switches are already on at the first start', async () => {
  const repositories = await missedHumanWeekly();
  await setSwitches(repositories, false);
  await withRecordedDiscord(async (posts) => {
    await checkForMissedRecapsForTests(repositories, quietLogger(), () => DEPLOY);
    assert.equal(posts.length, 1);
  });
  assert.equal((await weeklyRunDetails(repositories))[0]!['outcome'], 'posted');
});

test('a quiet window is recorded as no_settled_picks, distinct from a stopped one', async () => {
  const repositories = createInMemoryRepositoryBundle();
  resetRecapSchedulerStateForTests();
  await seedRun(repositories, 'daily', '2026-12-14T16:00:00.000Z');
  const lines = await runTicks(repositories, '2026-12-15T16:00:00.000Z', '2026-12-15T16:01:00.000Z');
  resetRecapSchedulerStateForTests();
  const details = (await repositories.runs.listByType('recap.post', 100))
    .map((run) => run.details as Record<string, unknown>)
    .find((d) => d['windowEndsAt'] === '2026-12-15T16:00:00.000Z');
  assert.equal(details?.['outcome'], 'no_settled_picks');
  assert.ok(!('excludedByDeliveryStop' in details!));
  assert.ok(!lines.some((line) => String(line['event']).includes('delivery_stop')));
});

test('channel unset: nothing is posted or recorded, and the next start retries once it is set', async () => {
  const repositories = await missedHumanWeekly();
  await setSwitches(repositories, false);
  await withRecordedDiscord(async (posts) => {
    process.env.UNIT_TALK_DISCORD_TARGET_MAP = '{}';
    const lines: Array<Record<string, unknown>> = [];
    await checkForMissedRecapsForTests(repositories, quietLogger(lines), () => DEPLOY);
    assert.deepEqual(posts, []);
    assert.deepEqual(await weeklyRunDetails(repositories), []);
    assert.equal(
      lines.find((line) => line['event'] === 'catchup.post_failed')?.['reason'],
      'channel target could not be resolved',
    );

    process.env.UNIT_TALK_DISCORD_TARGET_MAP = JSON.stringify({ 'discord:recaps': '100000000000000001' });
    resetRecapSchedulerStateForTests();
    await checkForMissedRecapsForTests(repositories, quietLogger(), () => DEPLOY);
    assert.equal(posts.length, 1);
  });
});

test('already recorded as empty by a restart of the old code: posts nothing, even with both switches on', async () => {
  const repositories = await missedHumanWeekly();
  await setSwitches(repositories, false);
  await seedRun(repositories, 'weekly', '2026-12-14T00:00:00.000Z');
  await withRecordedDiscord(async (posts) => {
    await checkForMissedRecapsForTests(repositories, quietLogger(), () => DEPLOY);
    assert.deepEqual(posts, []);
  });
});

test('end-to-end timing: restart just before and just after 11:00 ET each give exactly one daily', async () => {
  for (const [label, restart] of [
    ['before', '2026-12-17T15:58:00.000Z'],
    ['after', '2026-12-17T16:02:00.000Z'],
  ] as const) {
    const repositories = createInMemoryRepositoryBundle();
    for (const [period, end] of [
      ['daily', '2026-12-16T16:00:00.000Z'],
      ['weekly', '2026-12-14T16:00:00.000Z'],
      ['monthly', '2026-12-01T16:00:00.000Z'],
    ] as const) await seedRun(repositories, period, end);
    await setSwitches(repositories, false);
    await settle(repositories, 'E2E-PICK', '2026-12-17T02:00:00.000Z', HUMAN_CAPPER_METADATA);
    await withRecordedDiscord(async (posts) => {
      await checkForMissedRecapsForTests(repositories, quietLogger(), () => at(restart));
      await runTicks(repositories, restart, '2026-12-17T16:10:00.000Z');
      assert.equal(posts.length, 1, label);
      assert.equal(posts[0]!.title, 'Daily Recap - Dec 16', label);
      assert.ok(posts[0]!.text.includes('E2E-PICK'), label);
    });
  }
});

test('every recap failure logs the period, the window and the cause', async () => {
  const cases: Array<{
    name: string;
    event: string;
    stage: string;
    cause: string;
    arrange: (repositories: Repositories) => void;
  }> = [
    {
      name: 'channel unset',
      event: 'tick.post_failed',
      stage: 'post',
      cause: 'channel target could not be resolved',
      arrange: () => { process.env.UNIT_TALK_DISCORD_TARGET_MAP = '{}'; },
    },
    {
      name: 'Discord 5xx',
      event: 'tick.post_failed',
      stage: 'post',
      cause: 'HTTP 503',
      arrange: () => { globalThis.fetch = async () => new Response('', { status: 503 }); },
    },
    {
      name: 'network error',
      event: 'tick.post_failed',
      stage: 'post',
      cause: 'fetch failed (ECONNRESET)',
      arrange: () => {
        globalThis.fetch = async () => {
          throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
        };
      },
    },
    {
      name: 'invalid header error quoting the token',
      event: 'tick.post_failed',
      stage: 'post',
      cause: 'Bot [redacted] is an invalid header value',
      arrange: () => {
        globalThis.fetch = async () => {
          throw new TypeError('Bot fixture-token is an invalid header value');
        };
      },
    },
    {
      name: 'database error before posting',
      event: 'tick.period_error',
      stage: 'plan',
      cause: 'database unavailable',
      arrange: (repositories) => {
        repositories.runs.listByType = async () => { throw new Error('database unavailable'); };
      },
    },
    {
      name: 'database error after posting',
      event: 'tick.period_error',
      stage: 'record',
      cause: 'run insert failed',
      arrange: (repositories) => {
        repositories.runs.startRun = async () => { throw new Error('run insert failed'); };
      },
    },
  ];

  for (const failure of cases) {
    const repositories = createInMemoryRepositoryBundle();
    await seedRun(repositories, 'daily', '2026-12-16T16:00:00.000Z');
    await settle(repositories, 'FAILS', '2026-12-17T02:00:00.000Z');
    await withRecordedDiscord(async () => {
      failure.arrange(repositories);
      const errors: string[] = [];
      await checkAndPostRecapsForTests(
        repositories,
        { info: () => undefined, error: (message: string) => { errors.push(message); } },
        () => at('2026-12-17T16:00:00.000Z'),
      );
      assert.equal(errors.length, 1, failure.name);
      assert.ok(!errors[0]!.includes('fixture-token'), failure.name);
      const line = JSON.parse(errors[0]!) as Record<string, unknown>;
      assert.equal(line['event'], failure.event, failure.name);
      assert.equal(line['period'], 'daily', failure.name);
      assert.equal(line['windowStartsAt'], '2026-12-16T16:00:00.000Z', failure.name);
      assert.equal(line['windowEndsAt'], '2026-12-17T16:00:00.000Z', failure.name);
      assert.equal(line['stage'], failure.stage, failure.name);
      assert.equal(line['cause'], failure.cause, failure.name);
    });
  }
});

// ---------------------------------------------------------------------------
// Changeover with the delivery stop on (Codex review of PR #1935): the part of
// an ET window that the UTC-era post did not cover must not surface later.
// ---------------------------------------------------------------------------

async function changeoverDaily(lastWeekly = '2026-12-14T16:00:00.000Z') {
  const repositories = createInMemoryRepositoryBundle();
  await seedRun(repositories, 'daily', '2026-12-16T00:00:00.000Z');
  await seedRun(repositories, 'weekly', lastWeekly);
  await seedRun(repositories, 'monthly', '2026-12-01T16:00:00.000Z');
  await settle(repositories, 'TAIL-PICK', '2026-12-16T02:00:00.000Z', HUMAN_CAPPER_METADATA);
  await settle(repositories, 'NEW-PICK', '2026-12-17T02:00:00.000Z', HUMAN_CAPPER_METADATA);
  return repositories;
}

for (const stopOnAtDeploy of [true, false]) {
  test(`changeover daily, stop ${stopOnAtDeploy ? 'on' : 'off'} at deploy: picks already due are ${stopOnAtDeploy ? 'skipped for good' : 'carried by the next daily'}`, async () => {
    const repositories = await changeoverDaily();
    await setSwitches(repositories, stopOnAtDeploy);
    await withRecordedDiscord(async (posts) => {
      await checkForMissedRecapsForTests(repositories, quietLogger(), () => DEPLOY);
      assert.equal(posts.length, 0);
      const skipped = (await repositories.runs.listByType('recap.post', 100))
        .map((run) => run.details as Record<string, unknown>)
        .filter((details) => details['outcome'] === 'skipped_delivery_stop');
      assert.deepEqual(
        skipped.map((d) => [d['period'], d['windowStartsAt'], d['windowEndsAt'], d['excludedByDeliveryStop']]),
        stopOnAtDeploy
          ? [['daily', '2026-12-16T00:00:00.000Z', '2026-12-16T16:00:00.000Z', 1]]
          : [],
      );

      await setSwitches(repositories, false);
      resetRecapSchedulerStateForTests();
      await checkForMissedRecapsForTests(repositories, quietLogger(), () => at('2026-12-16T21:00:00.000Z'));
      await runTicks(repositories, '2026-12-17T15:58:00.000Z', '2026-12-17T16:02:00.000Z');
      assert.equal(posts.length, 1);
      assert.ok(posts[0]!.text.includes('NEW-PICK'));
      assert.equal(posts[0]!.text.includes('TAIL-PICK'), !stopOnAtDeploy);
    });
  });
}

test('changeover weekly, UTC weekly recorded and stop on at deploy: the next weekly does not reach back', async () => {
  const repositories = await changeoverDaily('2026-12-14T00:00:00.000Z');
  await settle(repositories, 'WEEKLY-TAIL', '2026-12-14T02:00:00.000Z', HUMAN_CAPPER_METADATA);
  await setSwitches(repositories, true);
  await withRecordedDiscord(async (posts) => {
    await checkForMissedRecapsForTests(repositories, quietLogger(), () => DEPLOY);
    await setSwitches(repositories, false);
    await runTicks(repositories, '2026-12-21T22:58:00.000Z', '2026-12-21T23:02:00.000Z');
    assert.equal(posts.length, 1);
    assert.ok(posts[0]!.title.startsWith('Weekly Recap'));
    assert.ok(!posts[0]!.text.includes('WEEKLY-TAIL'));
  });
});

test('changeover in dry-run records nothing', async () => {
  const repositories = await changeoverDaily();
  await setSwitches(repositories, true);
  await withRecordedDiscord(async () => {
    process.env.RECAP_DRY_RUN = 'true';
    const before = (await repositories.runs.listByType('recap.post', 100)).length;
    await checkForMissedRecapsForTests(repositories, quietLogger(), () => DEPLOY);
    assert.equal((await repositories.runs.listByType('recap.post', 100)).length, before);
  });
});

// Old production schedule: the daily fires at 16:00Z (11:00 EST), so before
// 11:00 ET on Wednesday the newest daily record is Tuesday's run.
for (const stopOnAtDeploy of [true, false]) {
  test(`deploy before 11:00 ET, stop ${stopOnAtDeploy ? 'on' : 'off'} at deploy: the first daily posts the same day`, async () => {
    const repositories = createInMemoryRepositoryBundle();
    await seedRun(repositories, 'daily', '2026-12-15T00:00:00.000Z');
    await seedRun(repositories, 'weekly', '2026-12-14T16:00:00.000Z');
    await seedRun(repositories, 'monthly', '2026-12-01T16:00:00.000Z');
    await settle(repositories, 'TAIL-PICK', '2026-12-15T02:00:00.000Z', HUMAN_CAPPER_METADATA);
    await settle(repositories, 'NEW-PICK', '2026-12-16T02:00:00.000Z', HUMAN_CAPPER_METADATA);
    await setSwitches(repositories, stopOnAtDeploy);
    await withRecordedDiscord(async (posts) => {
      await checkForMissedRecapsForTests(repositories, quietLogger(), () => at('2026-12-16T14:00:00.000Z'));
      assert.equal(posts.length, 0);
      await setSwitches(repositories, false);
      await runTicks(repositories, '2026-12-16T15:58:00.000Z', '2026-12-16T16:02:00.000Z');
      assert.equal(posts.length, 1);
      assert.ok(posts[0]!.text.includes('NEW-PICK'));
      assert.equal(posts[0]!.text.includes('TAIL-PICK'), !stopOnAtDeploy);
    });
  });
}

test('a dropped changeover window logs its pick count and times, including picks the stop does not cover, without pick contents', async () => {
  const repositories = await changeoverDaily();
  await settle(repositories, 'UNCOVERED-PICK', '2026-12-16T03:00:00.000Z');
  await setSwitches(repositories, true);
  await withRecordedDiscord(async (posts) => {
    const lines: Array<Record<string, unknown>> = [];
    await checkForMissedRecapsForTests(repositories, quietLogger(lines), () => DEPLOY);
    assert.equal(posts.length, 0);
    const dropped = lines.filter((line) => line['event'] === 'catchup.changeover_window_dropped');
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0]!['period'], 'daily');
    assert.equal(dropped[0]!['windowStartsAt'], '2026-12-16T00:00:00.000Z');
    assert.equal(dropped[0]!['windowEndsAt'], '2026-12-16T16:00:00.000Z');
    assert.equal(dropped[0]!['excludedByDeliveryStop'], 1);
    assert.equal(dropped[0]!['droppedPicks'], 2);
    assert.ok(!/TAIL-PICK|UNCOVERED-PICK/.test(JSON.stringify(dropped)));
  });
});

// WORK-2026121526: a recap holds a pick unless it was delivered and that place's switch is on.

const RECAP_AT = at('2026-12-16T16:00:00.000Z');

/** One pick delivered to each target, all settled in the daily window that ends at RECAP_AT. */
async function recapOf(input: {
  picks: Array<{
    name: string;
    target?: string;
    result?: 'win' | 'loss' | 'push';
    authorized?: boolean;
    recapped?: boolean;
    unsentTo?: string;
    trackOnly?: boolean;
  }>;
  on: string[];
  prepare?: (repositories: Repositories, ids: Record<string, string>) => void;
}) {
  const repositories = createInMemoryRepositoryBundle();
  const ids: Record<string, string> = {};
  for (const pick of input.picks) {
    const created = await processSubmission(
      {
        source: 'api',
        market: 'points-all-game-ou',
        selection: pick.name,
        odds: 100,
        stakeUnits: 1,
        submittedBy: 'griff843',
        metadata: { submittedBy: 'griff843', ...(pick.authorized ? HUMAN_CAPPER_METADATA : {}) },
      },
      repositories,
    );
    ids[pick.name] = created.pick.id;
    if (pick.target) await deliverForRecap(repositories, created.pick.id, pick.target);
    if (pick.recapped) {
      const recap = await repositories.outbox.enqueue({
        pickId: created.pick.id,
        target: 'discord:recaps',
        payload: {},
        idempotencyKey: `recap:weekly:discord:recaps:${created.pick.id}`,
      });
      recap.created_at = '2099-01-01T00:00:00.000Z';
      await repositories.outbox.markSent(recap.id);
    }
    if (pick.unsentTo) {
      const unsent = await repositories.outbox.enqueue({
        pickId: created.pick.id,
        target: pick.unsentTo,
        payload: {},
        idempotencyKey: `unsent:${created.pick.id}`,
      });
      unsent.created_at = '2099-01-02T00:00:00.000Z';
    }
    if (pick.trackOnly) {
      changeMetadata(repositories, created.pick.id, { distributionMode: 'track-only' });
    }
    await repositories.settlements.record({
      pickId: created.pick.id,
      status: 'settled',
      result: pick.result ?? 'loss',
      source: 'operator',
      confidence: 'confirmed',
      evidenceRef: `test://${pick.name}`,
      settledBy: 'recap-hold-test',
      settledAt: '2026-12-16T03:00:00.000Z',
      payload: {},
    });
  }
  for (const target of ['official-picks', 'human-capper-recaps', 'best-bets', 'canary']) {
    await repositories.killSwitch!.setKilled({
      target: target as never,
      killed: !input.on.includes(target),
      actor: 'test',
    });
  }
  input.prepare?.(repositories, ids);
  const lines: Array<Record<string, unknown>> = [];
  let text = '';
  await seedRun(repositories, 'daily', '2026-12-15T16:00:00.000Z');
  await withRecordedDiscord(async (posts) => {
    resetRecapSchedulerStateForTests();
    await checkAndPostRecapsForTests(repositories, quietLogger(lines), () => RECAP_AT);
    text = posts.map((post) => post.text).join('\n');
  });
  const run = (await repositories.runs.listByType('recap.post', 100))
    .map((row) => row.details as Record<string, unknown>)
    .find((details) => details['windowEndsAt'] === '2026-12-16T16:00:00.000Z');
  return {
    shown: input.picks.map((pick) => pick.name).filter((name) => text.includes(name)),
    outcome: run?.['outcome'],
    leftOut: run?.['leftOut'],
    stopped: run?.['excludedByDeliveryStop'],
    lines,
  };
}

const EVERY_SWITCH = ['official-picks', 'human-capper-recaps', 'best-bets'];
for (const [name, pick, on, reason, outcome] of [
  ['an unauthorized pick with every switch off', { target: 'discord:best-bets' }, [], 'delivery-switch-engaged', 'skipped_delivery_stop'],
  ['only other switches on', { target: 'discord:best-bets' }, ['official-picks', 'human-capper-recaps'], 'delivery-switch-engaged', 'skipped_delivery_stop'],
  ['its own switch on', { target: 'discord:best-bets' }, ['best-bets'], undefined, 'posted'],
  ['official-picks without authorization, recaps off', { target: 'discord:official-picks' }, ['official-picks'], 'human-capper-recap-stopped', 'skipped_delivery_stop'],
  ['official-picks without authorization, every switch on', { target: 'discord:official-picks' }, EVERY_SWITCH, 'delivery-not-authorized', 'no_settled_picks'],
  ['an authorized pick with both switches on', { target: 'discord:official-picks', authorized: true }, ['official-picks', 'human-capper-recaps'], undefined, 'posted'],
  ['an authorized pick already in a recap', { target: 'discord:official-picks', authorized: true, recapped: true }, ['official-picks', 'human-capper-recaps'], undefined, 'posted'],
  ['a pick that was never delivered', {}, EVERY_SWITCH, 'never-delivered', 'no_settled_picks'],
  ['a pick delivered only to the canary', { target: 'discord:canary' }, [...EVERY_SWITCH, 'canary'], 'canary-delivery', 'no_settled_picks'],
  ['a pick only waiting to be delivered', { unsentTo: 'discord:best-bets' }, EVERY_SWITCH, 'never-delivered', 'no_settled_picks'],
  ['a newer delivery that was never sent', { target: 'discord:official-picks', authorized: true, unsentTo: 'discord:best-bets' }, ['official-picks', 'human-capper-recaps'], undefined, 'posted'],
  ['a target with no switch', { target: 'discord:999999999999999999' }, EVERY_SWITCH, 'delivery-switch-engaged', 'skipped_delivery_stop'],
  ['a target that is not a Discord one', { target: 'email:members' }, EVERY_SWITCH, 'delivery-target-unknown', 'skipped_delivery_stop'],
  ['a Track Only pick', { target: 'discord:best-bets', trackOnly: true }, EVERY_SWITCH, 'track-only', 'no_settled_picks'],
] as const) {
  test(`WORK-2026121526 recap: ${name}`, async () => {
    for (const result of ['win', 'loss', 'push'] as const) {
      const recap = await recapOf({ picks: [{ name: 'PICK-A', ...pick, result }], on: [...on] });
      assert.deepEqual(recap.shown, reason ? [] : ['PICK-A'], result);
      assert.equal(recap.outcome, outcome, result);
      assert.deepEqual(recap.leftOut, reason ? { [reason]: 1 } : undefined, result);
      assert.equal(recap.stopped, outcome === 'skipped_delivery_stop' ? 1 : undefined, result);
    }
  });
}

test('the daily, weekly and monthly show an official pick only when it is authorized and both switches are on', async () => {
  for (const authorized of [true, false]) {
    for (const on of [[], ['official-picks'], ['human-capper-recaps'], ['official-picks', 'human-capper-recaps']]) {
      const repositories = createInMemoryRepositoryBundle();
      const { pick } = await processSubmission(
        {
          source: 'api', market: 'points-all-game-ou', selection: 'OFFICIAL', odds: 100, stakeUnits: 1,
          submittedBy: 'griff843',
          metadata: { submittedBy: 'griff843', ...(authorized ? HUMAN_CAPPER_METADATA : {}) },
        },
        repositories,
      );
      await deliverForRecap(repositories, pick.id, 'discord:official-picks');
      await repositories.settlements.record({
        pickId: pick.id, status: 'settled', result: 'win', source: 'operator', confidence: 'confirmed',
        evidenceRef: 'test://official', settledBy: 'recap-test', settledAt: '2026-12-16T03:00:00.000Z', payload: {},
      });
      for (const target of ['official-picks', 'human-capper-recaps'] as const) {
        await repositories.killSwitch!.setKilled({ target, killed: !on.includes(target), actor: 'test' });
      }
      const window = { startsAt: '2026-12-01T16:00:00.000Z', endsAt: '2027-01-01T16:00:00.000Z', label: 'test' };
      for (const period of ['daily', 'weekly', 'monthly'] as const) {
        const summary = await computeRecapSummary(period, repositories, new Date(window.endsAt), window);
        assert.equal(summary?.totalPicks ?? 0, authorized && on.length === 2 ? 1 : 0, `${period} authorized=${authorized} on=${on.join()}`);
      }
    }
  }
});

test('WORK-2026121526 recap: a held loss leaves the other losses and the numbers alone', async () => {
  const recap = await recapOf({
    picks: [
      { name: 'SHOWN-LOSS', target: 'discord:official-picks', authorized: true },
      { name: 'SHOWN-WIN', target: 'discord:official-picks', authorized: true, result: 'win' },
      { name: 'HELD-LOSS', target: 'discord:best-bets' },
      { name: 'HELD-WIN', target: 'discord:best-bets', result: 'win' },
    ],
    on: ['official-picks', 'human-capper-recaps'],
  });
  assert.deepEqual(recap.shown, ['SHOWN-LOSS', 'SHOWN-WIN']);
  assert.equal(recap.outcome, 'posted');
  assert.deepEqual(recap.leftOut, { 'delivery-switch-engaged': 2 });
});

test('WORK-2026121526 recap: one unreadable delivery or switch holds only its own pick', async () => {
  const picks = [
    { name: 'READABLE', target: 'discord:official-picks', authorized: true },
    { name: 'UNREADABLE', target: 'discord:best-bets' },
  ];
  const delivery = await recapOf({
    picks,
    on: EVERY_SWITCH,
    prepare: (repositories, ids) => {
      const read = repositories.outbox.listByPickId.bind(repositories.outbox);
      repositories.outbox.listByPickId = async (pickId) => {
        if (pickId === ids['UNREADABLE']) throw new Error('invented outage');
        return read(pickId);
      };
    },
  });
  assert.deepEqual(delivery.shown, ['READABLE']);
  assert.deepEqual(delivery.leftOut, { 'delivery-unreadable': 1 });

  const failSwitch = (failing: string[]) => (repositories: Repositories) => {
    const read = repositories.killSwitch!.isKilled.bind(repositories.killSwitch);
    repositories.killSwitch!.isKilled = async (target) => {
      if (failing.includes(target)) throw new Error('invented outage');
      return read(target);
    };
  };
  const oneSwitch = await recapOf({ picks, on: EVERY_SWITCH, prepare: failSwitch(['best-bets']) });
  assert.deepEqual(oneSwitch.shown, ['READABLE']);
  assert.deepEqual(oneSwitch.leftOut, { 'delivery-switch-unreadable': 1 });

  const every = await recapOf({ picks, on: EVERY_SWITCH, prepare: failSwitch(EVERY_SWITCH) });
  assert.deepEqual(every.shown, []);
  assert.equal(every.outcome, 'skipped_delivery_stop', 'not recorded as an empty day');
  assert.deepEqual(every.leftOut, { 'delivery-switch-unreadable': 2 });
});

test('WORK-2026121526 recap: each switch is read once, so one recap has one answer', async () => {
  const reads: string[] = [];
  const recap = await recapOf({
    picks: Array.from({ length: 12 }, (_, index) => ({
      name: `PICK-${String(index).padStart(2, '0')}`,
      target: 'discord:best-bets',
    })),
    on: ['best-bets'],
    prepare: (repositories) => {
      repositories.killSwitch!.isKilled = async (target) => {
        reads.push(target);
        return reads.length > 1;
      };
    },
  });
  // The cards have their own switch, read once the picks are known.
  assert.deepEqual(reads, ['best-bets', 'recap-cards']);
  assert.equal(recap.shown.length, 12);
});

test('WORK-2026121526 recap: a corrected pick counts once, with its corrected result', async () => {
  for (const [first, second, record, units] of [
    ['win', 'loss', '0-1-0', -1],
    ['loss', 'win', '1-0-0', 1],
  ] as const) {
    const repositories = createInMemoryRepositoryBundle();
    const { pick } = await processSubmission(
      { source: 'api', market: 'moneyline', selection: 'CORRECTED', odds: 100, stakeUnits: 1 },
      repositories,
    );
    await transitionPickLifecycle(repositories.picks, pick.id, 'queued', 'test');
    await transitionPickLifecycle(repositories.picks, pick.id, 'posted', 'test', 'poster');
    await deliverForRecap(repositories, pick.id);
    const settleByHand = (result: 'win' | 'loss') =>
      recordPickSettlement(
        pick.id,
        { status: 'settled', result, source: 'operator', confidence: 'confirmed', evidenceRef: 'test://box', settledBy: 'griff843' },
        repositories,
      );
    const original = await settleByHand(first);
    const correction = await settleByHand(second);
    assert.equal(correction.settlementRecord.corrects_id, original.settlementRecord.id);
    const now = Date.now();
    const summary = await computeRecapSummary('daily', repositories, new Date(now), {
      startsAt: new Date(now - 60_000).toISOString(),
      endsAt: new Date(now + 60_000).toISOString(),
      label: 'test',
    });
    assert.equal(summary?.settledCount, 1);
    assert.equal(summary?.record, record);
    assert.equal(summary?.netUnits, units);
  }
});

test('WORK-2026121526 recap: a correction after the daily posted is not a new pick; the weekly shows the newest result', async () => {
  const monday = { startsAt: '2026-12-06T16:00:00.000Z', endsAt: '2026-12-07T16:00:00.000Z', label: 'mon' };
  const tuesday = { startsAt: monday.endsAt, endsAt: '2026-12-08T16:00:00.000Z', label: 'tue' };
  const week = { startsAt: monday.startsAt, endsAt: '2026-12-13T16:00:00.000Z', label: 'week' };
  const nextWeek = { startsAt: week.endsAt, endsAt: '2026-12-20T16:00:00.000Z', label: 'next' };
  for (const [first, second, record, units] of [
    ['win', 'loss', '0-1-0', -1],
    ['loss', 'win', '1-0-0', 1],
  ] as const) {
    const repositories = createInMemoryRepositoryBundle();
    const { pick } = await processSubmission(
      { source: 'api', market: 'moneyline', selection: 'LATE', odds: 100, stakeUnits: 1 },
      repositories,
    );
    await deliverForRecap(repositories, pick.id);
    const row = (
      settledAt: string,
      result: 'win' | 'loss' | 'void' | null,
      correctsId?: string,
    ) =>
      repositories.settlements.record({
        pickId: pick.id,
        status: result ? 'settled' : 'manual_review',
        result,
        source: 'operator',
        confidence: 'confirmed',
        evidenceRef: 'test://box',
        ...(result ? {} : { reviewReason: 'unclear' }),
        settledBy: 'griff843',
        settledAt,
        ...(correctsId ? { correctsId } : {}),
        payload: {},
      });
    const recap = async (window: typeof monday) => {
      const exclusions: { deliveryStop: number; leftOut?: Record<string, number> } = { deliveryStop: 0 };
      const summary = await computeRecapSummary('daily', repositories, new Date(window.endsAt), window, exclusions);
      return { record: summary?.record, units: summary?.netUnits, leftOut: exclusions.leftOut };
    };
    // The result follows a review, so its row also points at an older one.
    const review = await row('2026-12-06T18:00:00.000Z', null);
    const original = await row('2026-12-07T01:00:00.000Z', first, review.id);
    assert.equal((await recap(monday)).units, units * -1);

    const correction = await row('2026-12-07T20:00:00.000Z', second, original.id);
    assert.deepEqual(await recap(tuesday), {
      record: undefined, units: undefined, leftOut: { 'earlier-recap': 1 },
    });
    assert.deepEqual(await recap(week), { record, units, leftOut: undefined });

    // Corrected again after the week closed: that week shows the newest, the next omits it.
    const late = await row('2026-12-14T20:00:00.000Z', first, correction.id);
    assert.equal((await recap(week)).units, units * -1);
    assert.deepEqual((await recap(nextWeek)).leftOut, { 'earlier-recap': 1 });

    // Corrected to a void: it is still listed, but no longer a win or a loss anywhere.
    await row('2026-12-15T20:00:00.000Z', 'void', late.id);
    assert.deepEqual(await recap(week), { record: '0-0-0', units: 0, leftOut: undefined });

    repositories.settlements.listByPick = async () => {
      throw new Error('read failed');
    };
    await row('2026-12-16T20:00:00.000Z', second, late.id);
    assert.deepEqual((await recap(nextWeek)).leftOut, { 'settlement-history-unreadable': 1 });
  }
});

test('WORK-2026121526 recap: at the changeover, a pick held by its own switch does not drop the others', async () => {
  const repositories = await changeoverDaily();
  await settle(repositories, 'HELD-PICK', '2026-12-16T03:00:00.000Z');
  await setSwitches(repositories, false);
  await repositories.killSwitch!.setKilled({ target: 'best-bets', killed: true, actor: 'test' });
  await withRecordedDiscord(async (posts) => {
    await checkForMissedRecapsForTests(repositories, quietLogger(), () => DEPLOY);
    await runTicks(repositories, '2026-12-17T15:58:00.000Z', '2026-12-17T16:02:00.000Z');
    assert.equal(posts.length, 1);
    assert.ok(posts[0]!.text.includes('TAIL-PICK'));
    assert.ok(posts[0]!.text.includes('NEW-PICK'));
    assert.ok(!posts[0]!.text.includes('HELD-PICK'));
  });
});

test('WORK-2026121526 recap: whatever order a pick is corrected in, one daily shows it and no second one does', async () => {
  const times = ['2026-12-06T18:00:00.000Z', '2026-12-06T20:00:00.000Z', '2026-12-07T18:00:00.000Z', '2026-12-08T18:00:00.000Z'];
  const ends = ['2026-12-07T16:00:00.000Z', '2026-12-08T16:00:00.000Z', '2026-12-09T16:00:00.000Z'];
  const results = ['win', 'loss', 'void'] as const;
  for (let order = 0; order < results.length ** times.length; order += 1) {
    const sequence = times.map((_, index) => results[Math.floor(order / 3 ** index) % 3]!);
    const repositories = createInMemoryRepositoryBundle();
    const { pick } = await processSubmission(
      { source: 'api', market: 'moneyline', selection: 'ORDER', odds: 100, stakeUnits: 1 },
      repositories,
    );
    await deliverForRecap(repositories, pick.id);
    let previous: string | undefined;
    let next = 0;
    const shown: string[] = [];
    const due: string[] = [];
    for (const end of ends) {
      for (; next < times.length && times[next]! < end; next += 1) {
        const row = await repositories.settlements.record({
          pickId: pick.id,
          status: 'settled',
          result: sequence[next]!,
          source: 'operator',
          confidence: 'confirmed',
          evidenceRef: 'test://box',
          settledBy: 'griff843',
          settledAt: times[next]!,
          ...(previous ? { correctsId: previous } : {}),
          payload: {},
        });
        previous = row.id;
      }
      due.push(sequence[next - 1]!);
      const summary = await computeRecapSummary('daily', repositories, new Date(end));
      if (summary) shown.push(summary.picks[0]!.result);
    }
    assert.deepEqual(shown, due.slice(0, 1), sequence.join(' '));
  }
});

// ---------------------------------------------------------------------------
// Monthly post time, voids and corrections (launch fixes)
// ---------------------------------------------------------------------------

test('the monthly recap posts once at 20:00 ET on the first Monday, and a restart never posts it twice', async () => {
  resetRecapSchedulerStateForTests();
  const repositories = createInMemoryRepositoryBundle();
  // December already went out on Jan 1, before the move to the first Monday. Neither a restart
  // over that weekend nor the Monday slot posts it again.
  await seedRun(repositories, 'monthly', '2027-01-01T16:00:00.000Z');
  await checkForMissedRecapsForTests(repositories, quietLogger(), () => at('2027-01-02T17:00:00.000Z'));
  await runTicks(repositories, '2027-01-05T00:30:00.000Z', '2027-01-05T01:30:00.000Z');
  resetRecapSchedulerStateForTests();
  await checkForMissedRecapsForTests(repositories, quietLogger(), () => at('2027-01-05T02:00:00.000Z'));
  assert.equal((await recordedWindows(repositories, 'monthly')).length, 1);

  resetRecapSchedulerStateForTests();
  const fresh = createInMemoryRepositoryBundle();
  await seedRun(fresh, 'monthly', '2026-12-01T16:00:00.000Z');
  await checkForMissedRecapsForTests(fresh, quietLogger(), () => at('2027-01-03T17:00:00.000Z'));
  await runTicks(fresh, '2027-01-04T23:30:00.000Z', '2027-01-05T00:59:00.000Z');
  assert.equal((await recordedWindows(fresh, 'monthly')).length, 1, 'nothing before Monday 20:00 ET');
  await runTicks(fresh, '2027-01-05T00:59:00.000Z', '2027-01-05T01:05:00.000Z');
  resetRecapSchedulerStateForTests();
  assert.deepEqual((await recordedWindows(fresh, 'monthly')).at(-1), {
    startsAt: '2026-12-01T16:00:00.000Z',
    endsAt: '2027-01-01T16:00:00.000Z',
  });
});

test('a recap\'s post time follows the schedule it had when it posted', () => {
  const posted = (period: 'daily' | 'weekly' | 'monthly', cutoff: string) =>
    new Date(recapPostedAt(period, Date.parse(cutoff))).toISOString();
  assert.equal(posted('daily', '2026-12-15T16:00:00.000Z'), '2026-12-15T16:00:00.000Z');
  assert.equal(posted('weekly', '2026-12-14T16:00:00.000Z'), '2026-12-14T23:00:00.000Z');
  // December posted on Jan 1. From February on it is the first Monday: Feb 1, Apr 5, Jun 7.
  assert.equal(posted('monthly', '2027-01-01T16:00:00.000Z'), '2027-01-02T01:00:00.000Z');
  assert.equal(posted('monthly', '2027-02-01T16:00:00.000Z'), '2027-02-02T01:00:00.000Z');
  assert.equal(posted('monthly', '2027-04-01T15:00:00.000Z'), '2027-04-06T00:00:00.000Z');
  assert.equal(posted('monthly', '2027-06-01T15:00:00.000Z'), '2027-06-08T00:00:00.000Z');
});

const RECAP_NOON = new Date('2026-03-28T16:00:00.000Z');

async function settledInWindow(
  repositories: Repositories,
  selection: string,
  result: 'win' | 'loss' | 'push',
  settledAt = '2026-03-27T19:00:00.000Z',
) {
  const pickId = await createSettledPick(repositories, {
    selection,
    market: 'points-all-game-ou',
    odds: 100,
    stakeUnits: 2,
    submittedBy: 'griff843',
    result,
    settledAt,
  });
  return { pickId, settlement: (await repositories.settlements.findLatestForPick(pickId))! };
}

async function correct(
  repositories: Repositories,
  pickId: string,
  correctsId: string,
  result: 'win' | 'loss' | 'push' | 'void',
  settledAt: string,
) {
  return repositories.settlements.record({
    pickId,
    status: 'settled',
    result,
    source: 'operator',
    confidence: 'confirmed',
    evidenceRef: 'test://correction',
    settledBy: 'recap-test',
    settledAt,
    correctsId,
    payload: {},
  });
}

for (const voidResult of ['void', 'cancelled'] as const) {
  test(`a ${voidResult} pick is counted and listed, with no units won, lost or risked`, async () => {
    const repositories = createInMemoryRepositoryBundle();
    await settledInWindow(repositories, 'LOST', 'loss');
    const voided = await settledInWindow(repositories, 'CALLED OFF', 'push');
    voided.settlement.result = voidResult;

    const summary = await computeRecapSummary('daily', repositories, RECAP_NOON);
    assert.ok(summary);
    assert.equal(summary.totalPicks, 2);
    assert.equal(summary.voids, 1);
    assert.equal(summary.record, '0-1-0');
    assert.equal(summary.netUnits, -2);
    assert.equal(summary.totalRiskedUnits, 2);
    assert.equal(summary.roiPercent, -100);
    // A refunded bet is not the best play of the day, even next to only a loss.
    assert.equal(summary.topPlay.selection, 'LOST');

    const text = JSON.stringify(buildRecapEmbed(summary));
    assert.match(text, /"name":"Record","value":"0-1-0 \(1 void\)"/);
    assert.match(text, /Void · \*\*CALLED OFF\*\*/);
  });
}

test('a window with only a void still gets a recap, without a top play or an ROI', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const voided = await settledInWindow(repositories, 'CALLED OFF', 'push');
  voided.settlement.result = 'void';
  const summary = await computeRecapSummary('daily', repositories, RECAP_NOON);
  assert.ok(summary);
  const fields = buildRecapEmbed(summary).fields;
  const names = fields.map((field) => field.name);
  assert.equal(fields[0]?.value, '0-0-0 (1 void)');
  assert.ok(!names.includes('Top Play'));
  assert.ok(!names.includes('ROI'));
});

for (const [results, shown] of [
  [['loss'], null],
  [['loss', 'loss'], null],
  [['push'], null],
  [['loss', 'push'], null],
  [['loss', 'win', 'push'], 'win'],
  [['win'], 'win'],
] as const) {
  test(`Top Play is only ever a win: ${results.join(', ')}`, async () => {
    const repositories = createInMemoryRepositoryBundle();
    for (const result of results) await settledInWindow(repositories, `PICK ${result}`, result);
    const summary = await computeRecapSummary('daily', repositories, RECAP_NOON);
    assert.ok(summary);
    assert.ok(summary.topPlay.pickId, 'the recap is still filed under a pick');
    const fields = buildRecapEmbed(summary).fields;
    const topPlay = fields.find((field) => field.name === 'Top Play');
    if (shown) assert.match(topPlay?.value ?? '', new RegExp(`PICK ${shown}[^]*Result: Win`));
    else assert.equal(topPlay, undefined);
    // Leaving the heading out hides no result.
    const settled = fields.find((field) => field.name === 'Settled Picks')?.value ?? '';
    for (const result of results) assert.match(settled, new RegExp(`PICK ${result}`));
  });
}

test('a recap without a void or a correction says nothing about either', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await settledInWindow(repositories, 'WON', 'win');
  const summary = await computeRecapSummary('daily', repositories, RECAP_NOON);
  assert.ok(summary);
  assert.doesNotMatch(JSON.stringify(buildRecapEmbed(summary)), /void|corrected/i);
});

test('a pick corrected inside the window counts once, at its corrected result, and is labelled', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const first = await settledInWindow(repositories, 'REGRADED', 'win');
  await correct(repositories, first.pickId, first.settlement.id, 'loss', '2026-03-27T22:00:00.000Z');

  const summary = await computeRecapSummary('daily', repositories, RECAP_NOON);
  assert.ok(summary);
  assert.equal(summary.totalPicks, 1);
  assert.equal(summary.record, '0-1-0');
  assert.equal(summary.netUnits, -2);
  const text = JSON.stringify(buildRecapEmbed(summary));
  assert.match(text, /Loss \(corrected, was Win\) · \*\*REGRADED\*\*/);
  assert.doesNotMatch(text, /Top Play/);
});

test('the first result after a manual review is not labelled corrected, even when the review is older than the window', async () => {
  for (const reviewedAt of ['2026-03-27T18:00:00.000Z', '2026-03-20T18:00:00.000Z']) {
    const repositories = createInMemoryRepositoryBundle();
    const { pickId, settlement } = await settledInWindow(repositories, 'REVIEWED', 'win');
    const review = await repositories.settlements.record({
      pickId, status: 'manual_review', result: null, source: 'operator', confidence: 'confirmed',
      evidenceRef: 'test://review', reviewReason: 'unclear', settledBy: 'recap-test', settledAt: reviewedAt, payload: {},
    });
    settlement.corrects_id = review.id;
    const summary = await computeRecapSummary('daily', repositories, RECAP_NOON);
    assert.equal(summary?.record, '1-0-0');
    assert.doesNotMatch(JSON.stringify(buildRecapEmbed(summary!)), /corrected/i);
    // Correcting that result afterwards is labelled.
    await correct(repositories, pickId, settlement.id, 'loss', '2026-03-27T22:00:00.000Z');
    const fixed = await computeRecapSummary('daily', repositories, RECAP_NOON);
    assert.deepEqual(fixed?.picks.map((pick) => [pick.result, pick.previousResult]), [['loss', 'win']]);
  }
});

test('two corrections in a row leave one result, labelled with the one it replaced', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const first = await settledInWindow(repositories, 'TWICE', 'win');
  const second = await correct(repositories, first.pickId, first.settlement.id, 'loss', '2026-03-27T21:00:00.000Z');
  await correct(repositories, first.pickId, second.id, 'push', '2026-03-27T22:00:00.000Z');
  const summary = await computeRecapSummary('daily', repositories, RECAP_NOON);
  assert.equal(summary?.totalPicks, 1);
  assert.deepEqual(
    summary?.picks.map((pick) => [pick.result, pick.corrected, pick.previousResult]),
    [['push', true, 'loss']],
  );
});

test('a correction made after the daily posted is labelled in the weekly, and is not a new pick in the next daily', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const first = await settledInWindow(repositories, 'LATE FIX', 'win', '2026-03-24T19:00:00.000Z');
  await correct(repositories, first.pickId, first.settlement.id, 'loss', '2026-03-27T22:00:00.000Z');
  assert.equal(await computeRecapSummary('daily', repositories, RECAP_NOON), null);
  const weekly = await computeRecapSummary('weekly', repositories, new Date('2026-03-30T22:00:00.000Z'));
  assert.deepEqual(
    weekly?.picks.map((pick) => [pick.selection, pick.result, pick.corrected, pick.previousResult]),
    [['LATE FIX', 'loss', true, 'win']],
  );
});

test('a result corrected between the window closing and the post is published corrected', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const first = await settledInWindow(repositories, 'JUST FIXED', 'win');
  await correct(repositories, first.pickId, first.settlement.id, 'loss', '2026-03-28T15:30:00.000Z');
  const summary = await computeRecapSummary('daily', repositories, RECAP_NOON);
  assert.equal(summary?.record, '0-1-0');
  assert.equal(summary?.picks[0]?.corrected, true);
});

const settlementLink = (id: string, result: string | null, corrects_id: string | null = null) => ({
  id,
  result,
  corrects_id,
  status: result === null ? 'manual_review' : 'settled',
});

test('the correction label names the result a settled row replaced, or says nothing was replaced', () => {
  const none = { corrected: false, previousResult: null };
  const was = (previousResult: string | null) => ({ corrected: true, previousResult });
  const win = settlementLink('a', 'win');
  const loss = settlementLink('b', 'loss', 'a');
  const review = settlementLink('r', null);
  for (const [name, latest, history, expected] of [
    ['a first result', win, [win], none],
    ['a correction', loss, [win, loss], was('win')],
    ['back to the first result', settlementLink('c', 'win', 'b'), [win, loss], was('loss')],
    ['a first result after a review', settlementLink('c', 'win', 'r'), [review], none],
    ['a correction after a review', settlementLink('d', 'loss', 'c'), [review, settlementLink('c', 'win', 'r')], was('win')],
    ['a review between two results', settlementLink('d', 'loss', 'r'), [win, settlementLink('r', null, 'a')], was('win')],
    ['a new note on the same result', settlementLink('c', 'win', 'a'), [win], none],
    ['a new note on a corrected result', settlementLink('c', 'loss', 'b'), [win, loss], was('win')],
    ['a void recorded again as cancelled', settlementLink('c', 'cancelled', 'a'), [settlementLink('a', 'void')], none],
    ['an unreadable older row', loss, [], was(null)],
    ['a loop', settlementLink('a', 'win', 'b'), [settlementLink('b', 'win', 'a')], was(null)],
    ['a review', settlementLink('r', null, 'a'), [win], none],
  ] as const) {
    assert.deepEqual(readReplacedResult(latest, history), expected, name);
  }
});

// ---------------------------------------------------------------------------
// Delivery-stop diagnostics and receipt verification at the contract times
// (RECAP_CONTRACT.md, #1747): daily 11:00 ET every day, weekly Monday 18:00 ET.
// Synthetic fixtures only: in-memory repositories and a recorded fetch.
// ---------------------------------------------------------------------------

import { InMemoryCapperRepository } from '@unit-talk/db';
import { readPinnedDeliveryDestination } from '@unit-talk/contracts';
import { handleSubmitPick } from './handlers/submit-pick.js';
import { settlePickController } from './controllers/settle-pick-controller.js';

const elevenEt = (day: number) => `2026-12-${String(day).padStart(2, '0')}T16:00:00.000Z`;

/** The scheduler with a recorded Discord; `posts` carries when each recap was posted. */
async function withScheduledDiscord(
  repositories: Repositories,
  body: (world: {
    posts: Array<{ at: string; title: string; text: string; channelId: string }>;
    lines: Array<Record<string, unknown>>;
    setNow: (iso: string) => void;
    start: (iso: string) => Promise<void>;
    ticks: (from: string, to: string) => Promise<void>;
  }) => Promise<void>,
) {
  await withRecordedDiscord(async () => {
    const posts: Array<{ at: string; title: string; text: string; channelId: string }> = [];
    const lines: Array<Record<string, unknown>> = [];
    let now = '';
    globalThis.fetch = async (input, init) => {
      const text = String(init?.body);
      const payload = JSON.parse(text) as { embeds?: Array<{ title?: string }> };
      const channelId = /channels\/(\d+)\//u.exec(String(input))?.[1] ?? '';
      posts.push({ at: now, title: payload.embeds?.[0]?.title ?? '', text, channelId });
      return new Response(JSON.stringify({ id: `${posts.length}00000000000000000` }), { status: 200 });
    };
    const logger = quietLogger(lines);
    await body({
      posts,
      lines,
      setNow: (iso) => { now = iso; },
      /** A process start: in-memory state gone, then the startup catch-up. */
      start: async (iso) => {
        now = iso;
        resetRecapSchedulerStateForTests();
        await checkForMissedRecapsForTests(repositories, logger, () => new Date(iso));
      },
      ticks: async (from, to) => {
        for (let ms = Date.parse(from); ms < Date.parse(to); ms += 60_000) {
          now = new Date(ms).toISOString();
          await checkAndPostRecapsForTests(repositories, logger, () => new Date(ms));
        }
      },
    });
  });
}

async function recapRunDetails(repositories: Repositories, period: RecapPeriod, windowEndsAt: string) {
  return (await repositories.runs.listByType('recap.post', 1_000))
    .map((run) => run.details as Record<string, unknown>)
    .filter((details) => details['period'] === period && details['windowEndsAt'] === windowEndsAt);
}

async function steadyState(lastDaily: number) {
  const repositories = createInMemoryRepositoryBundle();
  await seedRun(repositories, 'daily', elevenEt(lastDaily));
  await seedRun(repositories, 'weekly', elevenEt(14));
  await seedRun(repositories, 'monthly', '2026-12-01T16:00:00.000Z');
  return repositories;
}

test('existing times: daily 11:00 ET every day including Monday, weekly Monday 18:00 ET, monthly 20:00 ET on the first Monday', () => {
  assert.deepEqual(
    [RECAP_DAILY_POST_HOUR_ET, RECAP_WEEKLY_POST_HOUR_ET, RECAP_MONTHLY_POST_HOUR_ET],
    [11, 18, 20],
  );
  // Mon 2026-12-21 (EST).
  assert.deepEqual(detectDueRecapPeriods(at('2026-12-21T16:00:00.000Z')), ['daily']);
  assert.deepEqual(detectDueRecapPeriods(at('2026-12-21T23:00:00.000Z')), ['weekly']);
  // Tue 2026-12-22: the daily at 11:00, nothing at 18:00.
  assert.deepEqual(detectDueRecapPeriods(at('2026-12-22T16:00:00.000Z')), ['daily']);
  assert.deepEqual(detectDueRecapPeriods(at('2026-12-22T23:00:00.000Z')), []);
});

test('reproduction, Mon 2026-12-21: with delivery stopped after the Dec 18 test, the 18:00 ET weekly skips its one eligible settlement and records why', async () => {
  const repositories = await steadyState(20);
  // The Dec 18 test pick: authorized, delivered, settled Fri Dec 18 22:00 EST.
  await settle(repositories, 'DEC18-TEST-PICK', '2026-12-19T03:00:00.000Z', HUMAN_CAPPER_METADATA);
  // Delivery was stopped again after the test.
  await setSwitches(repositories, true);

  await withScheduledDiscord(repositories, async ({ posts, lines, ticks, start }) => {
    await ticks('2026-12-21T15:55:00.000Z', '2026-12-21T23:05:00.000Z');
    assert.deepEqual(posts, [], 'nothing is posted');

    const weekly = await recapRunDetails(repositories, 'weekly', elevenEt(21));
    assert.equal(weekly.length, 1);
    assert.equal(weekly[0]!['outcome'], 'skipped_delivery_stop');
    assert.equal(weekly[0]!['excludedByDeliveryStop'], 1);
    assert.deepEqual(weekly[0]!['leftOut'], { 'human-capper-recap-stopped': 1 });
    assert.equal(weekly[0]!['windowStartsAt'], elevenEt(14));

    const warned = lines.filter((line) => line['event'] === 'tick.picks_excluded_by_delivery_stop');
    assert.deepEqual(
      warned.map((line) => [line['period'], line['triggerTime'], line['excludedByDeliveryStop']]),
      [['weekly', '2026-12-21T23:00:00.000Z', 1]],
    );
    assert.ok(!JSON.stringify(lines).includes('DEC18-TEST-PICK'), 'the log names no pick');

    // That Monday's own daily was a quiet window, recorded differently.
    const daily = await recapRunDetails(repositories, 'daily', elevenEt(21));
    assert.equal(daily[0]!['outcome'], 'no_settled_picks');
    assert.ok(!('excludedByDeliveryStop' in daily[0]!));

    // Releasing the switches afterwards never publishes the skipped week.
    await setSwitches(repositories, false);
    await start('2026-12-22T00:30:00.000Z');
    await ticks('2026-12-22T00:30:00.000Z', '2026-12-22T17:00:00.000Z');
    assert.deepEqual(posts, []);
    assert.equal((await recapRunDetails(repositories, 'weekly', elevenEt(21))).length, 1);
  });
});

test('control for the reproduction: with both switches on, the same Monday posts that settlement in one weekly at 18:00 ET', async () => {
  const repositories = await steadyState(20);
  await settle(repositories, 'DEC18-TEST-PICK', '2026-12-19T03:00:00.000Z', HUMAN_CAPPER_METADATA);
  await setSwitches(repositories, false);
  await withScheduledDiscord(repositories, async ({ posts, lines, ticks }) => {
    await ticks('2026-12-21T15:55:00.000Z', '2026-12-21T23:05:00.000Z');
    assert.deepEqual(posts.map((post) => [post.at, post.title]), [
      ['2026-12-21T23:00:00.000Z', 'Weekly Recap - Dec 14-Dec 20'],
    ]);
    assert.ok(posts[0]!.text.includes('DEC18-TEST-PICK'));
    assert.equal((await recapRunDetails(repositories, 'weekly', elevenEt(21)))[0]!['outcome'], 'posted');
    assert.ok(!lines.some((line) => String(line['event']).includes('delivery_stop')));
  });
});

test('sent, quiet, partly held and skipped windows are recorded differently, for the Monday daily and the weekly', async () => {
  const cases = [
    { name: 'sent', picks: [['SHOWN', HUMAN_CAPPER_METADATA]], stop: false, outcome: 'posted', posts: 2, held: undefined },
    { name: 'quiet', picks: [], stop: false, outcome: 'no_settled_picks', posts: 0, held: undefined },
    { name: 'skipped', picks: [['HELD', HUMAN_CAPPER_METADATA]], stop: true, outcome: 'skipped_delivery_stop', posts: 0, held: 1 },
    { name: 'partly held', picks: [['HELD', HUMAN_CAPPER_METADATA], ['SHOWN', {}]], stop: true, outcome: 'posted', posts: 2, held: 1 },
  ] as const;
  for (const scenario of cases) {
    const repositories = await steadyState(20);
    // Sun Dec 20 21:00 EST: in Monday's daily window and in the week that ends Monday.
    for (const [selection, metadata] of scenario.picks) {
      await settle(repositories, selection, '2026-12-21T02:00:00.000Z', metadata);
    }
    await setSwitches(repositories, scenario.stop);
    await withScheduledDiscord(repositories, async ({ posts, lines, ticks }) => {
      await ticks('2026-12-21T15:55:00.000Z', '2026-12-21T23:05:00.000Z');
      for (const period of ['daily', 'weekly'] as const) {
        const recorded = await recapRunDetails(repositories, period, elevenEt(21));
        assert.equal(recorded.length, 1, `${scenario.name} ${period}`);
        assert.equal(recorded[0]!['outcome'], scenario.outcome, `${scenario.name} ${period}`);
        assert.equal(recorded[0]!['excludedByDeliveryStop'], scenario.held, `${scenario.name} ${period}`);
        assert.equal(
          lines.some((line) => line['event'] === 'tick.picks_excluded_by_delivery_stop' && line['period'] === period),
          scenario.held !== undefined,
          `${scenario.name} ${period}`,
        );
      }
      // One daily at 11:00 ET and one weekly at 18:00 ET, or neither.
      assert.deepEqual(
        posts.map((post) => [post.at, post.title.split(' - ')[0]]),
        scenario.posts
          ? [['2026-12-21T16:00:00.000Z', 'Daily Recap'], ['2026-12-21T23:00:00.000Z', 'Weekly Recap']]
          : [],
        scenario.name,
      );
      assert.ok(posts.every((post) => !post.text.includes('HELD')), scenario.name);
    });
  }
});

test('Monday restarts around 11:00 and 18:00 ET never post a recap twice or lose one', async () => {
  for (const scenario of ['down across both slots', 'weekly posted but not recorded', 'three starts'] as const) {
    const repositories = await steadyState(20);
    await setSwitches(repositories, false);
    await settle(repositories, 'SUNDAY-NIGHT', '2026-12-21T02:00:00.000Z', HUMAN_CAPPER_METADATA);

    await withScheduledDiscord(repositories, async ({ posts, setNow, start, ticks }) => {
      if (scenario !== 'down across both slots') {
        await ticks('2026-12-21T15:55:00.000Z', '2026-12-21T16:05:00.000Z');
      }
      if (scenario === 'weekly posted but not recorded') {
        // The process died after Discord accepted the weekly, before its run row.
        setNow('2026-12-21T23:00:05.000Z');
        await postRecapSummary('weekly', repositories, { now: at('2026-12-21T23:00:00.000Z') });
      }
      await start('2026-12-21T23:07:00.000Z');
      if (scenario === 'three starts') {
        await start('2026-12-21T23:08:00.000Z');
        await start('2026-12-22T03:00:00.000Z');
      }
      await ticks('2026-12-21T23:07:00.000Z', '2026-12-22T05:00:00.000Z');

      assert.deepEqual(
        posts.map((post) => post.title).sort(),
        ['Daily Recap - Dec 20', 'Weekly Recap - Dec 14-Dec 20'],
        scenario,
      );
      assert.equal((await recapRunDetails(repositories, 'daily', elevenEt(21))).length, 1, scenario);
      assert.equal((await recapRunDetails(repositories, 'weekly', elevenEt(21))).length, 1, scenario);
    });
  }
});

test('a weekly that fails to post is not recorded as finished, and the next start posts it once', async () => {
  const repositories = await steadyState(21);
  await setSwitches(repositories, false);
  await settle(repositories, 'SUNDAY-NIGHT', '2026-12-21T02:00:00.000Z', HUMAN_CAPPER_METADATA);

  await withScheduledDiscord(repositories, async ({ posts, lines, start, ticks }) => {
    const recorded = globalThis.fetch;
    globalThis.fetch = async () => new Response('', { status: 429 });
    await ticks('2026-12-21T22:58:00.000Z', '2026-12-21T23:30:00.000Z');
    assert.equal(posts.length, 0);
    assert.equal((await recapRunDetails(repositories, 'weekly', elevenEt(21))).length, 0);
    const failed = lines.filter((line) => line['event'] === 'tick.post_failed');
    assert.deepEqual(failed.map((line) => [line['period'], line['cause']]), [['weekly', 'HTTP 429']]);

    globalThis.fetch = recorded;
    await start('2026-12-22T00:10:00.000Z');
    await start('2026-12-22T00:20:00.000Z');
    assert.deepEqual(posts.map((post) => post.title), ['Weekly Recap - Dec 14-Dec 20']);
  });
});

// ---------------------------------------------------------------------------
// Smart Form -> private capper routing -> manual settlement -> daily and
// weekly receipts. Fixture ids only; none is a real guild, channel or capper.
// ---------------------------------------------------------------------------

const JOURNEY = {
  capper: 'fixture-capper',
  guildId: '200000000000000001',
  picksChannelId: '200000000000000002',
  discussionChannelId: '200000000000000003',
  recapsChannelId: '100000000000000001',
  env: {
    UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: 'true',
    UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'fixture-capper',
    UNIT_TALK_ENABLED_TARGETS: humanDeliveryTargets[0],
    UNIT_TALK_APP_ENV: 'production',
    DISCORD_GUILD_ID: '200000000000000001',
    DISCORD_CAPPER_CHANNEL_ID: '200000000000000004',
  } as Record<string, string>,
};

async function withJourneyEnv<T>(run: () => Promise<T>): Promise<T> {
  const previous = Object.keys(JOURNEY.env).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, JOURNEY.env);
  try {
    return await run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function journeySubmission(mode: 'delivery-eligible' | 'track-only') {
  const eventName = `Northgate Foundry at Southport Ironworks (journey ${mode})`;
  return {
    source: 'smart-form',
    market: 'NFL moneyline',
    selection: `JOURNEY-${mode}`,
    odds: -110,
    stakeUnits: 1,
    confidence: 0.7,
    eventName,
    metadata: {
      sport: 'NFL',
      distributionMode: mode,
      participantResolution: {
        resolution: 'manual',
        sportId: 'NFL',
        eventId: null,
        manualOverride: true,
        reason: 'canonical-coverage-gap',
        enteredEventName: eventName,
        enteredParticipants: [
          { role: 'away', displayName: 'Northgate Foundry', canonicalParticipantId: null },
          { role: 'home', displayName: 'Southport Ironworks', canonicalParticipantId: null },
        ],
      },
    },
  };
}

for (const audience of ['members', 'staff-canary'] as const) {
  test(`journey, ${audience} routing: Smart Form pick -> the capper's own channel -> manual settlement -> daily and weekly ${audience === 'members' ? 'receipts' : 'leave it out and say why'}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-19T23:00:00.000Z') });
    const repositories = await steadyState(19);
    await setSwitches(repositories, false);
    (repositories.cappers as InMemoryCapperRepository).seed({
      id: JOURNEY.capper,
      display_name: 'Fixture Capper',
      active: true,
      metadata: {
        discord: {
          guildId: JOURNEY.guildId,
          picksChannelId: JOURNEY.picksChannelId,
          discussionChannelId: JOURNEY.discussionChannelId,
          ...(audience === 'members' ? {} : { audience }),
        },
      },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    await withScheduledDiscord(repositories, async ({ posts, setNow, ticks }) => {
      // 1. Smart Form submission by the authenticated capper, Sat Dec 19 18:00 EST.
      setNow('2026-12-19T23:00:00.000Z');
      const submitted = await withJourneyEnv(() =>
        handleSubmitPick(
          {
            body: journeySubmission('delivery-eligible'),
            auth: { role: 'capper', capperId: JOURNEY.capper, identity: JOURNEY.capper },
          },
          repositories,
        ),
      );
      assert.ok(submitted.body.ok, JSON.stringify(submitted.body));
      if (!submitted.body.ok) return;
      const pickId = submitted.body.data.pickId;
      assert.equal(submitted.body.data.outboxEnqueued, true);

      // 2. Private routing: one delivery row, pinned to that capper's own picks channel.
      const deliveries = await repositories.outbox.listByPickId(pickId);
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0]!.target, `discord:${humanDeliveryTargets[0]}`);
      const pinned = readPinnedDeliveryDestination(deliveries[0]!.payload);
      assert.equal(pinned?.channelId, JOURNEY.picksChannelId);
      assert.equal(pinned?.capperId, JOURNEY.capper);
      assert.equal(pinned?.audience, audience);
      assert.ok(!JSON.stringify(deliveries[0]!.payload).includes(JOURNEY.discussionChannelId));

      // The worker's part, stood in for here: claim, send, receipt.
      const claimed = await repositories.outbox.claimNext(deliveries[0]!.target, 'journey-worker');
      assert.equal(claimed?.id, deliveries[0]!.id);
      await repositories.receipts.record({
        outboxId: claimed!.id,
        receiptType: 'discord.message',
        status: 'sent',
        channel: `discord:${JOURNEY.picksChannelId}`,
        externalId: '300000000000000001',
        idempotencyKey: `${claimed!.id}:discord:${JOURNEY.picksChannelId}:receipt`,
        payload: {},
      });
      await repositories.outbox.markSent(claimed!.id);
      await repositories.picks.updatePickLifecycleState(pickId, 'posted');

      // 3. Manual settlement by the operator, Sun Dec 20 21:00 EST.
      t.mock.timers.setTime(Date.parse('2026-12-21T02:00:00.000Z'));
      setNow('2026-12-21T02:00:00.000Z');
      const settled = await withJourneyEnv(() =>
        settlePickController(
          pickId,
          {
            status: 'settled',
            result: 'win',
            source: 'operator',
            confidence: 'confirmed',
            evidenceRef: 'fixture://journey-settlement',
            settledBy: 'fixture-operator',
            notes: 'synthetic journey settlement',
          },
          repositories,
        ),
      );
      assert.ok(settled.body.ok, JSON.stringify(settled.body));
      if (!settled.body.ok) return;
      assert.equal(settled.body.data.settlementResult, 'win');
      const resultNotices = posts.length;

      // 4. Monday Dec 21: the daily at 11:00 ET and the weekly at 18:00 ET.
      await ticks('2026-12-21T15:55:00.000Z', '2026-12-21T23:05:00.000Z');
      const recaps = posts.slice(resultNotices);
      const daily = (await recapRunDetails(repositories, 'daily', elevenEt(21)))[0]!;
      const weekly = (await recapRunDetails(repositories, 'weekly', elevenEt(21)))[0]!;

      if (audience === 'staff-canary') {
        // A private-audience pick is never in a member recap, and the run says so.
        assert.deepEqual(recaps, []);
        for (const run of [daily, weekly]) {
          assert.equal(run['outcome'], 'no_settled_picks');
          assert.deepEqual(run['leftOut'], { 'private-audience': 1 });
          assert.ok(!('excludedByDeliveryStop' in run));
        }
        return;
      }

      assert.deepEqual(
        recaps.map((post) => [post.at, post.title, post.channelId]),
        [
          ['2026-12-21T16:00:00.000Z', 'Daily Recap - Dec 20', JOURNEY.recapsChannelId],
          ['2026-12-21T23:00:00.000Z', 'Weekly Recap - Dec 14-Dec 20', JOURNEY.recapsChannelId],
        ],
      );
      assert.ok(recaps.every((post) => post.text.includes('JOURNEY-delivery-eligible')));
      assert.equal(daily['outcome'], 'posted');
      assert.equal(weekly['outcome'], 'posted');

      // Receipts: one sent recap row and one Discord receipt per period, and the
      // pick's own delivery row is still the only delivery.
      const rows = await repositories.outbox.listByPickId(pickId);
      for (const period of ['daily', 'weekly'] as const) {
        const key = buildRecapIdempotencyKey(period, 'discord:recaps', elevenEt(21));
        const row = rows.filter((entry) => entry.idempotency_key === key);
        assert.equal(row.length, 1, period);
        assert.equal(row[0]!.status, 'sent', period);
        const receipt = await repositories.receipts.findLatestByOutboxId(row[0]!.id, 'discord.message');
        assert.equal(receipt?.status, 'sent', period);
        assert.equal(receipt?.channel, `discord:${JOURNEY.recapsChannelId}`, period);
        assert.deepEqual(
          [(receipt?.payload as Record<string, unknown>)['recapPeriod'], (receipt?.payload as Record<string, unknown>)['windowEndsAt']],
          [period, elevenEt(21)],
        );
      }
      assert.equal(rows.filter((entry) => !entry.idempotency_key?.startsWith('recap:')).length, 1);
    });
  });
}

test('journey, Track Only: a Smart Form Track Only pick creates no delivery, and its settlement is left out of both recaps as evidence-only', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-19T23:00:00.000Z') });
  const repositories = await steadyState(19);
  await setSwitches(repositories, false);
  await withScheduledDiscord(repositories, async ({ posts, ticks }) => {
    const submitted = await withJourneyEnv(() =>
      handleSubmitPick(
        {
          body: journeySubmission('track-only'),
          auth: { role: 'capper', capperId: JOURNEY.capper, identity: JOURNEY.capper },
        },
        repositories,
      ),
    );
    assert.ok(submitted.body.ok, JSON.stringify(submitted.body));
    if (!submitted.body.ok) return;
    const pickId = submitted.body.data.pickId;
    assert.deepEqual(await repositories.outbox.listByPickId(pickId), []);

    t.mock.timers.setTime(Date.parse('2026-12-21T02:00:00.000Z'));
    const settled = await withJourneyEnv(() =>
      settlePickController(
        pickId,
        {
          status: 'settled', result: 'win', source: 'operator', confidence: 'confirmed',
          evidenceRef: 'fixture://journey-track-only', settledBy: 'fixture-operator',
          operatorGradingContext: {
            outcomeBasis: 'synthetic fixture result',
            resultSourceUrl: 'https://fixture.invalid/result',
            observedAt: '2026-12-21T01:55:00.000Z',
          },
        },
        repositories,
      ),
    );
    assert.ok(settled.body.ok, JSON.stringify(settled.body));

    await ticks('2026-12-21T15:55:00.000Z', '2026-12-21T23:05:00.000Z');
    assert.deepEqual(posts, []);
    assert.deepEqual(await repositories.outbox.listByPickId(pickId), []);
    for (const period of ['daily', 'weekly'] as const) {
      const run = (await recapRunDetails(repositories, period, elevenEt(21)))[0]!;
      assert.equal(run['outcome'], 'no_settled_picks', period);
      // An operator settlement of a Track Only pick is an evidence-plane row,
      // and that is the reason recorded (the Track Only guard sits behind it).
      assert.deepEqual(run['leftOut'], { 'evidence-only': 1 }, period);
    }
  });
});
