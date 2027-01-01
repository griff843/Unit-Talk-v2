import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  createInMemoryRepositoryBundle,
  type AlertDetectionRecord,
  type SystemRunRecord,
} from '@unit-talk/db';
import { resolveDiscordChannelId } from '@unit-talk/alert-runtime';
import {
  evaluateAgeFinding,
  evaluateAlertRunFinding,
  evaluateMonitoringSnapshot,
  latestReportableCycle,
  sgoResultsAreOff,
  notifyCriticalFindings,
  parseThreshold,
  resolveIngestorAlertThresholds,
  runScheduledAlertPass,
  buildChannelGuardedFetch,
  mergeUndeliveredDetections,
  withoutSavingMoves,
  MEMBER_CHANNELS_ENABLED_ENV,
  applyMemberChannelPolicy,
  unknownMonitorFinding,
  type AlertMonitoringSnapshot,
  PROVIDER_RESULT_SOURCES,
  isProviderResultSource,
} from './ingestor-alert-check.js';
import { resolveProviderIngestionPosture } from './provider-ingestion-posture.js';

test('ingestor alert thresholds prefer canonical provider-offer staleness env', () => {
  const thresholds = resolveIngestorAlertThresholds({
    UNIT_TALK_APP_ENV: 'local',
    UNIT_TALK_INGESTOR_OFFER_STALE_MINUTES: '45',
    INGESTOR_ALERT_OFFERS_THRESHOLD_MINUTES: '15',
    INGESTOR_ALERT_RESULTS_THRESHOLD_MINUTES: '90',
    INGESTOR_ALERT_CYCLE_THRESHOLD_MINUTES: '10',
    ALERT_SYSTEM_STALE_MINUTES: '20',
  });

  assert.deepEqual(thresholds, {
    offers: 45,
    results: 90,
    cycle: 10,
    alertSystem: 20,
  });
});

test('production thresholds are clamped to the observed scheduler cadence, not the nominal one', () => {
  const thresholds = resolveIngestorAlertThresholds({
    UNIT_TALK_APP_ENV: 'production',
    UNIT_TALK_INGESTOR_OFFER_STALE_MINUTES: '30',
    INGESTOR_ALERT_OFFERS_THRESHOLD_MINUTES: undefined,
    INGESTOR_ALERT_RESULTS_THRESHOLD_MINUTES: undefined,
    INGESTOR_ALERT_CYCLE_THRESHOLD_MINUTES: '30',
    ALERT_SYSTEM_STALE_MINUTES: undefined,
  });

  // The workflow is scheduled `*/5`, but eight consecutive production runs were
  // measured 18-49 minutes apart. Clamping to the nominal 5 would mark a healthy
  // system CRITICAL on nearly every pass; these floors are the observed cadence.
  assert.deepEqual(thresholds, {
    offers: 60,
    results: 60,
    cycle: 60,
    alertSystem: 60,
  });

  const now = new Date('2026-04-21T16:00:00.000Z');

  // A six-minute-old offer is a healthy system running on a throttled scheduler.
  // Under the previous nominal-5 clamp this was CRITICAL on almost every pass.
  const withinCadence = evaluateAgeFinding(
    'offers',
    '2026-04-21T15:54:00.000Z',
    thresholds.offers,
    null,
    now,
  );
  assert.equal(withinCadence.ageMinutes, 6);
  assert.notEqual(withinCadence.level, 'CRITICAL');

  // Genuine staleness past the observed cadence still trips.
  const genuinelyStale = evaluateAgeFinding(
    'offers',
    '2026-04-21T14:30:00.000Z',
    thresholds.offers,
    null,
    now,
  );
  assert.equal(genuinelyStale.level, 'CRITICAL');
  assert.equal(genuinelyStale.ageMinutes, 90);
  assert.match(genuinelyStale.message, /threshold: 60m/);
});

test('ingestor alert threshold parser rejects invalid values', () => {
  assert.equal(parseThreshold('0', 30), 30);
  assert.equal(parseThreshold('-5', 30), 30);
  assert.equal(parseThreshold('abc', 30), 30);
  assert.equal(parseThreshold('31', 30), 31);
});

test('ingestor alert finding trips when latest merged cycle timestamp exceeds threshold', () => {
  const now = new Date('2026-04-21T16:00:00.000Z');
  const finding = evaluateAgeFinding(
    'offers',
    '2026-04-21T15:20:00.000Z',
    30,
    null,
    now,
  );

  assert.equal(finding.level, 'CRITICAL');
  assert.equal(finding.ageMinutes, 40);
  assert.match(finding.message, /threshold: 30m/);
});

test('scheduled pass induces a line movement, persists it, notifies canary, and records both runs', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.events.upsertByExternalId({
    externalId: 'utv2-1735-induced-event',
    sportId: 'NBA',
    eventName: 'UTV2-1735 Induced Movement',
    eventDate: '2026-08-23',
    status: 'scheduled',
    metadata: { proofIssue: 'UTV2-1735' },
  });
  await repositories.providerOffers.upsertBatch([
    makeOffer('4.5', '2026-08-23T10:00:00.000Z', 'baseline'),
    makeOffer('6.5', '2026-08-23T10:30:00.000Z', 'current'),
  ]);

  const restoreDiscord = installDiscordTestEnvironment();
  const requests: string[] = [];
  try {
    const result = await runScheduledAlertPass(repositories, {
      environment: {
        ALERT_AGENT_ENABLED: 'true',
        ALERT_DRY_RUN: 'false',
        ALERT_MIN_TIER: 'notable',
      },
      now: new Date('2026-08-23T10:35:00.000Z'),
      fetchImpl: async (input) => {
        requests.push(String(input));
        return new Response('{}', { status: 200 });
      },
      sleepImpl: async () => {},
    });

    assert.equal(result.detection.persisted, 1);
    assert.equal(result.notification.notified, 1);
    assert.equal(result.notification.failed, 0);
    assert.deepEqual(requests, ['https://discord.com/api/v10/channels/1296531122234327100/messages']);

    const detections = await repositories.alertDetections.listRecent();
    assert.equal(detections.length, 1);
    assert.equal(detections[0]?.notified, true);
    assert.deepEqual(detections[0]?.notified_channels, ['discord:canary']);

    const detectionRuns = await repositories.runs.listByType('alert.detection', 1);
    const notificationRuns = await repositories.runs.listByType('alert.notification', 1);
    assert.equal(detectionRuns[0]?.status, 'succeeded');
    assert.equal(notificationRuns[0]?.status, 'succeeded');
  } finally {
    restoreDiscord();
  }
});

test('stale ingestion is induced and observed by the operations alert sink', async () => {
  const now = new Date('2026-08-23T12:00:00.000Z');
  const snapshot = healthySnapshot(now);
  snapshot.cycleStartedAt = '2026-08-23T10:00:00.000Z';
  snapshot.mergedCycleUpdatedAt = '2026-08-23T10:00:00.000Z';
  const findings = evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now);
  const delivered: string[] = [];

  const count = await notifyCriticalFindings(findings, async (message) => {
    delivered.push(message);
  });

  assert.equal(count, 2);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0] ?? '', /Ingestor cycle freshness is 120m old/);
  assert.match(delivered[0] ?? '', /Ingestor offers freshness is 120m old/);
});

test('alerting silence is induced and observed by the operations alert sink', async () => {
  const now = new Date('2026-08-23T12:00:00.000Z');
  const snapshot = healthySnapshot(now);
  snapshot.alertDetectionRun = makeRun('alert.detection', '2026-08-23T10:00:00.000Z');
  snapshot.alertNotificationRun = null;
  const findings = evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now);
  const delivered: string[] = [];

  const count = await notifyCriticalFindings(findings, async (message) => {
    delivered.push(message);
  });

  assert.equal(count, 2);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0] ?? '', /alert\.detection last succeeded 120m ago/);
  assert.match(delivered[0] ?? '', /No alert\.notification run found/);
});

test('notification run with failed deliveries is critical even when it is fresh', () => {
  const now = new Date('2026-08-23T12:00:00.000Z');
  const run = makeRun('alert.notification', '2026-08-23T11:59:00.000Z', { failed: 1 });
  const finding = evaluateAlertRunFinding('alert.notification', run, 15, now);

  assert.equal(finding.level, 'CRITICAL');
  assert.match(finding.message, /1 failed notification attempt/);
});

test('an unreachable monitor is critical and pages instead of reporting healthy', async () => {
  const finding = unknownMonitorFinding(new Error('database unavailable'));
  const delivered: string[] = [];
  const count = await notifyCriticalFindings([finding], async (message) => {
    delivered.push(message);
  });

  assert.equal(finding.level, 'CRITICAL');
  assert.equal(count, 1);
  assert.match(delivered[0] ?? '', /UNKNOWN: database unavailable/);
});

test('workflow schedules alerting and always runs its independent self-monitor', () => {
  const workflow = readFileSync('.github/workflows/ingestor-staleness-alert.yml', 'utf8');
  const source = readFileSync('scripts/ingestor-alert-check.ts', 'utf8');

  assert.match(workflow, /cron: '\*\/5 \* \* \* \*'/);
  assert.match(workflow, /--run-alerting-pass/);
  assert.match(workflow, /needs: alerting-pass[\s\S]*if: \$\{\{ always\(\) \}\}/);
  // WORK-2026121520: decided in the step; ingestor-alert-wiring.test.ts runs it.
  assert.match(workflow, /LINE_ALERTS_LIVE: \$\{\{ vars\.UNIT_TALK_LINE_ALERTS_LIVE \}\}/);
  assert.match(workflow, /SYSTEM_PICKS_ENABLED: 'false'/);
  assert.match(source, /provider_cycle_status[\s\S]{0,160}updated_at/);
});

function makeOffer(line: string, snapshotAt: string, suffix: string) {
  return {
    providerKey: 'draftkings',
    providerEventId: 'utv2-1735-induced-event',
    providerMarketKey: 'spread',
    providerParticipantId: null,
    sportKey: 'NBA',
    line: Number(line),
    overOdds: -110,
    underOdds: -110,
    devigMode: 'PAIRED' as const,
    isOpening: false,
    isClosing: false,
    snapshotAt,
    idempotencyKey: `utv2-1735:${suffix}`,
    bookmakerKey: null,
  };
}

function installDiscordTestEnvironment() {
  const originalBotToken = process.env.DISCORD_BOT_TOKEN;
  const originalTargetMap = process.env.UNIT_TALK_DISCORD_TARGET_MAP;
  process.env.DISCORD_BOT_TOKEN = 'utv2-1735-test-token';
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = JSON.stringify({
    'discord:canary': '1296531122234327100',
  });

  return () => {
    if (originalBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = originalBotToken;
    if (originalTargetMap === undefined) delete process.env.UNIT_TALK_DISCORD_TARGET_MAP;
    else process.env.UNIT_TALK_DISCORD_TARGET_MAP = originalTargetMap;
  };
}

function defaultThresholds() {
  return { offers: 5, results: 60, cycle: 5, alertSystem: 15 };
}

function healthySnapshot(now: Date): AlertMonitoringSnapshot {
  const recent = new Date(now.getTime() - 60_000).toISOString();
  return {
    cycleStartedAt: recent,
    cycleStatus: 'succeeded',
    mergedCycleUpdatedAt: recent,
    resultCreatedAt: recent,
    resultSource: 'sgo',
    providerResultCreatedAt: recent,
    latestCycleFailure: null,
    alertDetectionRun: makeRun('alert.detection', recent),
    alertNotificationRun: makeRun('alert.notification', recent),
  };
}

function makeRun(
  runType: 'alert.detection' | 'alert.notification',
  startedAt: string,
  details: Record<string, unknown> = {},
): SystemRunRecord {
  return {
    id: `${runType}-${startedAt}`,
    run_type: runType,
    status: 'succeeded',
    started_at: startedAt,
    finished_at: startedAt,
    actor: 'system:utv2-1735-test',
    details,
    created_at: startedAt,
    idempotency_key: null,
  };
}

const TARGET_MAP = JSON.stringify({
  'discord:canary': '111',
  'discord:trader-insights': '999',
});
const okFetch = (async () => ({ ok: true, status: 200 })) as unknown as typeof fetch;
const post = async (impl: typeof fetch, channelId: string): Promise<'sent' | 'refused'> => {
  try {
    await impl(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: 'POST',
    } as RequestInit);
    return 'sent';
  } catch {
    return 'refused';
  }
};

test('member-facing discord channels are refused unless explicitly activated', async () => {
  const guarded = buildChannelGuardedFetch(okFetch, {
    UNIT_TALK_DISCORD_TARGET_MAP: TARGET_MAP,
  } as NodeJS.ProcessEnv);

  // The canary channel is the authorized default and must still deliver.
  assert.equal(await post(guarded, '111'), 'sent');
  // trader-insights is member-facing: refused without an activation decision.
  assert.equal(await post(guarded, '999'), 'refused');

  const activated = buildChannelGuardedFetch(okFetch, {
    UNIT_TALK_DISCORD_TARGET_MAP: TARGET_MAP,
    [MEMBER_CHANNELS_ENABLED_ENV]: 'true',
  } as NodeJS.ProcessEnv);
  assert.equal(await post(activated, '999'), 'sent');
});

test('channel guard fails closed when the target map cannot be resolved', async () => {
  const guarded = buildChannelGuardedFetch(okFetch, {} as NodeJS.ProcessEnv);
  assert.equal(await post(guarded, '111'), 'refused');
});

test('channel guard leaves non-message requests untouched', async () => {
  const guarded = buildChannelGuardedFetch(okFetch, {
    UNIT_TALK_DISCORD_TARGET_MAP: TARGET_MAP,
  } as NodeJS.ProcessEnv);
  assert.equal(await post(guarded, '111'), 'sent');
  const other = await guarded('https://supabase.example/rest/v1/x', {} as RequestInit);
  assert.equal((other as unknown as { ok: boolean }).ok, true);
});

test('undelivered detections are retried without duplicating delivered ones', () => {
  const now = new Date('2026-08-23T15:00:00Z');
  // Built from a REAL alert_detections row, not a hand-written shape. An earlier
  // revision filtered on `detected_at`, a column that does not exist on this
  // table, so the retry silently matched nothing; a fabricated fixture hid it.
  const record = (id: string, notified: boolean, minutesAgo: number): AlertDetectionRecord => ({
    id,
    notified,
    created_at: new Date(now.getTime() - minutesAgo * 60_000).toISOString(),
    baseline_snapshot_at: new Date(now.getTime() - minutesAgo * 60_000).toISOString(),
    current_snapshot_at: new Date(now.getTime() - minutesAgo * 60_000).toISOString(),
    bookmaker_key: 'draftkings',
    cooldown_expires_at: null,
    direction: 'up',
    event_id: 'evt',
    first_mover_book: null,
    idempotency_key: `key-${id}`,
    line_change: 2,
    line_change_abs: 2,
    market_key: 'spread',
    market_type: 'spread',
    metadata: null,
    new_line: 6.5,
    notified_at: null,
    notified_channels: null,
    old_line: 4.5,
    participant_id: null,
    steam_detected: false,
    tier: 'notable',
    time_elapsed_minutes: 30,
    velocity: null,
  });

  const merged = mergeUndeliveredDetections(
    [record('fresh', false, 1)],
    [
      record('fresh', false, 1), // already in this pass — must not be duplicated
      record('undelivered', false, 30), // persisted but never delivered — retry
      record('delivered', true, 30), // already delivered — must not resend
      record('expired', false, 999), // outside the retry window
    ],
    now,
    240,
  );

  assert.deepEqual(merged.map((entry) => entry.id), ['fresh', 'undelivered']);
});

test('production threshold floor raises low values without disabling the env knob', () => {
  const at = (offers: string, cycle: string) =>
    resolveIngestorAlertThresholds({
      UNIT_TALK_APP_ENV: 'production',
      UNIT_TALK_INGESTOR_OFFER_STALE_MINUTES: offers,
      INGESTOR_ALERT_CYCLE_THRESHOLD_MINUTES: cycle,
    });

  // Below the observed-cadence floor: raised to the floor.
  assert.equal(at('1', '1').offers, 60);
  assert.equal(at('5', '5').cycle, 60);
  // Above it: the operator's value is honoured. A previous revision computed
  // Math.max(Math.min(x, 5), 60), which is always exactly 60 and silently made
  // both of these knobs dead.
  assert.equal(at('120', '90').offers, 120);
  assert.equal(at('120', '90').cycle, 90);
});

test('the scheduled workflow pins the self-monitor threshold to the observed cadence', () => {
  const workflow = readFileSync('.github/workflows/ingestor-staleness-alert.yml', 'utf8');
  // 15 would mark a healthy system stale: the runs this threshold watches are
  // produced by the same throttled scheduler (~28 min effective cadence).
  assert.match(workflow, /ALERT_SYSTEM_STALE_MINUTES: \$\{\{ vars\.ALERT_SYSTEM_STALE_MINUTES \|\| '60' \}\}/u);
  // Member-facing delivery must stay off by default.
  assert.match(workflow, /ALERT_MEMBER_CHANNELS_ENABLED: 'false'/u);
});

test('member targets are stripped from the resolvable map unless activated', () => {
  const env = {
    UNIT_TALK_DISCORD_TARGET_MAP: JSON.stringify({
      'discord:canary': '111',
      'discord:trader-insights': '999',
    }),
  } as NodeJS.ProcessEnv;

  const result = applyMemberChannelPolicy(env);
  assert.deepEqual(result.removedTargets, ['discord:trader-insights']);
  // The member target is now unresolvable, so the delivery loop skips it with no
  // attempt, no retry ladder, and no audit rows.
  assert.equal(resolveDiscordChannelId('discord:trader-insights', env), null);
  assert.equal(resolveDiscordChannelId('discord:canary', env), '111');

  const activated = {
    UNIT_TALK_DISCORD_TARGET_MAP: JSON.stringify({
      'discord:canary': '111',
      'discord:trader-insights': '999',
    }),
    [MEMBER_CHANNELS_ENABLED_ENV]: 'true',
  } as NodeJS.ProcessEnv;
  assert.deepEqual(applyMemberChannelPolicy(activated).removedTargets, []);
  assert.equal(resolveDiscordChannelId('discord:trader-insights', activated), '999');
});

test('an alert-worthy pass delivers to canary, refuses the member channel, and is not a failure', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.events.upsertByExternalId({
    externalId: 'utv2-1735-induced-event',
    sportId: 'NBA',
    eventName: 'UTV2-1735 Member Guard',
    eventDate: '2026-08-23',
    status: 'scheduled',
    metadata: { proofIssue: 'UTV2-1735' },
  });
  // 4.5 -> 9.0 is a 4.5 spread move, above the 3.5 alert-worthy threshold, so
  // resolveChannels() routes it to canary AND the member-facing trader-insights.
  await repositories.providerOffers.upsertBatch([
    makeOffer('4.5', '2026-08-23T10:00:00.000Z', 'guard-baseline'),
    makeOffer('9.0', '2026-08-23T10:30:00.000Z', 'guard-current'),
  ]);

  const originalBotToken = process.env.DISCORD_BOT_TOKEN;
  const originalTargetMap = process.env.UNIT_TALK_DISCORD_TARGET_MAP;
  const originalActivation = process.env[MEMBER_CHANNELS_ENABLED_ENV];
  process.env.DISCORD_BOT_TOKEN = 'utv2-1735-test-token';
  // Both targets are resolvable here, so the member channel is genuinely
  // reachable and only the guard prevents delivery.
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = JSON.stringify({
    'discord:canary': '1296531122234327100',
    'discord:trader-insights': '1296531122234327999',
  });
  delete process.env[MEMBER_CHANNELS_ENABLED_ENV];

  const requests: string[] = [];
  try {
    const result = await runScheduledAlertPass(repositories, {
      environment: {
        ALERT_AGENT_ENABLED: 'true',
        ALERT_DRY_RUN: 'false',
        ALERT_MIN_TIER: 'notable',
      },
      now: new Date('2026-08-23T10:35:00.000Z'),
      fetchImpl: async (input) => {
        requests.push(String(input));
        return new Response('{}', { status: 200 });
      },
      sleepImpl: async () => {},
    });

    // No request ever reached the member-facing channel.
    assert.ok(requests.length > 0);
    assert.ok(
      requests.every((url) => url.includes('1296531122234327100')),
      `member channel was contacted: ${requests.join(', ')}`,
    );

    // A refused member channel is a policy decision, not a delivery failure:
    // canary succeeded, so the detection is marked notified and never re-queued.
    assert.equal(result.notification.failed, 0);
    assert.equal(result.notification.notified, 1);

    const detections = await repositories.alertDetections.listRecent();
    assert.equal(detections[0]?.tier, 'alert-worthy');
    assert.equal(detections[0]?.notified, true);
    assert.deepEqual(detections[0]?.notified_channels, ['discord:canary']);

    const notificationRuns = await repositories.runs.listByType('alert.notification', 1);
    assert.equal(notificationRuns[0]?.status, 'succeeded');
    // The refusal leaves a durable trace, and it took the cheap path: the member
    // target was withheld from the resolvable map, so the delivery loop skipped
    // it outright instead of burning the retry ladder at the transport.
    const details = notificationRuns[0]?.details as {
      memberTargetsWithheld?: string[];
      blockedMemberChannels?: number;
    };
    assert.deepEqual(details?.memberTargetsWithheld, ['discord:trader-insights']);
    assert.equal(details?.blockedMemberChannels, 0);
  } finally {
    if (originalBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = originalBotToken;
    if (originalTargetMap === undefined) delete process.env.UNIT_TALK_DISCORD_TARGET_MAP;
    else process.env.UNIT_TALK_DISCORD_TARGET_MAP = originalTargetMap;
    if (originalActivation === undefined) delete process.env[MEMBER_CHANNELS_ENABLED_ENV];
    else process.env[MEMBER_CHANNELS_ENABLED_ENV] = originalActivation;
  }
});

test('the scheduled pass restores the global target map it mutated', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.events.upsertByExternalId({
    externalId: 'utv2-1735-induced-event',
    sportId: 'NBA',
    eventName: 'UTV2-1735 Env Restore',
    eventDate: '2026-08-23',
    status: 'scheduled',
    metadata: { proofIssue: 'UTV2-1735' },
  });
  await repositories.providerOffers.upsertBatch([
    makeOffer('4.5', '2026-08-23T10:00:00.000Z', 'restore-baseline'),
    makeOffer('9.0', '2026-08-23T10:30:00.000Z', 'restore-current'),
  ]);

  const originalBotToken = process.env.DISCORD_BOT_TOKEN;
  const originalTargetMap = process.env.UNIT_TALK_DISCORD_TARGET_MAP;
  // apps/api and apps/worker read this variable directly from process.env, so a
  // canary-only map left behind would silently stop their Discord delivery.
  const supplied = JSON.stringify({
    'discord:canary': '1296531122234327100',
    'discord:trader-insights': '1296531122234327999',
    'discord:best-bets': '1296531122234327888',
  });
  process.env.DISCORD_BOT_TOKEN = 'utv2-1735-test-token';
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = supplied;

  try {
    await runScheduledAlertPass(repositories, {
      environment: {
        ALERT_AGENT_ENABLED: 'true',
        ALERT_DRY_RUN: 'false',
        ALERT_MIN_TIER: 'notable',
      },
      now: new Date('2026-08-23T10:35:00.000Z'),
      fetchImpl: async () => new Response('{}', { status: 200 }),
      sleepImpl: async () => {},
    });
    assert.equal(process.env.UNIT_TALK_DISCORD_TARGET_MAP, supplied);
  } finally {
    if (originalBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = originalBotToken;
    if (originalTargetMap === undefined) delete process.env.UNIT_TALK_DISCORD_TARGET_MAP;
    else process.env.UNIT_TALK_DISCORD_TARGET_MAP = originalTargetMap;
  }
});

test('the target map is restored even when startRun throws before delivery', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.events.upsertByExternalId({
    externalId: 'utv2-1735-induced-event',
    sportId: 'NBA',
    eventName: 'UTV2-1735 Restore On Throw',
    eventDate: '2026-08-23',
    status: 'scheduled',
    metadata: { proofIssue: 'UTV2-1735' },
  });
  await repositories.providerOffers.upsertBatch([
    makeOffer('4.5', '2026-08-23T10:00:00.000Z', 'throw-baseline'),
    makeOffer('9.0', '2026-08-23T10:30:00.000Z', 'throw-current'),
  ]);

  // startRun is an await between the env mutation and the restore. A Supabase
  // blip on the system_runs insert must not leave a canary-only map behind.
  const realStartRun = repositories.runs.startRun.bind(repositories.runs);
  repositories.runs.startRun = (async (input: { runType: string }) => {
    if (input.runType === 'alert.notification') throw new Error('simulated system_runs failure');
    return realStartRun(input as never);
  }) as typeof repositories.runs.startRun;

  const originalBotToken = process.env.DISCORD_BOT_TOKEN;
  const originalTargetMap = process.env.UNIT_TALK_DISCORD_TARGET_MAP;
  const supplied = JSON.stringify({
    'discord:canary': '1296531122234327100',
    'discord:trader-insights': '1296531122234327999',
  });
  process.env.DISCORD_BOT_TOKEN = 'utv2-1735-test-token';
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = supplied;

  try {
    await assert.rejects(
      runScheduledAlertPass(repositories, {
        environment: {
          ALERT_AGENT_ENABLED: 'true',
          ALERT_DRY_RUN: 'false',
          ALERT_MIN_TIER: 'notable',
        },
        now: new Date('2026-08-23T10:35:00.000Z'),
        fetchImpl: async () => new Response('{}', { status: 200 }),
        sleepImpl: async () => {},
      }),
      /simulated system_runs failure/u,
    );
    assert.equal(process.env.UNIT_TALK_DISCORD_TARGET_MAP, supplied);
  } finally {
    if (originalBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = originalBotToken;
    if (originalTargetMap === undefined) delete process.env.UNIT_TALK_DISCORD_TARGET_MAP;
    else process.env.UNIT_TALK_DISCORD_TARGET_MAP = originalTargetMap;
  }
});

/**
 * Counts every write the scheduled pass could make, so "disabled" can be proven
 * to mean zero writes rather than merely "returned early".
 */
function countingRepositories() {
  const repositories = createInMemoryRepositoryBundle();
  const writes = { detections: 0, runsStarted: 0, runsCompleted: 0, notified: 0 };
  const detections = repositories.alertDetections;
  const runs = repositories.runs;

  const realSave = detections.saveDetection.bind(detections);
  detections.saveDetection = ((input: never) => {
    writes.detections += 1;
    return realSave(input);
  }) as typeof detections.saveDetection;

  const realUpdateNotified = detections.updateNotified.bind(detections);
  detections.updateNotified = ((input: never) => {
    writes.notified += 1;
    return realUpdateNotified(input);
  }) as typeof detections.updateNotified;

  const realStart = runs.startRun.bind(runs);
  runs.startRun = ((input: never) => {
    writes.runsStarted += 1;
    return realStart(input);
  }) as typeof runs.startRun;

  const realComplete = runs.completeRun.bind(runs);
  runs.completeRun = ((input: never) => {
    writes.runsCompleted += 1;
    return realComplete(input);
  }) as typeof runs.completeRun;

  return { repositories, writes };
}

async function seedMovement(repositories: ReturnType<typeof createInMemoryRepositoryBundle>, suffix: string) {
  await repositories.events.upsertByExternalId({
    externalId: 'utv2-1740-induced-event',
    sportId: 'NBA',
    eventName: 'UTV2-1740 Disabled Path',
    eventDate: '2026-08-23',
    status: 'scheduled',
    metadata: { proofIssue: 'UTV2-1740' },
  });
  await repositories.providerOffers.upsertBatch([
    makeOffer('4.5', '2026-08-23T10:00:00.000Z', `${suffix}-baseline`),
    makeOffer('9.0', '2026-08-23T10:30:00.000Z', `${suffix}-current`),
  ]);
}

test('a disabled agent performs zero writes and zero delivery attempts', async () => {
  const { repositories, writes } = countingRepositories();
  await seedMovement(repositories, 'disabled');

  let fetchCalls = 0;
  await assert.rejects(
    runScheduledAlertPass(repositories, {
      // Disabled through the loaded configuration, exactly as an operator would
      // set it in local.env or .env.
      environment: { ALERT_AGENT_ENABLED: 'false', ALERT_DRY_RUN: 'false' } as NodeJS.ProcessEnv,
      now: new Date('2026-08-23T10:35:00.000Z'),
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
      sleepImpl: async () => {},
    }),
    /ALERT_AGENT_ENABLED=false/u,
  );

  // Disabled must mean nothing happened at all, not merely "returned early".
  assert.deepEqual(writes, { detections: 0, runsStarted: 0, runsCompleted: 0, notified: 0 });
  assert.equal(fetchCalls, 0);
  assert.equal((await repositories.alertDetections.listRecent()).length, 0);
  assert.equal((await repositories.runs.listByType('alert.detection', 5)).length, 0);
  assert.equal((await repositories.runs.listByType('alert.notification', 5)).length, 0);
});

test('the pass honours a disabled flag from its injected configuration, whatever the ambient process says', async () => {
  const { repositories, writes } = countingRepositories();
  await seedMovement(repositories, 'precedence');

  const originalEnabled = process.env.ALERT_AGENT_ENABLED;
  // Scope of this test, stated precisely: it injects a configuration object
  // directly, so it proves runScheduledAlertPass honours what it is GIVEN even
  // when the ambient process disagrees. It does NOT prove that a file-configured
  // disable beats process.env end to end -- it cannot, because it bypasses
  // loadEnvironment() and the call-site merge. For declared keys readEnvValue
  // reads process.env first, so in the scheduled workflow -- which sets
  // ALERT_AGENT_ENABLED='true' explicitly -- a file-configured false does not
  // override it. The fix closes the operator path where the variable is absent
  // from the process, which is the local and server case.
  process.env.ALERT_AGENT_ENABLED = 'true';
  try {
    await assert.rejects(
      runScheduledAlertPass(repositories, {
        environment: { ALERT_AGENT_ENABLED: 'false', ALERT_DRY_RUN: 'false' } as NodeJS.ProcessEnv,
        now: new Date('2026-08-23T10:35:00.000Z'),
        fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
        sleepImpl: async () => {},
      }),
      /ALERT_AGENT_ENABLED=false/u,
    );
    assert.deepEqual(writes, { detections: 0, runsStarted: 0, runsCompleted: 0, notified: 0 });
  } finally {
    if (originalEnabled === undefined) delete process.env.ALERT_AGENT_ENABLED;
    else process.env.ALERT_AGENT_ENABLED = originalEnabled;
  }
});

test('main() wires the loaded configuration into the scheduled pass', () => {
  // A wiring guard, deliberately textual: the defect that shipped was not inside
  // runScheduledAlertPass -- which honours whatever environment it is given --
  // but at the single call site in main(), which passed none. Behavioural tests
  // inject an environment directly and so cannot observe that omission. This
  // asserts the call site itself, which is the thing that regressed.
  const source = readFileSync('scripts/ingestor-alert-check.ts', 'utf8');
  assert.match(
    source,
    /runScheduledAlertPass\(\s*repositories,\s*\{[^}]*environment:/u,
    'main() must pass the loaded environment into runScheduledAlertPass',
  );
  assert.doesNotMatch(
    source,
    /runScheduledAlertPass\(\s*repositories\s*\)/u,
    'runScheduledAlertPass must never be called without an explicit environment',
  );
});

test('a league with no games listed is passed over, and listed games without prices are not', () => {
  const quiet = { league: 'UFC', failure_category: 'zero_offers', metadata: { noGamesListed: true } };
  const healthy = { league: 'NCAAF', failure_category: null, metadata: null };
  const broken = { league: 'NHL', failure_category: 'zero_offers', metadata: { noGamesListed: false } };
  assert.equal(latestReportableCycle([quiet, healthy]), healthy);
  // The league read before it is still reported, not hidden by the quiet one.
  assert.equal(latestReportableCycle([quiet, broken, healthy]), broken);
  assert.equal(latestReportableCycle([broken]), broken);
  assert.equal(latestReportableCycle([{ ...broken, metadata: {} }])?.league, 'NHL');
  assert.equal(latestReportableCycle([quiet]), null);
});

test('UFC fights that are listed with stale or missing prices still fail the check', () => {
  const now = new Date('2027-01-16T20:00:00.000Z');
  for (const failureCategory of ['stale_after_cycle', 'zero_offers']) {
    const row = latestReportableCycle([
      { failureCategory, metadata: failureCategory === 'zero_offers' ? { noGamesListed: false } : { directWrite: true } },
    ]);
    assert.ok(row);
    const findings = evaluateMonitoringSnapshot(
      {
        ...healthySnapshot(now),
        latestCycleFailure: {
          providerKey: 'sgo',
          league: 'UFC',
          stageStatus: failureCategory === 'zero_offers' ? 'failed' : 'merged',
          freshnessStatus: failureCategory === 'zero_offers' ? 'unknown' : 'stale',
          failureCategory: row.failureCategory,
          failureScope: 'sport',
          affectedProviderKey: 'sgo',
          affectedSportKey: 'UFC',
          affectedMarketKey: null,
          lastError: null,
          updatedAt: now.toISOString(),
        },
      },
      defaultThresholds(),
      now,
    );
    assert.ok(findings.some((finding) => finding.level === 'CRITICAL' && finding.message.includes('sgo/UFC')));
  }
});

// WORK-2026120603: parked provider ingestion is a distinct verdict, never OK,
// and it never hides a fault that does not depend on ingestion.
function parkedSnapshot(now: Date): AlertMonitoringSnapshot {
  // The 2026-12-06 production shape: provider data last moved 2026-06-30.
  const lastIngest = '2026-06-30T07:27:28.000Z';
  return {
    ...healthySnapshot(now),
    cycleStartedAt: lastIngest,
    cycleStatus: 'failed',
    mergedCycleUpdatedAt: lastIngest,
    resultCreatedAt: lastIngest,
    resultSource: 'sgo',
    providerResultCreatedAt: lastIngest,
    latestCycleFailure: {
      providerKey: 'sgo',
      league: 'NFL',
      stageStatus: 'failed',
      freshnessStatus: null,
      failureCategory: 'zero_offers',
      failureScope: 'sport',
      affectedProviderKey: 'sgo',
      affectedSportKey: 'NFL',
      affectedMarketKey: null,
      lastError: 'Provider returned zero offers for sgo/NFL',
      updatedAt: lastIngest,
    },
  };
}

test('posture: unset is active, explicit values are honoured, anything else is refused', () => {
  assert.equal(resolveProviderIngestionPosture({}), 'active');
  assert.equal(resolveProviderIngestionPosture({ PROVIDER_INGESTION_POSTURE: '' }), 'active');
  assert.equal(resolveProviderIngestionPosture({ PROVIDER_INGESTION_POSTURE: ' Parked ' }), 'parked');
  assert.equal(resolveProviderIngestionPosture({ PROVIDER_INGESTION_POSTURE: 'active' }), 'active');
  for (const bad of ['true', 'park', 'off', 'paused']) {
    assert.throws(() => resolveProviderIngestionPosture({ PROVIDER_INGESTION_POSTURE: bad }), /must be 'parked'/);
  }
});

test('parked ingestion without a declaration is still CRITICAL (fail closed)', async () => {
  const now = new Date('2026-12-06T10:55:00.000Z');
  const findings = evaluateMonitoringSnapshot(parkedSnapshot(now), defaultThresholds(), now);
  assert.deepEqual(
    findings.filter((finding) => finding.level === 'CRITICAL').map((finding) => finding.check),
    ['cycle', 'offers', 'results', 'cycle'],
  );
  assert.equal(findings.some((finding) => finding.level === 'PARKED'), false);
});

test('declared parked: stale provider data is PARKED, not OK, and pages nobody', async () => {
  const now = new Date('2026-12-06T10:55:00.000Z');
  const findings = evaluateMonitoringSnapshot(parkedSnapshot(now), defaultThresholds(), now, 'parked');
  assert.deepEqual(
    findings.filter((finding) => finding.level === 'PARKED').map((finding) => finding.check),
    ['cycle', 'offers', 'results', 'cycle'],
  );
  assert.equal(findings.some((finding) => finding.level === 'OK' && /freshness/.test(finding.message)), false);
  for (const finding of findings.filter((entry) => entry.level === 'PARKED')) {
    assert.match(finding.message, /^PARKED: /);
  }
  const pages: string[] = [];
  assert.equal(await notifyCriticalFindings(findings, async (message) => void pages.push(message)), 0);
  assert.equal(pages.length, 0);
});

test('declared parked never hides an alert-system fault', async () => {
  const now = new Date('2026-12-06T10:55:00.000Z');
  const snapshot = parkedSnapshot(now);
  snapshot.alertNotificationRun = null;
  const findings = evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now, 'parked');
  const critical = findings.filter((finding) => finding.level === 'CRITICAL');
  assert.deepEqual(critical.map((finding) => finding.check), ['alert.notification']);
  assert.equal(await notifyCriticalFindings(findings, async () => undefined), 1);
});

test('declared parked but provider data is fresh: CRITICAL containment contradiction', () => {
  const now = new Date('2026-12-06T10:55:00.000Z');
  const snapshot = parkedSnapshot(now);
  snapshot.mergedCycleUpdatedAt = new Date(now.getTime() - 60_000).toISOString();
  const findings = evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now, 'parked');
  const offers = findings.find((finding) => finding.check === 'offers');
  assert.equal(offers?.level, 'CRITICAL');
  assert.match(offers?.message ?? '', /declared parked, but offers moved 1m ago/);
});

test('declared parked: missing timestamps and recent cycle failures stay CRITICAL', () => {
  const now = new Date('2026-12-06T10:55:00.000Z');
  const snapshot = parkedSnapshot(now);
  snapshot.resultCreatedAt = null;
  snapshot.providerResultCreatedAt = null;
  snapshot.latestCycleFailure = {
    ...snapshot.latestCycleFailure!,
    updatedAt: new Date(now.getTime() - 60_000).toISOString(),
  };
  const findings = evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now, 'parked');
  assert.equal(findings.find((finding) => finding.check === 'results')?.level, 'CRITICAL');
  assert.equal(findings.at(-1)?.level, 'CRITICAL', 'a cycle failure newer than the threshold means something ran');
});

test('the freshness monitor reads the posture from the repository variable only', () => {
  const workflow = readFileSync('.github/workflows/ingestor-staleness-alert.yml', 'utf8');
  const matches = workflow.match(/PROVIDER_INGESTION_POSTURE: \$\{\{ vars\.PROVIDER_INGESTION_POSTURE \}\}/g) ?? [];
  assert.equal(matches.length, 1, 'only the freshness monitor step binds the posture');
  assert.doesNotMatch(workflow, /PROVIDER_INGESTION_POSTURE:\s*'?parked/, 'the posture must never be hard-coded');
});

// Review finding on 747e742: game_results.source defaults to 'manual' and main supports
// manual results, so a fresh manual row must never read as "provider ingestion resumed".
test('declared parked: a fresh MANUAL result is an observation, not a provider-running verdict', async () => {
  const now = new Date('2026-12-06T10:55:00.000Z');
  const snapshot = parkedSnapshot(now);
  snapshot.resultCreatedAt = new Date(now.getTime() - 60_000).toISOString();
  snapshot.resultSource = 'manual';
  // providerResultCreatedAt stays at the last provider write, 2026-06-30.
  const findings = evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now, 'parked');
  const results = findings.filter((finding) => finding.check === 'results');
  assert.deepEqual(results.map((finding) => finding.level), ['PARKED', 'OK']);
  assert.match(results[0]!.message, /^PARKED: /);
  assert.match(results[1]!.message, /^Observation only: .*source="manual", 1m old/);
  assert.match(results[1]!.message, /not evidence that provider ingestion resumed/);
  assert.equal(findings.some((finding) => /declared parked, but/.test(finding.message)), false);
  assert.equal(await notifyCriticalFindings(findings, async () => undefined), 0, 'a manual result pages nobody');
});

test('declared parked: a fresh PROVIDER result is the real control and stays CRITICAL', () => {
  const now = new Date('2026-12-06T10:55:00.000Z');
  for (const source of ['sgo', 'odds-api']) {
    const snapshot = parkedSnapshot(now);
    snapshot.resultCreatedAt = new Date(now.getTime() - 60_000).toISOString();
    snapshot.resultSource = source;
    snapshot.providerResultCreatedAt = snapshot.resultCreatedAt;
    const findings = evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now, 'parked');
    const results = findings.filter((finding) => finding.check === 'results');
    assert.deepEqual(results.map((finding) => finding.level), ['CRITICAL'], source);
    assert.match(results[0]!.message, /declared parked, but provider-sourced results \(source in sgo, odds-api\) moved 1m ago/);
  }
});

test('declared parked: a fresh provider result is CRITICAL even when a newer manual row exists', () => {
  const now = new Date('2026-12-06T10:55:00.000Z');
  const snapshot = parkedSnapshot(now);
  snapshot.resultCreatedAt = new Date(now.getTime() - 30_000).toISOString();
  snapshot.resultSource = 'manual';
  snapshot.providerResultCreatedAt = new Date(now.getTime() - 120_000).toISOString();
  const findings = evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now, 'parked');
  const results = findings.filter((finding) => finding.check === 'results');
  assert.deepEqual(results.map((finding) => finding.level), ['CRITICAL', 'OK']);
});

test('declared parked: no provider-sourced result at all stays CRITICAL, manual rows notwithstanding', () => {
  const now = new Date('2026-12-06T10:55:00.000Z');
  const snapshot = parkedSnapshot(now);
  snapshot.resultCreatedAt = new Date(now.getTime() - 60_000).toISOString();
  snapshot.resultSource = 'manual';
  snapshot.providerResultCreatedAt = null;
  const findings = evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now, 'parked');
  assert.equal(findings.find((finding) => finding.check === 'results')?.level, 'CRITICAL');
  assert.match(findings.find((finding) => finding.check === 'results')?.message ?? '', /No results timestamp found/);
});

test('posture unset: the results check is unchanged and still reads every source', () => {
  const now = new Date('2026-12-06T10:55:00.000Z');
  const snapshot = parkedSnapshot(now);
  snapshot.resultCreatedAt = new Date(now.getTime() - 60_000).toISOString();
  snapshot.resultSource = 'manual';
  const findings = evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now);
  const results = findings.filter((finding) => finding.check === 'results');
  assert.deepEqual(results.map((finding) => finding.level), ['OK']);
  assert.doesNotMatch(results[0]!.message, /Observation only/);
});

test('provider result sources are pinned to what provider ingestion writes', () => {
  assert.deepEqual([...PROVIDER_RESULT_SOURCES], ['sgo', 'odds-api']);
  assert.equal(isProviderResultSource('manual'), false);
  assert.equal(isProviderResultSource(null), false);
  assert.match(readFileSync('apps/ingestor/src/results-resolver.ts', 'utf8'), /source: 'sgo'/);
  assert.match(readFileSync('apps/ingestor/src/odds-api-scores-resolver.ts', 'utf8'), /source: 'odds-api'/);
  assert.match(
    readFileSync('supabase/migrations/00000000000000_baseline_live_schema.sql', 'utf8'),
    /CREATE TABLE public\.game_results \([\s\S]*?source text DEFAULT 'manual'::text NOT NULL/,
  );
  const monitor = readFileSync('scripts/ingestor-alert-check.ts', 'utf8');
  assert.match(monitor, /\.from\('game_results'\)\s*\.select\('created_at'\)\s*\.in\('source', \[\.\.\.PROVIDER_RESULT_SOURCES\]\)/);
});

// WORK-2026121520: results are off on purpose in data-only mode, so old results there are not a fault.
test('results count as off only in data-only mode without its results switch', () => {
  const off = (ingestion?: string, results?: string) =>
    sgoResultsAreOff({ UNIT_TALK_SGO_INGESTION_ENABLED: ingestion, UNIT_TALK_SGO_RESULTS_ENABLED: results });
  for (const results of [undefined, '', 'false', 'TRUE', ' true', '1']) {
    assert.equal(off('true', results), true, JSON.stringify(results));
  }
  assert.equal(off('true', 'true'), false);
  // Any other mode: the check stays, whatever the results variable says.
  for (const ingestion of [undefined, '', 'false', 'TRUE']) {
    assert.equal(off(ingestion), false, JSON.stringify(ingestion));
  }
});

test('results off skips only the results check: everything else still pages', () => {
  const now = new Date('2026-12-18T10:55:00.000Z');
  const old = '2026-06-30T07:27:28.000Z';
  const critical = (snapshot: AlertMonitoringSnapshot, resultsOff?: boolean) =>
    evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now, 'active', resultsOff)
      .filter((finding) => finding.level === 'CRITICAL')
      .map((finding) => finding.check);

  for (const resultCreatedAt of [old, null]) {
    const snapshot = { ...healthySnapshot(now), resultCreatedAt, providerResultCreatedAt: resultCreatedAt };
    assert.deepEqual(critical(snapshot, true), []);
    assert.deepEqual(critical(snapshot, false), ['results']);
    assert.deepEqual(critical(snapshot), ['results'], 'the check is on unless told otherwise');
  }
  assert.deepEqual(
    critical(
      {
        ...parkedSnapshot(now),
        alertDetectionRun: null,
        alertNotificationRun: null,
      },
      true,
    ),
    ['cycle', 'offers', 'alert.detection', 'alert.notification', 'cycle'],
  );

  const skipped = evaluateMonitoringSnapshot(healthySnapshot(now), defaultThresholds(), now, 'active', true)
    .filter((finding) => finding.check === 'results');
  assert.equal(skipped.length, 1, 'the skip is reported, not silent');
  assert.match(skipped[0]!.message, /^Results check skipped/);
});

test('results off never changes a verdict under the parked posture', () => {
  const now = new Date('2026-12-18T10:55:00.000Z');
  for (const snapshot of [parkedSnapshot(now), healthySnapshot(now)]) {
    assert.deepEqual(
      evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now, 'parked', true),
      evaluateMonitoringSnapshot(snapshot, defaultThresholds(), now, 'parked', false),
    );
  }
});

test('the freshness monitor reads the same two variables as the deploy, and uses them', () => {
  const monitor = readFileSync('.github/workflows/ingestor-staleness-alert.yml', 'utf8');
  const deploy = readFileSync('.github/workflows/deploy.yml', 'utf8');
  for (const name of ['UNIT_TALK_SGO_INGESTION_ENABLED', 'UNIT_TALK_SGO_RESULTS_ENABLED']) {
    assert.equal(monitor.split(`${name}: \${{ vars.${name} }}`).length, 2, name);
    assert.ok(deploy.includes(`\${{ vars.${name} }}`), name);
  }
  assert.match(
    readFileSync('scripts/ingestor-alert-check.ts', 'utf8'),
    /evaluateMonitoringSnapshot\([^;]*posture,\s*sgoResultsAreOff\(process\.env\),\s*\);/u,
  );
});

// WORK-2026121520: while line alerts are off, the pass runs but saves no move and posts none.
// Not seedMovement: its event id differs from makeOffer's, so its move can never be saved.
async function seedAlertMove(repositories: ReturnType<typeof createInMemoryRepositoryBundle>, suffix: string) {
  await repositories.events.upsertByExternalId({
    externalId: 'utv2-1735-induced-event',
    sportId: 'NBA',
    eventName: 'WORK-2026121520 alerts off',
    eventDate: '2026-08-23',
    status: 'scheduled',
    metadata: { proofIssue: 'WORK-2026121520' },
  });
  await repositories.providerOffers.upsertBatch([
    makeOffer('4.5', '2026-08-23T10:00:00.000Z', `${suffix}-baseline`),
    makeOffer('9.0', '2026-08-23T10:30:00.000Z', `${suffix}-current`),
  ]);
}

async function passWithAlerts(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  dryRun: string | undefined,
  now = new Date('2026-08-23T10:35:00.000Z'),
) {
  const requests: string[] = [];
  const restoreDiscord = installDiscordTestEnvironment();
  try {
    const result = await runScheduledAlertPass(repositories, {
      environment: {
        ALERT_AGENT_ENABLED: 'true',
        ALERT_MIN_TIER: 'notable',
        ...(dryRun === undefined ? {} : { ALERT_DRY_RUN: dryRun }),
      } as NodeJS.ProcessEnv,
      now,
      fetchImpl: (async (input) => {
        requests.push(String(input));
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
      sleepImpl: async () => {},
    });
    return { result, requests };
  } finally {
    restoreDiscord();
  }
}

test('alerts off: a real move is found but not saved or posted, and both runs are recorded', async () => {
  // The workflow sends 'true' for a missing, empty, false or misspelled variable. Anything but
  // an exact 'false' here must behave the same way.
  for (const dryRun of [undefined, '', 'true', 'TRUE', 'False', 'no']) {
    const { repositories, writes } = countingRepositories();
    await seedAlertMove(repositories, 'alerts-off');
    const { result, requests } = await passWithAlerts(repositories, dryRun);

    const label = JSON.stringify(dryRun);
    assert.equal(result.detection.detections, 1, `${label}: the move must be there to be found`);
    assert.equal(result.detection.persisted, 0, label);
    assert.equal(result.notification.notified, 0, label);
    assert.deepEqual(requests, [], label);
    assert.deepEqual(writes, { detections: 0, runsStarted: 2, runsCompleted: 2, notified: 0 }, label);
    assert.equal((await repositories.alertDetections.listRecent()).length, 0, label);
    for (const type of ['alert.detection', 'alert.notification']) {
      assert.equal((await repositories.runs.listByType(type, 5))[0]?.status, 'succeeded', label);
    }
  }
});

test('alerts on: the same move is saved and posted once, as before', async () => {
  const { repositories, writes } = countingRepositories();
  await seedAlertMove(repositories, 'alerts-on');
  const { result, requests } = await passWithAlerts(repositories, 'false');
  assert.equal(result.detection.persisted, 1);
  assert.equal(result.notification.notified, 1);
  assert.equal(requests.length, 1);
  assert.deepEqual(writes, { detections: 1, runsStarted: 2, runsCompleted: 2, notified: 1 });
});

test('alerts off or on: the freshness monitor sees two fresh runs and pages nobody', async () => {
  for (const dryRun of ['true', 'false']) {
    const repositories = createInMemoryRepositoryBundle();
    await seedAlertMove(repositories, 'monitor');
    await passWithAlerts(repositories, dryRun);

    const now = new Date();
    const findings = evaluateMonitoringSnapshot(
      {
        ...healthySnapshot(now),
        alertDetectionRun: (await repositories.runs.listByType('alert.detection', 1))[0] ?? null,
        alertNotificationRun: (await repositories.runs.listByType('alert.notification', 1))[0] ?? null,
      },
      defaultThresholds(),
      now,
    );
    assert.equal(await notifyCriticalFindings(findings, async () => undefined), 0, dryRun);
  }
});

test('switching alerts on posts no backlog from the time they were off', async () => {
  const { repositories, writes } = countingRepositories();
  await seedAlertMove(repositories, 'backlog');
  await passWithAlerts(repositories, 'true');

  // Two hours and a half later the price has not moved again. An undelivered move saved at
  // 10:30 would still be inside the 240-minute retry window.
  const { result, requests } = await passWithAlerts(
    repositories,
    'false',
    new Date('2026-08-23T13:05:00.000Z'),
  );
  assert.equal(result.detection.detections, 0);
  assert.deepEqual(requests, []);
  assert.equal(writes.detections, 0);
});

test('alerts off: an undelivered move saved earlier is not retried, and stays for a live pass', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedAlertMove(repositories, 'older');
  // A live pass whose delivery fails leaves one undelivered move behind.
  const restoreDiscord = installDiscordTestEnvironment();
  try {
    await assert.rejects(
      runScheduledAlertPass(repositories, {
        environment: { ALERT_AGENT_ENABLED: 'true', ALERT_DRY_RUN: 'false', ALERT_MIN_TIER: 'notable' } as NodeJS.ProcessEnv,
        now: new Date('2026-08-23T10:35:00.000Z'),
        fetchImpl: (async () => new Response('{}', { status: 500 })) as typeof fetch,
        sleepImpl: async () => {},
      }),
      /failed delivery/u,
    );
  } finally {
    restoreDiscord();
  }

  const later = new Date('2026-08-23T10:40:00.000Z');
  const off = await passWithAlerts(repositories, 'true', later);
  assert.equal(off.result.notification.notified, 0);
  assert.deepEqual(off.requests, []);
  assert.equal((await repositories.alertDetections.listRecent())[0]?.notified, false);

  const live = await passWithAlerts(repositories, 'false', later);
  assert.equal(live.result.notification.notified, 1);
  assert.equal(live.requests.length, 1);
});

test('the read-only alert table saves nothing, refuses the two other writes and passes every read through', async () => {
  const calls: unknown[][] = [];
  const reads = [
    'findActiveCooldown',
    'findByIds',
    'findFirstMoverBook',
    'findRecentByEventMarketDirection',
    'listRecent',
    'getStatusSummary',
  ];
  const record = (method: string) => async (...args: unknown[]) => {
    calls.push([method, ...args]);
    return `${method} answer`;
  };
  const real = Object.fromEntries(
    [...reads, 'saveDetection', 'markSteamDetected', 'updateNotified'].map((method) => [method, record(method)]),
  );
  const view = withoutSavingMoves(real as never) as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;

  assert.equal(await view['saveDetection']!({ any: 'move' }), null);
  await assert.rejects(view['markSteamDetected']!(['id'], 2, 10), /markSteamDetected must not run/u);
  await assert.rejects(view['updateNotified']!({ id: 'id' }), /updateNotified must not run/u);
  assert.deepEqual(calls, [], 'no write reached the real table');

  for (const method of reads) {
    const args = ['a', 'b', 'c', 'd'].slice(0, createInMemoryRepositoryBundle().alertDetections[method as 'findByIds'].length || 2);
    assert.equal(await view[method]!(...args), `${method} answer`);
    assert.deepEqual(calls.pop(), [method, ...args], `${method} must pass every argument on`);
  }
});
