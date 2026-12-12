import assert from 'node:assert/strict';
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
      settledAt: '2026-03-27T04:00:00.000Z',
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
        return new Response('fixture failure', { status: 503 });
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
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { processSubmission } from './submission-service.js';
import {
  buildRecapEmbed,
  computeRecapSummary,
  detectRecapCollision,
  getRecapWindow,
  postRecapSummary,
} from './recap-service.js';
import {
  checkForMissedRecapsForTests,
  checkAndPostRecapsForTests,
  markRecapPostedForTests,
  resetRecapSchedulerStateForTests,
  shouldPostRecap,
  startRecapScheduler,
} from './recap-scheduler.js';

test('getRecapWindow returns the prior UTC day for daily recaps', () => {
  const window = getRecapWindow('daily', new Date('2026-03-28T16:00:00.000Z'));

  assert.deepEqual(window, {
    startsAt: '2026-03-27T00:00:00.000Z',
    endsAt: '2026-03-28T00:00:00.000Z',
    label: 'Daily Recap - Mar 27',
  });
});

test('getRecapWindow returns the prior Monday-through-Sunday week for weekly recaps', () => {
  const window = getRecapWindow('weekly', new Date('2026-03-30T16:00:00.000Z'));

  assert.deepEqual(window, {
    startsAt: '2026-03-23T00:00:00.000Z',
    endsAt: '2026-03-30T00:00:00.000Z',
    label: 'Weekly Recap - Mar 23-Mar 29',
  });
});

test('detectRecapCollision returns combined on the first Monday of a month', () => {
  assert.equal(
    detectRecapCollision(new Date('2026-06-01T16:00:00.000Z')),
    'combined',
  );
});

test('detectRecapCollision returns weekly on later Mondays and daily on non-Mondays', () => {
  assert.equal(
    detectRecapCollision(new Date('2026-06-08T16:00:00.000Z')),
    'weekly',
  );
  assert.equal(
    detectRecapCollision(new Date('2026-06-09T16:00:00.000Z')),
    'daily',
  );
  assert.equal(
    detectRecapCollision(new Date('2026-06-09T10:59:00.000Z')),
    'none',
  );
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
    settledAt: '2026-03-27T04:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Under 8.5',
    market: 'assists-all-game-ou',
    odds: -110,
    stakeUnits: 2,
    submittedBy: 'dalton',
    result: 'loss',
    settledAt: '2026-03-27T10:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Over 4.5',
    market: 'rebounds-all-game-ou',
    odds: -105,
    stakeUnits: 1,
    submittedBy: 'locke',
    result: 'push',
    settledAt: '2026-03-27T18:00:00.000Z',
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
    settledAt: '2026-03-26T22:00:00.000Z',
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
    settledAt: '2026-03-27T04:00:00.000Z',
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
    settledAt: '2026-03-27T04:00:00.000Z',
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
    settledAt: '2026-03-27T10:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Evidence Over 30.5',
    market: 'points-all-game-ou',
    odds: 300,
    stakeUnits: 5,
    submittedBy: 'ops',
    result: 'win',
    settledAt: '2026-03-27T12:00:00.000Z',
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
    settledAt: '2026-03-27T04:00:00.000Z',
  });
  const unknownPickId = await createSettledPick(repositories, {
    selection: 'Under 8.5',
    market: 'assists-all-game-ou',
    odds: -110,
    stakeUnits: 1,
    submittedBy: 'dalton',
    result: 'loss',
    settledAt: '2026-03-27T10:00:00.000Z',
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
    settledAt: '2026-03-27T04:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Under 8.5',
    market: 'assists-all-game-ou',
    odds: -110,
    stakeUnits: 2,
    submittedBy: 'dalton',
    result: 'loss',
    settledAt: '2026-03-27T10:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Over 4.5',
    market: 'rebounds-all-game-ou',
    odds: -105,
    stakeUnits: 1,
    submittedBy: 'locke',
    result: 'push',
    settledAt: '2026-03-27T18:00:00.000Z',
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
    settledAt: '2026-03-27T04:00:00.000Z',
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
      settledAt: `2026-03-${day}T12:00:00.000Z`,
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
    settledAt: '2026-03-27T04:00:00.000Z',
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
    const recapOutboxRows = await repositories.outbox.listByPickId(
      result.summary.topPlay.pickId,
    );
    assert.equal(recapOutboxRows.length, 1);
    assert.equal(recapOutboxRows[0]?.target, 'discord:recaps');
    assert.equal(recapOutboxRows[0]?.status, 'sent');
    assert.equal(
      recapOutboxRows[0]?.idempotency_key,
      'recap:daily:discord:recaps:2026-03-28T00:00:00.000Z',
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
    settledAt: '2026-03-27T04:00:00.000Z',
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
    const recapOutboxRows = await repositories.outbox.listByPickId(pickId);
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
    settledAt: '2026-03-27T04:00:00.000Z',
  });
  const evidencePickId = await createSettledPick(repositories, {
    selection: 'Evidence Over 30.5',
    market: 'points-all-game-ou',
    odds: 400,
    stakeUnits: 5,
    submittedBy: 'ops',
    result: 'win',
    settledAt: '2026-03-27T05:00:00.000Z',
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
      await repositories.outbox.listByPickId(publicPickId);
    assert.equal(publicOutboxRows.length, 1);
    assert.equal(publicOutboxRows[0]?.target, 'discord:recaps');

    const evidenceOutboxRows =
      await repositories.outbox.listByPickId(evidencePickId);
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

test('shouldPostRecap suppresses reposts after the current window is marked as posted', () => {
  resetRecapSchedulerStateForTests();
  const now = new Date('2026-06-09T16:00:00.000Z');

  const first = shouldPostRecap(now);
  markRecapPostedForTests('daily', now);
  const second = shouldPostRecap(now);

  assert.equal(first, 'daily');
  assert.equal(second, null);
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

  // Use a time that triggers daily recap so shouldPostRecap returns 'daily'
  const postingTime = new Date('2026-06-09T16:00:00.000Z');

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
    settledAt: '2026-06-08T04:00:00.000Z',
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
  const postingTime = new Date('2026-06-09T16:00:00.000Z');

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
    assert.equal(shouldPostRecap(postingTime), 'daily');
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
  const postingTime = new Date('2026-06-09T16:00:00.000Z');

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
  assert.equal(details['windowEndsAt'], '2026-06-09T00:00:00.000Z');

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
    settledAt: '2026-03-27T04:00:00.000Z',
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
    assert.equal(details['windowEndsAt'], '2026-03-28T00:00:00.000Z');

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
      windowEndsAt: '2026-03-28T00:00:00.000Z',
    },
  });
  await repositories.runs.completeRun({
    runId: run.id,
    status: 'succeeded',
    details: {
      period: 'daily',
      windowEndsAt: '2026-03-28T00:00:00.000Z',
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
  const postingTime = new Date('2026-06-09T16:00:00.000Z');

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
    settledAt: '2026-03-27T04:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Under 8.5',
    market: 'assists-all-game-ou',
    odds: -110,
    stakeUnits: 2,
    submittedBy: 'dalton',
    result: 'loss',
    settledAt: '2026-03-27T10:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Over 4.5',
    market: 'rebounds-all-game-ou',
    odds: -105,
    stakeUnits: 1,
    submittedBy: 'locke',
    result: 'push',
    settledAt: '2026-03-27T18:00:00.000Z',
  });
  await createSettledPick(repositories, {
    selection: 'Over 30.5',
    market: 'points-all-game-ou',
    odds: -120,
    stakeUnits: 3,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T20:00:00.000Z',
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
        ...(input.trackOnly ? { distributionMode: 'track-only' } : {}),
        ...(input.audience === undefined ? {} : { deliveryAuthorization: { audience: input.audience } }),
      },
    },
    repositories,
  );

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
      submittedBy: 'canonical-capper', result: 'win', settledAt: '2026-05-31T12:00:00.000Z', audience,
    }));
  }
  const mismatched = await createSettledPick(repositories, {
    selection: 'mismatched', market: 'moneyline', odds: 100, stakeUnits: 1,
    submittedBy: 'canonical-capper', result: 'win', settledAt: '2026-05-31T12:00:00.000Z', audience: 'members',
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
    settledAt: '2026-03-27T04:00:00.000Z',
    trackOnly: true,
  });
  await createSettledPick(repositories, {
    selection: 'Ordinary Play',
    market: 'assists-all-game-ou',
    odds: 100,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
    settledAt: '2026-03-27T10:00:00.000Z',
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
      settledAt: '2026-03-27T04:00:00.000Z',
      trackOnly: true,
    });
    await createSettledPick(repositories, {
      selection: 'Ordinary Play',
      market: 'assists-all-game-ou',
      odds: 100,
      stakeUnits: 1,
      submittedBy: 'griff843',
      result: 'win',
      settledAt: '2026-03-27T10:00:00.000Z',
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
