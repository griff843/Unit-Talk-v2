import { computeClvTrustAdjustment } from './clv-feedback.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  humanCapperDeliveryAuthorizationVersion,
  legacyManualPlayerProvenance,
  manualPlayerProvenance,
  type CanonicalPick,
} from '@unit-talk/contracts';
import test, { type TestContext } from 'node:test';
import { InMemoryEventRepository } from '@unit-talk/db';
import { cappedEventLinks } from './fixture-capped-links.js';
import { readOutcomeAtValue } from './graded-outcome.js';
import { createInMemoryRepositoryBundle } from './persistence.js';
import './score-dispute-cases.js';
import { settlePickController } from './controllers/settle-pick-controller.js';
import { processSubmission } from './submission-service.js';
import { transitionPickLifecycle } from './lifecycle-service.js';
import { InMemoryDeliveryKillSwitchRepository } from '@unit-talk/db';
import { MARKET_KEY_MAP, normalizeMarketKey } from '@unit-talk/domain';
import { normalizePickMarketKey } from './pick-market-key.js';
import {
  COMMON_GRADING_MARKET_ALIASES,
  PLAYER_DID_NOT_PLAY_RESULT_KEY,
  runGradingPass,
  readEventStartTime,
  postSettlementRecapIfPossible,
  classifyMarketFamilyForGrading,
  classifyGradingOutcome,
  GRADING_INPUT_FRESHNESS_THRESHOLD_MS,
  GRADING_SKIP_EVIDENCE_LIMIT,
  MANUAL_PLAYER_UNVERIFIED_IDENTITY_SKIP_REASON,
  type GradingRetryState,
} from './grading-service.js';
import {
  recordEvidenceSettlement,
  recordGradedSettlement,
  recordPickSettlement,
} from './settlement-service.js';

async function createPostedPickFixture(
  overrides: {
    market?: string;
    selection?: string;
    line?: number | null;
    odds?: number;
    eventName?: string;
    // UTV2-1889: lets two fixtures share one bundle, which is what makes a
    // population-restriction test possible at all.
    repositories?: ReturnType<typeof createInMemoryRepositoryBundle>;
  } = {},
) {
  const repositories =
    overrides.repositories ?? createInMemoryRepositoryBundle();
  const eventName = overrides.eventName ?? 'Fixture Event';
  const created = await processSubmission(
    {
      source: 'api',
      market: overrides.market ?? 'points-all-game-ou',
      selection: overrides.selection ?? 'Over 24.5',
      ...(overrides.line === null
        ? {}
        : { line: overrides.line === undefined ? 24.5 : overrides.line }),
      odds: overrides.odds ?? -105,
      stakeUnits: 1,
      eventName,
    },
    repositories,
  );

  await transitionPickLifecycle(
    repositories.picks,
    created.pick.id,
    'queued',
    'queued',
  );
  await transitionPickLifecycle(
    repositories.picks,
    created.pick.id,
    'posted',
    'posted',
    'poster',
  );

  if (overrides.line === null) {
    mutatePick(repositories, created.pick.id, (existing) => ({
      ...existing,
      line: null,
      sport_id: 'NBA',
    }));
  } else {
    mutatePick(repositories, created.pick.id, (existing) => ({
      ...existing,
      sport_id: 'NBA',
    }));
  }

  return {
    repositories,
    pickId: created.pick.id,
    eventName,
  };
}

async function attachPlayerEventContext(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  pickId: string,
  options: {
    participantExternalId?: string;
    participantName?: string;
    eventExternalId?: string;
    eventName?: string;
    eventDate?: string;
    eventStatus?:
      | 'scheduled'
      | 'in_progress'
      | 'completed'
      | 'postponed'
      | 'cancelled';
    startsAt?: string;
    providerKey?: string | null;
    ingestionCycleRunId?: string | null;
  } = {},
) {
  const participant = await repositories.participants.upsertByExternalId({
    externalId: options.participantExternalId ?? `PLAYER_${pickId}`,
    displayName: options.participantName ?? 'Fixture Player',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });

  const event = await repositories.events.upsertByExternalId({
    externalId: options.eventExternalId ?? `evt-${pickId}`,
    sportId: 'NBA',
    eventName: options.eventName ?? 'Fixture Event',
    eventDate: options.eventDate ?? '2026-03-26',
    status: options.eventStatus ?? 'completed',
    metadata: trustedEventMetadata({
      startsAt: options.startsAt ?? '2026-03-26T23:30:00.000Z',
      ...('providerKey' in options ? { providerKey: options.providerKey } : {}),
      ...('ingestionCycleRunId' in options
        ? { ingestionCycleRunId: options.ingestionCycleRunId }
        : {}),
    }),
  });

  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });

  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: participant.id,
    sport_id: 'NBA',
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventName: options.eventName ?? 'Fixture Event',
      // WORK-2026121511: without a game id, only a game on the pick's date matches.
      date: options.eventDate ?? '2026-03-26',
    },
  }));

  return { participant, event };
}

async function seedGameResult(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  input: {
    eventId: string;
    participantId: string | null;
    marketKey: string;
    actualValue: number;
    source?: string;
    sourcedAt?: string;
  },
) {
  return repositories.gradeResults.insert({
    eventId: input.eventId,
    participantId: input.participantId,
    marketKey: input.marketKey,
    actualValue: input.actualValue,
    source: input.source ?? 'sgo',
    sourcedAt: input.sourcedAt ?? '2026-03-27T00:00:00.000Z',
  });
}

async function attachPlayerEventCandidates(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  pickId: string,
  input: {
    pickEventName?: string | null;
    explicitEventId?: string | null;
    sportId?: string;
    candidates: Array<{
      eventName: string;
      startsAt: string;
      sportId?: string;
      actualValue?: number;
    }>;
  },
) {
  const sportId = input.sportId ?? 'NBA';
  const participant = await repositories.participants.upsertByExternalId({
    externalId: `PLAYER_CANDIDATES_${pickId}`,
    displayName: 'Candidate Fixture Player',
    participantType: 'player',
    sport: sportId,
    league: sportId,
    metadata: {},
  });
  const events = [];
  for (const [index, candidate] of input.candidates.entries()) {
    const event = await repositories.events.upsertByExternalId({
      externalId: `evt-candidate-${pickId}-${index}`,
      sportId: candidate.sportId ?? sportId,
      eventName: candidate.eventName,
      eventDate: candidate.startsAt.slice(0, 10),
      status: 'completed',
      metadata: trustedEventMetadata({ startsAt: candidate.startsAt }),
    });
    await repositories.eventParticipants.upsert({
      eventId: event.id,
      participantId: participant.id,
      role: 'competitor',
    });
    await seedGameResult(repositories, {
      eventId: event.id,
      participantId: participant.id,
      marketKey: 'points-all-game-ou',
      actualValue: candidate.actualValue ?? 30 + index,
      sourcedAt: candidate.startsAt,
    });
    events.push(event);
  }

  mutatePick(repositories, pickId, (existing) => {
    const metadata = { ...(asRecord(existing.metadata) ?? {}) };
    if (input.pickEventName === null) {
      delete metadata.eventName;
    } else if (input.pickEventName !== undefined) {
      metadata.eventName = input.pickEventName;
    }
    if (input.explicitEventId === null) {
      metadata.eventId = null;
    } else if (input.explicitEventId !== undefined) {
      metadata.eventId = input.explicitEventId;
    }
    // WORK-2026121511: the pick is for the day of the first candidate it could mean.
    const intended =
      input.candidates.find(
        (candidate) =>
          candidate.eventName === input.pickEventName &&
          (candidate.sportId ?? sportId) === sportId,
      ) ?? input.candidates[0];
    if (intended) {
      metadata.date = intended.startsAt.slice(0, 10);
    }
    return {
      ...existing,
      participant_id: participant.id,
      sport_id: sportId,
      metadata,
    };
  });

  return { participant, events };
}

function trustedEventMetadata(input: {
  startsAt: string;
  providerKey?: string | null;
  ingestionCycleRunId?: string | null;
}) {
  const providerKey =
    input.providerKey === undefined ? 'sgo' : input.providerKey;
  const ingestionCycleRunId =
    input.ingestionCycleRunId === undefined
      ? 'run-ingestor-cycle-fixture'
      : input.ingestionCycleRunId;

  return {
    starts_at: input.startsAt,
    ...(providerKey === null ? {} : { source: providerKey, providerKey }),
    ...(ingestionCycleRunId === null
      ? {}
      : { ingestionSource: 'ingestor.cycle', ingestionCycleRunId }),
  };
}

// Provenance shaped the way the deferred operator-attestation route would have written
// it. That route is NOT in this release (UTV2-1889 removed it before merge) and
// `operator` is NOT a trusted provider; this helper exists so the refusal can be
// asserted on exactly the shape a future writer would emit, and so the crossed
// combinations (sgo naming operator.attestation, and operator naming ingestor.cycle)
// stay constructible for the keyed validator's tests.
function operatorEventMetadata(input: {
  startsAt: string;
  providerKey?: string;
  ingestionSource?: string;
  ingestionCycleRunId?: string;
}) {
  return {
    starts_at: input.startsAt,
    source: input.providerKey ?? 'operator',
    providerKey: input.providerKey ?? 'operator',
    ingestionSource: input.ingestionSource ?? 'operator.attestation',
    ingestionCycleRunId:
      input.ingestionCycleRunId ?? 'run-operator-attestation-fixture',
  };
}

async function seedClosingLine(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  input: {
    providerEventId: string;
    providerParticipantId: string;
    marketKey: string;
    snapshotAt?: string;
  },
) {
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: input.providerEventId,
      providerMarketKey: input.marketKey,
      providerParticipantId: input.providerParticipantId,
      sportKey: 'NBA',
      line: 24.5,
      overOdds: 110,
      underOdds: -130,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: true,
      snapshotAt: input.snapshotAt ?? '2026-03-26T23:20:00.000Z',
      idempotencyKey: `closing-line:${input.providerEventId}:${input.marketKey}`,
      bookmakerKey: null,
    },
  ]);
}

/** A delivered pick's switches were on. Tests about the switches turn them off again. */
async function setDeliverySwitches(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  deliveredTarget: string,
  killed: boolean,
) {
  assert.ok(repositories.killSwitch);
  const target = deliveredTarget.replace(/^discord:/, '');
  for (const key of target === 'official-picks' ? [target, 'human-capper-recaps'] : [target]) {
    await repositories.killSwitch.setKilled({ target: key as never, killed, actor: 'test' });
  }
}

async function seedDistributionReceipt(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  pickId: string,
  channel: string,
) {
  const outboxRecord = await repositories.outbox.enqueue({
    pickId,
    target: channel,
    payload: {},
    idempotencyKey: `outbox:${pickId}:${channel}`,
  });
  await repositories.outbox.markSent(outboxRecord.id);
  await repositories.receipts.record({
    outboxId: outboxRecord.id,
    receiptType: 'discord.message',
    status: 'sent',
    channel,
    externalId: `message:${pickId}`,
    payload: { adapter: 'discord' },
  });
  await setDeliverySwitches(repositories, channel, false);
}

test('runGradingPass grades a posted over pick and records grading settlement', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      eventStatus: 'completed',
    },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  const result = await runGradingPass(repositories);
  const updatedPick = await repositories.picks.findPickById(pickId);
  const settlements = await repositories.settlements.listByPick(pickId);

  assert.equal(result.attempted, 1);
  assert.equal(result.graded, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.errors, 0);
  assert.deepEqual(result.details[0], {
    pickId,
    outcome: 'graded',
    result: 'win',
  });
  assert.equal(updatedPick?.status, 'settled');
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]?.source, 'grading');
  assert.equal(settlements[0]?.result, 'win');
});

/**
 * UTV2-1929: the production receipt shape for a human capper delivery.
 *
 * `channel` holds the LOGICAL target, which is what the worker wrote before
 * this lane and what every `discord.message` receipt in production still
 * carries. `payload.channelId` holds the numeric destination the adapter
 * actually POSTed to, resolved from the capper's pinned channel.
 */
async function seedHumanCapperDistributionReceipt(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  pickId: string,
  logicalTarget: string,
  resolvedChannelId: string,
) {
  const outboxRecord = await repositories.outbox.enqueue({
    pickId,
    target: logicalTarget,
    payload: {},
    idempotencyKey: `outbox:${pickId}:${logicalTarget}`,
  });
  await repositories.outbox.markSent(outboxRecord.id);
  await repositories.receipts.record({
    outboxId: outboxRecord.id,
    receiptType: 'discord.message',
    status: 'sent',
    channel: logicalTarget,
    externalId: `message:${pickId}`,
    payload: {
      adapter: 'discord',
      route: 'capper-pinned',
      target: logicalTarget,
      channelId: resolvedChannelId,
      destinationSource: 'cappers.metadata.discord.picksChannelId',
    },
  });
  await setDeliverySwitches(repositories, logicalTarget, false);
}

test('UTV2-1929: the settlement recap resolves the pinned channel from the receipt payload', async () => {
  // Reproduces production outbox 684ba33f-45c4-4a80-adf0-db8286c90815: a human
  // capper pick delivered to a pinned channel, whose receipt names the logical
  // target. `normalizeDiscordChannelId` cannot resolve `official-picks` -- it
  // is not numeric, and UTV2-1923 exempts human delivery targets from the
  // shared target map -- so before this lane the recap refused with
  // `no_receipt_channel_or_resolvable_outbox_target` and no human capper pick
  // could ever be told to members how it finished.
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    { eventName },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });
  authorizeDelivery(repositories, pickId);
  await seedHumanCapperDistributionReceipt(
    repositories,
    pickId,
    'discord:official-picks',
    '1384052464189440120',
  );

  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousFetch = globalThis.fetch;
  let capturedUrl = '';
  process.env.DISCORD_BOT_TOKEN = 'test-token';
  globalThis.fetch = async (input) => {
    capturedUrl = String(input);
    return new Response(JSON.stringify({ id: 'message-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const result = await runGradingPass(repositories);
    assert.equal(result.graded, 1);
    const [recapRun] = await repositories.runs.listByType('recap.post');
    assert.equal(recapRun?.status, 'succeeded');
    assert.deepEqual(recapRun?.details, {
      recapKind: 'settlement-pick',
      pickId,
      settlementRecordId: (await repositories.settlements.listByPick(pickId))[0]
        ?.id,
      pickCount: 1,
      posted: true,
      channel: '1384052464189440120',
      messageId: 'message-1',
    });
    assert.equal(
      capturedUrl,
      'https://discord.com/api/v10/channels/1384052464189440120/messages',
    );
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken === undefined) {
      delete process.env.DISCORD_BOT_TOKEN;
    } else {
      process.env.DISCORD_BOT_TOKEN = previousToken;
    }
  }
});

test('WORK-2026103005: staff-canary per-pick recap retains only its pinned private destination', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(repositories, pickId, { eventName });
  await seedGameResult(repositories, { eventId: event.id, participantId: participant.id,
    marketKey: 'points-all-game-ou', actualValue: 29 });
  const pick = await repositories.picks.findPickById(pickId);
  assert.ok(pick);
  pick.metadata = { ...(pick.metadata as Record<string, unknown>), sport: 'NBA', deliveryAuthorization: {
    version: humanCapperDeliveryAuthorizationVersion, decision: 'authorized', authority: 'server-allowlist',
    capperId: 'griff843', allowlistSource: 'UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST',
    decidedAt: '2026-03-26T00:00:00.000Z', audience: 'staff-canary',
  } };
  await seedHumanCapperDistributionReceipt(repositories, pickId, 'discord:official-picks', '1384052464189440120');
  assert.ok(repositories.killSwitch);
  for (const target of ['official-picks', 'human-capper-recaps']) {
    await repositories.killSwitch.setKilled({ target, killed: false, actor: 'test:private-recap' });
  }
  const originalToken = process.env.DISCORD_BOT_TOKEN;
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  process.env.DISCORD_BOT_TOKEN = 'test-token';
  globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ id: 'private-recap-message' }), { status: 200 });
  };
  try {
    const result = await runGradingPass(repositories);
    assert.equal(result.graded, 1);
    assert.deepEqual(urls, ['https://discord.com/api/v10/channels/1384052464189440120/messages']);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = originalToken;
  }
});

test('UTV2-1929: a non-numeric payload channelId is not a destination', async () => {
  // The payload read must not become a second way to guess a destination. A
  // channel NAME where an id belongs falls through to the receipt column and
  // then to the outbox target, both of which also fail to resolve, and the
  // recap refuses rather than posting somewhere it inferred.
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    { eventName },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });
  await seedHumanCapperDistributionReceipt(
    repositories,
    pickId,
    'discord:official-picks',
    '#griff-official-picks',
  );

  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousFetch = globalThis.fetch;
  let called = false;
  process.env.DISCORD_BOT_TOKEN = 'test-token';
  globalThis.fetch = async () => {
    called = true;
    return new Response(JSON.stringify({ id: 'message-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const result = await runGradingPass(repositories);
    assert.equal(result.graded, 1);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken === undefined) {
      delete process.env.DISCORD_BOT_TOKEN;
    } else {
      process.env.DISCORD_BOT_TOKEN = previousToken;
    }
  }
});

test('runGradingPass posts a result notice without the closing-line value, which stays saved', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    odds: -105,
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      eventExternalId: 'evt-recap-1',
      participantExternalId: 'PLAYER_RECAP_1',
    },
  );
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      capper: 'griff843',
    },
  }));
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });
  await seedClosingLine(repositories, {
    providerEventId: 'evt-recap-1',
    providerParticipantId: 'PLAYER_RECAP_1',
    marketKey: 'points-all-game-ou',
  });
  await seedDistributionReceipt(
    repositories,
    pickId,
    'discord:1296531122234327100',
  );

  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedBody = '';
  process.env.DISCORD_BOT_TOKEN = 'test-token';
  globalThis.fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedBody = String(init?.body ?? '');
    return new Response(JSON.stringify({ id: 'message-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const result = await runGradingPass(repositories);

    assert.equal(result.graded, 1);
    assert.equal(
      capturedUrl,
      'https://discord.com/api/v10/channels/1296531122234327100/messages',
    );
    const body = JSON.parse(capturedBody) as Record<string, unknown>;
    assert.equal(body['content'], '✅ **WIN** +0.95 units · Over 24.5 points');
    assert.ok(!('embeds' in body));
    const saved = await repositories.settlements.findLatestForPick(pickId);
    const savedClv = asRecord(saved?.payload)?.['clvPercent'];
    assert.equal(typeof savedClv, 'number');
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken === undefined) {
      delete process.env.DISCORD_BOT_TOKEN;
    } else {
      process.env.DISCORD_BOT_TOKEN = previousToken;
    }
  }
});

test('runGradingPass skips recap posting and logs a warning when no delivery target exists', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
    },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  const warnings: string[] = [];
  const previousToken = process.env.DISCORD_BOT_TOKEN;
  process.env.DISCORD_BOT_TOKEN = 'test-token';

  try {
    const result = await runGradingPass(repositories, {
      logger: {
        error() {},
        warn(message: string) {
          warnings.push(message);
        },
      },
    });

    assert.equal(result.graded, 1);
    assert.equal(warnings.length, 1);
    assert.match(
      warnings[0] ?? '',
      /Skipping recap for pick .*no_sent_distribution_outbox/,
    );
  } finally {
    if (previousToken === undefined) {
      delete process.env.DISCORD_BOT_TOKEN;
    } else {
      process.env.DISCORD_BOT_TOKEN = previousToken;
    }
  }
});

test('runGradingPass grades under selections by inverting the over-side result', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    selection: 'Under 24.5',
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
    },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 20,
  });

  const result = await runGradingPass(repositories);
  const settlements = await repositories.settlements.listByPick(pickId);

  assert.equal(result.graded, 1);
  assert.equal(result.details[0]?.result, 'win');
  assert.equal(settlements[0]?.result, 'win');
});

test('runGradingPass grades picks with abbreviated O/U selection format from smart-form', async () => {
  // Smart-form serializes player props as "Player Name O X.5" not "Player Name Over X.5"
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    selection: 'Jalen Brunson O 28.5',
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
    },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 30,
  });

  const result = await runGradingPass(repositories);
  const settlements = await repositories.settlements.listByPick(pickId);

  assert.equal(result.graded, 1, 'abbreviated O should be recognized as over');
  assert.equal(result.details[0]?.result, 'win');
  assert.equal(settlements[0]?.result, 'win');
});

test('runGradingPass grades picks with abbreviated U/X selection format from smart-form', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    selection: 'Donovan Mitchell U 28.5',
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
    },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 20,
  });

  const result = await runGradingPass(repositories);
  const settlements = await repositories.settlements.listByPick(pickId);

  assert.equal(result.graded, 1, 'abbreviated U should be recognized as under');
  assert.equal(result.details[0]?.result, 'win');
  assert.equal(settlements[0]?.result, 'win');
});

test('runGradingPass skips picks whose linked event is not completed', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      eventStatus: 'scheduled',
    },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  const result = await runGradingPass(repositories);
  const updatedPick = await repositories.picks.findPickById(pickId);

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.details[0]?.reason, 'event_not_completed');
  assert.equal(updatedPick?.status, 'posted');
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 0);
});

test('runGradingPass grades completed events with trusted provider provenance', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      providerKey: 'sgo',
    },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 30,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.details[0]?.outcome, 'graded');
  assert.equal(result.details[0]?.result, 'win');
});

test('runGradingPass skips completed events with missing provider provenance', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      providerKey: null,
    },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 30,
  });
  const warnings: string[] = [];

  const result = await runGradingPass(repositories, {
    logger: {
      error: () => {},
      warn: (message) => warnings.push(message),
    },
  });

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  assert.equal(
    result.details[0]?.reason,
    'event_provenance_untrusted_provider',
  );
  assert.match(warnings[0] ?? '', /event_provenance_untrusted_provider/);
});

test('runGradingPass skips completed events without an ingestion cycle marker', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      ingestionCycleRunId: null,
    },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 30,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  assert.equal(
    result.details[0]?.reason,
    'event_provenance_missing_ingestion_cycle',
  );
});

test('runGradingPass skips picks when no matching game result exists', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  await attachPlayerEventContext(repositories, pickId, { eventName });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.details[0]?.reason, 'game_result_not_found');
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 0);
});

test('runGradingPass skips retry-pending pick without incrementing attempts', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  await attachPlayerEventContext(repositories, pickId, { eventName });
  const retryState: GradingRetryState = new Map([
    [
      pickId,
      {
        attempts: 1,
        retryAfter: Date.now() + 60_000,
      },
    ],
  ]);

  const result = await runGradingPass(repositories, { retryState });

  assert.equal(result.skipped, 1);
  assert.equal(result.details[0]?.reason, 'game_result_retry_pending');
  assert.equal(retryState.get(pickId)?.attempts, 1);
});

test('runGradingPass re-attempts and grades pick when retryAfter has elapsed', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
    },
  );
  const retryState: GradingRetryState = new Map([
    [
      pickId,
      {
        attempts: 1,
        retryAfter: Date.now() - 1,
      },
    ],
  ]);
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  const result = await runGradingPass(repositories, { retryState });

  assert.equal(result.graded, 1);
  assert.equal(result.details[0]?.result, 'win');
  assert.equal(retryState.has(pickId), false);
});

test('runGradingPass marks pick as grade_skipped_final after 3 failed attempts', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  await attachPlayerEventContext(repositories, pickId, { eventName });
  const retryState: GradingRetryState = new Map([
    [
      pickId,
      {
        attempts: 2,
        retryAfter: Date.now() - 1,
      },
    ],
  ]);

  const result = await runGradingPass(repositories, { retryState });

  assert.equal(result.skipped, 1);
  assert.equal(result.details[0]?.reason, 'grade_skipped_final');
  assert.equal(retryState.get(pickId)?.attempts, 3);
});

test('runGradingPass is idempotent across repeated executions', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
    },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 30,
  });

  const first = await runGradingPass(repositories);
  const second = await runGradingPass(repositories);
  const settlements = await repositories.settlements.listByPick(pickId);

  assert.equal(first.graded, 1);
  assert.equal(second.attempted, 0);
  assert.equal(second.graded, 0);
  assert.equal(settlements.length, 1);
});

test('runGradingPass skips picks with no participant link', async () => {
  const { repositories, pickId } = await createPostedPickFixture();

  const result = await runGradingPass(repositories);

  assert.equal(result.skipped, 1);
  assert.equal(result.details[0]?.pickId, pickId);
  assert.equal(result.details[0]?.reason, 'missing_participant_id');
  assert.equal(result.details[0]?.marketFamily, 'player_prop');
  assert.equal(result.details[0]?.participantRequirement, 'required');
});

test('runGradingPass resolves participant linkage from pick metadata when participant_id is missing', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    selection: 'Jalen Brunson Over 24.5',
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      participantExternalId: 'JALEN_BRUNSON_1_NBA',
      participantName: 'Jalen Brunson',
      eventName,
    },
  );
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: null,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      sport: 'NBA',
      player: 'Jalen Brunson',
      eventName,
    },
  }));
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.details[0]?.result, 'win');
});

test('runGradingPass grades player props when game_results uses canonical market key', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    market: 'points-all-game-ou',
    selection: 'Jalen Brunson Over 24.5',
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      participantExternalId: 'JALEN_BRUNSON_CANONICAL',
      participantName: 'Jalen Brunson',
      eventName,
    },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'player_points_ou',
    actualValue: 29,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.details[0]?.result, 'win');
});

test('runGradingPass resolves participant linkage from metadata playerId before fuzzy name matching', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    selection: 'Jalen Brunson Over 24.5',
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      participantExternalId: 'JALEN_BRUNSON_1_NBA',
      participantName: 'Jalen Brunson',
      eventName,
    },
  );
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: null,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      sport: 'NBA',
      playerId: participant.id,
      eventName,
    },
  }));
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.details[0]?.result, 'win');
});

test('runGradingPass keeps fail-closed behavior when metadata-only participant resolution is ambiguous', async () => {
  const { repositories, pickId } = await createPostedPickFixture({
    selection: 'Jalen Brunson Over 24.5',
  });
  const firstParticipant = await repositories.participants.upsertByExternalId({
    externalId: 'JALEN_BRUNSON_1_NBA',
    displayName: 'Jalen Brunson',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const secondParticipant = await repositories.participants.upsertByExternalId({
    externalId: 'JALEN_BRUNSON_DUPLICATE',
    displayName: 'Jalen Brunson',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  assert.notEqual(firstParticipant.id, secondParticipant.id);
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: null,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      sport: 'NBA',
      player: 'Jalen Brunson',
      eventName: 'Knicks vs Heat',
    },
  }));

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.details[0]?.reason, 'missing_participant_id');
});

test('runGradingPass skips picks when no event link can be resolved', async () => {
  const { repositories, pickId } = await createPostedPickFixture();
  mutatePick(repositories, pickId, (existing) => {
    const metadata = { ...(asRecord(existing.metadata) ?? {}) };
    delete metadata.eventName;
    delete metadata.eventId;
    return {
      ...existing,
      participant_id: 'unlinked-participant',
      metadata,
    };
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.skipped, 1);
  assert.equal(result.details[0]?.reason, 'event_link_not_found');
});

test('runGradingPass reports a missing link before explicit-id or name conflicts', async () => {
  for (const identity of [
    { eventId: 'unlinked-event', eventName: 'Named Unlinked Event' },
    { eventName: 'Named Unlinked Event' },
  ]) {
    const { repositories, pickId } = await createPostedPickFixture();
    mutatePick(repositories, pickId, (existing) => ({
      ...existing,
      participant_id: 'unlinked-participant',
      metadata: {
        ...(asRecord(existing.metadata) ?? {}),
        ...identity,
      },
    }));

    const result = await runGradingPass(repositories);

    assert.equal(result.graded, 0);
    assert.equal(result.details[0]?.reason, 'event_link_not_found');
    assert.equal(
      (await repositories.settlements.listByPick(pickId)).length,
      0,
    );
  }
});

test('runGradingPass fails closed when explicit eventId is not an eligible linked event', async () => {
  const { repositories, pickId } = await createPostedPickFixture({
    eventName: 'Explicit Identity Event',
  });
  await attachPlayerEventCandidates(repositories, pickId, {
    pickEventName: 'Explicit Identity Event',
    explicitEventId: 'not-a-linked-event',
    candidates: [
      {
        eventName: 'Explicit Identity Event',
        startsAt: '2026-04-18T20:00:00.000Z',
      },
    ],
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.details[0]?.reason, 'event_id_mismatch');
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 0);
});

test('runGradingPass grades only the eligible linked event named by explicit eventId', async () => {
  const { repositories, pickId } = await createPostedPickFixture({
    eventName: 'Explicit Identity Event',
  });
  const { events } = await attachPlayerEventCandidates(repositories, pickId, {
    pickEventName: 'Explicit Identity Event',
    candidates: [
      {
        eventName: 'Explicit Identity Event',
        startsAt: '2026-04-18T20:00:00.000Z',
        actualValue: 29,
      },
    ],
  });
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventId: events[0]!.id,
    },
  }));

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.details[0]?.result, 'win');
});

test('runGradingPass excludes a cross-sport same-name event from the candidate set', async () => {
  const { repositories, pickId } = await createPostedPickFixture({
    eventName: 'Shared Event Name',
  });
  const { events } = await attachPlayerEventCandidates(repositories, pickId, {
    pickEventName: 'Shared Event Name',
    sportId: 'NBA',
    candidates: [
      {
        eventName: 'Shared Event Name',
        startsAt: '2026-04-18T20:00:00.000Z',
        sportId: 'NFL',
        actualValue: 10,
      },
      {
        eventName: 'Shared Event Name',
        startsAt: '2026-08-18T20:00:00.000Z',
        sportId: 'NBA',
        actualValue: 30,
      },
    ],
  });

  const result = await runGradingPass(repositories);
  const [settlement] = await repositories.settlements.listByPick(pickId);
  const gradingContext = (settlement?.payload as Record<string, unknown>)?.[
    'gradingContext'
  ] as Record<string, unknown>;

  assert.equal(result.graded, 1);
  assert.equal(gradingContext.eventId, events[1]!.id);
  assert.notEqual(gradingContext.eventId, events[0]!.id);
});

test('runGradingPass selects the unique exact name match without considering start times', async () => {
  const { repositories, pickId } = await createPostedPickFixture({
    eventName: 'Correct Far Event',
  });
  const { events } = await attachPlayerEventCandidates(repositories, pickId, {
    pickEventName: 'Correct Far Event',
    candidates: [
      {
        eventName: 'Wrong Near Event',
        startsAt: '2026-04-18T20:00:00.000Z',
        actualValue: 10,
      },
      {
        eventName: 'Correct Far Event',
        startsAt: '2027-04-18T20:00:00.000Z',
        actualValue: 30,
      },
    ],
  });
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventStartTime: '2026-04-18T20:00:01.000Z',
    },
  }));

  const result = await runGradingPass(repositories);
  const [settlement] = await repositories.settlements.listByPick(pickId);
  const gradingContext = (settlement?.payload as Record<string, unknown>)?.[
    'gradingContext'
  ] as Record<string, unknown>;

  assert.equal(result.graded, 1);
  assert.equal(gradingContext.eventId, events[1]!.id);
});

test('runGradingPass reports event_name_mismatch and never falls back to linked events', async () => {
  const { repositories, pickId } = await createPostedPickFixture({
    eventName: 'Missing Named Event',
  });
  await attachPlayerEventCandidates(repositories, pickId, {
    pickEventName: 'Missing Named Event',
    candidates: [
      { eventName: 'Other Event A', startsAt: '2026-04-18T20:00:00.000Z' },
      { eventName: 'Other Event B', startsAt: '2026-04-19T20:00:00.000Z' },
    ],
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.details[0]?.reason, 'event_name_mismatch');
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 0);
});

test('runGradingPass accepts one linked candidate when pick has no event id or name', async () => {
  const { repositories, pickId } = await createPostedPickFixture();
  await attachPlayerEventCandidates(repositories, pickId, {
    pickEventName: null,
    explicitEventId: null,
    candidates: [
      { eventName: 'Only Linked Event', startsAt: '2026-04-18T20:00:00.000Z' },
    ],
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
});

test('runGradingPass rejects multiple linked candidates when pick has no event id or name', async () => {
  const { repositories, pickId } = await createPostedPickFixture();
  await attachPlayerEventCandidates(repositories, pickId, {
    pickEventName: null,
    explicitEventId: null,
    candidates: [
      { eventName: 'Linked Event A', startsAt: '2026-04-18T20:00:00.000Z' },
      { eventName: 'Linked Event B', startsAt: '2026-04-18T23:00:00.000Z' },
    ],
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.details[0]?.reason, 'event_match_ambiguous');
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 0);
});

test('null-event WNBA and NCAAF picks are classified and never settled', async () => {
  for (const sportId of ['WNBA', 'NCAAF']) {
    const { repositories, pickId } = await createPostedPickFixture({
      eventName: `${sportId} Track Only Event`,
    });
    const participant = await repositories.participants.upsertByExternalId({
      externalId: `${sportId}_TRACK_ONLY_PARTICIPANT`,
      displayName: `${sportId} Track Only Participant`,
      participantType: 'player',
      sport: sportId,
      league: sportId,
      metadata: {},
    });
    mutatePick(repositories, pickId, (existing) => ({
      ...existing,
      participant_id: participant.id,
      sport_id: sportId,
      metadata: {
        ...(asRecord(existing.metadata) ?? {}),
        sport: sportId,
        eventId: null,
      },
    }));

    const result = await runGradingPass(repositories);

    assert.equal(result.graded, 0, sportId);
    assert.equal(result.details[0]?.reason, 'event_link_not_found', sportId);
    assert.equal(
      (await repositories.settlements.listByPick(pickId)).length,
      0,
      sportId,
    );
  }
});

test('runGradingPass skips picks whose betting line is null', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    line: null,
  });
  await attachPlayerEventContext(repositories, pickId, { eventName });

  const result = await runGradingPass(repositories);

  assert.equal(result.skipped, 1);
  assert.equal(result.details[0]?.reason, 'missing_line');
});

test('runGradingPass separates same-name linked events by the date of the pick', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    eventName: 'Nuggets vs Clippers',
    selection: 'Fixture Player Over 24.5',
    line: 24.5,
  });
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_REPEAT_APR17',
    displayName: 'Fixture Player',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const wrongApril16Event = await repositories.events.upsertByExternalId({
    externalId: 'evt-repeat-apr16',
    sportId: 'NBA',
    eventName,
    eventDate: '2026-04-16',
    status: 'completed',
    metadata: trustedEventMetadata({ startsAt: '2026-04-16T23:30:00.000Z' }),
  });
  const intendedApril17Event = await repositories.events.upsertByExternalId({
    externalId: 'evt-repeat-apr17',
    sportId: 'NBA',
    eventName,
    eventDate: '2026-04-17',
    status: 'completed',
    metadata: trustedEventMetadata({ startsAt: '2026-04-17T23:30:00.000Z' }),
  });
  await repositories.eventParticipants.upsert({
    eventId: wrongApril16Event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.eventParticipants.upsert({
    eventId: intendedApril17Event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: participant.id,
    created_at: '2026-04-16T23:45:00.000Z',
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventName,
      eventStartTime: '2026-04-17T23:30:00.000Z',
    },
  }));
  await seedGameResult(repositories, {
    eventId: wrongApril16Event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 12,
    sourcedAt: '2026-04-17T02:00:00.000Z',
  });
  await seedGameResult(repositories, {
    eventId: intendedApril17Event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 31,
    sourcedAt: '2026-04-18T02:00:00.000Z',
  });

  const result = await runGradingPass(repositories);

  // WORK-2026121511 rule 4: the pick's own date separates two games with one name.
  assert.equal(result.graded, 1);
  const [settlement] = await repositories.settlements.listByPick(pickId);
  const context = asRecord(asRecord(settlement?.payload)?.gradingContext);
  assert.equal(context?.eventId, intendedApril17Event.id);
  assert.equal(context?.eventMatchedBy, 'name_and_date');
});

test('runGradingPass refuses a unique name match on another date', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    eventName: 'Knicks vs Heat',
    selection: 'Fixture Player Over 24.5',
    line: 24.5,
  });
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_HISTORICAL_MISMATCH',
    displayName: 'Fixture Player',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const historicalEvent = await repositories.events.upsertByExternalId({
    externalId: 'evt-historical-feb',
    sportId: 'NBA',
    eventName,
    eventDate: '2026-02-06',
    status: 'completed',
    metadata: trustedEventMetadata({ startsAt: '2026-02-06T03:00:00.000Z' }),
  });
  await repositories.eventParticipants.upsert({
    eventId: historicalEvent.id,
    participantId: participant.id,
    role: 'competitor',
  });
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: participant.id,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventName,
      eventStartTime: '2026-04-18T02:30:00.000Z',
    },
  }));
  await seedGameResult(repositories, {
    eventId: historicalEvent.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 31,
    sourcedAt: '2026-02-06T05:30:00.000Z',
  });

  const result = await runGradingPass(repositories);

  // WORK-2026121511 rule 4: a name alone never selects a game on another date.
  assert.equal(result.graded, 0);
  assert.equal(result.details[0]?.reason, 'event_date_mismatch');
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 0);
});

test('recordGradedSettlement enriches the grading settlement payload with CLV when a closing line exists', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    odds: -105,
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      eventExternalId: 'evt-clv-1',
      participantExternalId: 'PLAYER_CLV_1',
    },
  );
  const gameResult = await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });
  await seedClosingLine(repositories, {
    providerEventId: 'evt-clv-1',
    providerParticipantId: 'PLAYER_CLV_1',
    marketKey: 'points-all-game-ou',
  });

  const result = await recordGradedSettlement(
    pickId,
    'win',
    {
      actualValue: gameResult.actual_value,
      marketKey: gameResult.market_key,
      eventId: gameResult.event_id,
      gameResultId: gameResult.id,
    },
    repositories,
  );

  const payload = result.settlementRecord.payload as Record<string, unknown>;
  const clv = payload.clv as Record<string, unknown> | null;
  assert.ok(clv);
  assert.equal(clv?.providerKey, 'sgo');
  assert.equal(result.finalLifecycleState, 'settled');
});

test('WORK-2026122511: graded, settled by hand or corrected, a newer price from another feed never replaces SGO\'s', async () => {
  const setUp = async () => {
    const { repositories, pickId, eventName } = await createPostedPickFixture({ odds: -105 });
    const { participant, event } = await attachPlayerEventContext(repositories, pickId, {
      eventName, eventExternalId: 'evt-feeds', participantExternalId: 'PLAYER_FEEDS', startsAt: '2026-03-28T23:00:00.000Z',
    });
    const gameResult = await seedGameResult(repositories, {
      eventId: event.id, participantId: participant.id, marketKey: 'points-all-game-ou', actualValue: 29,
    });
    await repositories.providerOffers.upsertBatch(
      ([['sgo', '2026-03-28T22:50:00.000Z', -120], ['other-feed', '2026-03-28T22:58:00.000Z', 300]] as const).map(
        ([providerKey, snapshotAt, overOdds]) => ({
          providerKey, providerEventId: 'evt-feeds', providerMarketKey: 'points-all-game-ou', providerParticipantId: 'PLAYER_FEEDS',
          sportKey: 'NBA', line: 24.5, overOdds, underOdds: -110, devigMode: 'PAIRED' as const, isOpening: false, isClosing: false,
          snapshotAt, bookmakerKey: 'pinnacle', idempotencyKey: `evt-feeds:${providerKey}`,
        }),
      ),
    );
    return { repositories, pickId, gameResult };
  };
  const byHand = (repositories: Awaited<ReturnType<typeof setUp>>['repositories'], pickId: string, evidenceRef: string) =>
    recordPickSettlement(
      pickId,
      { status: 'settled', result: 'win', source: 'operator', confidence: 'confirmed', evidenceRef, settledBy: 'operator' },
      repositories,
    );
  const readClose = ({ settlementRecord }: { settlementRecord: { payload: unknown } }) => {
    const { clv } = settlementRecord.payload as { clv: { closingOdds: number; providerKey: string } | null };
    return clv && [clv.closingOdds, clv.providerKey];
  };

  const graded = await setUp();
  assert.deepEqual(
    readClose(await recordGradedSettlement(
      graded.pickId,
      'win',
      {
        actualValue: graded.gameResult.actual_value, marketKey: graded.gameResult.market_key,
        eventId: graded.gameResult.event_id, gameResultId: graded.gameResult.id,
      },
      graded.repositories,
    )),
    [-120, 'sgo'],
    'graded',
  );
  const hand = await setUp();
  assert.deepEqual(readClose(await byHand(hand.repositories, hand.pickId, 'boxscore://nba/feeds')), [-120, 'sgo'], 'by hand');
  const corrected = await byHand(hand.repositories, hand.pickId, 'boxscore://nba/feeds-again');
  assert.ok(corrected.settlementRecord.corrects_id, 'the second is a correction');
  assert.deepEqual(readClose(corrected), [-120, 'sgo'], 'corrected');
});

test('recordGradedSettlement writes clvRaw and clvPercent as top-level payload keys', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    odds: -105,
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      eventExternalId: 'evt-clv-top-level',
      participantExternalId: 'PLAYER_CLV_TOP_LEVEL',
    },
  );
  const gameResult = await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });
  await seedClosingLine(repositories, {
    providerEventId: 'evt-clv-top-level',
    providerParticipantId: 'PLAYER_CLV_TOP_LEVEL',
    marketKey: 'points-all-game-ou',
  });

  const result = await recordGradedSettlement(
    pickId,
    'win',
    {
      actualValue: gameResult.actual_value,
      marketKey: gameResult.market_key,
      eventId: gameResult.event_id,
      gameResultId: gameResult.id,
    },
    repositories,
  );

  const payload = result.settlementRecord.payload as Record<string, unknown>;
  assert.equal(typeof payload.clvRaw, 'number');
  assert.equal(typeof payload.clvPercent, 'number');
});

// WORK-2026121563: Over -105 against a close of Over +110. The close paid more, so the pick did
// not beat it: 0.476190 - 0.512195 = -0.036005 (main said it beat the close).
test('recordGradedSettlement writes beatsClosingLine false when the close paid more than the pick (-105 vs +110)', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    odds: -105,
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      eventExternalId: 'evt-clv-true',
      participantExternalId: 'PLAYER_CLV_TRUE',
    },
  );
  const gameResult = await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });
  await seedClosingLine(repositories, {
    providerEventId: 'evt-clv-true',
    providerParticipantId: 'PLAYER_CLV_TRUE',
    marketKey: 'points-all-game-ou',
  });

  const result = await recordGradedSettlement(
    pickId,
    'win',
    {
      actualValue: gameResult.actual_value,
      marketKey: gameResult.market_key,
      eventId: gameResult.event_id,
      gameResultId: gameResult.id,
    },
    repositories,
  );

  const payload = result.settlementRecord.payload as Record<string, unknown>;
  assert.equal(payload.beatsClosingLine, false);
  assert.equal(payload.clvRaw, -0.036005);
  assert.equal(payload.clvVersion, 2);
});

// WORK-2026121563: Over +150 against a close of Over +110. The pick got the better price, so it
// beat the close: 0.476190 - 0.400000 = +0.076190 (main said it did not).
test('recordGradedSettlement writes beatsClosingLine true when the pick got a better price than the close (+150 vs +110)', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    odds: 150,
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      eventExternalId: 'evt-clv-false',
      participantExternalId: 'PLAYER_CLV_FALSE',
    },
  );
  const gameResult = await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });
  await seedClosingLine(repositories, {
    providerEventId: 'evt-clv-false',
    providerParticipantId: 'PLAYER_CLV_FALSE',
    marketKey: 'points-all-game-ou',
  });

  const result = await recordGradedSettlement(
    pickId,
    'win',
    {
      actualValue: gameResult.actual_value,
      marketKey: gameResult.market_key,
      eventId: gameResult.event_id,
      gameResultId: gameResult.id,
    },
    repositories,
  );

  const payload = result.settlementRecord.payload as Record<string, unknown>;
  assert.equal(payload.beatsClosingLine, true);
  assert.equal(payload.clvRaw, 0.07619);
  assert.equal(payload.clvVersion, 2);
});

test('recordGradedSettlement omits top-level CLV keys when no closing line exists', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    odds: -105,
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      eventExternalId: 'evt-clv-none',
      participantExternalId: 'PLAYER_CLV_NONE',
    },
  );
  const gameResult = await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  const result = await recordGradedSettlement(
    pickId,
    'win',
    {
      actualValue: gameResult.actual_value,
      marketKey: gameResult.market_key,
      eventId: gameResult.event_id,
      gameResultId: gameResult.id,
    },
    repositories,
  );

  const payload = result.settlementRecord.payload as Record<string, unknown>;
  assert.equal('clvRaw' in payload, false);
  assert.equal('clvPercent' in payload, false);
  assert.equal('beatsClosingLine' in payload, false);
  assert.equal(payload.clvStatus, 'missing_closing_line');
  assert.equal(payload.clvUnavailableReason, 'missing_closing_line');
});

test('INIT-4.3.2: recordGradedSettlement quarantines CLV (null) when only opening line available — proxy removed', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    odds: -105,
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      eventExternalId: 'evt-clv-opening-fallback',
      participantExternalId: 'PLAYER_CLV_OPENING',
    },
  );
  const gameResult = await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-clv-opening-fallback',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_CLV_OPENING',
      sportKey: 'NBA',
      line: 24.5,
      overOdds: -115,
      underOdds: -105,
      devigMode: 'PAIRED',
      isOpening: true,
      isClosing: false,
      snapshotAt: '2026-03-26T23:35:00.000Z',
      idempotencyKey: 'opening-line-clv-visibility',
      bookmakerKey: null,
    },
  ]);

  const result = await recordGradedSettlement(
    pickId,
    'win',
    {
      actualValue: gameResult.actual_value,
      marketKey: gameResult.market_key,
      eventId: gameResult.event_id,
      gameResultId: gameResult.id,
    },
    repositories,
  );

  const payload = result.settlementRecord.payload as Record<string, unknown>;
  assert.equal(
    payload.clvStatus,
    'missing_closing_line',
    'CLV quarantined when only opening line available',
  );
  assert.equal(payload.clvUnavailableReason, 'missing_closing_line');
  assert.equal(
    payload.isOpeningLineFallback,
    undefined,
    'isOpeningLineFallback removed by INIT-4.3.2',
  );
});

test('recordGradedSettlement produces non-null CLV when a future sibling event is closer by date (UTV2-453 regression)', async () => {
  // Reproduces the production bug: pick created 2026-04-04, graded against the April 3 event
  // (completed), but CLV was returning null because the April 6 event (scheduled, closer by 30h)
  // was selected by proximity. The fix: CLV now uses gradingContext.eventId directly.
  const { repositories, pickId } = await createPostedPickFixture({
    odds: -112,
  });

  // The event that grading resolved to (completed April 3 game)
  const { participant, event: gradedEvent } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      participantExternalId: 'PLAYER_453_A',
      participantName: 'Fixture Player 453',
      eventExternalId: 'evt-453-apr3',
      eventName: 'Team A vs Team B — Apr 3',
      eventDate: '2026-04-03',
      eventStatus: 'completed',
      startsAt: '2026-04-03T02:30:00.000Z',
    },
  );

  // A FUTURE sibling event that is closer in calendar time to the pick creation date.
  // Without the fix, CLV would pick this event and find no offers → return null.
  const futureEvent = await repositories.events.upsertByExternalId({
    externalId: 'evt-453-apr6',
    sportId: 'NBA',
    eventName: 'Team A vs Team C — Apr 6',
    eventDate: '2026-04-06',
    status: 'scheduled',
    metadata: trustedEventMetadata({ startsAt: '2026-04-06T01:00:00.000Z' }),
  });
  await repositories.eventParticipants.upsert({
    eventId: futureEvent.id,
    participantId: participant.id,
    role: 'competitor',
  });

  const gameResult = await seedGameResult(repositories, {
    eventId: gradedEvent.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  // Closing line exists only for the April 3 event — not the April 6 event.
  await seedClosingLine(repositories, {
    providerEventId: 'evt-453-apr3',
    providerParticipantId: 'PLAYER_453_A',
    marketKey: 'points-all-game-ou',
    snapshotAt: '2026-04-03T02:20:00.000Z',
  });

  const result = await recordGradedSettlement(
    pickId,
    'win',
    {
      actualValue: gameResult.actual_value,
      marketKey: gameResult.market_key,
      eventId: gradedEvent.id, // grading resolved this — CLV must use the same
      gameResultId: gameResult.id,
    },
    repositories,
  );

  const payload = result.settlementRecord.payload as Record<string, unknown>;
  const clv = payload.clv as Record<string, unknown> | null;
  assert.ok(
    clv !== null,
    'CLV must not be null when a closing line exists for the graded event',
  );
  assert.equal(clv?.providerKey, 'sgo');
});

test('runGradingPass writes settlement.graded audit rows with gradingContext payload', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
    },
  );
  const gameResult = await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 27,
  });

  await runGradingPass(repositories);

  const auditRecords = (
    repositories.audit as unknown as {
      records: Array<Record<string, unknown>>;
    }
  ).records;
  const audit = auditRecords.find(
    (record) => record.action === 'settlement.graded',
  );
  const payload = audit?.payload as Record<string, unknown> | undefined;
  const gradingContext = payload?.gradingContext as
    | Record<string, unknown>
    | undefined;

  assert.ok(audit);
  assert.equal(audit?.actor, 'grading-service');
  assert.equal(gradingContext?.gameResultId, gameResult.id);
  assert.equal(gradingContext?.actualValue, 27);
});

test('runGradingPass counts write failures as errors and continues grading later picks', async () => {
  const {
    repositories,
    pickId: firstPickId,
    eventName: firstEventName,
  } = await createPostedPickFixture({ eventName: 'First Event' });
  const { participant: firstParticipant, event: firstEvent } =
    await attachPlayerEventContext(repositories, firstPickId, {
      eventName: firstEventName,
    });
  await seedGameResult(repositories, {
    eventId: firstEvent.id,
    participantId: firstParticipant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  const secondCreated = await processSubmission(
    {
      source: 'api',
      market: 'points-all-game-ou',
      selection: 'Over 24.5',
      line: 24.5,
      odds: -110,
      eventName: 'Second Event',
    },
    repositories,
  );
  await transitionPickLifecycle(
    repositories.picks,
    secondCreated.pick.id,
    'queued',
    'queued',
  );
  await transitionPickLifecycle(
    repositories.picks,
    secondCreated.pick.id,
    'posted',
    'posted',
    'poster',
  );
  const { participant: secondParticipant, event: secondEvent } =
    await attachPlayerEventContext(repositories, secondCreated.pick.id, {
      eventName: 'Second Event',
    });
  await seedGameResult(repositories, {
    eventId: secondEvent.id,
    participantId: secondParticipant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 31,
  });

  const originalRecord = repositories.settlements.record.bind(
    repositories.settlements,
  );
  let shouldFailFirstWrite = true;
  repositories.settlements.record = async (input) => {
    if (shouldFailFirstWrite) {
      shouldFailFirstWrite = false;
      throw new Error('settlement write failed');
    }
    return originalRecord(input);
  };

  const result = await runGradingPass(repositories);

  assert.equal(result.attempted, 2);
  assert.equal(result.graded, 1);
  assert.equal(result.errors, 1);
  assert.equal(result.details[0]?.outcome, 'error');
  assert.equal(result.details[1]?.outcome, 'graded');
  assert.equal(
    (await repositories.settlements.listByPick(firstPickId)).length,
    0,
  );
  assert.equal(
    (await repositories.settlements.listByPick(secondCreated.pick.id)).length,
    1,
  );
});

// ---------------------------------------------------------------------------
// UTV2-753: recordGradedSettlement must include profitLossUnits
// ---------------------------------------------------------------------------

test('recordGradedSettlement includes profitLossUnits for a win at negative odds', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    odds: -160,
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      eventExternalId: 'evt-pnl-win',
      participantExternalId: 'PLAYER_PNL_WIN',
    },
  );
  const gameResult = await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  const result = await recordGradedSettlement(
    pickId,
    'win',
    {
      actualValue: gameResult.actual_value,
      marketKey: gameResult.market_key,
      eventId: gameResult.event_id,
      gameResultId: gameResult.id,
    },
    repositories,
  );

  const payload = result.settlementRecord.payload as Record<string, unknown>;
  // stake=1 (null fallback), odds=-160 → 1 * (100/160) = 0.625 → rounds to 0.63
  assert.equal(payload.profitLossUnits, 0.63);
});

test('recordGradedSettlement includes profitLossUnits for a loss', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    odds: -105,
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      eventName,
      eventExternalId: 'evt-pnl-loss',
      participantExternalId: 'PLAYER_PNL_LOSS',
    },
  );
  const gameResult = await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 20,
  });

  const result = await recordGradedSettlement(
    pickId,
    'loss',
    {
      actualValue: gameResult.actual_value,
      marketKey: gameResult.market_key,
      eventId: gameResult.event_id,
      gameResultId: gameResult.id,
    },
    repositories,
  );

  const payload = result.settlementRecord.payload as Record<string, unknown>;
  // stake=1 (null fallback), loss → -1
  assert.equal(payload.profitLossUnits, -1);
});

function mutatePick(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  pickId: string,
  mutate: (existing: Record<string, unknown>) => Record<string, unknown>,
) {
  const pickRepository = repositories.picks as unknown as {
    picks: Map<string, Record<string, unknown>>;
  };
  const existing = pickRepository.picks.get(pickId);
  if (!existing) {
    throw new Error(`Missing pick for test mutation: ${pickId}`);
  }

  pickRepository.picks.set(pickId, mutate(existing));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// ---------------------------------------------------------------------------
// UTV2-144: system_runs observability for grading.run
// ---------------------------------------------------------------------------

test('runGradingPass writes a grading.run system_runs row on completion', async () => {
  const { repositories, pickId } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 30,
  });

  const result = await runGradingPass(repositories, {
    now: () => new Date('2026-03-27T01:00:00.000Z'),
  });

  const runs = await repositories.runs.listByType('grading.run');
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.run_type, 'grading.run');
  assert.equal(runs[0]?.status, 'succeeded');
  assert.equal(result.outcomeClass, 'succeeded_with_work');
  assert.equal(
    (runs[0]?.details as Record<string, unknown>)?.['picksGraded'],
    1,
  );
  assert.equal((runs[0]?.details as Record<string, unknown>)?.['failed'], 0);
  assert.equal(
    (runs[0]?.details as Record<string, unknown>)?.['outcome_class'],
    'succeeded_with_work',
  );
  assert.equal(
    (runs[0]?.details as Record<string, unknown>)?.['graded_count'],
    1,
  );
});

test('fresh empty grading input is a no-op, never successful work', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedGameResult(repositories, {
    eventId: 'unrelated-fresh-event',
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 210,
    sourcedAt: '2026-09-19T11:00:00.000Z',
  });

  const result = await runGradingPass(repositories, {
    now: () => new Date('2026-09-19T12:00:00.000Z'),
  });
  const [run] = await repositories.runs.listByType('grading.run');
  const details = run?.details as Record<string, unknown>;

  assert.equal(result.attempted, 0);
  assert.equal(result.outcomeClass, 'no_op_no_input');
  assert.equal(run?.status, 'succeeded');
  assert.equal(details['restricted'], false);
  assert.equal(details['requested_pick_count'], null);
  assert.equal(details['outcome_class'], 'no_op_no_input');
  assert.equal(details['rows_scanned'], 0);
  assert.equal(details['gradeable_rows'], 0);
  assert.equal(details['graded_count'], 0);
  assert.deepEqual(details['skipped_reasons'], {});
  assert.equal(
    details['newest_game_result_sourced_at'],
    '2026-09-19T11:00:00.000Z',
  );
  assert.equal(
    (details['input_freshness'] as Record<string, unknown>)['status'],
    'fresh',
  );
});

test('stale data-dependent skips produce degraded_stale_input and failed status', async () => {
  const { repositories, pickId } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'rebounds-all-game-ou',
    actualValue: 8,
    sourcedAt: '2026-09-19T04:59:59.999Z',
  });

  const result = await runGradingPass(repositories, {
    now: () => new Date('2026-09-19T12:00:00.000Z'),
  });
  const [run] = await repositories.runs.listByType('grading.run');
  const details = run?.details as Record<string, unknown>;

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.outcomeClass, 'degraded_stale_input');
  assert.equal(run?.status, 'failed');
  assert.equal(details['outcome_class'], 'degraded_stale_input');
  assert.equal(details['data_dependent_skipped_count'], 1);
  assert.deepEqual(details['skipped_reasons'], { game_result_not_found: 1 });
  assert.equal(details['freshness_threshold_hours'], 6);
  assert.equal(
    (details['input_freshness'] as Record<string, unknown>)['status'],
    'stale',
  );
  assert.equal(
    (details['input_freshness'] as Record<string, unknown>)['threshold_ms'],
    GRADING_INPUT_FRESHNESS_THRESHOLD_MS,
  );
});

test('identity skips are counted separately from stale-data skips and retain per-pick evidence', async () => {
  const { repositories, pickId } = await createPostedPickFixture({
    eventName: 'Identity Evidence Event',
  });
  await attachPlayerEventCandidates(repositories, pickId, {
    pickEventName: 'Identity Evidence Event',
    explicitEventId: 'wrong-event-id',
    candidates: [
      {
        eventName: 'Identity Evidence Event',
        startsAt: '2026-04-18T20:00:00.000Z',
      },
    ],
  });

  const result = await runGradingPass(repositories, {
    now: () => new Date('2026-09-19T12:00:00.000Z'),
  });
  const [run] = await repositories.runs.listByType('grading.run');
  const details = run?.details as Record<string, unknown>;

  assert.equal(result.outcomeClass, 'no_op_nothing_gradeable');
  assert.equal(run?.status, 'succeeded');
  assert.equal(details['data_dependent_skipped_count'], 0);
  assert.equal(details['identity_skipped_count'], 1);
  assert.deepEqual(details['skipped_reasons'], { event_id_mismatch: 1 });
  assert.deepEqual(details['skipped_picks'], [
    { pick_id: pickId, reason: 'event_id_mismatch' },
  ]);
  assert.equal(details['skipped_picks_truncated_count'], 0);
});

test('grading run details bound per-pick skip evidence and count truncation', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const pickIds: string[] = [];
  for (let index = 0; index < GRADING_SKIP_EVIDENCE_LIMIT + 1; index += 1) {
    const fixture = await createPostedPickFixture({
      repositories,
      market: 'unsupported-proof-market',
      eventName: `Bounded Skip Evidence ${index}`,
    });
    pickIds.push(fixture.pickId);
  }

  const result = await runGradingPass(repositories);
  const [run] = await repositories.runs.listByType('grading.run');
  const details = run?.details as Record<string, unknown>;
  const skippedPicks = details['skipped_picks'] as Array<{
    pick_id: string;
    reason: string;
  }>;

  assert.equal(result.skipped, GRADING_SKIP_EVIDENCE_LIMIT + 1);
  assert.equal(skippedPicks.length, GRADING_SKIP_EVIDENCE_LIMIT);
  assert.deepEqual(skippedPicks[0], {
    pick_id: pickIds[0],
    reason: 'unsupported_market_family',
  });
  assert.equal(details['skipped_picks_truncated_count'], 1);
});

test('a skips-only pass is nothing-gradeable, never succeeded_with_work and never no-input', async () => {
  const { repositories } = await createPostedPickFixture({
    market: 'unsupported-proof-market',
  });

  const result = await runGradingPass(repositories, {
    now: () => new Date('2026-09-19T12:00:00.000Z'),
  });
  const [run] = await repositories.runs.listByType('grading.run');
  const details = run?.details as Record<string, unknown>;

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.outcomeClass, 'no_op_nothing_gradeable');
  assert.notEqual(result.outcomeClass, 'succeeded_with_work');
  // This is the whole point of the lane. A pass that examined rows and graded
  // none must not be recorded with a class that positively asserts there was no
  // input -- otherwise it is byte-identical to a pass that examined zero.
  assert.notEqual(result.outcomeClass, 'no_op_no_input');
  assert.equal(details['outcome_class'], 'no_op_nothing_gradeable');
  assert.ok((details['rows_scanned'] as number) > 0);
  assert.equal(run?.status, 'succeeded');
});

test('examined-and-skipped and examined-nothing are distinguishable at the class, not only in the histogram', () => {
  const fresh = {
    status: 'fresh' as const,
    newestSourcedAt: '2026-09-19T11:00:00.000Z',
    ageMs: 60 * 60 * 1000,
    thresholdMs: GRADING_INPUT_FRESHNESS_THRESHOLD_MS,
  };

  const examinedManySkippedAll = classifyGradingOutcome({
    graded: 0,
    errors: 0,
    rowsScanned: 15_000,
    skipped: 15_000,
    dataDependentSkipped: 0,
    inputFreshness: fresh,
  });
  const examinedNothing = classifyGradingOutcome({
    graded: 0,
    errors: 0,
    rowsScanned: 0,
    skipped: 0,
    dataDependentSkipped: 0,
    inputFreshness: fresh,
  });

  assert.equal(examinedManySkippedAll, 'no_op_nothing_gradeable');
  assert.equal(examinedNothing, 'no_op_no_input');
  assert.notEqual(examinedManySkippedAll, examinedNothing);

  // A data-dependent skip on stale input still outranks both, and errors
  // outrank everything.
  assert.equal(
    classifyGradingOutcome({
      graded: 0,
      errors: 0,
      rowsScanned: 10,
      skipped: 10,
      dataDependentSkipped: 10,
      inputFreshness: { ...fresh, status: 'stale' },
    }),
    'degraded_stale_input',
  );
  assert.equal(
    classifyGradingOutcome({
      graded: 5,
      errors: 1,
      rowsScanned: 10,
      skipped: 4,
      dataDependentSkipped: 0,
      inputFreshness: fresh,
    }),
    'failed',
  );
});

test("production grading proof requires grader identity and game-result linkage, not source='grading' alone", () => {
  const rows = [
    {
      id: 'production-row',
      source: 'grading',
      settled_by: 'grading-service',
      evidence_ref: 'game-result:real-result-id',
    },
    {
      id: 'test-actor-row',
      source: 'grading',
      settled_by: 't1-proof-grader',
      evidence_ref: 'game-result:test-result-id',
    },
    {
      id: 'test-evidence-row',
      source: 'grading',
      settled_by: 'grading-service',
      evidence_ref: 'test-fixture:result-id',
    },
  ];

  const productionEvidence = rows.filter(
    (row) =>
      row.source === 'grading' &&
      row.settled_by === 'grading-service' &&
      row.evidence_ref.startsWith('game-result:'),
  );

  assert.deepEqual(
    productionEvidence.map((row) => row.id),
    ['production-row'],
  );
  assert.equal(rows.filter((row) => row.source === 'grading').length, 3);
});

// UTV2-1886: overriding a repository method has to preserve the prototype chain --
// the in-memory repositories are class instances, so `{ ...repo, override }` silently
// drops every method the test did not name and the failure reads as a missing method
// rather than as the condition under test.
function withRepositoryOverride<T extends object>(
  repository: T,
  overrides: Partial<T>,
): T {
  return Object.assign(
    Object.create(repository as object),
    repository,
    overrides,
  ) as T;
}

test('runGradingPass writes grading.run row with failed count when a pick fails to grade', async () => {
  const { repositories } = await createPostedGameLinePickFixture();

  const brokenRepos = {
    ...repositories,
    events: withRepositoryOverride(repositories.events, {
      listByName: async () => {
        throw new Error('forced event lookup error');
      },
    }),
  };

  await runGradingPass(brokenRepos as typeof repositories);

  const runs = await repositories.runs.listByType('grading.run');
  assert.equal(runs.length, 1);
  assert.equal((runs[0]?.details as Record<string, unknown>)?.['failed'], 1);
});

test('UTV2-1886: a failed settlement prefetch rejects the pass instead of reading as an empty map', async () => {
  const { repositories } = await createPostedGameLinePickFixture();

  const brokenRepos = {
    ...repositories,
    settlements: withRepositoryOverride(repositories.settlements, {
      findLatestForPicks: async () => {
        throw new Error('forced settlement prefetch error');
      },
    }),
  };

  // An empty map is indistinguishable from "nothing is settled", so a prefetch that
  // fails must stop the pass rather than hand the loop a map it can misread. The
  // run row is opened fail-closed first so the execution failure remains visible.
  await assert.rejects(
    () => runGradingPass(brokenRepos as typeof repositories),
    /forced settlement prefetch error/,
  );

  const runs = await repositories.runs.listByType('grading.run');
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, 'failed');
  assert.equal(
    (runs[0]?.details as Record<string, unknown>)['outcome_class'],
    'failed',
  );
  assert.equal((runs[0]?.details as Record<string, unknown>)['error_count'], 1);
});

test('UTV2-1886: the settlement lookup is one batched read, not one read per pick', async () => {
  const repositories = createInMemoryRepositoryBundle();

  const pickIds: string[] = [];
  for (let index = 0; index < 6; index += 1) {
    const created = await processSubmission(
      {
        source: 'api',
        market: 'points-all-game-ou',
        selection: `Over ${24.5 + index}`,
        line: 24.5 + index,
        odds: -105,
      },
      repositories,
    );
    await transitionPickLifecycle(
      repositories.picks,
      created.pick.id,
      'queued',
      'queued',
    );
    await transitionPickLifecycle(
      repositories.picks,
      created.pick.id,
      'posted',
      'posted',
      'poster',
    );
    pickIds.push(created.pick.id);
  }

  let perPickCalls = 0;
  let batchCalls = 0;
  let batchedIds: readonly string[] = [];

  const countingRepos = {
    ...repositories,
    settlements: withRepositoryOverride(repositories.settlements, {
      findLatestForPick: async (pickId: string) => {
        perPickCalls += 1;
        return repositories.settlements.findLatestForPick(pickId);
      },
      findLatestForPicks: async (ids: readonly string[]) => {
        batchCalls += 1;
        batchedIds = ids;
        return repositories.settlements.findLatestForPicks(ids);
      },
    }),
  };

  await runGradingPass(countingRepos as typeof repositories);

  assert.equal(batchCalls, 1);
  assert.equal(perPickCalls, 0);
  for (const pickId of pickIds) {
    assert.ok(
      batchedIds.includes(pickId),
      `expected the batched read to cover ${pickId}`,
    );
  }
});
// --- Game-line grading tests (UTV2-385) ---

async function createPostedGameLinePickFixture(
  overrides: {
    market?: string;
    selection?: string;
    line?: number;
    eventName?: string;
  } = {},
) {
  const repositories = createInMemoryRepositoryBundle();
  const eventName = overrides.eventName ?? 'LAL vs BOS';
  const created = await processSubmission(
    {
      source: 'api',
      market: overrides.market ?? 'game_total_ou',
      selection: overrides.selection ?? 'Over 224.5',
      line: overrides.line ?? 224.5,
      odds: -110,
      eventName,
    },
    repositories,
  );

  await transitionPickLifecycle(
    repositories.picks,
    created.pick.id,
    'queued',
    'queued',
  );
  await transitionPickLifecycle(
    repositories.picks,
    created.pick.id,
    'posted',
    'posted',
    'poster',
  );

  // eventName is a top-level SubmissionPayload field, not stored in pick.metadata by default.
  // Inject it so resolvePickEventByName can find the event.
  mutatePick(repositories, created.pick.id, (existing) => ({
    ...existing,
    sport_id: 'NBA',
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventName,
      date: '2026-04-04',
    },
  }));

  return { repositories, pickId: created.pick.id, eventName };
}

async function attachGameLineEventContext(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  eventName: string,
  options: {
    eventStatus?:
      | 'scheduled'
      | 'in_progress'
      | 'completed'
      | 'postponed'
      | 'cancelled';
    eventDate?: string;
  } = {},
) {
  return repositories.events.upsertByExternalId({
    externalId: `evt-game-line-${eventName}`,
    sportId: 'NBA',
    eventName,
    eventDate: options.eventDate ?? '2026-04-04',
    status: options.eventStatus ?? 'completed',
    metadata: trustedEventMetadata({ startsAt: '2026-04-04T19:30:00.000Z' }),
  });
}

async function seedGameLineResult(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  eventId: string,
) {
  await repositories.gradeResults.insert({
    eventId,
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 227,
    source: 'sgo',
    sourcedAt: '2026-04-04T22:00:00.000Z',
  });
}

test('game-line grading rejects an explicit event id outside canonical event identity', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture();
  const event = await attachGameLineEventContext(repositories, eventName);
  await seedGameLineResult(repositories, event.id);
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventId: 'not-a-canonical-event',
    },
  }));

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.details[0]?.reason, 'event_id_mismatch');
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 0);
});

test('game-line grading rejects a cross-sport explicit event id with the same name', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture();
  const nbaEvent = await attachGameLineEventContext(repositories, eventName);
  const crossSportEvent = await repositories.events.upsertByExternalId({
    externalId: 'evt-game-line-cross-sport',
    sportId: 'NFL',
    eventName,
    eventDate: '2026-04-04',
    status: 'completed',
    metadata: trustedEventMetadata({ startsAt: '2026-04-04T19:30:00.000Z' }),
  });
  await seedGameLineResult(repositories, nbaEvent.id);
  await seedGameLineResult(repositories, crossSportEvent.id);
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventId: crossSportEvent.id,
    },
  }));

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.details[0]?.reason, 'event_id_mismatch');
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 0);
});

test('game-line grading rejects conflicting canonical event id and event name', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture();
  const selectedEvent = await attachGameLineEventContext(
    repositories,
    eventName,
  );
  await attachGameLineEventContext(repositories, 'LAL vs GSW');
  await seedGameLineResult(repositories, selectedEvent.id);
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventId: selectedEvent.id,
      eventName: 'LAL vs GSW',
    },
  }));

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.details[0]?.reason, 'event_id_mismatch');
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 0);
});

test('game-line grading accepts a same-sport canonical id with matching exact name', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture();
  const event = await attachGameLineEventContext(repositories, eventName);
  await seedGameLineResult(repositories, event.id);
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventId: event.id,
      eventName,
    },
  }));

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.details[0]?.outcome, 'graded');
  const settlements = await repositories.settlements.listByPick(pickId);
  assert.equal(settlements.length, 1);
  assert.equal(asRecord(settlements[0]?.payload)?.gradingContext != null, true);
  assert.equal(
    asRecord(asRecord(settlements[0]?.payload)?.gradingContext)?.eventId,
    event.id,
  );
});

test('runGradingPass grades a game_total_ou pick as win when actual > line', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture({
      selection: 'Over 224.5',
      line: 224.5,
    });

  const event = await attachGameLineEventContext(repositories, eventName);

  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 227,
    source: 'sgo',
    sourcedAt: '2026-04-04T22:00:00.000Z',
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.skipped, 0);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'graded');
  assert.equal(detail.result, 'win');
});

test('runGradingPass grades a legacy totals pick as a game-line market', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture({
      selection: 'Over 224.5',
      line: 224.5,
    });

  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    market: 'totals',
  }));

  const event = await attachGameLineEventContext(repositories, eventName);

  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 227,
    source: 'sgo',
    sourcedAt: '2026-04-04T22:00:00.000Z',
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'graded');
  assert.equal(detail.result, 'win');
});

async function createSpreadResultFixture(
  options: {
    actualValue?: number;
    marketKey?: string;
    line?: number;
    attachParticipant?: boolean;
  } = {},
) {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture({
      market: 'spread',
      selection: 'Lakers',
      line: options.line ?? -3.5,
    });

  const team = await repositories.participants.upsertByExternalId({
    externalId: 'TEAM_LAL',
    displayName: 'Lakers',
    participantType: 'team',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });

  const event = await repositories.events.upsertByExternalId({
    externalId: `sgo:NBA:2026-04-04:${eventName}`,
    sportId: 'NBA',
    eventName,
    eventDate: '2026-04-04',
    status: 'completed',
    metadata: trustedEventMetadata({ startsAt: '2026-04-04T19:30:00.000Z' }),
  });

  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: team.id,
    role: 'home',
  });

  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: null,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      sport: 'NBA',
      // Omitting teamId is how the participant-required skip is exercised; the
      // resolver has nothing else to key a team off for a spread.
      ...(options.attachParticipant === false ? {} : { teamId: team.id }),
      team: 'Lakers',
      eventName,
    },
  }));

  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: team.id,
    marketKey: options.marketKey ?? 'game_spread_margin',
    actualValue: options.actualValue ?? 7,
    source: 'sgo',
    sourcedAt: '2026-04-04T22:00:00.000Z',
  });

  return { repositories, pickId, event, team };
}

test('classifyMarketFamilyForGrading declares spread a participant-required, line-using family', () => {
  for (const key of ['spread', 'game_spread']) {
    const rule = classifyMarketFamilyForGrading(key);
    assert.equal(rule.family, 'game_spread');
    assert.equal(rule.gradeable, true);
    assert.equal(rule.usesLine, true);
    assert.equal(rule.participantRequirement, 'required');
    assert.equal(rule.participantType, 'team');
  }
});

test('normalizeMarketKey feeds every spread alias into the spread family', () => {
  // The aliases are the whole reason this family keys on two strings rather than
  // one: `game-spread` and `game_spread` both normalize to `spread` upstream, so a
  // family that matched only the raw submitted value would grade inconsistently.
  for (const submitted of ['spread', 'game_spread', 'game-spread']) {
    assert.equal(
      classifyMarketFamilyForGrading(normalizeMarketKey(submitted)).family,
      'game_spread',
    );
  }
});

test('runGradingPass settles a covered spread as a win', async () => {
  // Lakers -3.5, attested margin +7 -> cover margin +3.5.
  const { repositories, pickId } = await createSpreadResultFixture({
    actualValue: 7,
    line: -3.5,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.skipped, 0);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'graded');
  assert.equal(detail.result, 'win');
});

test('a spread that fails to cover settles as a loss, and an exact push settles as push', async () => {
  // The push row is the one that matters: exactly zero must not fall into the win
  // branch, which is why the implementation is three branches rather than two.
  for (const [actualValue, line, expected] of [
    [2, -3.5, 'loss'],
    [3, -3, 'push'],
    [-2, 3.5, 'win'],
    [-5, 3, 'loss'],
    [-3, 3, 'push'],
  ] as [number, number, string][]) {
    const { repositories, pickId } = await createSpreadResultFixture({
      actualValue,
      line,
    });
    const result = await runGradingPass(repositories);
    const detail = result.details.find((d) => d.pickId === pickId);
    assert.ok(detail, `no detail for margin=${actualValue} line=${line}`);
    assert.equal(
      detail.outcome,
      'graded',
      `margin=${actualValue} line=${line} was not graded`,
    );
    assert.equal(
      detail.result,
      expected,
      `margin=${actualValue} line=${line} expected ${expected}`,
    );
  }
});

test('a spread refuses any result market key but the dedicated attested-margin one', async () => {
  // This is the load-bearing guard, not a defensive one, and the reachable case is
  // narrower than it first looks. `resolveGradingMarketKeyCandidates` always seeds
  // the candidate set with the *normalized* key, so a `game_results` row keyed
  // plain `spread` is found by the lookup. Such a row carries an unattributed raw
  // score: an actual_value of 7 is one team's points, not a margin, and grading it
  // would invent a side that was never attested.
  //
  // A key outside the candidate set (`points-all-game-sp`) is a weaker test: it
  // skips as `game_result_not_found` before the guard is ever consulted, so it
  // would pass whether or not the guard existed.
  const { repositories, pickId } = await createSpreadResultFixture({
    marketKey: 'spread',
    actualValue: 7,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.match(
    String(detail.reason),
    /^spread_result_market_key_unsupported: market_key=spread/,
  );
});

test('a spread with no resolvable team skips as missing_participant_id', async () => {
  const { repositories, pickId } = await createSpreadResultFixture({
    attachParticipant: false,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.equal(detail.reason, 'missing_participant_id');
  assert.equal(detail.marketFamily, 'game_spread');
  assert.equal(detail.participantRequirement, 'required');
});

test('runGradingPass fails closed for unsupported game-line families', async () => {
  // This assertion has now moved twice. It was carried by `moneyline` until
  // UTV2-1889 made that a real family, then by `spread` until UTV2-1903 made this
  // one real. Each time it moves to a market that is still genuinely unsupported
  // rather than being deleted along with the rule it protects.
  const { repositories, pickId } = await createPostedGameLinePickFixture({
    market: 'futures',
    selection: 'Lakers to win the title',
    line: -3.5,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.equal(detail.reason, 'unsupported_market_family');
  assert.equal(detail.marketFamily, 'unsupported');
  assert.equal(detail.participantRequirement, 'forbidden');
});

test('runGradingPass declares moneyline participant-required and skips without a team', async () => {
  const { repositories, pickId } = await createPostedGameLinePickFixture({
    market: 'moneyline',
    selection: 'Lakers',
  });
  // See the note in createMoneylineResultFixture: the shared helper defaults the
  // line, so a genuine moneyline has to be written after the fact.
  mutatePick(repositories, pickId, (existing) => ({ ...existing, line: null }));

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  // Not `missing_line`. A moneyline has no line, and the skip that used to fire on
  // that is now guarded on the family's own `usesLine`. If this assertion ever reads
  // `missing_line` again, the guard has been removed and no moneyline can ever grade.
  assert.equal(detail.reason, 'missing_participant_id');
  assert.equal(detail.marketFamily, 'game_moneyline');
  assert.equal(detail.participantRequirement, 'required');
});

test('runGradingPass declares team totals participant-required and skips without a team', async () => {
  const { repositories, pickId } = await createPostedGameLinePickFixture({
    market: 'team_total_ou',
    selection: 'Lakers Over 112.5',
    line: 112.5,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.reason, 'missing_participant_id');
  assert.equal(detail.marketFamily, 'team_total');
  assert.equal(detail.participantRequirement, 'required');
});

for (const resultKey of ['team_total_ou', 'game_total_ou'] as const) test(`runGradingPass grades team totals on the team's own points, saved as ${resultKey}`, async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture({
      market: 'team_total_ou',
      selection: 'Lakers Over 112.5',
      line: 112.5,
    });
  const team = await repositories.participants.upsertByExternalId({
    externalId: 'TEAM_LAL',
    displayName: 'Lakers',
    participantType: 'team',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await attachGameLineEventContext(repositories, eventName);
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: team.id,
    role: 'home',
  });
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: null,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      sport: 'NBA',
      teamId: team.id,
      team: 'Lakers',
      eventName,
    },
  }));
  // The game's own total sits under the same key and must not be read.
  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 99,
    source: 'sgo',
    sourcedAt: '2026-04-04T22:00:00.000Z',
  });
  assert.equal((await runGradingPass(repositories)).graded, 0);
  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: team.id,
    marketKey: resultKey,
    actualValue: 118,
    source: 'sgo',
    sourcedAt: '2026-04-04T22:00:00.000Z',
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'graded');
  assert.equal(detail.result, 'win');
});

test('runGradingPass resolves a game-line event from thesis when eventName metadata is missing', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture({
      selection: 'Over 224.5',
      line: 224.5,
    });

  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventName: undefined,
      thesis: `${eventName} totals over 224.5 - game play`,
    },
  }));

  const event = await attachGameLineEventContext(repositories, eventName);

  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 227,
    source: 'sgo',
    sourcedAt: '2026-04-04T22:00:00.000Z',
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'graded');
  assert.equal(detail.result, 'win');
});

test('game-line grading separates same-name events by the date of the pick', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture({
      eventName: 'Lakers vs Warriors',
      selection: 'Over 224.5',
      line: 224.5,
    });
  const wrongFebruaryEvent = await repositories.events.upsertByExternalId({
    externalId: 'evt-lal-gsw-feb6',
    sportId: 'NBA',
    eventName,
    eventDate: '2026-02-06',
    status: 'completed',
    metadata: trustedEventMetadata({ startsAt: '2026-02-06T03:00:00.000Z' }),
  });
  const intendedAprilEvent = await repositories.events.upsertByExternalId({
    externalId: 'evt-lal-gsw-apr18',
    sportId: 'NBA',
    eventName,
    eventDate: '2026-04-18',
    status: 'completed',
    metadata: trustedEventMetadata({ startsAt: '2026-04-18T02:30:00.000Z' }),
  });
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    created_at: '2026-02-06T02:45:00.000Z',
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      eventName,
      date: undefined,
      eventTime: '2026-04-18T02:30:00.000Z',
    },
  }));
  await repositories.gradeResults.insert({
    eventId: wrongFebruaryEvent.id,
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 198,
    source: 'sgo',
    sourcedAt: '2026-02-06T05:30:00.000Z',
  });
  await repositories.gradeResults.insert({
    eventId: intendedAprilEvent.id,
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 231,
    source: 'sgo',
    sourcedAt: '2026-04-18T05:30:00.000Z',
  });

  const result = await runGradingPass(repositories);
  // WORK-2026121511 rule 4: the pick's own date separates two games with one name.
  assert.equal(result.graded, 1);
  const [settlement] = await repositories.settlements.listByPick(pickId);
  assert.equal(
    asRecord(asRecord(settlement?.payload)?.gradingContext)?.eventId,
    intendedAprilEvent.id,
  );
});

test('runGradingPass grades a game_total_ou under pick as win when actual < line', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture({
      selection: 'Under 224.5',
      line: 224.5,
    });

  const event = await attachGameLineEventContext(repositories, eventName);

  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 210,
    source: 'sgo',
    sourcedAt: '2026-04-04T22:00:00.000Z',
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'graded');
  assert.equal(detail.result, 'win');
});

test('runGradingPass skips game_total_ou pick when event is not completed', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture();

  await attachGameLineEventContext(repositories, eventName, {
    eventStatus: 'in_progress',
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.equal(detail.reason, 'event_not_completed');
});

test('runGradingPass contract gates grading by finalization and supported market family', async (t) => {
  await t.test('completed supported game total is admissible', async () => {
    const { repositories, pickId, eventName } =
      await createPostedGameLinePickFixture({
        market: 'game_total_ou',
        selection: 'Over 224.5',
        line: 224.5,
      });
    const event = await attachGameLineEventContext(repositories, eventName, {
      eventStatus: 'completed',
    });
    await repositories.gradeResults.insert({
      eventId: event.id,
      participantId: null,
      marketKey: 'game_total_ou',
      actualValue: 230,
      source: 'sgo',
      sourcedAt: '2026-04-04T22:00:00.000Z',
    });

    const result = await runGradingPass(repositories);

    assert.equal(result.graded, 1);
    assert.equal(
      result.details.find((d) => d.pickId === pickId)?.outcome,
      'graded',
    );
  });

  await t.test(
    'unfinalized supported game total is not admissible',
    async () => {
      const { repositories, pickId, eventName } =
        await createPostedGameLinePickFixture({
          market: 'game_total_ou',
          selection: 'Over 224.5',
          line: 224.5,
        });
      const event = await attachGameLineEventContext(repositories, eventName, {
        eventStatus: 'in_progress',
      });
      await repositories.gradeResults.insert({
        eventId: event.id,
        participantId: null,
        marketKey: 'game_total_ou',
        actualValue: 230,
        source: 'sgo',
        sourcedAt: '2026-04-04T21:30:00.000Z',
      });

      const result = await runGradingPass(repositories);
      const detail = result.details.find((d) => d.pickId === pickId);

      assert.equal(result.graded, 0);
      assert.equal(detail?.outcome, 'skipped');
      assert.equal(detail?.reason, 'event_not_completed');
    },
  );

  await t.test(
    'deferred SGO family is not admissible even with completed results',
    async () => {
      const { repositories, pickId, eventName } =
        await createPostedGameLinePickFixture({
          market: 'steals-all-1h-ou',
          selection: 'Over 1.5',
          line: 1.5,
        });
      const event = await attachGameLineEventContext(repositories, eventName, {
        eventStatus: 'completed',
      });
      await repositories.gradeResults.insert({
        eventId: event.id,
        participantId: null,
        marketKey: 'steals-all-1h-ou',
        actualValue: 2,
        source: 'sgo',
        sourcedAt: '2026-04-04T22:00:00.000Z',
      });

      const result = await runGradingPass(repositories);
      const detail = result.details.find((d) => d.pickId === pickId);

      assert.equal(result.graded, 0);
      assert.equal(detail?.outcome, 'skipped');
      assert.equal(detail?.reason, 'unsupported_market_family');
      assert.equal(detail?.marketFamily, 'unsupported');
    },
  );
});

test('runGradingPass skips game_total_ou pick when no game result exists', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture();

  await attachGameLineEventContext(repositories, eventName);
  // no game_result seeded

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.equal(detail.reason, 'game_result_not_found');
});

// UTV2-448: score-based grading correctness — push and loss cases
test('runGradingPass grades a game_total_ou over pick as push when actual equals line', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture({
      selection: 'Over 224.5',
      line: 224.5,
    });

  const event = await attachGameLineEventContext(repositories, eventName);

  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 224.5,
    source: 'sgo',
    sourcedAt: '2026-04-04T22:00:00.000Z',
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'graded');
  assert.equal(detail.result, 'push');
});

test('runGradingPass grades a game_total_ou over pick as loss when actual < line', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture({
      selection: 'Over 224.5',
      line: 224.5,
    });

  const event = await attachGameLineEventContext(repositories, eventName);

  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 198,
    source: 'sgo',
    sourcedAt: '2026-04-04T22:00:00.000Z',
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'graded');
  assert.equal(detail.result, 'loss');
});

// ---------------------------------------------------------------------------
// UTV2-614: participant resolution via metadata.player fuzzy match
// ---------------------------------------------------------------------------

test('runGradingPass resolves participant via metadata.player fuzzy match when participant_id is null', async () => {
  // Simulate a Smart Form pick: no participant_id set on the pick row itself,
  // but metadata.player contains the player display name and metadata.sport is set.
  const { repositories, pickId } = await createPostedPickFixture({
    market: 'points-all-game-ou',
    selection: 'Over 24.5',
    line: 24.5,
  });

  // Seed the participant — this is what the ingestor would have stored.
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'nba-player-lebron-james',
    displayName: 'LeBron James',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });

  // Seed a completed event linked to that participant.
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-lebron-fuzzy',
    sportId: 'NBA',
    eventName: 'Lakers vs Celtics',
    eventDate: '2026-04-15',
    status: 'completed',
    metadata: trustedEventMetadata({ startsAt: '2026-04-15T23:30:00.000Z' }),
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });

  // Seed a game result for that participant + market.
  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 32,
    source: 'sgo',
    sourcedAt: '2026-04-15T23:59:00.000Z',
  });

  // Mutate the pick to simulate what Smart Form produces:
  // no participant_id on the row, but metadata.player and metadata.sport are set.
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: null,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      player: 'LeBron James',
      sport: 'NBA',
      eventName: 'Lakers vs Celtics',
      date: '2026-04-15',
    },
  }));

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1, 'pick should be graded via fuzzy name match');
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail, 'detail entry must exist');
  assert.equal(detail.outcome, 'graded');
  assert.equal(detail.result, 'win', 'actual 32 > line 24.5 → win');
});

test('runGradingPass skips pick with missing_participant_id when metadata.player is absent', async () => {
  // No metadata.player and no participant_id — should remain skipped.
  const { repositories, pickId } = await createPostedPickFixture({
    market: 'points-all-game-ou',
    selection: 'Over 24.5',
    line: 24.5,
  });

  // Ensure participant_id is null and metadata has no player field.
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: null,
    metadata: {
      sport: 'NBA',
      eventName: 'Some Game',
    },
  }));

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.equal(detail.reason, 'missing_participant_id');
});

// UTV2-806: readEventStartTime null guard
test('readEventStartTime returns null when event_date is null', () => {
  const event = {
    id: 'evt-test',
    sport_id: 'MLB',
    event_name: 'Test Game',
    event_date: null as unknown as string,
    status: 'completed' as const,
    external_id: null,
    metadata: {},
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
  assert.equal(readEventStartTime(event), null);
});

// UTV2-806: non-ISO event_date produces null rather than NaN timestamp
test('readEventStartTime returns null for non-ISO event_date string', () => {
  const event = {
    id: 'evt-test',
    sport_id: 'MLB',
    event_name: 'Test Game',
    event_date: 'not-a-date',
    status: 'completed' as const,
    external_id: null,
    metadata: {},
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
  assert.equal(readEventStartTime(event), null);
});

// UTV2-808 / UTV2-1260: non-finite actual_value skips pick with audit reason; does not fail the whole run
test('runGradingPass records error when game result actual_value is NaN', async () => {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    { eventName, eventStatus: 'completed' },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: NaN,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.errors, 0);
  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.ok(
    typeof detail.reason === 'string' &&
      detail.reason.includes('game_result_actual_value_invalid'),
    `expected reason to include game_result_actual_value_invalid, got: ${detail.reason}`,
  );
});

// ---------------------------------------------------------------------------
// UTV2-1251: Evidence-plane grading tests
// ---------------------------------------------------------------------------

async function createAwaitingApprovalPickFixture(
  overrides: {
    market?: string;
    selection?: string;
    line?: number;
    odds?: number;
    eventName?: string;
  } = {},
) {
  const repositories = createInMemoryRepositoryBundle();
  const eventName = overrides.eventName ?? 'Evidence Fixture Event';
  const created = await processSubmission(
    {
      source: 'system-pick-scanner',
      market: overrides.market ?? 'points-all-game-ou',
      selection: overrides.selection ?? 'Over 24.5',
      line: overrides.line ?? 24.5,
      odds: overrides.odds ?? -105,
      stakeUnits: 1,
      eventName,
    },
    repositories,
  );

  // Governance brake: system-pick-scanner goes to awaiting_approval
  await transitionPickLifecycle(
    repositories.picks,
    created.pick.id,
    'awaiting_approval',
    'governance brake applied',
  );

  return {
    repositories,
    pickId: created.pick.id,
    eventName,
  };
}

test('runGradingPass grades awaiting_approval pick and records evidence settlement', async () => {
  const { repositories, pickId, eventName } =
    await createAwaitingApprovalPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    { eventName, eventStatus: 'completed' },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 27,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.errors, 0);

  // Pick must stay in awaiting_approval — delivery gate is preserved
  const afterPick = await repositories.picks.findPickById(pickId);
  assert.equal(
    afterPick?.status,
    'awaiting_approval',
    'picks.status must stay awaiting_approval after evidence grading',
  );

  // Settlement record must exist for evidence counting
  const settlements = await repositories.settlements.listByPick(pickId);
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]!.result, 'win');
});

test('runGradingPass skips recap for awaiting_approval pick (no Discord delivery)', async () => {
  const { repositories, pickId, eventName } =
    await createAwaitingApprovalPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    { eventName, eventStatus: 'completed' },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 20,
  });

  const result = await runGradingPass(repositories);

  // No outbox records should have been created for this pick
  const outboxEntries = await repositories.outbox.listByPickId(pickId);
  assert.equal(
    outboxEntries.length,
    0,
    'no outbox entry should be created for evidence pick',
  );
  assert.equal(result.graded, 1);
});

test('runGradingPass processes both posted and awaiting_approval picks in same pass', async () => {
  // Create a posted pick (delivery path)
  const posted = await createPostedPickFixture();
  const { participant: p1, event: e1 } = await attachPlayerEventContext(
    posted.repositories,
    posted.pickId,
    { eventName: posted.eventName, eventStatus: 'completed' },
  );
  await seedGameResult(posted.repositories, {
    eventId: e1.id,
    participantId: p1.id,
    marketKey: 'points-all-game-ou',
    actualValue: 27,
  });

  // Add an awaiting_approval pick to the same repository
  const evidenceCreated = await processSubmission(
    {
      source: 'system-pick-scanner',
      market: 'points-all-game-ou',
      selection: 'Over 22.5',
      line: 22.5,
      odds: -110,
      stakeUnits: 1,
      eventName: 'Evidence Fixture Event',
    },
    posted.repositories,
  );
  await transitionPickLifecycle(
    posted.repositories.picks,
    evidenceCreated.pick.id,
    'awaiting_approval',
    'governance brake applied',
  );
  const { participant: p2, event: e2 } = await attachPlayerEventContext(
    posted.repositories,
    evidenceCreated.pick.id,
    { eventName: 'Evidence Fixture Event', eventStatus: 'completed' },
  );
  await seedGameResult(posted.repositories, {
    eventId: e2.id,
    participantId: p2.id,
    marketKey: 'points-all-game-ou',
    actualValue: 25,
  });

  const result = await runGradingPass(posted.repositories);

  assert.equal(
    result.graded,
    2,
    'both posted and evidence picks should be graded',
  );

  const postedAfter = await posted.repositories.picks.findPickById(
    posted.pickId,
  );
  assert.equal(
    postedAfter?.status,
    'settled',
    'posted pick transitions to settled',
  );

  const evidenceAfter = await posted.repositories.picks.findPickById(
    evidenceCreated.pick.id,
  );
  assert.equal(
    evidenceAfter?.status,
    'awaiting_approval',
    'evidence pick stays awaiting_approval',
  );
});

// ── UTV2-1815: null-stake computation truth ─────────────────────────────────
// The recap embed renders a profit/loss figure and takes a non-nullable
// `profitLossUnits`. Grading used to compute it with `stakeUnits ?? 1`, so a
// pick with no recorded stake was published to Discord with a number a reader
// could not tell apart from a real one. There is no way to render "unknown"
// inside this lane's scope, so the only honest outcome is to not publish.

function recapHarness(stakeUnits: unknown) {
  const pick = {
    id: 'pick-1815',
    market: 'points-all-game-ou',
    selection: 'Over 24.5',
    odds: 100,
    stake_units: stakeUnits,
    metadata: {},
  } as unknown as Parameters<typeof postSettlementRecapIfPossible>[0];

  const settlementRecord = {
    id: 'settlement-1815',
    status: 'settled',
    result: 'win',
    payload: {},
  } as unknown as Parameters<typeof postSettlementRecapIfPossible>[1];

  const repositories = {
    outbox: {
      findLatestByPick: async () => ({
        id: 'outbox-1',
        target: 'discord:123456789012345678',
      }),
    },
    receipts: { findLatestByOutboxId: async () => null },
    runs: createInMemoryRepositoryBundle().runs,
    killSwitch: { isKilled: async () => false },
  } as unknown as Parameters<typeof postSettlementRecapIfPossible>[2];

  const warnings: string[] = [];
  const posted: unknown[] = [];
  const options = {
    logger: { warn: (message: string) => warnings.push(message) },
  } as unknown as Parameters<typeof postSettlementRecapIfPossible>[3];

  return { pick, settlementRecord, repositories, options, warnings, posted };
}

async function runRecap(
  stakeUnits: unknown,
  change?: (harness: ReturnType<typeof recapHarness>) => void,
  /** Discord's answer to the first request. Any later one is accepted. */
  first: number | 'dropped' = 200,
  /** Discord's answers to the requests for a mark on the pick, in order. Then 204. */
  markAnswers: (number | 'dropped')[] = [],
  /** The bot's own emoji. */
  emojis: unknown = [],
  /** What is under the pick's post already; null when the post can't be read. */
  onPost: unknown[] | null = [],
) {
  const marks: string[] = [];
  const h = Object.assign(recapHarness(stakeUnits), { marks });
  change?.(h);
  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousFetch = globalThis.fetch;
  process.env.DISCORD_BOT_TOKEN = 'test-token';
  globalThis.fetch = (async (url: unknown, init: { body?: string; method?: string } = {}) => {
    if (String(url).endsWith('/applications/@me')) return Response.json({ id: APP });
    if (String(url).endsWith(`/applications/${APP}/emojis`)) 
      return emojis === 'refused' ? new Response(null, { status: 403 }) : Response.json({ items: emojis });
    if (String(url).endsWith(`/messages/${PICK_POST}`))
      return onPost ? Response.json({ reactions: onPost }) : new Response(null, { status: 403 });
    const reaction = /\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/u.exec(String(url));
    if (reaction) {
      assert.deepEqual(reaction.slice(1, 3), ['123456789012345678', PICK_POST]);
      const answer = markAnswers[marks.length] ?? 204;
      marks.push(`${init.method} ${decodeURIComponent(reaction[3]!)}`);
      if (answer === 'dropped') throw new Error('socket hang up');
      return new Response(null, { status: answer, headers: { 'retry-after': '0.01' } });
    }
    // An edit would make Discord mark the post "(edited)".
    assert.equal(init.method, 'POST');
    h.posted.push(JSON.parse(init.body ?? '{}'));
    if (first === 'dropped') throw new Error('socket hang up');
    const status = h.posted.length === 1 ? first : 200;
    return {
      ok: status === 200,
      status,
      json: async () => ({ id: 'message-1' }),
      text: async () => '',
    };
  }) as unknown as typeof globalThis.fetch;

  try {
    await postSettlementRecapIfPossible(
      h.pick,
      h.settlementRecord,
      h.repositories,
      h.options,
    );
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken === undefined) {
      delete process.env.DISCORD_BOT_TOKEN;
    } else {
      process.env.DISCORD_BOT_TOKEN = previousToken;
    }
  }

  return h;
}

test('UTV2-1815 grading refuses to publish a recap for a NULL stake', async () => {
  const { posted, warnings } = await runRecap(null);
  assert.equal(
    posted.length,
    0,
    'no recap may be published against an unknown stake',
  );
  assert.ok(
    warnings.some((w) => w.includes('historical_unknown')),
    `expected a historical_unknown refusal, got ${JSON.stringify(warnings)}`,
  );
});

test('UTV2-1815 grading refuses to publish a recap for a NaN stake', async () => {
  const { posted, warnings } = await runRecap(Number.NaN);
  assert.equal(
    posted.length,
    0,
    'no recap may be published against a NaN stake',
  );
  assert.ok(
    warnings.some((w) => w.includes('historical_unknown')),
    `expected a historical_unknown refusal, got ${JSON.stringify(warnings)}`,
  );
});

test('UTV2-1815 grading still publishes a recap for a real stake (negative control)', async () => {
  const { posted, warnings } = await runRecap(2);
  assert.equal(
    posted.length,
    1,
    `expected one recap post, warnings: ${JSON.stringify(warnings)}`,
  );
  assert.equal(noticeText(posted), '✅ **WIN** +2 units · Over 24.5 points');
});

const PICK_POST = '100000000000000002';
const APP = '100000000000000001';
/** The pick's own post, as the delivery receipt records it. */
const withPickPost = (h: ReturnType<typeof recapHarness>, externalId: string | null = PICK_POST) => {
  h.repositories.receipts = {
    findLatestByOutboxId: async () => ({
      channel: '123456789012345678',
      external_id: externalId,
      payload: { channelId: '123456789012345678' },
    }),
  } as never;
};

test('a result is a mark on the pick itself, and nothing is added to the thread', async () => {
  for (const [result, mark] of [['win', '✅'], ['loss', '❌'], ['push', '➖'], ['void', '⚪']] as const) {
    const { posted, marks } = await runRecap(2, (h) => {
      withPickPost(h);
      h.settlementRecord.result = result;
    });
    assert.deepEqual([marks, posted], [[`PUT ${mark}`], []], result);
  }
});

test("the bot's own badge is used when it has one, and the plain mark when that fails", async () => {
  const badges = [{ id: '7', name: 'ut_win' }, { id: '8', name: 'ut_loss' }, { id: null, name: 'x' }, null];
  assert.deepEqual((await runRecap(2, withPickPost, 200, [], badges)).marks, ['PUT ut_win:7']);
  const refused = await runRecap(2, withPickPost, 200, [400], badges);
  assert.deepEqual([refused.marks, refused.posted], [['PUT ut_win:7', 'PUT ✅'], []]);
  for (const unreadable of [{ message: 'no' }, null])
    assert.deepEqual((await runRecap(2, withPickPost, 200, [], unreadable)).marks, ['PUT ✅']);
});

test('a correction takes the old mark off, puts the new one on and says so in a line', async () => {
  const under = (name: string, id: string | null = null, me = true) => ({ me, emoji: { id, name } });
  const correct = (onPost: unknown[] | null, answers: number[] = [], emojis: unknown = []) =>
    runRecap(
      2,
      (h) => {
        withPickPost(h);
        h.settlementRecord.result = 'loss';
        h.settlementRecord.corrects_id = 'settlement-old';
        h.repositories.settlements = {
          listByPick: async () => [{ id: 'settlement-old', status: 'settled', result: 'win' }],
        } as never;
      },
      200,
      answers,
      emojis,
      onPost,
    );
  const line = '✏️ **CORRECTION** Posted as WIN, now ❌ **LOSS** -2 units · Over 24.5 points';
  const badges = [{ id: '7', name: 'ut_win' }, { id: '8', name: 'ut_loss' }];

  const plain = await correct([under('✅')]);
  assert.deepEqual([plain.marks, plain.posted.length, plain.warnings], [['DELETE ✅', 'PUT ❌'], 1, []]);
  assert.equal(noticeText(plain.posted), line);
  // Members' reactions and the bot's other ones stay.
  const badge = [under('ut_win', '7'), under('🔥'), under('✅', null, false)];
  assert.deepEqual((await correct(badge, [], badges)).marks, ['DELETE ut_win:7', 'PUT ut_loss:8']);
  // The old badge goes even when the list of badges can't be read.
  assert.deepEqual((await correct(badge, [], 'refused')).marks, ['DELETE ut_win:7', 'PUT ❌']);
  assert.deepEqual((await correct(badge, [404], badges)).warnings, []);

  for (const stuck of [await correct([under('✅')], [403]), await correct(null)]) {
    assert.equal(noticeText(stuck.posted), line);
    assert.ok(stuck.warnings.some((warning) => warning.includes('mark')));
  }
});

test('a mark with no clear answer is tried again, since adding it twice leaves one', async () => {
  for (const answers of [[429], [500, 502], ['dropped']] as (number | 'dropped')[][]) {
    const { posted, marks } = await runRecap(2, withPickPost, 200, answers);
    assert.equal(marks.length, answers.length + 1, String(answers));
    assert.deepEqual(posted, [], String(answers));
  }
});

test('a pick that cannot be marked gets its result as one line, as a reply that pings nobody', async () => {
  for (const [answers, tries] of [[[403], 1], [[404], 1], [[500, 500, 500], 3]] as [number[], number][]) {
    const { posted, marks, warnings } = await runRecap(2, withPickPost, 200, answers);
    assert.equal(marks.length, tries, String(answers));
    assert.deepEqual(posted, [
      {
        content: '✅ **WIN** +2 units · Over 24.5 points',
        message_reference: { message_id: PICK_POST, fail_if_not_exists: false },
        allowed_mentions: { parse: [], replied_user: false },
      },
    ]);
    assert.ok(warnings.some((line) => line.includes('mark')));
  }
});

test('a pick without a known Discord post gets its result as a line on its own', async () => {
  for (const id of [null, '', 'discord-dry:outbox-1']) {
    const { posted, marks } = await runRecap(2, (h) => withPickPost(h, id));
    assert.deepEqual([posted.length, marks], [1, []]);
    assert.ok(!('message_reference' in (posted[0] as object)), String(id));
  }
});

test('a refused reply is posted once more without the link, and nothing uncertain is sent again', async () => {
  for (const [status, sends] of [[400, 2], [403, 2], [404, 2], [429, 1], [500, 1], [200, 1]] as const) {
    const { posted } = await runRecap(2, withPickPost, status, [403]);
    assert.equal(posted.length, sends, String(status));
    if (sends === 2) assert.ok(!('message_reference' in (posted[1] as object)), String(status));
  }
  const { posted } = await runRecap(2, withPickPost, 'dropped', [403]);
  assert.equal(posted.length, 1, 'a dropped request may have arrived');
});

// ---------------------------------------------------------------------------
// UTV2-1861: admit Track Only picks to the grading population
//
// A Track Only pick is structurally unable to be delivered, so it never reaches
// `queued` or `posted` -- it stops at `validated`, which `runGradingPass` did
// not read. Milestone 1's pick has therefore sat ungradeable since it was
// submitted. These tests assert the admission is real, that it is *narrow*
// (a `validated` pick with no Track Only marker must stay out), and that
// grading a Track Only pick still creates no delivery.
// ---------------------------------------------------------------------------

async function createTrackOnlyValidatedPickFixture(
  overrides: { eventName?: string; trackOnly?: boolean } = {},
) {
  const repositories = createInMemoryRepositoryBundle();
  const eventName = overrides.eventName ?? 'Track Only Fixture Event';
  const trackOnly = overrides.trackOnly ?? true;
  const created = await processSubmission(
    {
      source: 'smart-form',
      market: 'points-all-game-ou',
      selection: 'Over 24.5',
      line: 24.5,
      odds: -105,
      stakeUnits: 3,
      eventName,
      metadata: {
        ...(trackOnly ? { distributionMode: 'track-only' } : {}),
      },
    },
    repositories,
  );

  // No lifecycle transition: `validated` is where a Track Only pick stays.
  const pick = await repositories.picks.findPickById(created.pick.id);
  assert.equal(
    pick?.status,
    'validated',
    'fixture precondition: a smart-form submission materializes at validated',
  );

  return { repositories, pickId: created.pick.id, eventName };
}

async function createMixedValidatedPopulation() {
  const firstTrackOnly = await createTrackOnlyValidatedPickFixture({
    eventName: 'Optimized Track Only One',
  });
  const repositories = firstTrackOnly.repositories;

  const createValidated = async (
    eventName: string,
    distributionMode?: 'track-only' | 'delivery-eligible',
  ) => {
    const created = await processSubmission(
      {
        source: 'api',
        market: 'points-all-game-ou',
        selection: 'Over 24.5',
        line: 24.5,
        odds: -105,
        stakeUnits: 1,
        eventName,
      },
      repositories,
    );
    if (distributionMode !== undefined) {
      mutatePick(repositories, created.pick.id, (existing) => ({
        ...existing,
        metadata: {
          ...(asRecord(existing['metadata']) ?? {}),
          distributionMode,
        },
      }));
    }
    assert.equal(
      (await repositories.picks.findPickById(created.pick.id))?.status,
      'validated',
      'mixed-population fixtures must all begin in validated',
    );
    return created.pick.id;
  };

  return {
    repositories,
    firstTrackOnlyId: firstTrackOnly.pickId,
    firstTrackOnlyEventName: firstTrackOnly.eventName,
    secondTrackOnlyId: await createValidated(
      'Optimized Track Only Two',
      'track-only',
    ),
    deliveryEligibleId: await createValidated(
      'Optimized Delivery Eligible',
      'delivery-eligible',
    ),
    noModeId: await createValidated('Optimized No Mode'),
  };
}

async function makeFirstTrackOnlyPickGradeable(
  fixture: Awaited<ReturnType<typeof createMixedValidatedPopulation>>,
) {
  const { participant, event } = await attachPlayerEventContext(
    fixture.repositories,
    fixture.firstTrackOnlyId,
    {
      eventName: fixture.firstTrackOnlyEventName,
      eventStatus: 'completed',
    },
  );
  await seedGameResult(fixture.repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 27,
  });
}

test('runGradingPass restricted reads load only requested ids and count admitted picks in rowsScanned', async () => {
  const fixture = await createMixedValidatedPopulation();
  await makeFirstTrackOnlyPickGradeable(fixture);

  const lifecycleReads: CanonicalPick['lifecycleState'][] = [];
  const listByLifecycleState =
    fixture.repositories.picks.listByLifecycleState.bind(
      fixture.repositories.picks,
    );
  fixture.repositories.picks.listByLifecycleState = async (
    state,
    limit,
    offset,
  ) => {
    lifecycleReads.push(state);
    return listByLifecycleState(state, limit, offset);
  };

  const optimizedReads: CanonicalPick['lifecycleState'][] = [];
  fixture.repositories.picks.listTrackOnlyByLifecycleState = async (state) => {
    optimizedReads.push(state);
    const rows = await fixture.repositories.picks.findPicksByIds([
      fixture.firstTrackOnlyId,
      fixture.secondTrackOnlyId,
    ]);
    return [...rows.values()];
  };

  const result = await runGradingPass(fixture.repositories, {
    // The named delivery-eligible row must not pass lifecycle/evidence admission.
    restrictToPickIds: new Set([
      fixture.firstTrackOnlyId,
      fixture.deliveryEligibleId,
    ]),
  });

  assert.deepEqual(optimizedReads, []);
  assert.deepEqual(lifecycleReads, []);
  assert.equal(result.attempted, 1);
  assert.equal(result.graded, 1);
  assert.equal(result.details[0]?.pickId, fixture.firstTrackOnlyId);
  assert.equal(
    (
      await fixture.repositories.settlements.listByPick(
        fixture.deliveryEligibleId,
      )
    ).length,
    0,
  );
  assert.equal(
    (await fixture.repositories.settlements.listByPick(fixture.noModeId))
      .length,
    0,
  );

  const [run] = await fixture.repositories.runs.listByType('grading.run');
  const details = run?.details as Record<string, unknown>;
  assert.equal(
    details['rows_scanned'],
    1,
    'rowsScanned counts only admitted requested picks after loading by id',
  );
});

test('runGradingPass falls back to the full validated read when the repository lacks the filtered method', async () => {
  const fixture = await createMixedValidatedPopulation();
  await makeFirstTrackOnlyPickGradeable(fixture);
  assert.equal(
    fixture.repositories.picks.listTrackOnlyByLifecycleState,
    undefined,
    'the in-memory repository intentionally exercises the compatibility fallback',
  );

  const lifecycleReads: CanonicalPick['lifecycleState'][] = [];
  const listByLifecycleState =
    fixture.repositories.picks.listByLifecycleState.bind(
      fixture.repositories.picks,
    );
  fixture.repositories.picks.listByLifecycleState = async (
    state,
    limit,
    offset,
  ) => {
    lifecycleReads.push(state);
    return listByLifecycleState(state, limit, offset);
  };

  const result = await runGradingPass(fixture.repositories);

  assert.equal(
    lifecycleReads.filter((state) => state === 'validated').length,
    1,
    'fallback preserves the prior paged validated read',
  );
  assert.equal(
    result.attempted,
    2,
    'only the two Track Only rows reach grading',
  );
  assert.equal(result.graded, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(
    result.details.map((detail) => detail.pickId).sort(),
    [fixture.firstTrackOnlyId, fixture.secondTrackOnlyId].sort(),
  );
  assert.equal(
    (
      await fixture.repositories.settlements.listByPick(
        fixture.deliveryEligibleId,
      )
    ).length,
    0,
  );
  assert.equal(
    (await fixture.repositories.settlements.listByPick(fixture.noModeId))
      .length,
    0,
  );

  const [run] = await fixture.repositories.runs.listByType('grading.run');
  const details = run?.details as Record<string, unknown>;
  assert.equal(details['rows_scanned'], 2);
});

test('runGradingPass grades a Track Only validated pick and records an evidence settlement', async () => {
  const { repositories, pickId, eventName } =
    await createTrackOnlyValidatedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    { eventName, eventStatus: 'completed' },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 27,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1, 'the Track Only pick must be graded');
  assert.equal(result.errors, 0);

  // `validated -> settled` is not a legal transition, so the pick must not move.
  const afterPick = await repositories.picks.findPickById(pickId);
  assert.equal(
    afterPick?.status,
    'validated',
    'a Track Only pick stays validated -- grading must not transition it',
  );

  const settlements = await repositories.settlements.listByPick(pickId);
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]!.result, 'win');
});

test('runGradingPass creates no delivery for a graded Track Only pick', async () => {
  const { repositories, pickId, eventName } =
    await createTrackOnlyValidatedPickFixture();
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    { eventName, eventStatus: 'completed' },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 20,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  const outboxEntries = await repositories.outbox.listByPickId(pickId);
  assert.equal(
    outboxEntries.length,
    0,
    'grading a Track Only pick must not enqueue any delivery',
  );
});

test('runGradingPass does NOT admit a validated pick without the Track Only marker', async () => {
  // The inversion that matters: dropping the Track Only filter would sweep the
  // entire pre-delivery backlog into the grading population.
  const { repositories, pickId, eventName } =
    await createTrackOnlyValidatedPickFixture({ trackOnly: false });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    { eventName, eventStatus: 'completed' },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 27,
  });

  const result = await runGradingPass(repositories);

  assert.equal(
    result.attempted,
    0,
    'a validated pick with no Track Only marker must not enter the grading population',
  );
  assert.equal(result.graded, 0);
  const settlements = await repositories.settlements.listByPick(pickId);
  assert.equal(settlements.length, 0, 'and it must not be settled');
});

test('recordEvidenceSettlement refuses a validated pick that is not Track Only', async () => {
  const { repositories, pickId } = await createTrackOnlyValidatedPickFixture({
    trackOnly: false,
  });

  await assert.rejects(
    () =>
      recordEvidenceSettlement(
        pickId,
        'win',
        {
          actualValue: 27,
          marketKey: 'points-all-game-ou',
          eventId: 'event-unused',
          gameResultId: 'result-unused',
        },
        repositories,
      ),
    /Evidence settlement requires awaiting_approval state, or validated with Track Only distribution/,
    'the state guard must fail closed on a validated pick with no Track Only marker',
  );
});

test('runGradingPass never posts a settlement recap for a Track Only pick, even when a sent delivery row exists', async () => {
  // The adversarial case for the recap skip. `resolveRecapChannel` needs a
  // `sent` outbox row, and a Track Only pick can normally never have one --
  // which would make the skip untestable and therefore unenforced. Model the
  // one shape where it can: the delivery row existed before the pick became
  // Track Only (the same shape distribution-service.test.ts uses for retry).
  // The pick is submitted WITHOUT the Track Only marker so the delivery row can
  // be created at all: `InMemoryOutboxRepository.enqueue` is itself a Track Only
  // chokepoint (UTV2-1672, runtime-repositories.ts:800-806) and refuses the
  // enqueue outright. The marker is stamped afterwards -- which is the real
  // ordering this shape models.
  const { repositories, pickId, eventName } =
    await createTrackOnlyValidatedPickFixture({ trackOnly: false });
  await seedDistributionReceipt(repositories, pickId, 'discord:1234567890');
  const beforeTrackOnly = await repositories.picks.findPickById(pickId);
  assert.ok(beforeTrackOnly);
  await repositories.picks.savePick({
    id: beforeTrackOnly.id,
    submissionId: beforeTrackOnly.submission_id ?? 'submission-track-only',
    source: beforeTrackOnly.source as CanonicalPick['source'],
    market: beforeTrackOnly.market,
    selection: beforeTrackOnly.selection,
    line: beforeTrackOnly.line ?? undefined,
    odds: beforeTrackOnly.odds ?? undefined,
    stakeUnits: beforeTrackOnly.stake_units ?? undefined,
    confidence: beforeTrackOnly.confidence ?? undefined,
    lifecycleState: 'validated',
    approvalStatus:
      beforeTrackOnly.approval_status as CanonicalPick['approvalStatus'],
    promotionStatus:
      beforeTrackOnly.promotion_status as CanonicalPick['promotionStatus'],
    createdAt: beforeTrackOnly.created_at,
    metadata: {
      ...(beforeTrackOnly.metadata as Record<string, unknown>),
      distributionMode: 'track-only',
    },
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    { eventName, eventStatus: 'completed' },
  );
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 27,
  });

  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousFetch = globalThis.fetch;
  const discordCalls: string[] = [];
  process.env.DISCORD_BOT_TOKEN = 'test-bot-token';
  globalThis.fetch = (async (input: unknown) => {
    discordCalls.push(String(input));
    return new Response('{}', { status: 200 });
  }) as typeof globalThis.fetch;

  try {
    const result = await runGradingPass(repositories);
    assert.equal(result.graded, 1, 'the Track Only pick is still graded');
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken === undefined) {
      delete process.env.DISCORD_BOT_TOKEN;
    } else {
      process.env.DISCORD_BOT_TOKEN = previousToken;
    }
  }

  assert.deepEqual(
    discordCalls,
    [],
    'no Discord request may be made for a Track Only pick -- a recap is member delivery',
  );
});

async function createMoneylineResultFixture(
  options: {
    actualValue?: number;
    marketKey?: string;
    metadata?: Record<string, unknown>;
    won?: boolean;
  } = {},
) {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture({
      market: 'moneyline',
      selection: 'Lakers',
    });

  const team = await repositories.participants.upsertByExternalId({
    externalId: 'TEAM_LAL',
    displayName: 'Lakers',
    participantType: 'team',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });

  const event = await repositories.events.upsertByExternalId({
    externalId: `sgo:NBA:2026-04-04:${eventName}`,
    sportId: 'NBA',
    eventName,
    eventDate: '2026-04-04',
    status: 'completed',
    metadata:
      options.metadata ??
      trustedEventMetadata({ startsAt: '2026-04-04T19:30:00.000Z' }),
  });

  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: team.id,
    role: 'home',
  });

  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: null,
    // `createPostedGameLinePickFixture` applies `overrides.line ?? 224.5`, so passing
    // `line: null` yields 224.5 and the pick is not a real moneyline. Null it here or
    // the `usesLine` guard is never exercised by anything in this file.
    line: null,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      sport: 'NBA',
      teamId: team.id,
      team: 'Lakers',
      eventName,
    },
  }));

  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: team.id,
    marketKey: options.marketKey ?? 'game_moneyline_win',
    actualValue: options.actualValue ?? (options.won === false ? 0 : 1),
    source: 'sgo',
    sourcedAt: '2026-04-04T22:00:00.000Z',
  });

  return { repositories, pickId, event, team };
}

test('runGradingPass settles a moneyline from an ingested win flag', async () => {
  const { repositories, pickId } = await createMoneylineResultFixture({
    actualValue: 1,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.skipped, 0);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'graded');
  assert.equal(detail.result, 'win');
});

test('an ingested loss and push settle as loss and push', async () => {
  for (const [actualValue, expected] of [
    [0, 'loss'],
    [0.5, 'push'],
  ] as const) {
    const { repositories, pickId } = await createMoneylineResultFixture({
      actualValue,
    });
    const result = await runGradingPass(repositories);
    const detail = result.details.find((d) => d.pickId === pickId);
    assert.ok(detail);
    assert.equal(detail.outcome, 'graded', `actual_value=${actualValue}`);
    assert.equal(detail.result, expected);
  }
});

test("a score stored under the pick's own market key is refused by the guard", async () => {
  // The load-bearing control, and it must reach the guard to be worth anything. A
  // result row under `moneyline` IS in the candidate set, so the lookup finds it —
  // and it carries a raw score, not a win flag. Only the market-key guard stands
  // between that number and a settled pick. Removing the guard turns this red.
  const { repositories, pickId } = await createMoneylineResultFixture({
    marketKey: 'moneyline',
    actualValue: 7,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  assert.equal(result.skipped, 1);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.match(detail.reason ?? '', /moneyline_result_market_key_unsupported/);
});

test('a score of 1 under the wrong market key is refused, not read as a win', async () => {
  // The dangerous value specifically: 1 is a legal win flag and also a legal score.
  // Without the guard this grades as a win nobody attested.
  const { repositories, pickId } = await createMoneylineResultFixture({
    marketKey: 'moneyline',
    actualValue: 1,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.match(detail.reason ?? '', /moneyline_result_market_key_unsupported/);
});

test('the 280 production points-all-game-ml rows are unreachable by the lookup', async () => {
  // The second, independent layer: `points-all-game-ml` is not in the candidate set
  // for a moneyline at all, so those rows are never even considered. Asserted with
  // its own exact reason rather than folded into the guard test above — the earlier
  // draft accepted either reason and therefore proved neither.
  const { repositories, pickId } = await createMoneylineResultFixture({
    marketKey: 'points-all-game-ml',
    actualValue: 1,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.match(
    detail.reason ?? '',
    /game_result_not_found|grade_skipped_final/,
  );
});

test('an out-of-range result value is skipped by name, not coerced into a verdict', async () => {
  const { repositories, pickId } = await createMoneylineResultFixture({
    actualValue: 7,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.match(detail.reason ?? '', /moneyline_result_value_invalid/);
});

test('operator provenance is refused: the deferred attestation route has no trust entry', async () => {
  // The exact shape the deferred operator-attestation writer would have produced,
  // with its own consistent provider/source pair. It is refused on the PROVIDER,
  // before the ingestion-source check is reached: `operator` is not in
  // TRUSTED_GRADING_EVENT_PROVIDERS because nothing in this release writes it.
  // Re-admitting the provider without its writer would turn this test red, which
  // is the alarm it exists to be.
  const { repositories, pickId } = await createMoneylineResultFixture({
    metadata: operatorEventMetadata({ startsAt: '2026-04-04T19:30:00.000Z' }),
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 0);
  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.match(detail.reason ?? '', /event_provenance_untrusted_provider/);
});

test('provenance is keyed by provider: sgo may not borrow another source', async () => {
  // An sgo event claiming the operator route's source. A flat allow-list of sources
  // would accept this; the keyed map refuses it, which is the whole reason the map
  // exists. (The reverse direction -- operator naming ingestor.cycle -- is refused
  // one step earlier, on the provider, by the test above.)
  const borrowed = await createMoneylineResultFixture({
    metadata: operatorEventMetadata({
      startsAt: '2026-04-04T19:30:00.000Z',
      providerKey: 'sgo',
      ingestionSource: 'operator.attestation',
    }),
  });
  const result = await runGradingPass(borrowed.repositories);
  const detail = result.details.find((d) => d.pickId === borrowed.pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.match(detail.reason ?? '', /event_provenance_invalid_ingestion_cycle/);
});

test('an untrusted provider is still refused', async () => {
  const { repositories, pickId } = await createMoneylineResultFixture({
    metadata: operatorEventMetadata({
      startsAt: '2026-04-04T19:30:00.000Z',
      providerKey: 'the-odds-api',
    }),
  });

  const result = await runGradingPass(repositories);

  const detail = result.details.find((d) => d.pickId === pickId);
  assert.ok(detail);
  assert.equal(detail.outcome, 'skipped');
  assert.match(detail.reason ?? '', /event_provenance_untrusted_provider/);
});

// ---------------------------------------------------------------------------
// UTV2-1889: the composed journey, which no other test in this file exercises.
//
// Every moneyline test above builds on `createPostedGameLinePickFixture` -- a
// `posted` pick. Every Track Only test above uses `points-all-game-ou`, a market
// that was already gradeable. So each leg is proven and their *composition* is
// not, and the composition is the only shape that matters: Milestone 1's real pick
// is `validated` + Track Only + moneyline + no result until an ingested one exists.
// A suite can be entirely green on the parts while the journey is broken at the
// joins.
// ---------------------------------------------------------------------------

async function createTrackOnlyMoneylineFixture() {
  const repositories = createInMemoryRepositoryBundle();
  const eventName = 'Dodgers @ Brewers';

  const created = await processSubmission(
    {
      source: 'smart-form',
      market: 'moneyline',
      selection: 'Dodgers',
      // A moneyline has no line. The submission contract spells that `undefined`
      // while the persisted row spells it `null` -- the `mutatePick` below pins
      // the persisted shape, which is what Milestone 1's actual row carries and
      // what made it skip on the `usesLine` guard before A5.
      line: undefined,
      odds: -110,
      stakeUnits: 3,
      eventName,
      metadata: { distributionMode: 'track-only' },
    },
    repositories,
  );
  const pickId = created.pick.id;

  const pick = await repositories.picks.findPickById(pickId);
  assert.equal(
    pick?.status,
    'validated',
    'fixture precondition: a Track Only smart-form submission stops at validated',
  );

  const team = await repositories.participants.upsertByExternalId({
    externalId: 'TEAM_LAD',
    displayName: 'Dodgers',
    participantType: 'team',
    sport: 'MLB',
    league: 'MLB',
    metadata: {},
  });

  const event = await repositories.events.upsertByExternalId({
    externalId: `sgo:MLB:2026-09-09:${eventName}`,
    sportId: 'MLB',
    eventName,
    eventDate: '2026-09-09',
    status: 'completed',
    metadata: trustedEventMetadata({ startsAt: '2026-09-09T23:10:00.000Z' }),
  });

  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: team.id,
    role: 'away',
  });

  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: null,
    line: null,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      sport: 'MLB',
      teamId: team.id,
      team: 'Dodgers',
      eventName,
      date: '2026-09-09',
    },
  }));

  return { repositories, pickId, event, team, eventName };
}

test('the composed journey: a Track Only validated moneyline is UNGRADEABLE until a result exists', async () => {
  const { repositories, pickId } = await createTrackOnlyMoneylineFixture();

  // Negative control first. Without this the test below could pass because the
  // pick was gradeable all along rather than because the ingested result supplied
  // the missing fact -- and that is the difference the journey turns on.
  const before = await runGradingPass(repositories);
  assert.equal(before.graded, 0, 'nothing may grade before a result exists');
  const settlementsBefore = await repositories.settlements.listByPick(pickId);
  assert.equal(settlementsBefore.length, 0);
});

test("the composed journey: an ingested result makes Milestone 1's exact pick shape settle", async () => {
  const { repositories, pickId, event, team } =
    await createTrackOnlyMoneylineFixture();

  await repositories.gradeResults.insert({
    eventId: event.id,
    participantId: team.id,
    marketKey: 'game_moneyline_win',
    actualValue: 1,
    source: 'sgo',
    sourcedAt: '2026-09-10T02:00:00.000Z',
  });

  const result = await runGradingPass(repositories);

  assert.equal(
    result.graded,
    1,
    'the Track Only moneyline with a result must grade',
  );
  assert.equal(result.errors, 0);

  const settlements = await repositories.settlements.listByPick(pickId);
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]!.result, 'win');

  // Containment: grading a Track Only pick must still create no delivery, and
  // the pick must not be transitioned -- `validated -> settled` is not legal.
  const afterPick = await repositories.picks.findPickById(pickId);
  assert.equal(afterPick?.status, 'validated');
  const outbox = await repositories.outbox.listByPickId(pickId);
  assert.equal(outbox.length, 0, 'Track Only must create no delivery row');
});

// --- UTV2-1889: restrictToPickIds ------------------------------------------------
//
// The option exists so the staging journey proof can drive the REAL grading pass
// against the REAL staging database without sweeping and settling that database's
// entire backlog. Three properties decide whether it is safe, and all three are
// asserted here rather than argued in the comment on the option:
//
//   1. Absent, the pass is byte-for-byte what it was -- no caller in production
//      passes it, so a change in the default is a change in production behaviour.
//   2. Present, it loads by id and reapplies the same admission rules, so it can
//      only REMOVE candidates from the unrestricted population.
//   3. It cannot ADMIT anything. An id outside the population -- a pick in a
//      lifecycle state grading does not read, or one that does not exist -- stays
//      ungraded. Without this, the option would be a second, weaker admission path
//      into grading, which is precisely what it must not be.

async function seedTwoGradeablePostedPicks(): Promise<{
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>;
  firstPickId: string;
  secondPickId: string;
}> {
  const first = await createPostedPickFixture();
  const firstContext = await attachPlayerEventContext(
    first.repositories,
    first.pickId,
    { eventName: first.eventName, eventStatus: 'completed' },
  );
  await seedGameResult(first.repositories, {
    eventId: firstContext.event.id,
    participantId: firstContext.participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  // A second gradeable pick in the SAME bundle. Without a second candidate the
  // restriction is untestable: every assertion would pass just as well if the
  // filter did nothing at all.
  const second = await createPostedPickFixture({
    repositories: first.repositories,
    eventName: 'Fixture Event Two',
  });
  const secondContext = await attachPlayerEventContext(
    first.repositories,
    second.pickId,
    { eventName: second.eventName, eventStatus: 'completed' },
  );
  await seedGameResult(first.repositories, {
    eventId: secondContext.event.id,
    participantId: secondContext.participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  return {
    repositories: first.repositories,
    firstPickId: first.pickId,
    secondPickId: second.pickId,
  };
}

test('runGradingPass without restrictToPickIds grades the whole population', async () => {
  const { repositories, firstPickId, secondPickId } =
    await seedTwoGradeablePostedPicks();

  const result = await runGradingPass(repositories);

  assert.equal(result.attempted, 2);
  assert.equal(result.graded, 2);
  assert.deepEqual(
    result.details.map((detail) => detail.pickId).sort(),
    [firstPickId, secondPickId].sort(),
  );
  // The control: both picks really are settleable, so a restricted pass that
  // settles only one below is the restriction working rather than the second pick
  // being ungradeable for some unrelated reason.
  assert.equal(
    (await repositories.settlements.listByPick(secondPickId)).length,
    1,
  );
});

test('runGradingPass with restrictToPickIds grades only the named pick and leaves the rest untouched', async () => {
  const { repositories, firstPickId, secondPickId } =
    await seedTwoGradeablePostedPicks();

  const result = await runGradingPass(repositories, {
    restrictToPickIds: new Set([firstPickId]),
  });

  assert.equal(result.attempted, 1);
  assert.equal(result.graded, 1);
  assert.equal(result.details.length, 1);
  assert.equal(result.details[0]?.pickId, firstPickId);

  // The load-bearing half: the unnamed pick was not merely absent from the
  // counters, it was not WRITTEN to. A filter applied after settlement would
  // satisfy the counters above and still have mutated the backlog.
  assert.equal(
    (await repositories.settlements.listByPick(secondPickId)).length,
    0,
  );
  assert.equal(
    (await repositories.picks.findPickById(secondPickId))?.status,
    'posted',
  );
  assert.equal(
    (await repositories.picks.findPickById(firstPickId))?.status,
    'settled',
  );
});

test('runGradingPass with restrictToPickIds cannot admit a pick the population never returned', async () => {
  const { repositories, firstPickId } = await seedTwoGradeablePostedPicks();

  // A real pick that the population read does not return: `processSubmission`
  // leaves it `validated`, and `validated` enters the population only for the
  // Track Only subset (UTV2-1861), which this one is not. If the restriction were
  // loaded without reapplying admission, naming this id would pull it into grading.
  const outside = await processSubmission(
    {
      source: 'api',
      market: 'points-all-game-ou',
      selection: 'Over 24.5',
      line: 24.5,
      odds: -105,
      stakeUnits: 1,
      eventName: 'Fixture Event Three',
    },
    repositories,
  );
  assert.equal(
    (await repositories.picks.findPickById(outside.pick.id))?.status,
    'validated',
  );

  const result = await runGradingPass(repositories, {
    restrictToPickIds: new Set([outside.pick.id, firstPickId]),
  });

  assert.equal(result.attempted, 1);
  assert.equal(result.details[0]?.pickId, firstPickId);
  assert.equal(
    (await repositories.settlements.listByPick(outside.pick.id)).length,
    0,
  );
  assert.equal(
    (await repositories.picks.findPickById(outside.pick.id))?.status,
    'validated',
  );
});

function spyOnRestrictedPickReads(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
) {
  const calls: string[][] = [];
  const findPicksByIds = repositories.picks.findPicksByIds.bind(
    repositories.picks,
  );
  repositories.picks.findPicksByIds = async (ids) => {
    calls.push([...ids]);
    const rows = await findPicksByIds(ids);
    // Database result order need not match request order.
    return new Map([...rows].reverse());
  };
  repositories.picks.listByLifecycleState = async () => {
    assert.fail('restricted grading must not read lifecycle populations');
  };
  repositories.picks.listTrackOnlyByLifecycleState = async () => {
    assert.fail('restricted grading must not read the Track Only population');
  };
  return calls;
}

test('restricted grading loads requested ids once, preserves order, and admits posted and awaiting_approval', async () => {
  const { repositories, firstPickId, secondPickId } =
    await seedTwoGradeablePostedPicks();
  mutatePick(repositories, firstPickId, (pick) => ({
    ...pick,
    status: 'awaiting_approval',
  }));
  const calls = spyOnRestrictedPickReads(repositories);
  const ids = [secondPickId, firstPickId];
  const result = await runGradingPass(repositories, {
    restrictToPickIds: new Set(ids),
  });
  assert.deepEqual(calls, [ids]);
  assert.equal(result.errors, 0);
  assert.equal(result.graded, 2);
  assert.deepEqual(
    result.details.map((detail) => detail.pickId),
    ids,
  );
});

test('restricted grading reapplies admission to every requested status and ignores missing ids', async () => {
  const fixture = await createMixedValidatedPopulation();
  await makeFirstTrackOnlyPickGradeable(fixture);
  const excludedIds = [fixture.deliveryEligibleId, fixture.noModeId];
  for (const status of ['draft', 'queued', 'settled', 'voided']) {
    const pick = await createPostedPickFixture({
      repositories: fixture.repositories,
      eventName: `Restricted excluded ${status}`,
    });
    const { participant, event } = await attachPlayerEventContext(
      fixture.repositories,
      pick.pickId,
      {
        eventName: pick.eventName,
        eventStatus: 'completed',
      },
    );
    await seedGameResult(fixture.repositories, {
      eventId: event.id,
      participantId: participant.id,
      marketKey: 'points-all-game-ou',
      actualValue: 29,
    });
    mutatePick(fixture.repositories, pick.pickId, (row) => ({
      ...row,
      status,
    }));
    excludedIds.push(pick.pickId);
  }
  const calls = spyOnRestrictedPickReads(fixture.repositories);
  // Postgres rejects malformed UUIDs and fails the pass closed; missing ids
  // must still be valid UUIDs to exercise the not-found path.
  const ids = [...excludedIds, randomUUID(), fixture.firstTrackOnlyId];
  const result = await runGradingPass(fixture.repositories, {
    restrictToPickIds: new Set(ids),
  });
  assert.deepEqual(calls, [ids]);
  assert.equal(result.errors, 0);
  assert.equal(result.attempted, 1);
  assert.equal(result.graded, 1);
  assert.equal(result.details[0]?.pickId, fixture.firstTrackOnlyId);
  for (const id of ids) {
    assert.equal(
      (await fixture.repositories.settlements.listByPick(id)).length,
      id === fixture.firstTrackOnlyId ? 1 : 0,
    );
    assert.deepEqual(await fixture.repositories.outbox.listByPickId(id), []);
  }
});

test('an all-inadmissible restricted set does not assert an empty global backlog', async () => {
  const fixture = await createMixedValidatedPopulation();
  const ids = [fixture.deliveryEligibleId, fixture.noModeId, randomUUID()];
  const calls = spyOnRestrictedPickReads(fixture.repositories);
  const result = await runGradingPass(fixture.repositories, {
    restrictToPickIds: new Set(ids),
  });
  assert.deepEqual(calls, [ids]);
  assert.equal(result.attempted, 0);
  assert.equal(result.graded, 0);
  assert.equal(result.errors, 0);
  assert.equal(result.outcomeClass, 'no_op_nothing_gradeable');
  const [run] = await fixture.repositories.runs.listByType('grading.run');
  const details = run?.details as Record<string, unknown>;
  assert.equal(run?.status, 'succeeded');
  assert.equal(details['outcome_class'], 'no_op_nothing_gradeable');
  assert.equal(details['rows_scanned'], 0);
  assert.equal(details['restricted'], true);
  assert.equal(details['requested_pick_count'], ids.length);
  for (const id of ids) {
    assert.deepEqual(await fixture.repositories.settlements.listByPick(id), []);
    assert.deepEqual(await fixture.repositories.outbox.listByPickId(id), []);
  }
});

test('unrestricted grading retains all three population reads and their ordering', async () => {
  const fixture = await createMixedValidatedPopulation();
  await makeFirstTrackOnlyPickGradeable(fixture);
  const posted = await seedTwoGradeablePostedPicks();
  const reads: string[] = [];
  const list = fixture.repositories.picks.listByLifecycleState.bind(
    fixture.repositories.picks,
  );
  fixture.repositories.picks.listByLifecycleState = async (
    state,
    limit,
    offset,
  ) => {
    reads.push(state);
    return list(state, limit, offset);
  };
  fixture.repositories.picks.listTrackOnlyByLifecycleState = async (state) => {
    reads.push(`track-only:${state}`);
    const rows = await fixture.repositories.picks.findPicksByIds([
      fixture.firstTrackOnlyId,
      fixture.secondTrackOnlyId,
    ]);
    return [...rows.values()];
  };
  const result = await runGradingPass(fixture.repositories);
  assert.deepEqual(reads, [
    'posted',
    'awaiting_approval',
    'track-only:validated',
  ]);
  assert.equal(result.attempted, 2);
  assert.equal(result.graded, 1);
  assert.deepEqual(
    result.details.map((detail) => detail.pickId),
    [fixture.firstTrackOnlyId, fixture.secondTrackOnlyId],
  );
  // Existing posted-population coverage remains independent of the optimized read.
  assert.equal((await runGradingPass(posted.repositories)).graded, 2);
});

test('restricted Track Only replay leaves the existing settlement unchanged and creates no delivery', async () => {
  const fixture = await createMixedValidatedPopulation();
  await makeFirstTrackOnlyPickGradeable(fixture);
  const calls = spyOnRestrictedPickReads(fixture.repositories);
  const options = { restrictToPickIds: new Set([fixture.firstTrackOnlyId]) };
  assert.equal((await runGradingPass(fixture.repositories, options)).graded, 1);
  const before = await fixture.repositories.settlements.listByPick(
    fixture.firstTrackOnlyId,
  );
  assert.equal(before.length, 1);
  const replay = await runGradingPass(fixture.repositories, options);
  assert.equal(replay.errors, 0);
  assert.equal(replay.graded, 0);
  assert.equal(replay.details[0]?.reason, 'settlement_already_exists');
  assert.deepEqual(
    await fixture.repositories.settlements.listByPick(fixture.firstTrackOnlyId),
    before,
  );
  assert.deepEqual(
    await fixture.repositories.outbox.listByPickId(fixture.firstTrackOnlyId),
    [],
  );
  assert.deepEqual(calls, [
    [fixture.firstTrackOnlyId],
    [fixture.firstTrackOnlyId],
  ]);
});

test('an empty restricted grading set makes no pick read and grades nothing', async () => {
  const { repositories } = await seedTwoGradeablePostedPicks();
  const calls = spyOnRestrictedPickReads(repositories);
  repositories.picks.findPickById = async () => {
    assert.fail('empty restriction must not read an individual pick');
  };
  const result = await runGradingPass(repositories, {
    restrictToPickIds: new Set(),
  });
  assert.deepEqual(calls, []);
  assert.equal(result.attempted, 0);
  assert.equal(result.graded, 0);
  assert.equal(result.errors, 0);
  assert.deepEqual(result.details, []);
  assert.equal(result.outcomeClass, 'no_op_nothing_gradeable');
  const [run] = await repositories.runs.listByType('grading.run');
  const details = run?.details as Record<string, unknown>;
  assert.equal(run?.status, 'succeeded');
  assert.equal(details['outcome_class'], 'no_op_nothing_gradeable');
  assert.equal(details['rows_scanned'], 0);
  assert.equal(details['restricted'], true);
  assert.equal(details['requested_pick_count'], 0);
});

test('restricted grading loads every requested id in chunks of at most 100', async () => {
  const { repositories, firstPickId, secondPickId } =
    await seedTwoGradeablePostedPicks();
  const calls = spyOnRestrictedPickReads(repositories);
  const ids: string[] = Array.from({ length: 205 }, () => randomUUID());
  ids[0] = secondPickId;
  ids[204] = firstPickId;
  const result = await runGradingPass(repositories, {
    restrictToPickIds: new Set(ids),
  });
  assert.deepEqual(
    calls.map((call) => call.length),
    [100, 100, 5],
  );
  assert.deepEqual(calls.flat(), ids);
  assert.equal(result.errors, 0);
  assert.equal(result.graded, 2);
  assert.deepEqual(
    result.details.map((detail) => detail.pickId),
    [secondPickId, firstPickId],
  );
});

// ---------------------------------------------------------------------------
// WORK-2026110802 (Codex review F3): a Smart Form manual-player pick names a player
// whose identity is unverified (current stamp `manual-unverified-identity`, legacy stamp
// `manual-coverage-gap`; both must behave identically). Before this fix the grader's metadata name
// fallback resolved that free-text name to any catalog player with the same
// normalized name and settled the pick from that player's provider result.
// ---------------------------------------------------------------------------

type ManualGapShape = 'provenance-and-resolution' | 'provenance-only' | 'resolution-only';

async function createManualCoverageGapReproducer(
  shape: ManualGapShape = 'provenance-and-resolution',
  stamp: 'current' | 'legacy' = 'current',
) {
  const { repositories, pickId, eventName } = await createPostedPickFixture({
    selection: 'Jalen Brunson Over 24.5',
  });
  // A canonical participant with the SAME name as the manual player, in a completed
  // event with a provider result that would grade the pick a win.
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      participantExternalId: 'JALEN_BRUNSON_CANONICAL_TWIN',
      participantName: 'Jalen Brunson',
      eventName,
    },
  );
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: null,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      sport: 'NBA',
      player: 'Jalen Brunson',
      playerName: 'Jalen Brunson',
      eventName,
      ...(shape === 'resolution-only'
        ? {}
        : {
            playerProvenance:
              stamp === 'current'
                ? manualPlayerProvenance
                : legacyManualPlayerProvenance,
          }),
      ...(shape === 'provenance-only'
        ? {}
        : {
            participantResolution: {
              manualPlayer: {
                displayName: 'Jalen Brunson',
                canonicalParticipantId: null,
                reason:
                  stamp === 'current'
                    ? 'unverified-identity'
                    : 'canonical-coverage-gap',
              },
            },
          }),
    },
  }));
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });
  return { repositories, pickId, participant, event };
}

for (const [stamp, shape] of (['current', 'legacy'] as const).flatMap((value) =>
  (
    ['provenance-and-resolution', 'provenance-only', 'resolution-only'] as const
  ).map((form) => [value, form] as const),
)) {
  test(`Codex review F3: a manual-player pick (${stamp} stamp, ${shape}) is never resolved by name or auto-graded`, async () => {
    const { repositories, pickId } =
      await createManualCoverageGapReproducer(shape, stamp);

    const result = await runGradingPass(repositories, {
      now: () => new Date('2026-03-27T01:00:00.000Z'),
    });

    assert.equal(result.graded, 0);
    assert.equal(result.skipped, 1);
    assert.equal(result.errors, 0);
    assert.deepEqual(result.details, [
      {
        pickId,
        outcome: 'skipped',
        reason: MANUAL_PLAYER_UNVERIFIED_IDENTITY_SKIP_REASON,
      },
    ]);
    assert.equal(
      MANUAL_PLAYER_UNVERIFIED_IDENTITY_SKIP_REASON,
      'manual_player_unverified_identity',
    );
    assert.equal((await repositories.settlements.listByPick(pickId)).length, 0);
    const pick = await repositories.picks.findPickById(pickId);
    assert.equal(pick?.status, 'posted');
    assert.equal(pick?.participant_id, null);

    // Observable and classified in the run evidence: counted by reason, listed per
    // pick, and neither an identity nor a data-dependent skip (fresher provider data
    // cannot make it gradeable).
    const [run] = await repositories.runs.listByType('grading.run');
    const details = run?.details as Record<string, unknown>;
    assert.deepEqual(details['skipped_reasons'], {
      manual_player_unverified_identity: 1,
    });
    assert.deepEqual(details['skipped_picks'], [
      { pick_id: pickId, reason: 'manual_player_unverified_identity' },
    ]);
    assert.equal(details['identity_skipped_count'], 0);
    assert.equal(details['data_dependent_skipped_count'], 0);
  });
}

test('Codex review F3: a manual-player pick stays skipped on every later pass', async () => {
  const { repositories, pickId } = await createManualCoverageGapReproducer();

  await runGradingPass(repositories);
  const second = await runGradingPass(repositories);

  assert.equal(second.graded, 0);
  assert.equal(second.details[0]?.reason, MANUAL_PLAYER_UNVERIFIED_IDENTITY_SKIP_REASON);
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 0);
});

test('Codex review F3: a manual-player pick can still be settled by an operator', async () => {
  const { repositories, pickId } = await createManualCoverageGapReproducer();
  await runGradingPass(repositories);

  const settled = await recordPickSettlement(
    pickId,
    {
      status: 'settled',
      result: 'loss',
      source: 'operator',
      confidence: 'confirmed',
      evidenceRef: 'boxscore://nba/manual-player',
      settledBy: 'operator',
    },
    repositories,
  );

  assert.equal(settled.settlementRecord.result, 'loss');
  assert.equal(settled.finalLifecycleState, 'settled');
  const settlements = await repositories.settlements.listByPick(pickId);
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]?.source, 'operator');

  // The grader then reports the operator's settlement, and never overwrites it.
  const after = await runGradingPass(repositories);
  assert.equal(after.graded, 0);
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 1);
});

test('Codex review F3 control: a canonical player pick with the same name still grades', async () => {
  const { repositories, pickId } = await createPostedPickFixture({
    selection: 'Jalen Brunson Over 24.5',
  });
  const { participant, event } = await attachPlayerEventContext(
    repositories,
    pickId,
    {
      participantExternalId: 'JALEN_BRUNSON_CANONICAL_CONTROL',
      participantName: 'Jalen Brunson',
    },
  );
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      sport: 'NBA',
      player: 'Jalen Brunson',
      participantResolution: {
        player: { participantId: participant.id, displayName: 'Jalen Brunson' },
      },
    },
  }));
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.details[0]?.result, 'win');
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 1);
});

test('Codex review F3 control: a game-line pick is unaffected', async () => {
  const { repositories, pickId, eventName } =
    await createPostedGameLinePickFixture({
      selection: 'Over 224.5',
      line: 224.5,
    });
  const event = await attachGameLineEventContext(repositories, eventName);
  await seedGameLineResult(repositories, event.id);

  const result = await runGradingPass(repositories);

  assert.equal(result.graded, 1);
  assert.equal(result.details[0]?.pickId, pickId);
  assert.equal(result.details[0]?.result, 'win');
  assert.equal((await repositories.settlements.listByPick(pickId)).length, 1);
});

// WORK-2026111102: Odds API trust is bounded to Track Only full-game lines.
async function createOddsApiGradingFixture(options: {
  market?: string; posted?: boolean; metadata?: Record<string, unknown>;
  noResults?: boolean; actualValue?: number; line?: number;
} = {}) {
  const market = options.market ?? 'game_total_ou';
  const repositories = createInMemoryRepositoryBundle();
  const eventName = 'Odds Scores Away @ Odds Scores Home';
  const created = await processSubmission({ source: 'smart-form', market,
    selection: market === 'moneyline' ? 'Odds Scores Home' : market === 'spread' ? 'Odds Scores Home -2.5' : 'Over 4.5',
    ...(market === 'moneyline' ? {} : { line: options.line ?? (market === 'spread' ? -2.5 : 4.5) }),
    odds: -110, stakeUnits: 1, eventName,
    metadata: options.posted ? {} : { distributionMode: 'track-only' },
  }, repositories);
  const pickId = created.pick.id;
  if (options.posted) {
    await transitionPickLifecycle(repositories.picks, pickId, 'queued', 'queued');
    await transitionPickLifecycle(repositories.picks, pickId, 'posted', 'posted', 'poster');
  }
  const externalId = '12345678901234567890123456789012';
  const event = await repositories.events.upsertByExternalId({ externalId, sportId: 'NHL', eventName,
    eventDate: '2026-11-08', status: options.noResults ? 'scheduled' : 'completed', metadata: {
      source: 'odds-api', providerKey: 'odds-api', ingestionSource: 'odds-api-scores.operator-run',
      ingestionCycleRunId: 'odds-scores-test-run', starts_at: '2026-11-08T01:00:00Z',
      resultsProof: { completedObserved: true, providerEventId: externalId,
        providerLastUpdate: '2026-11-08T04:00:00Z', payloadKind: 'live' },
      ...options.metadata,
    } });
  const team = await repositories.participants.upsertByExternalId({ externalId: 'ODDS_SCORES_HOME_NHL',
    displayName: 'Odds Scores Home', participantType: 'team', sport: 'NHL', league: 'NHL', metadata: {} });
  const away = await repositories.participants.upsertByExternalId({ externalId: 'ODDS_SCORES_AWAY_NHL',
    displayName: 'Odds Scores Away', participantType: 'team', sport: 'NHL', league: 'NHL', metadata: {} });
  await repositories.eventParticipants.upsert({ eventId: event.id, participantId: team.id, role: 'home' });
  await repositories.eventParticipants.upsert({ eventId: event.id, participantId: away.id, role: 'away' });
  mutatePick(repositories, pickId, (pick) => ({ ...pick, market, sport_id: 'NHL',
    participant_id: null, ...(market === 'moneyline' ? { line: null } : {}),
    metadata: { ...(asRecord(pick.metadata) ?? {}), sport: 'NHL', eventName, eventId: event.id,
      teamId: team.id, team: team.display_name } }));
  // Preserve each market's winning value while supplying the seven facts grading verifies.
  const homeTotal = market === 'spread' || market === 'team_total_ou' ? 5 : 3;
  const awayTotal = market === 'game_total_ou' ? (options.actualValue ?? 5) - homeTotal : 2;
  const resultInputs = [
    { participantId: null, marketKey: 'game_total_ou', actualValue: homeTotal + awayTotal },
    ...([[team.id, homeTotal, awayTotal], [away.id, awayTotal, homeTotal]] as const).flatMap(([id, ownTotal, opponentTotal]) => {
      return [
        { participantId: id, marketKey: 'team_total_ou', actualValue: ownTotal },
        { participantId: id, marketKey: 'game_spread_margin', actualValue: ownTotal - opponentTotal },
        { participantId: id, marketKey: 'game_moneyline_win', actualValue: ownTotal === opponentTotal ? 0.5 : ownTotal > opponentTotal ? 1 : 0 },
      ];
    }),
  ].map((input) => ({ ...input, eventId: event.id, source: 'odds-api', sourcedAt: '2026-11-08T04:00:00Z' }));
  if (!options.noResults) for (const input of resultInputs) await seedGameResult(repositories, input);
  return { repositories, pickId, event, team, away, resultInputs };
}

for (const defect of [
  'six rows',
  'foreign eighth row',
  'foreign team row among seven',
  'unlinked participant',
  'missing away link',
  'wrong game total',
  'wrong home margin',
  'wrong away margin',
  'wrong home moneyline',
  'wrong away moneyline',
  'different sourced_at',
] as const) {
  test(`WORK-2026111102 step 13a: ${defect} cannot settle a Track Only pick`, async () => {
    const { repositories, pickId, event, team, resultInputs } =
      await createOddsApiGradingFixture({ noResults: true });
    await repositories.events.upsertByExternalId({
      externalId: event.external_id!,
      sportId: event.sport_id,
      eventName: event.event_name,
      eventDate: event.event_date,
      status: 'completed',
      metadata: event.metadata,
    });
    const inputs = structuredClone(resultInputs);
    if (defect === 'six rows') inputs.pop();
    if (defect === 'foreign eighth row')
      inputs.push({ ...inputs[0]!, source: 'sgo' });
    if (defect === 'foreign team row among seven') {
      inputs.find(
        (row) => row.participantId === team.id && row.marketKey === 'team_total_ou',
      )!.source = 'sgo';
      assert.equal(inputs.length, 7);
    }
    if (defect === 'unlinked participant') {
      const stranger = await repositories.participants.upsertByExternalId({
        externalId: 'UNLINKED_NHL',
        displayName: 'Unlinked Team',
        participantType: 'team',
        sport: 'NHL',
        league: 'NHL',
        metadata: {},
      });
      inputs.find(
        (row) =>
          row.participantId === team.id && row.marketKey === 'team_total_ou',
      )!.participantId = stranger.id;
    }
    if (defect === 'missing away link') {
      const original = repositories.eventParticipants.listByEvent.bind(
        repositories.eventParticipants,
      );
      repositories.eventParticipants.listByEvent = async (id) =>
        (await original(id)).filter((link) => link.role !== 'away');
    }
    const badIndices: Partial<Record<typeof defect, number>> = {
      'wrong game total': 0,
      'wrong home margin': 2,
      'wrong away margin': 5,
      'wrong home moneyline': 3,
      'wrong away moneyline': 6,
    };
    const badIndex = badIndices[defect];
    if (badIndex !== undefined) inputs[badIndex]!.actualValue += 1;
    if (defect === 'different sourced_at')
      inputs[4]!.sourcedAt = '2026-11-08T04:01:00Z';
    for (const input of inputs) await seedGameResult(repositories, input);
    const result = await runGradingPass(repositories, {
      restrictToPickIds: new Set([pickId]),
      now: () => new Date('2026-11-08T04:02:00Z'),
    });
    assert.equal(result.errors, 0);
    assert.equal(result.graded, 0);
    const incomplete = [
      'six rows',
      'foreign eighth row',
      'foreign team row among seven',
      'unlinked participant',
      'missing away link',
    ].includes(defect);
    assert.equal(
      result.details[0]?.reason,
      incomplete
        ? 'odds_api_results_incomplete'
        : 'odds_api_results_inconsistent',
    );
    assert.deepEqual(await repositories.settlements.listByPick(pickId), []);
    assert.deepEqual(await repositories.outbox.listByPickId(pickId), []);
    assert.equal(
      (await repositories.picks.findPickById(pickId))?.status,
      'validated',
    );
    const [gradingRun] = await repositories.runs.listByType('grading.run');
    assert.equal(
      asRecord(gradingRun?.details)?.['data_dependent_skipped_count'],
      1,
    );
  });
}

test('WORK-2026111102 29. Odds API grades Track Only total, team total, spread and moneyline', async () => {
  for (const market of ['game_total_ou', 'team_total_ou', 'spread', 'moneyline']) {
    const { repositories, pickId } = await createOddsApiGradingFixture({ market });
    const result = await runGradingPass(repositories);
    assert.equal(result.graded, 1, `${market}: ${JSON.stringify(result.details)}`);
    const settlement = await repositories.settlements.findLatestForPick(pickId);
    assert.equal(settlement?.result, 'win', market);
    assert.equal((await repositories.picks.findPickById(pickId))?.status, 'validated');
  }
});

test('WORK-2026111102 30. Odds API refuses a posted pick', async () => {
  const { repositories } = await createOddsApiGradingFixture({ posted: true });
  const result = await runGradingPass(repositories);
  assert.equal(result.graded, 0);
  assert.equal(result.details[0]?.reason, 'event_provenance_provider_scope_track_only');
});

test('WORK-2026111102 31-32. Odds API requires its own ingestion chain and matching results proof', async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ ingestionSource: 'ingestor.cycle' }, 'event_provenance_invalid_ingestion_cycle'],
    [{ resultsProof: null }, 'event_provenance_results_proof_missing'],
    [{ resultsProof: { completedObserved: true, providerEventId: 'wrong', providerLastUpdate: '2026-11-08T04:00:00Z', payloadKind: 'live' } }, 'event_provenance_results_proof_missing'],
    [{ providerKey: null, ingestionCycleRunId: null }, 'event_provenance_missing_ingestion_cycle'],
    [{ resultsProof: { completedObserved: false } }, 'event_provenance_results_proof_missing'],
    [{ resultsProof: { completedObserved: true, providerEventId: '12345678901234567890123456789012', providerLastUpdate: '2026-11-08T00:00:00Z', payloadKind: 'live' } }, 'event_provenance_results_proof_missing'],
  ];
  for (const [metadata, reason] of cases) {
    const { repositories } = await createOddsApiGradingFixture({ metadata });
    const result = await runGradingPass(repositories);
    assert.equal(result.graded, 0);
    assert.equal(result.details[0]?.reason, reason);
  }
});

test('WORK-2026111102 31b. fixture results require positively identified non-production DB', async () => {
  const previous = process.env.SUPABASE_URL;
  try {
    for (const target of ['https://zfzdnfwdarxucxtaojxm.supabase.co', 'https://unknown.example', 'https://xskgrzbteyqdufktjrjx.supabase.co']) {
      process.env.SUPABASE_URL = target;
      const { repositories } = await createOddsApiGradingFixture({ metadata: {
        resultsProof: { completedObserved: true, providerEventId: '12345678901234567890123456789012',
          providerLastUpdate: '2026-11-08T04:00:00Z', payloadKind: 'fixture-doc-derived' },
      } });
      const result = await runGradingPass(repositories);
      assert.equal(result.graded, target.includes('xskgrzbteyqdufktjrjx') ? 1 : 0, target);
    }
  } finally {
    if (previous === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previous;
  }
});

test('WORK-2026111102 33. The Odds API settles no NHL period or regulation market', async () => {
  assert.equal(classifyMarketFamilyForGrading('regulation_moneyline').family, 'unsupported');
  for (const market of ['1p_total_ou', '1p_moneyline', 'regulation_moneyline']) {
    const { repositories } = await createOddsApiGradingFixture({ market });
    const result = await runGradingPass(repositories);
    assert.equal(result.graded, 0);
    assert.equal(result.details[0]?.reason, 'unsupported_market_family');
  }
});

test('WORK-2026111102 34. NHL credited shootout total grades; absent equal-score result stays ungraded', async () => {
  const credited = await createOddsApiGradingFixture({ actualValue: 5, line: 4.5 });
  assert.equal((await runGradingPass(credited.repositories)).graded, 1);
  assert.equal((await credited.repositories.settlements.findLatestForPick(credited.pickId))?.result, 'win');
  const equal = await createOddsApiGradingFixture({ noResults: true });
  assert.equal((await runGradingPass(equal.repositories)).graded, 0);
  assert.equal(await equal.repositories.settlements.findLatestForPick(equal.pickId), null);
});

test('WORK-2026111102 35. Odds API never replaces an existing evidence settlement', async () => {
  const { repositories, pickId } = await createOddsApiGradingFixture();
  await recordEvidenceSettlement(pickId, 'loss', { actualValue: 0, marketKey: 'game_total_ou',
    eventId: 'existing-event', gameResultId: 'existing-result' }, repositories);
  const before = await repositories.settlements.listByPick(pickId);
  const result = await runGradingPass(repositories);
  assert.equal(result.graded, 0);
  assert.equal(result.details[0]?.reason, 'settlement_already_exists');
  assert.deepEqual(await repositories.settlements.listByPick(pickId), before);
});

test('WORK-2026111102 36. Odds API Track Only settlement creates no outbox or recap', async () => {
  const { repositories, pickId } = await createOddsApiGradingFixture();
  const previous = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('No delivery allowed'); };
  try {
    assert.equal((await runGradingPass(repositories)).graded, 1);
    assert.deepEqual(await repositories.outbox.listByPickId(pickId), []);
    assert.equal(calls, 0);
  } finally { globalThis.fetch = previous; }
});


for (const status of ['scheduled', 'completed'] as const) {
  test(`WORK-2026111102 step 13: ${status} event without completion proof cannot settle`, async () => {
    const { repositories, pickId, event, team } = await createOddsApiGradingFixture({
      noResults: status === 'scheduled', metadata: { resultsProof: undefined },
    });
    const away = await repositories.participants.upsertByExternalId({ externalId: 'ODDS_SCORES_AWAY_NHL',
      displayName: 'Odds Scores Away', participantType: 'team', sport: 'NHL', league: 'NHL', metadata: {} });
    const rows = status === 'scheduled' ? [[null, 'game_total_ou', 5] as const] : [
      [null, 'game_total_ou', 5], [team.id, 'team_total_ou', 3], [team.id, 'game_spread_margin', 1],
      [team.id, 'game_moneyline_win', 1], [away.id, 'team_total_ou', 2],
      [away.id, 'game_spread_margin', -1], [away.id, 'game_moneyline_win', 0],
    ] as const;
    for (const [participantId, marketKey, actualValue] of rows) {
      await seedGameResult(repositories, { eventId: event.id, participantId, marketKey, actualValue,
        source: 'odds-api', sourcedAt: '2026-11-08T04:00:00Z' });
    }
    assert.equal((await repositories.gradeResults.listByEvent(event.id)).length, status === 'scheduled' ? 1 : 7);
    const result = await runGradingPass(repositories, { restrictToPickIds: new Set([pickId]) });
    assert.equal(result.errors, 0);
    assert.equal(result.graded, 0);
    assert.equal(result.details[0]?.reason, status === 'scheduled' ? 'event_not_completed' : 'event_provenance_results_proof_missing');
    assert.deepEqual(await repositories.settlements.listByPick(pickId), []);
    assert.deepEqual(await repositories.outbox.listByPickId(pickId), []);
    assert.equal((await repositories.picks.findPickById(pickId))?.status, 'validated');
  });
}

// WORK-2026121511: grading finds the game by its two teams and its date.

const TONIGHT = '2026-12-20';

/**
 * A pick between two verified teams, and games the feed has stored. The pick's name is the
 * form's ("Spurs @ Knicks"); the feed's is the full one, so the names never match.
 */
async function createTeamsFixture(
  input: {
    bet?: 'total' | 'moneyline' | 'player';
    listed?: boolean;
    /** Games the feed attached the player to. All of them unless given. */
    playerGames?: string[];
    pick?: Record<string, unknown>;
    resolution?: Record<string, unknown>;
    games?: Array<{
      id: string;
      date?: string;
      sport?: string;
      teams?: ['home' | 'away' | 'other', 'home' | 'away' | 'other'];
      alsoLinked?: 'home' | 'away' | 'other';
      name?: string;
    }>;
  } = {},
) {
  const bet = input.bet ?? 'total';
  const { repositories, pickId } = await createPostedGameLinePickFixture({
    eventName: 'Spurs @ Knicks',
    ...(bet === 'moneyline'
      ? { market: 'moneyline', selection: 'Knicks' }
      : bet === 'player'
        ? { market: 'points-all-game-ou', selection: 'Over 4.5', line: 4.5 }
        : { selection: 'Over 212.5', line: 212.5 }),
  });
  const add = async (
    name: string,
    participantType: 'team' | 'player',
  ): Promise<string> =>
    (
      await repositories.participants.upsertByExternalId({
        externalId: `FIXTURE_${name}`,
        displayName: name,
        participantType,
        sport: 'NBA',
        league: 'NBA',
        metadata: {},
      })
    ).id;
  const ids = {
    home: await add('Fixture Knicks', 'team'),
    away: await add('Fixture Spurs', 'team'),
    other: await add('Fixture Nets', 'team'),
    player: await add('Fixture Scorer', 'player'),
  };

  const gameIds: Record<string, string> = {};
  for (const game of input.games ?? [{ id: 'tonight' }]) {
    const date = game.date ?? TONIGHT;
    const event = await repositories.events.upsertByExternalId({
      externalId: `feed-${game.id}`,
      sportId: game.sport ?? 'NBA',
      eventName: game.name ?? 'San Antonio Spurs vs. New York Knicks',
      eventDate: date,
      status: 'completed',
      metadata: trustedEventMetadata({ startsAt: `${date}T23:30:00.000Z` }),
    });
    gameIds[game.id] = event.id;
    const [home, away] = game.teams ?? ['home', 'away'];
    for (const [participantId, role] of [
      [ids[home], 'home'],
      [ids[away], 'away'],
      ...(input.playerGames?.includes(game.id) === false ? [] : [[ids.player, 'competitor'] as const]),
      ...(game.alsoLinked ? [[ids[game.alsoLinked], 'home'] as const] : []),
    ] as const) {
      await repositories.eventParticipants.upsert({
        eventId: event.id,
        participantId,
        role,
      });
    }
    for (const [participantId, marketKey, actualValue] of [
      [null, 'game_total_ou', 213],
      [ids[home], 'game_moneyline_win', 1],
      [ids[away], 'game_moneyline_win', 0],
      [ids.player, 'points-all-game-ou', 6],
    ] as const) {
      await seedGameResult(repositories, {
        eventId: event.id,
        participantId,
        marketKey,
        actualValue,
      });
    }
  }

  const listedId = input.listed ? (Object.values(gameIds)[0] ?? null) : null;
  mutatePick(repositories, pickId, (existing) => ({
    ...existing,
    participant_id: null,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      sport: 'NBA',
      date: TONIGHT,
      eventName: input.listed
        ? 'San Antonio Spurs vs. New York Knicks'
        : 'Spurs @ Knicks',
      ...(listedId ? { eventId: listedId } : {}),
      ...(bet === 'moneyline' ? { teamId: ids.home } : {}),
      ...(bet === 'player' ? { playerId: ids.player } : {}),
      participantResolution: {
        resolution: 'canonical',
        sportId: 'NBA',
        eventId: listedId,
        home: { participantId: ids.home, displayName: 'Knicks' },
        away: { participantId: ids.away, displayName: 'Spurs' },
        ...input.resolution,
      },
      ...input.pick,
    },
  }));

  const result = await runGradingPass(repositories);
  const settlements = await repositories.settlements.listByPick(pickId);
  return {
    ids,
    gameIds,
    result,
    settlements,
    detail: result.details.find((entry) => entry.pickId === pickId),
    context: asRecord(asRecord(settlements[0]?.payload)?.gradingContext),
  };
}

async function assertTeamsRefusal(
  input: Parameters<typeof createTeamsFixture>[0],
  reason: string,
) {
  const { result, settlements, detail } = await createTeamsFixture(input);
  assert.equal(detail?.reason, reason);
  assert.equal(result.graded, 0);
  assert.equal(result.errors, 0);
  assert.equal(settlements.length, 0);
}

for (const bet of ['total', 'moneyline', 'player'] as const) {
  test(`WORK-2026121511: a ${bet} pick built from two teams settles on their game that day`, async () => {
    const { result, settlements, context, gameIds } = await createTeamsFixture({
      bet,
    });
    assert.equal(result.graded, 1);
    assert.equal(settlements[0]?.result, 'win');
    assert.equal(context?.eventId, gameIds['tonight']);
    assert.equal(context?.eventMatchedBy, 'teams_and_date');
    assert.equal(context?.providerEventId, 'feed-tonight');
  });

  test(`WORK-2026121511: a ${bet} pick chosen from the list settles on the listed game`, async () => {
    const { settlements, context, gameIds } = await createTeamsFixture({
      bet,
      listed: true,
    });
    assert.equal(settlements[0]?.result, 'win');
    assert.equal(context?.eventId, gameIds['tonight']);
    assert.equal(context?.eventMatchedBy, 'event_id');
  });
}

test('a pick on a fighter settles from the stored winner of that fight, and waits without one', async () => {
  for (const [picked, stored, expected] of [['Jose Aldo', true, 'win'], ['Max Holloway', true, 'loss'], ['Jose Aldo', false, undefined]] as const) {
    const { repositories, pickId } = await createPostedGameLinePickFixture({
      eventName: 'Max Holloway @ Jose Aldo', market: 'moneyline', selection: picked,
    });
    const ids: Record<string, string> = {};
    for (const displayName of ['Jose Aldo', 'Max Holloway']) {
      ids[displayName] = (await repositories.participants.upsertByExternalId({
        externalId: `FIGHT_${displayName}`, displayName, participantType: 'player', sport: 'MMA', league: 'UFC', metadata: {},
      })).id;
    }
    const event = await repositories.events.upsertByExternalId({
      externalId: 'bout', sportId: 'MMA', eventName: 'Max Holloway vs. Jose Aldo', eventDate: TONIGHT, status: 'completed',
      metadata: trustedEventMetadata({ startsAt: `${TONIGHT}T23:30:00.000Z` }),
    });
    // The feed's corners are the other way round from the form's: only the fighter counts.
    for (const [displayName, role, won] of [['Jose Aldo', 'away', 1], ['Max Holloway', 'home', 0]] as const) {
      const participantId = ids[displayName]!;
      await repositories.eventParticipants.upsert({ eventId: event.id, participantId, role });
      if (stored) await seedGameResult(repositories, { eventId: event.id, participantId, marketKey: 'game_moneyline_win', actualValue: won });
    }
    const side = (displayName: string) => ({ participantId: ids[displayName], displayName, participantType: 'player' });
    mutatePick(repositories, pickId, (existing) => ({
      ...existing,
      sport_id: 'MMA',
      participant_id: ids[picked]!,
      metadata: {
        ...(asRecord(existing.metadata) ?? {}), sport: 'MMA', date: TONIGHT, eventName: 'Max Holloway @ Jose Aldo',
        participantId: ids[picked], player: picked,
        participantResolution: {
          resolution: 'canonical', sportId: 'MMA', eventId: null, team: null,
          home: side('Jose Aldo'), away: side('Max Holloway'), player: side(picked),
        },
      },
    }));
    const { details } = await runGradingPass(repositories);
    const settlements = await repositories.settlements.listByPick(pickId);
    assert.equal(settlements[0]?.result, expected, JSON.stringify(details));
    if (!expected) assert.equal(details.find((entry) => entry.pickId === pickId)?.reason, 'game_result_not_found');
  }
});

// WORK-2026122618: the form accepts a rostered player the feed has not attached to the game.

test('WORK-2026122618: a listed player pick uses its saved game when the feed never attached the player', async () => {
  for (const playerGames of [[], ['traded-to']]) {
    const { settlements, context, gameIds } = await createTeamsFixture({
      bet: 'player', listed: true, playerGames,
      games: [{ id: 'tonight' }, { id: 'traded-to', teams: ['other', 'away'] }],
    });
    assert.equal(settlements[0]?.result, 'win');
    assert.equal(context?.eventId, gameIds['tonight']);
    assert.equal(context?.eventMatchedBy, 'event_id');
  }
});

test('WORK-2026122618: the saved game is still refused when its teams, date or sport are not the pick\'s', async () => {
  for (const [game, reason] of [
    [{ teams: ['home', 'other'] as ['home', 'other'] }, 'event_teams_mismatch'],
    [{ alsoLinked: 'other' as const }, 'event_teams_mismatch'],
    [{ date: '2026-12-22' }, 'event_rescheduled'],
    [{ sport: 'WNBA' }, 'event_id_mismatch'],
  ] as const) {
    await assertTeamsRefusal({ bet: 'player', listed: true, playerGames: [], games: [{ id: 'tonight', ...game }] }, reason);
  }
  // Without two verified teams, nothing ties the player to the game but the feed's own link.
  await assertTeamsRefusal(
    { bet: 'player', listed: true, playerGames: [], resolution: { away: null } },
    'event_link_not_found',
  );
});

test('WORK-2026122618: a called-off game voids a pick on a player it never listed, and a played one waits for proof', async () => {
  const pick = { bet: 'player', fromForm: true, playerLinked: false } as const;
  assert.equal((await gradeUnplayedGame({ ...pick, status: 'cancelled' })).outcome, 'void');
  assert.equal((await gradeUnplayedGame({ ...pick, status: 'scheduled', startsAt: '2026-12-24T00:00:00.000Z' })).outcome, 'void');
  // No stat row and no mark that the player sat out: never guessed to be a void.
  const played = await gradeUnplayedGame({ ...pick, status: 'completed' });
  assert.equal(played.outcome, 'game_result_not_found');
  assert.equal(played.settlements.length, 0);
  const satOut = await gradeUnplayedGame({ ...pick, status: 'completed', results: [[PLAYER_DID_NOT_PLAY_RESULT_KEY, 1]] });
  assert.equal(satOut.outcome, 'void');
});

// WORK-2026121581: a team or player gains games all season; grading one pick must not.

/** The single-game and by-id reads made while `work` runs. */
async function countEventReads(t: TestContext, work: () => Promise<unknown>) {
  const one = t.mock.method(InMemoryEventRepository.prototype, 'findById');
  const many = t.mock.method(InMemoryEventRepository.prototype, 'listByIds');
  await work();
  const counts = { one: one.mock.callCount(), many: many.mock.callCount() };
  one.mock.restore();
  many.mock.restore();
  return counts;
}

for (const bet of ['total', 'moneyline', 'player'] as const) {
  test(`WORK-2026121581: the event reads for a ${bet} pick stay the same as the teams' older games grow`, async (t) => {
    const readsWith = (olderGames: number) =>
      countEventReads(t, async () => {
        const { settlements, context, gameIds } = await createTeamsFixture({
          bet,
          games: [
            ...Array.from({ length: olderGames }, (_, index) => ({
              id: `older-${index}`,
              date: '2025-11-03',
            })),
            { id: 'tonight' },
          ],
        });
        assert.equal(settlements[0]?.result, 'win');
        assert.equal(context?.eventId, gameIds['tonight']);
      });
    const few = await readsWith(2);
    assert.ok(few.many >= 1);
    assert.deepEqual(await readsWith(150), few);
  });
}

test("WORK-2026121581: the event reads for a player pick stay the same as the player's older games grow", async (t) => {
  const readsWith = (olderGames: number) =>
    countEventReads(t, async () => {
      const { repositories, pickId } = await createPostedPickFixture();
      const { participant, event } = await attachPlayerEventContext(repositories, pickId);
      for (let index = 0; index < olderGames; index++) {
        const older = await repositories.events.upsertByExternalId({
          externalId: `older-${index}`,
          sportId: 'NBA',
          eventName: `Older game ${index}`,
          eventDate: '2025-01-01',
          status: 'completed',
          metadata: {},
        });
        await repositories.eventParticipants.upsert({
          eventId: older.id,
          participantId: participant.id,
          role: 'competitor',
        });
      }
      await seedGameResult(repositories, {
        eventId: event.id,
        participantId: participant.id,
        marketKey: 'points-all-game-ou',
        actualValue: 30,
      });
      const result = await runGradingPass(repositories);
      assert.equal(result.graded, 1, JSON.stringify(result.details));
    });
  const few = await readsWith(2);
  assert.ok(few.many >= 1);
  assert.deepEqual(await readsWith(150), few);
});

for (const games of [1, 2]) {
  test(`WORK-2026121581: past 1,000 older games, ${games === 1 ? "tonight's game still settles the pick" : 'two games tonight still refuse the pick'}`, async () => {
    const { repositories, pickId } = await createPostedPickFixture();
    repositories.eventParticipants = cappedEventLinks();
    mutatePick(repositories, pickId, (existing) => ({
      ...existing,
      created_at: '2026-12-20T12:00:00.000Z',
      metadata: { sport: 'NBA', date: TONIGHT },
    }));
    const participant = await repositories.participants.upsertByExternalId({
      externalId: 'PLAYER_LONG_CAREER',
      displayName: 'Long Career',
      participantType: 'player',
      sport: 'NBA',
      league: 'NBA',
      metadata: {},
    });
    mutatePick(repositories, pickId, (existing) => ({ ...existing, participant_id: participant.id }));
    const add = async (externalId: string, date: string) => {
      const event = await repositories.events.upsertByExternalId({
        externalId,
        sportId: 'NBA',
        eventName: externalId,
        eventDate: date,
        status: 'completed',
        metadata: trustedEventMetadata({ startsAt: `${date}T23:30:00.000Z` }),
      });
      await repositories.eventParticipants.upsert({
        eventId: event.id,
        participantId: participant.id,
        role: 'competitor',
      });
      return event;
    };
    // One row short of the cap when there are two games: an unpaged read sees only the first.
    for (let index = 0; index < 1001 - games; index++) await add(`older-${index}`, '2025-01-01');
    for (let index = 0; index < games; index++) {
      await seedGameResult(repositories, {
        eventId: (await add(`tonight-${index}`, TONIGHT)).id,
        participantId: participant.id,
        marketKey: 'points-all-game-ou',
        actualValue: 30,
      });
    }

    const result = await runGradingPass(repositories);
    const settlements = await repositories.settlements.listByPick(pickId);
    assert.deepEqual(
      [result.graded, settlements.length, result.details[0]?.reason],
      games === 1 ? [1, 1, undefined] : [0, 0, 'event_match_ambiguous'],
    );
  });
}

test('WORK-2026121511: the date check keeps an older game between the same teams from settling tonight', async () => {
  for (const bet of ['total', 'moneyline', 'player'] as const) {
    await assertTeamsRefusal(
      { bet, games: [{ id: 'november', date: '2026-11-03' }] },
      'event_date_mismatch',
    );
  }
  const both = await createTeamsFixture({
    games: [{ id: 'november', date: '2026-11-03' }, { id: 'tonight' }],
  });
  assert.equal(both.context?.eventId, both.gameIds['tonight']);
});

test('WORK-2026121511: the two-team check refuses a game with one other team', async () => {
  for (const bet of ['total', 'moneyline', 'player'] as const) {
    await assertTeamsRefusal(
      { bet, games: [{ id: 'nets', teams: ['home', 'other'] }] },
      'event_link_not_found',
    );
  }
  // For a listed game, this check is all that ties the game to the pick's two teams.
  for (const teams of [['home', 'other'], ['other', 'away']] as const) {
    await assertTeamsRefusal(
      { listed: true, games: [{ id: 'nets', teams: [...teams] }] },
      'event_teams_mismatch',
    );
  }
});

test('WORK-2026121511: a game with a leftover third team is never chosen', async () => {
  // Spurs at Nets, with the Knicks still linked from an earlier mistake.
  await assertTeamsRefusal(
    { games: [{ id: 'nets', teams: ['other', 'away'], alsoLinked: 'home' }] },
    'event_teams_mismatch',
  );
  await assertTeamsRefusal(
    { games: [{ id: 'first', alsoLinked: 'other' }, { id: 'second' }] },
    'event_match_ambiguous',
  );
});

test('WORK-2026121511: through submission, a name never ties a pick to an older game', async () => {
  const name = 'San Antonio Spurs vs. New York Knicks';
  for (const [label, metadata, reason] of [
    ['no date', {}, 'event_date_missing'],
    ["tonight's start time", { eventTime: '2026-12-21T01:30:00.000Z' }, 'event_date_mismatch'],
    ["tonight's date", { date: TONIGHT }, 'event_date_mismatch'],
  ] as const) {
    const repositories = createInMemoryRepositoryBundle();
    const addGame = async (id: string, date: string) => {
      const event = await repositories.events.upsertByExternalId({
        externalId: id,
        sportId: 'NBA',
        eventName: name,
        eventDate: date,
        status: 'completed',
        metadata: trustedEventMetadata({
          startsAt: date === TONIGHT ? '2026-12-21T01:30:00.000Z' : `${date}T23:30:00.000Z`,
        }),
      });
      await seedGameResult(repositories, {
        eventId: event.id,
        participantId: null,
        marketKey: 'game_total_ou',
        actualValue: 213,
      });
      return event.id;
    };
    await addGame('november', '2026-11-03');
    const { pick } = await processSubmission(
      {
        source: 'api',
        market: 'game_total',
        selection: 'Over 212.5',
        line: 212.5,
        odds: -110,
        stakeUnits: 1,
        eventName: name,
        metadata: { distributionMode: 'track-only', sport: 'NBA', ...metadata },
      },
      repositories,
    );
    const before = await runGradingPass(repositories);
    assert.equal(before.graded, 0, label);
    assert.equal(before.details[0]?.reason, reason, label);

    // Once tonight's game arrives, a pick that said which night it meant settles on it.
    const tonight = await addGame('tonight', TONIGHT);
    const after = await runGradingPass(repositories);
    assert.equal(after.graded, label === 'no date' ? 0 : 1, label);
    if (label !== 'no date') {
      const [settlement] = await repositories.settlements.listByPick(pick.id);
      const context = asRecord(asRecord(settlement?.payload)?.gradingContext);
      assert.equal(context?.eventId, tonight, label);
    }
  }
});

test('WORK-2026121511: a second game listed after submission makes a name match ambiguous', async () => {
  const name = 'San Antonio Spurs vs. New York Knicks';
  for (const second of [false, true]) {
    const repositories = createInMemoryRepositoryBundle();
    const addGame = async (id: string, startsAt: string) => {
      const event = await repositories.events.upsertByExternalId({
        externalId: id,
        sportId: 'NBA',
        eventName: name,
        eventDate: TONIGHT,
        status: 'completed',
        metadata: trustedEventMetadata({ startsAt }),
      });
      await seedGameResult(repositories, {
        eventId: event.id,
        participantId: null,
        marketKey: 'game_total_ou',
        actualValue: 213,
      });
      return event.id;
    };
    const first = await addGame('first', '2026-12-20T23:30:00.000Z');
    const { pickRecord } = await processSubmission(
      {
        source: 'api',
        market: 'game_total',
        selection: 'Over 212.5',
        line: 212.5,
        odds: -110,
        stakeUnits: 1,
        eventName: name,
        metadata: {
          distributionMode: 'track-only',
          sport: 'NBA',
          eventTime: '2026-12-21T03:00:00.000Z',
        },
      },
      repositories,
    );
    assert.equal(asRecord(pickRecord.metadata)?.eventId, first);
    if (second) await addGame('second', '2026-12-21T03:00:00.000Z');
    const result = await runGradingPass(repositories);
    assert.equal(result.graded, second ? 0 : 1);
    if (second) assert.equal(result.details[0]?.reason, 'event_match_ambiguous');
  }
});

test('WORK-2026121511: the single-match check refuses a doubleheader', async () => {
  for (const bet of ['total', 'moneyline', 'player'] as const) {
    await assertTeamsRefusal(
      { bet, games: [{ id: 'first' }, { id: 'second' }] },
      'event_match_ambiguous',
    );
  }
});

test('WORK-2026121511: a game in another sport is refused', async () => {
  await assertTeamsRefusal(
    { games: [{ id: 'other-sport', sport: 'WNBA' }] },
    'event_link_not_found',
  );
  await assertTeamsRefusal(
    { listed: true, games: [{ id: 'other-sport', sport: 'WNBA' }] },
    'event_id_mismatch',
  );
});

test('WORK-2026121511: a listed game that moved to another day is held', async () => {
  for (const bet of ['total', 'moneyline', 'player'] as const) {
    await assertTeamsRefusal(
      { bet, listed: true, games: [{ id: 'moved', date: '2026-12-22' }] },
      'event_rescheduled',
    );
  }
});

test('WORK-2026121511: typed teams are never matched, even when the name is exact', async () => {
  const name = 'San Antonio Spurs vs. New York Knicks';
  for (const bet of ['total', 'moneyline', 'player'] as const) {
    await assertTeamsRefusal(
      { bet, pick: { eventName: name }, resolution: { resolution: 'manual' } },
      'manual_event_identity_unverified',
    );
  }
});

test('WORK-2026121511: a pick with no date is held rather than matched by name', async () => {
  await assertTeamsRefusal({ pick: { date: undefined } }, 'event_date_missing');
});

test('WORK-2026121511: a bet on a team outside the matchup is refused', async () => {
  await assertTeamsRefusal(
    {
      bet: 'moneyline',
      pick: { teamId: undefined, team: 'Fixture Nets' },
      games: [{ id: 'tonight' }, { id: 'nets', teams: ['other', 'home'] }],
    },
    'event_teams_mismatch',
  );
});

test('WORK-2026121511: a game id the form did not choose is ignored', async () => {
  // Submission fills metadata.eventId from any game with the same name, whatever its date.
  const { context, gameIds } = await createTeamsFixture({
    pick: { eventId: 'an-older-game-with-the-same-name' },
  });
  assert.equal(context?.eventId, gameIds['tonight']);
  assert.equal(context?.eventMatchedBy, 'teams_and_date');
});

test('WORK-2026121511: a start time stands in for a missing date, in Eastern time', async () => {
  // 01:30 UTC on the 21st is 8:30 PM Eastern on the 20th.
  const { result } = await createTeamsFixture({
    pick: { date: undefined, eventStartTime: '2026-12-21T01:30:00.000Z' },
  });
  assert.equal(result.graded, 1);
});

// Follow-up to WORK-2026121511: market keys that settled wrongly, or never.

test('a submitted first-half moneyline never settles on the full-game result', async () => {
  const { repositories, event, team } = await createMoneylineResultFixture();
  const created = await processSubmission(
    {
      source: 'api',
      market: '1h_moneyline',
      selection: 'Lakers',
      odds: -110,
      stakeUnits: 1,
      eventName: event.event_name,
      metadata: {
        distributionMode: 'track-only',
        sport: 'NBA',
        eventId: event.id,
        teamId: team.id,
      },
    },
    repositories,
  );
  // Submission saves the normalized market, so this must survive the round trip.
  assert.equal(created.pick.market, '1h_moneyline');
  const result = await runGradingPass(repositories, {
    restrictToPickIds: new Set([created.pick.id]),
  });
  assert.equal(result.graded, 0);
  assert.equal(result.details[0]?.reason, 'game_result_not_found');
});

test('a first-half moneyline already saved as `moneyline` is held if it says so', async () => {
  for (const [declared, graded] of [
    [{ marketType: '1h_moneyline' }, 0],
    [{ marketType: 'total', marketTypeId: 'game_reg_moneyline' }, 0],
    [{ marketTypeId: 'game_reg_ml3way' }, 0],
    [{ marketType: 'moneyline', marketTypeId: 'moneyline' }, 1],
  ] as const) {
    const { repositories, event, team } = await createMoneylineResultFixture();
    const created = await processSubmission(
      {
        source: 'api',
        market: 'moneyline',
        selection: 'Lakers',
        odds: -110,
        stakeUnits: 1,
        eventName: event.event_name,
        metadata: {
          distributionMode: 'track-only',
          sport: 'NBA',
          eventId: event.id,
          teamId: team.id,
          date: event.event_date,
          ...declared,
        },
      },
      repositories,
    );
    const result = await runGradingPass(repositories, {
      restrictToPickIds: new Set([created.pick.id]),
    });
    assert.equal(result.graded, graded, JSON.stringify(declared));
    if (!graded) assert.equal(result.details[0]?.reason, 'unsupported_market_family');
  }
});

test('a moneyline on part of a game keeps its own name; every other name is the shared one', () => {
  for (const market of [
    '1h_moneyline', '2h_moneyline', '1q_moneyline', '4q_moneyline', '1p_moneyline',
    'f3_moneyline', 'f5_moneyline', 'NBA - First Half Moneyline', '1st Quarter Moneyline',
    'h1_moneyline', 'Q1 Moneyline', 'first five innings moneyline', '1st 5 moneyline',
    'firsthalf_moneyline', 'halftime moneyline', 'game_reg_moneyline', 'Regulation Moneyline',
    'Full Game 3-Way Moneyline', 'Set 1 Moneyline',
  ]) {
    assert.equal(normalizePickMarketKey(market), market);
  }
  for (const market of [
    'moneyline', ' Moneyline ', 'NBA - Moneyline', 'NCAAF moneyline', 'MLB game moneyline',
    'Full Game Moneyline', 'game_moneyline', 'Tennis match moneyline',
  ]) {
    assert.equal(normalizePickMarketKey(market), 'moneyline');
  }
  for (const market of [...Object.keys(MARKET_KEY_MAP), '1h_spread', 'points-all-game-ou', 'anything else']) {
    assert.equal(normalizePickMarketKey(market), normalizeMarketKey(market), market);
  }
});

test('each NBA prop the Smart Form offers settles on the key the SGO results use', async () => {
  for (const [market, resultKey] of [
    ['player.points', 'player_points_ou'],
    ['player.rebounds', 'player_rebounds_ou'],
    ['player.assists', 'player_assists_ou'],
    ['player.threes', 'player_3pm_ou'],
    ['player.pra', 'player_pra_ou'],
    ['player.points_rebounds', 'player_pts_rebs_ou'],
    ['player.points_assists', 'player_pts_asts_ou'],
    ['player.rebounds_assists', 'player_rebs_asts_ou'],
  ] as const) {
    assert.equal(
      COMMON_GRADING_MARKET_ALIASES[normalizePickMarketKey(market)],
      resultKey,
      market,
    );
  }
});

/** Submits a Track Only prop as the Smart Form names it, seeds one result and grades it. */
async function gradeFormProp(input: {
  sport: string;
  market: string;
  selection: string;
  resultKey: string | null;
  actualValue: number;
  /** The alias table's answer for the saved market. */
  aliasAnswer?: string;
  line?: number;
}) {
  const repositories = createInMemoryRepositoryBundle();
  const { aliasAnswer } = input;
  if (aliasAnswer) repositories.providerOffers.resolveProviderMarketKey = async () => aliasAnswer;
  const eventName = 'Visitors vs. Hosts';
  const player = await repositories.participants.upsertByExternalId({
    externalId: 'INVENTED_PLAYER',
    displayName: 'Invented Player',
    participantType: 'player',
    sport: input.sport,
    league: input.sport,
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'INVENTED_GAME',
    sportId: input.sport,
    eventName,
    eventDate: '2026-12-20',
    status: 'completed',
    metadata: {
      providerKey: 'sgo',
      ingestionCycleRunId: 'run-1',
      ingestionSource: 'ingestor.cycle',
      starts_at: '2026-12-20T18:00:00.000Z',
    },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: player.id,
    role: 'competitor',
  });
  if (input.resultKey) {
    await repositories.gradeResults.insert({
      eventId: event.id,
      participantId: player.id,
      marketKey: input.resultKey,
      actualValue: input.actualValue,
      source: 'sgo',
      sourcedAt: '2026-12-20T23:00:00.000Z',
    });
  }
  const { pick } = await processSubmission(
    {
      source: 'api',
      market: input.market,
      selection: input.selection,
      line: input.line ?? 5,
      odds: -110,
      stakeUnits: 1,
      eventName,
      metadata: {
        distributionMode: 'track-only',
        sport: input.sport,
        date: '2026-12-20',
        eventName,
        playerId: player.id,
      },
    },
    repositories,
  );
  const graded = await runGradingPass(repositories, { restrictToPickIds: new Set([pick.id]) });
  return graded.details[0]?.result ?? graded.details[0]?.reason;
}

// The result keys are the ones the SGO results resolver writes for each stat.
for (const [sport, market, resultKey] of [
  ['NFL', 'player.passing_yards', 'player_passing_yards_ou'],
  ['NFL', 'player.passing_touchdowns', 'player_passing_tds_ou'],
  ['NFL', 'player.passing_attempts', 'passing_attempts-all-game-ou'],
  ['NFL', 'player.rushing_yards', 'player_rushing_yards_ou'],
  ['NFL', 'player.rushing_attempts', 'rushing_attempts-all-game-ou'],
  ['NFL', 'player.receiving_yards', 'player_receiving_yards_ou'],
  ['NFL', 'player.receptions', 'player_receptions_ou'],
  ['NFL', 'player.rush_rec_yards', 'rushing+receiving_yards-all-game-ou'],
  ['NFL', 'player_rush_rec_yards_ou', 'rushing+receiving_yards-all-game-ou'],
  ['NFL', 'player.touchdowns', 'touchdowns-all-game-ou'],
  ['NFL', 'player.interceptions', 'passing_interceptions-all-game-ou'],
  ['NFL', 'player_sacks_ou', 'defense_sacks-all-game-ou'],
  ['NFL', 'player.solo_tackles', 'defense_soloTackles-all-game-ou'],
  ['NFL', 'player.assisted_tackles', 'defense_assistedTackles-all-game-ou'],
  ['NFL', 'player.tackles_assists', 'defense_combinedTackles-all-game-ou'],
  ['MLB', 'player.hits', 'player_batting_hits_ou'],
  ['MLB', 'player.home_runs', 'player_batting_home_runs_ou'],
  ['MLB', 'player.rbi', 'player_batting_rbi_ou'],
  ['MLB', 'player.walks', 'player_batting_walks_ou'],
  ['MLB', 'player.total_bases', 'player_batting_total_bases_ou'],
  ['MLB', 'player.singles', 'player_batting_singles_ou'],
  ['MLB', 'player.doubles', 'player_batting_doubles_ou'],
  ['MLB', 'player.triples', 'player_batting_triples_ou'],
  ['MLB', 'player.hits_runs_rbis', 'player_batting_hrr_ou'],
  ['MLB', 'player.strikeouts', 'batting_strikeouts-all-game-ou'],
  ['MLB', 'player.earned_runs', 'player_pitching_earned_runs_ou'],
  ['MLB', 'player.hits_allowed', 'player_pitching_hits_allowed_ou'],
  ['MLB', 'player.pitcher_outs', 'player_pitching_outs_ou'],
  ['MLB', 'player.pitching_strikeouts', 'player_pitching_strikeouts_ou'],
  ['MLB', 'player.pitching_innings_pitched', 'player_pitching_innings_ou'],
  ['NHL', 'player.shots', 'player_shots_ou'],
  ['NHL', 'player.saves', 'player_saves_ou'],
  ['NHL', 'player.blocked_shots', 'player_blocks_ou'],
  ['NHL', 'player.goals', 'player_goals_ou'],
] as const) {
  test(`${sport} ${market} from the Smart Form settles on SGO's result`, async () => {
    const grade = (selection: string, actualValue: number, key: string | null = resultKey) =>
      gradeFormProp({ sport, market, selection, resultKey: key, actualValue });
    assert.equal(await grade('Over 5', 6), 'win');
    assert.equal(await grade('Under 5', 6), 'loss');
    assert.equal(await grade('Over 5', 5), 'push');
    assert.equal(await grade('Over 5', 6, null), 'game_result_not_found');
  });
}

for (const [sport, market, aliasAnswer, , resultKey] of [
  // [sport, saved market, the alias table's answer in production, SGO's name on prices, result key]
  ['NBA', 'player_fgm_ou', 'fieldGoals-all-game-ou', 'fieldGoalsMade-all-game-ou', 'fieldGoalsMade-all-game-ou'],
  ['NBA', 'player_ftm_ou', 'freeThrows-all-game-ou', 'freeThrowsMade-all-game-ou', 'freeThrowsMade-all-game-ou'],
  ['NBA', 'player_minutes_ou', 'minutes-all-game-ou', 'minutesPlayed-all-game-ou', 'minutesPlayed-all-game-ou'],
  ['NBA', 'player_plus_minus_ou', 'plus_minus-all-game-ou', 'plusMinus-all-game-ou', 'plusMinus-all-game-ou'],
  ['NHL', 'player_goals_against_ou', 'goalie_goals_against-all-game-ou', 'goalie_goalsAgainst-all-game-ou', 'goalie_goalsAgainst-all-game-ou'],
  ['NBA', 'player_fga_ou', 'fieldGoalsAttempted-all-game-ou', 'fieldGoalsAttempted-all-game-ou', 'fieldGoalsAttempted-all-game-ou'],
  ['NBA', 'player_fta_ou', 'freeThrowsAttempted-all-game-ou', 'freeThrowsAttempted-all-game-ou', 'freeThrowsAttempted-all-game-ou'],
  ['NBA', 'player_2pm_ou', 'twoPointersMade-all-game-ou', 'twoPointersMade-all-game-ou', 'twoPointersMade-all-game-ou'],
  ['NBA', 'player_2pa_ou', 'twoPointersAttempted-all-game-ou', 'twoPointersAttempted-all-game-ou', 'twoPointersAttempted-all-game-ou'],
  ['NBA', 'player_3pa_ou', 'threePointersAttempted-all-game-ou', 'threePointersAttempted-all-game-ou', 'threePointersAttempted-all-game-ou'],
  ['NBA', 'player_blocks_steals_ou', 'blocks+steals-all-game-ou', 'blocks+steals-all-game-ou', 'blocks+steals-all-game-ou'],
  ['NBA', 'player_3pm_ou', 'threePointersMade-all-game-ou', 'threePointersMade-all-game-ou', 'player_3pm_ou'],
  ['NBA', 'player_pts_asts_ou', 'points+assists-all-game-ou', 'points+assists-all-game-ou', 'player_pts_asts_ou'],
  ['NBA', 'player_fantasy_score_ou', 'fantasyScore-all-game-ou', 'fantasyScore-all-game-ou', 'player_fantasy_score_ou'],
] as const) {
  test(`WORK-2026122617: ${sport} ${market} settles on SGO's result`, async () => {
    const grade = (selection: string, actualValue: number, key: string | null = resultKey) =>
      gradeFormProp({ sport, market, selection, resultKey: key, actualValue, aliasAnswer });
    assert.equal(await grade('Over 5', 6), 'win');
    assert.equal(await grade('Under 5', 6), 'loss');
    assert.equal(await grade('Over 5', 6, null), 'game_result_not_found');
  });
}

test('props whose SGO stat may mean something else stay open', async () => {
  assert.equal(
    await gradeFormProp({ sport: 'NFL', market: 'player.tackles', selection: 'Over 5', resultKey: 'defense_combinedTackles-all-game-ou', actualValue: 6 }),
    'unsupported_market_family',
  );
  // A defender has only the interceptions they caught, which is another bet.
  assert.equal(
    await gradeFormProp({ sport: 'NFL', market: 'player.interceptions', selection: 'Over 5', resultKey: 'defense_interceptions-all-game-ou', actualValue: 6 }),
    'game_result_not_found',
  );
});

/** A Track Only bet on part of a game, graded against the results given. */
async function gradePeriodPick(input: {
  market: string;
  selection: string;
  line?: number | null;
  results: ReadonlyArray<readonly [owner: 'team' | 'game', key: string, value: number]>;
  metadata?: Record<string, unknown>;
}) {
  const repositories = createInMemoryRepositoryBundle();
  const eventName = 'Visitors vs. Hosts';
  const event = await repositories.events.upsertByExternalId({
    externalId: 'INVENTED_GAME', sportId: 'NBA', eventName, eventDate: '2026-12-20', status: 'completed',
    metadata: { providerKey: 'sgo', ingestionCycleRunId: 'run-1', ingestionSource: 'ingestor.cycle', starts_at: '2026-12-20T18:00:00.000Z' },
  });
  const team = await repositories.participants.upsertByExternalId({
    externalId: 'INVENTED_TEAM', displayName: 'Hosts', participantType: 'team', sport: 'NBA', league: 'NBA', metadata: {},
  });
  await repositories.eventParticipants.upsert({ eventId: event.id, participantId: team.id, role: 'home' });
  for (const [owner, marketKey, actualValue] of input.results) {
    await repositories.gradeResults.insert({
      eventId: event.id, participantId: owner === 'team' ? team.id : null, marketKey, actualValue,
      source: 'sgo', sourcedAt: '2026-12-20T23:00:00.000Z',
    });
  }
  const { pick } = await processSubmission(
    {
      source: 'api', market: input.market, selection: input.selection, odds: -110, stakeUnits: 1, eventName,
      ...(input.line == null ? {} : { line: input.line }),
      metadata: {
        distributionMode: 'track-only', sport: 'NBA', date: '2026-12-20', eventName,
        ...(/total/.test(input.market) ? {} : { teamId: team.id, team: 'Hosts' }),
        ...input.metadata,
      },
    },
    repositories,
  );
  assert.equal(pick.market, input.market, 'the pick keeps the part of the game in its name');
  const graded = await runGradingPass(repositories, { restrictToPickIds: new Set([pick.id]) });
  return graded.details[0]?.result ?? graded.details[0]?.reason;
}

for (const period of ['1h', '2h', '1q', '2q', '3q', '4q', '1p', 'f3', 'f5', 'f7']) {
  test(`${period} bets settle on that part of the game alone`, async () => {
    // SGO's raw rows and the full game are always there too, and would settle these differently.
    const other = [
      ['team', `points-all-${period}-sp`, 1], ['team', `points-all-${period}-ml`, 0],
      ['game', `points-all-${period}-ou`, 1], ['game', 'game_total_ou', 1],
      ['team', 'game_spread_margin', -30], ['team', 'game_moneyline_win', 0],
    ] as const;
    const spread = (margin: number) =>
      gradePeriodPick({ market: `${period}_spread`, selection: 'Hosts -3', line: -3, results: [...other, ['team', `${period}_spread_margin`, margin]] });
    assert.deepEqual([await spread(4), await spread(3), await spread(2)], ['win', 'push', 'loss']);

    const total = (points: number, selection = 'O 50.5') =>
      gradePeriodPick({ market: `${period}_total_ou`, selection, line: 50.5, results: [...other, ['game', `${period}_total_points`, points]] });
    assert.deepEqual([await total(51), await total(50), await total(50, 'U 50.5')], ['win', 'loss', 'win']);
    assert.equal(await total(51, 'Hosts'), 'selection_side_not_supported');

    const moneyline = (won: number) =>
      gradePeriodPick({ market: `${period}_moneyline`, selection: 'Hosts', results: [...other, ['team', `${period}_moneyline_win`, won]] });
    assert.deepEqual([await moneyline(1), await moneyline(0.5), await moneyline(0)], ['win', 'push', 'loss']);

    for (const [bet, line] of [['spread', -3], ['total_ou', 50.5], ['moneyline', null]] as const) {
      assert.equal(
        await gradePeriodPick({ market: `${period}_${bet}`, selection: bet === 'total_ou' ? 'O 50.5' : 'Hosts', line, results: other }),
        'game_result_not_found',
        bet,
      );
    }
  });
}

test('a three-way price on part of a game is left for a person', async () => {
  assert.equal(
    await gradePeriodPick({
      market: '1h_moneyline', selection: 'Hosts', results: [['team', '1h_moneyline_win', 0.5]],
      metadata: { selectedOffer: { providerMarketKey: 'points-all-1h-ml3way' } },
    }),
    'unsupported_market_family',
  );
});

test('a corrected score for part of a game is read as the bet it settled', () => {
  assert.equal(readOutcomeAtValue({ selection: 'Hosts', line: null }, '1h_moneyline_win', 0.5), 'push');
  assert.equal(readOutcomeAtValue({ selection: 'Hosts -3', line: -3 }, '4q_spread_margin', 4), 'win');
  assert.equal(readOutcomeAtValue({ selection: 'U 50.5', line: 50.5 }, 'f5_total_points', 50), 'win');
});

for (const [market, resultKey] of [
  ['player_double_double', 'doubleDouble-all-game-yn'],
  ['player_triple_double', 'tripleDouble-all-game-yn'],
] as const) {
  test(`${market} settles as yes or no`, async () => {
    const grade = (selection: string, actualValue: number, line = 0.5, key: string = resultKey) =>
      gradeFormProp({ sport: 'NBA', market, selection, line, resultKey: key, actualValue });
    assert.equal(await grade('Invented Player Double-Double O 0.5', 1), 'win');
    assert.equal(await grade('Invented Player Double-Double O 0.5', 0), 'loss');
    assert.equal(await grade('Invented Player Double-Double U 0.5', 0), 'win');
    assert.equal(await grade('Yes', 1), 'win');
    assert.equal(await grade('No', 1), 'loss');
    assert.equal(await grade('Over 1.5', 1, 1.5), 'selection_side_not_supported');
    assert.equal(await grade('Invented Player', 1), 'selection_side_not_supported');
    assert.equal(await grade('Yes', 7), 'selection_side_not_supported');
    assert.equal(await grade('Yes', 1, 0.5, 'player_points_ou'), 'game_result_not_found');
  });
}

test('a corrected yes/no score is read as yes or no', () => {
  const pick = { selection: 'Invented Player Double-Double O 0.5', line: null };
  assert.equal(readOutcomeAtValue(pick, 'doubleDouble-all-game-yn', 1), 'win');
  assert.equal(readOutcomeAtValue(pick, 'doubleDouble-all-game-yn', 0), 'loss');
  assert.equal(readOutcomeAtValue(pick, 'doubleDouble-all-game-yn', 2), null);
});

test('innings pitched settle on whole and half innings, and a box-score line is left alone', async () => {
  const grade = (selection: string, line: number, innings: number) =>
    gradeFormProp({ sport: 'MLB', market: 'player.pitching_innings_pitched', selection, line, resultKey: 'player_pitching_innings_ou', actualValue: innings });
  assert.equal(await grade('Over 5.5', 5.5, 5.67), 'win');
  assert.equal(await grade('Over 5.5', 5.5, 5.33), 'loss');
  assert.equal(await grade('Over 6', 6, 6), 'push');
  assert.equal(await grade('Over 5.2', 5.2, 5.67), 'innings_line_not_supported');
});

test('a full-game prop never settles on part of a game the alias table files with it', async () => {
  assert.equal(
    await gradeFormProp({ sport: 'MLB', market: 'player.hits', selection: 'Over 5', resultKey: 'batting_hits-all-1i-ou', actualValue: 6, aliasAnswer: 'batting_hits-all-1i-ou' }),
    'game_result_not_found',
  );
});

// WORK-2026121526: every result notice obeys the delivery switches.

function authorizeDelivery(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  pickId: string,
) {
  mutatePick(repositories, pickId, (pick) => ({
    ...pick,
    metadata: {
      ...(asRecord(pick.metadata) ?? {}),
      // Smart Form always names the sport, and only some sports settle by themselves.
      sport: 'NBA',
      deliveryAuthorization: {
        version: humanCapperDeliveryAuthorizationVersion,
        decision: 'authorized',
        authority: 'server-allowlist',
        decidedAt: '2026-03-26T00:00:00.000Z',
      },
    },
  }));
}

async function gradeDeliveredPick(input: {
  target: string;
  on: string[];
  reader?: 'missing' | 'failing';
  authorized?: boolean;
  recapped?: boolean;
}) {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(repositories, pickId, { eventName });
  await seedGameResult(repositories, {
    eventId: event.id,
    participantId: participant.id,
    marketKey: 'points-all-game-ou',
    actualValue: 29,
  });
  if (input.authorized) {
    authorizeDelivery(repositories, pickId);
  }
  await seedHumanCapperDistributionReceipt(repositories, pickId, input.target, '1384052464189440120');
  if (input.recapped) {
    const recap = await repositories.outbox.enqueue({
      pickId,
      target: 'discord:recaps',
      payload: {},
      idempotencyKey: 'recap:daily:discord:recaps:2026-03-27T15:00:00.000Z',
    });
    recap.created_at = '2099-01-01T00:00:00.000Z';
    await repositories.outbox.markSent(recap.id);
  }
  // A fresh reader, so a target this test does not name has no row at all.
  const killSwitch = new InMemoryDeliveryKillSwitchRepository();
  repositories.killSwitch = killSwitch;
  for (const target of ['official-picks', 'human-capper-recaps', 'best-bets']) {
    await killSwitch.setKilled({ target: target as never, killed: !input.on.includes(target), actor: 'test' });
  }
  const { killSwitch: _reader, ...withoutReader } = repositories;
  const bundle =
    input.reader === 'missing'
      ? withoutReader
      : input.reader === 'failing'
        ? {
            ...repositories,
            killSwitch: {
              ...killSwitch,
              isKilled: async () => {
                throw new Error('invented outage');
              },
            } as unknown as typeof killSwitch,
          }
        : repositories;

  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousFetch = globalThis.fetch;
  let posts = 0;
  process.env.DISCORD_BOT_TOKEN = 'test-token';
  globalThis.fetch = async () => {
    posts += 1;
    return new Response(JSON.stringify({ id: 'notice' }), { status: 200 });
  };
  try {
    const result = await runGradingPass(bundle);
    const settlement = await repositories.settlements.findLatestForPick(pickId);
    const notice = (await repositories.runs.listByType('recap.post'))
      .map((run) => asRecord(run.details))
      .find((details) => details?.pickId === pickId);
    // Turning the switches on later must not release a notice that was held.
    await setDeliverySwitches(repositories, 'discord:official-picks', false);
    await setDeliverySwitches(repositories, 'discord:best-bets', false);
    await runGradingPass(repositories);
    return { graded: result.graded, result: settlement?.result, posts, reason: notice?.reason };
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = previousToken;
  }
}

for (const [name, input, posts, reason] of [
  ['an old pick with every switch off', { target: 'discord:best-bets', on: [] }, 0, 'delivery-switch-engaged'],
  ['only another target on', { target: 'discord:best-bets', on: ['official-picks', 'human-capper-recaps'] }, 0, 'delivery-switch-engaged'],
  ['its own target on', { target: 'discord:best-bets', on: ['best-bets'] }, 1, undefined],
  ['official-picks on, recaps off, no authorization', { target: 'discord:official-picks', on: ['official-picks'] }, 0, 'human-capper-recap-stopped'],
  ['recaps on, official-picks off, no authorization', { target: 'discord:official-picks', on: ['human-capper-recaps'] }, 0, 'human-capper-recap-stopped'],
  ['both on, no authorization', { target: 'discord:official-picks', on: ['official-picks', 'human-capper-recaps'] }, 0, 'delivery-not-authorized'],
  ['both on, authorized', { target: 'discord:official-picks', on: ['official-picks', 'human-capper-recaps'], authorized: true }, 1, undefined],
  ['both on, authorized, already in a recap', { target: 'discord:official-picks', on: ['official-picks', 'human-capper-recaps'], authorized: true, recapped: true }, 1, undefined],
  ['authorized, delivered elsewhere, recaps off', { target: 'discord:best-bets', on: ['best-bets', 'official-picks'], authorized: true }, 0, 'human-capper-recap-stopped'],
  ['a target with no switch row', { target: 'discord:999999999999999999', on: ['best-bets'] }, 0, 'delivery-switch-engaged'],
  ['a target that is not a Discord one', { target: 'email:members', on: ['best-bets'] }, 0, 'delivery-target-unknown'],
  ['canary, with every switch off', { target: 'discord:canary', on: [] }, 1, undefined],
  ['no switch reader', { target: 'discord:best-bets', on: ['best-bets'], reader: 'missing' }, 0, 'delivery-switch-engaged'],
  ['a failed switch read', { target: 'discord:best-bets', on: ['best-bets'], reader: 'failing' }, 0, 'delivery-switch-unreadable'],
] as const) {
  test(`WORK-2026121526 result notice: ${name}`, async () => {
    assert.deepEqual(await gradeDeliveredPick({ ...input, on: [...input.on] }), {
      graded: 1,
      result: 'win',
      posts,
      reason,
    });
  });
}

// WORK-2026121529: grading saves the result and the status together.

/**
 * The in-memory store has no `settle_pick_atomic`, so this stands in for it, rule for rule:
 * an existing original from the same source comes back as a duplicate, a pick that is not in
 * the expected state is refused, and a failure saves nothing.
 */
function withOneStepSettlement(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  before: () => Promise<void> = async () => {},
) {
  repositories.settlements.settlePickAtomic = async (input) => {
    await before();
    const find = async () => {
      const pick = await repositories.picks.findPickById(input.pickId);
      assert.ok(pick);
      return pick;
    };
    const original = (await repositories.settlements.listByPick(input.pickId)).find(
      (row) => row.source === input.settlement.source && row.corrects_id === null,
    );
    if (original) {
      return { settlement: original, pick: await find(), lifecycleEvent: null, duplicate: true };
    }
    if ((await find()).status !== input.lifecycleFromState) {
      throw new Error('INVALID_SETTLEMENT_TRANSITION');
    }
    const settlement = await repositories.settlements.record(input.settlement);
    const { lifecycleEvent } = await transitionPickLifecycle(
      repositories.picks, input.pickId, 'settled', input.lifecycleReason, 'settler',
    );
    return { settlement, pick: await find(), lifecycleEvent, duplicate: false };
  };
}

async function createOneStepFixture() {
  const { repositories, pickId, eventName } = await createPostedPickFixture();
  const { participant, event } = await attachPlayerEventContext(repositories, pickId, { eventName });
  await seedGameResult(repositories, {
    eventId: event.id, participantId: participant.id, marketKey: 'points-all-game-ou', actualValue: 29,
  });
  await seedHumanCapperDistributionReceipt(repositories, pickId, 'discord:official-picks', '1384052464189440120');
  const rows = async () =>
    (await repositories.settlements.listByPick(pickId)).map((row) => [row.source, row.result]);
  const status = async () => (await repositories.picks.findPickById(pickId))?.status;
  const notices = async () =>
    (await repositories.runs.listByType('recap.post')).filter(
      (run) => asRecord(run.details)?.pickId === pickId,
    ).length;
  return { repositories, pickId, rows, status, notices };
}

test('WORK-2026121529: a failed save leaves the pick posted, and the next pass settles it once', async () => {
  const { repositories, rows, status, notices } = await createOneStepFixture();
  let outage = true;
  withOneStepSettlement(repositories, async () => {
    if (outage) throw new Error('invented outage');
  });
  const failed = await runGradingPass(repositories);
  assert.equal(failed.errors, 1);
  assert.equal(await status(), 'posted');
  assert.deepEqual(await rows(), []);
  assert.equal(await notices(), 0);

  outage = false;
  assert.equal((await runGradingPass(repositories)).graded, 1);
  assert.equal((await runGradingPass(repositories)).graded, 0, 'a repeated pass changes nothing');
  assert.equal(await status(), 'settled');
  assert.deepEqual(await rows(), [['grading', 'win']]);
  assert.equal(await notices(), 1);
});

test('WORK-2026121529: a pick settled by hand first is never overwritten by grading', async () => {
  const { repositories, pickId, rows, notices } = await createOneStepFixture();
  withOneStepSettlement(repositories, async () => {
    if ((await rows()).length > 0) return;
    await repositories.settlements.record({
      pickId, status: 'settled', result: 'loss', source: 'operator', confidence: 'confirmed',
      evidenceRef: 'by-hand', settledBy: 'griff843', settledAt: new Date().toISOString(), payload: {},
    });
    await transitionPickLifecycle(repositories.picks, pickId, 'settled', 'by hand', 'settler');
  });
  const result = await runGradingPass(repositories);
  assert.equal(result.errors, 0);
  assert.equal(result.details[0]?.reason, 'already_claimed_by_another_process');
  assert.deepEqual(await rows(), [['operator', 'loss']]);
  assert.equal(await notices(), 0);
});

test('WORK-2026121529: a repeat of a saved result returns it and posts no second notice', async () => {
  const { repositories, pickId, rows, notices } = await createOneStepFixture();
  withOneStepSettlement(repositories);
  const settle = repositories.settlements.settlePickAtomic.bind(repositories.settlements);
  // Another pass saves the same result first, so this pass is told it is a duplicate.
  repositories.settlements.settlePickAtomic = async (input) => {
    await settle(input);
    return settle(input);
  };
  const result = await runGradingPass(repositories);
  assert.equal(result.graded, 0);
  assert.equal(result.details.find((entry) => entry.pickId === pickId)?.outcome, 'skipped');
  assert.deepEqual(await rows(), [['grading', 'win']]);
  assert.equal(await notices(), 0);
});

test('WORK-2026121529: a failed closing-line lookup does not block the result', async () => {
  const { repositories, pickId, status } = await createOneStepFixture();
  withOneStepSettlement(repositories);
  let lookups = 0;
  repositories.providerOffers.findClosingLine = async () => {
    lookups += 1;
    throw new Error('canceling statement due to statement timeout');
  };
  const result = await runGradingPass(repositories);
  assert.ok(lookups > 0, 'the lookup was tried');
  assert.equal(result.graded, 1);
  assert.equal(await status(), 'settled');
  const payload = asRecord((await repositories.settlements.findLatestForPick(pickId))?.payload);
  assert.equal(payload?.clv, null);
  assert.equal(payload?.clvStatus, 'lookup_failed');
  assert.match(String(payload?.clvSkipReason), /statement timeout/u);
  assert.equal(typeof payload?.profitLossUnits, 'number');
});

function noticeText(posted: unknown[]) {
  return (posted[0] as { content: string }).content;
}

test('a voided pick gets a notice with no units won or lost', async () => {
  for (const result of ['void', 'cancelled']) {
    const { posted } = await runRecap(2, (h) => {
      h.settlementRecord.result = result;
    });
    assert.equal(noticeText(posted), '⚪ **VOID** 0 units · Over 24.5 points');
  }
});

test('a corrected result is labelled a correction, with the old and the new result', async () => {
  const { posted } = await runRecap(2, (h) => {
    h.settlementRecord.result = 'loss';
    h.settlementRecord.corrects_id = 'settlement-old';
    h.repositories.settlements = {
      listByPick: async () => [{ id: 'settlement-old', status: 'settled', result: 'win' }],
    } as never;
  });
  assert.equal(noticeText(posted), '✏️ **CORRECTION** Posted as WIN, now ❌ **LOSS** -2 units · Over 24.5 points');
});

test('the first result after a manual review is a plain result, not a correction', async () => {
  const { posted } = await runRecap(2, (h) => {
    h.settlementRecord.corrects_id = 'review-1';
    h.repositories.settlements = {
      listByPick: async () => [{ id: 'review-1', status: 'manual_review', result: null, corrects_id: null }],
    } as never;
  });
  assert.equal(posted.length, 1);
  assert.doesNotMatch(JSON.stringify(posted), /correct/i);
});

test('a correction is still labelled when the old result cannot be read', async () => {
  const { posted, warnings } = await runRecap(2, (h) => {
    h.settlementRecord.corrects_id = 'settlement-old';
    h.repositories.settlements = {
      listByPick: async () => {
        throw new Error('read failed');
      },
    } as never;
  });
  assert.equal(noticeText(posted), '✏️ **CORRECTION** Now ✅ **WIN** +2 units · Over 24.5 points');
  assert.ok(warnings.some((warning) => warning.includes('could not be read')));
});

test('settled by hand, an official pick posts its result only when it is authorized and both switches are on', async () => {
  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousFetch = globalThis.fetch;
  process.env.DISCORD_BOT_TOKEN = 'test-token';
  try {
    for (const authorized of [true, false]) {
      for (const on of [[], ['official-picks'], ['human-capper-recaps'], ['official-picks', 'human-capper-recaps']]) {
        const { repositories, pickId } = await createPostedPickFixture();
        if (authorized) authorizeDelivery(repositories, pickId);
        await seedHumanCapperDistributionReceipt(repositories, pickId, 'discord:official-picks', '1384052464189440120');
        const killSwitch = new InMemoryDeliveryKillSwitchRepository();
        repositories.killSwitch = killSwitch;
        for (const target of ['official-picks', 'human-capper-recaps'] as const) {
          await killSwitch.setKilled({ target, killed: !on.includes(target), actor: 'test' });
        }
        let posts = 0;
        globalThis.fetch = async () => {
          posts += 1;
          return new Response(JSON.stringify({ id: 'notice' }), { status: 200 });
        };
        await settlePickController(
          pickId,
          { status: 'settled', result: 'win', source: 'operator', confidence: 'confirmed', evidenceRef: 'test://hand', settledBy: 'operator' },
          repositories,
        );
        // Outside production the notice for an unauthorized pick is not awaited.
        const finished = async () =>
          (await repositories.runs.listByType('recap.post')).filter((run) => run.status !== 'running');
        for (let turn = 0; turn < 100 && (await finished()).length === 0; turn += 1) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.equal((await finished()).length, 1, 'the attempt is recorded');
        assert.equal(posts, authorized && on.length === 2 ? 1 : 0, `authorized=${authorized} on=${on.join()}`);
      }
    }
  } finally {
    globalThis.fetch = previousFetch;
    if (previousToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
    else process.env.DISCORD_BOT_TOKEN = previousToken;
  }
});

test('a settlement with no final result posts nothing', async () => {
  const { posted } = await runRecap(2, (h) => {
    h.settlementRecord.result = null;
  });
  assert.equal(posted.length, 0);
});

test('WORK-2026121563 AC7: trust uses only comparable, versioned settlements produced by grading', async () => {
  const marketKey = 'points-all-game-ou';
  for (const [odds, usable, moved, direction] of [[150, 10, 0, 1], [-150, 10, 0, -1], [150, 9, 5, 0]] as const) {
    const repositories = createInMemoryRepositoryBundle();
    const ids: string[] = [];
    const capper = 'clv-grading-capper';
    for (let i = 0; i < usable + moved; i++) {
      const line = i < usable ? 24.5 : 23.5;
      const { pickId, eventName } = await createPostedPickFixture({
        repositories, odds, line, selection: 'Over ' + line, eventName: 'CLV fixture ' + i,
      });
      ids.push(pickId);
      const { participant, event } = await attachPlayerEventContext(repositories, pickId, { eventName });
      mutatePick(repositories, pickId, (pick) => ({ ...pick, capper_id: capper }));
      await seedGameResult(repositories, { eventId: event.id, participantId: participant.id, marketKey, actualValue: 29 });
      await seedClosingLine(repositories, {
        providerEventId: 'evt-' + pickId, providerParticipantId: 'PLAYER_' + pickId, marketKey,
      });
    }
    const pass = await runGradingPass(repositories);
    assert.equal(pass.errors, 0);
    assert.equal(pass.graded, ids.length);
    for (const [i, pickId] of ids.entries()) {
      const [settlement] = await repositories.settlements.listByPick(pickId);
      assert.equal(settlement?.source, 'grading');
      const payload = asRecord(settlement?.payload);
      assert.equal(payload?.['clvStatus'], i < usable ? 'computed' : 'closing_line_moved');
      if (i < usable) {
        assert.equal(payload?.['clvVersion'], 2);
        assert.equal(payload?.['closeTrusted'], true);
      } else {
        assert.equal(payload?.['clv'], null);
        assert.equal(payload?.['clvPercent'], undefined);
      }
    }
    const trust = await computeClvTrustAdjustment(capper, repositories.settlements, repositories.picks);
    if (direction === 0) assert.equal(trust, null);
    else {
      assert.equal(trust?.sampleSize, 10);
      assert.equal(Math.sign(trust.adjustment), direction);
    }
  }
});

test('WORK-2026122511: grading a posted spread saves its value against its own team\'s close', async () => {
  const { repositories, pickId, event } = await createSpreadResultFixture({ line: -3.5, actualValue: 7 });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: event.external_id!,
      providerMarketKey: 'points-all-game-sp',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: -3.5,
      overOdds: -125,
      underOdds: 105,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-04-04T19:20:00.000Z',
      idempotencyKey: 'posted-spread-close',
      bookmakerKey: 'pinnacle',
    },
  ]);

  const result = await runGradingPass(repositories);
  assert.equal(result.graded, 1);
  const settlement = await repositories.settlements.findLatestForPick(pickId);
  assert.equal(settlement?.result, 'win');
  const payload = settlement.payload as Record<string, unknown>;
  assert.equal(payload.clvStatus, 'computed');
  assert.equal((payload.clv as Record<string, unknown>).closingOdds, -125);
  assert.equal((payload.clv as Record<string, unknown>).closingLine, -3.5);
  assert.equal(payload.closeTrusted, true);
});

// WORK-2026122514: a called-off game, or a player who sat out, voids the bet.

/** A pick on an invented game due at 7 PM Eastern on December 20. */
async function gradeUnplayedGame(input: {
  bet?: 'total' | 'moneyline' | 'player';
  status?: 'scheduled' | 'in_progress' | 'postponed' | 'cancelled' | 'completed';
  /** False when the feed never attached the player to the game. */
  playerLinked?: boolean;
  /** Saves the pick as the form does: two verified teams and the game's own id. */
  fromForm?: boolean;
  /** The start the feed gives now. */
  startsAt?: string;
  updatedAt?: string;
  now?: string;
  pick?: Record<string, unknown>;
  otherGameAt?: string;
  eventMetadata?: Record<string, unknown>;
  sides?: ReadonlyArray<'home' | 'away'>;
  results?: Array<[marketKey: string, value: number]>;
  /** Changes the feed reported to the player's stored results before grading ran. */
  changes?: Array<[marketKey: string, stored: number, reported: number]>;
  posted?: boolean;
}) {
  const bet = input.bet ?? 'total';
  const repositories = createInMemoryRepositoryBundle();
  const eventName = 'Visitors vs. Hosts';
  const add = (name: string, participantType: 'team' | 'player') =>
    repositories.participants.upsertByExternalId({
      externalId: name.toUpperCase(), displayName: name, participantType, sport: 'NBA', league: 'NBA', metadata: {},
    });
  const ids = {
    home: (await add('Hosts', 'team')).id,
    away: (await add('Visitors', 'team')).id,
    player: (await add('Invented Player', 'player')).id,
  };
  const addGame = async (externalId: string, startsAt: string, status: typeof input.status = 'scheduled') => {
    const event = await repositories.events.upsertByExternalId({
      externalId, sportId: 'NBA', eventName, status,
      eventDate: new Date(startsAt).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }),
      metadata: {
        providerKey: 'sgo', ingestionCycleRunId: 'run-1', ingestionSource: 'ingestor.cycle',
        starts_at: startsAt, ...input.eventMetadata,
      },
    });
    for (const role of input.sides ?? (['home', 'away'] as const)) {
      await repositories.eventParticipants.upsert({ eventId: event.id, participantId: ids[role], role });
    }
    if (input.playerLinked !== false) {
      await repositories.eventParticipants.upsert({ eventId: event.id, participantId: ids.player, role: 'competitor' });
    }
    return event;
  };
  const game = await addGame('GAME', input.startsAt ?? '2026-12-21T00:00:00.000Z', input.status);
  if (input.otherGameAt) await addGame('OTHER', input.otherGameAt);
  for (const [marketKey, actualValue] of input.results ?? []) {
    await seedGameResult(repositories, { eventId: game.id, participantId: ids.player, marketKey, actualValue });
  }
  if (input.changes) {
    await repositories.runs.startRun({
      runType: 'results.score_changed',
      details: {
        eventId: game.id, eventName,
        changes: input.changes.map(([marketKey, before, reported]) => ({
          marketKey, participantId: ids.player, stored: before, reported,
        })),
      },
    });
  }
  const stored = (repositories.events as unknown as { events: Map<string, typeof game> }).events;
  stored.set(game.id, { ...game, updated_at: input.updatedAt ?? '2026-12-23T12:00:00.000Z' });

  const { pick } = await processSubmission(
    {
      source: 'api', odds: -110, stakeUnits: 1, eventName,
      ...(bet === 'moneyline'
        ? { market: 'moneyline', selection: 'Hosts' }
        : { market: bet === 'player' ? 'player.points' : 'game_total_ou', selection: 'Over 5', line: 5 }),
      metadata: input.posted ? {} : { distributionMode: 'track-only' },
    },
    repositories,
  );
  if (input.posted) {
    await transitionPickLifecycle(repositories.picks, pick.id, 'queued', 'queued');
    await transitionPickLifecycle(repositories.picks, pick.id, 'posted', 'posted', 'poster');
  }
  mutatePick(repositories, pick.id, (existing) => ({
    ...existing,
    metadata: {
      ...(asRecord(existing.metadata) ?? {}),
      sport: 'NBA', eventName, eventId: game.id, eventTime: '2026-12-21T00:00:00.000Z', date: '2026-12-20',
      ...(bet === 'moneyline' ? { teamId: ids.home } : {}),
      ...(bet === 'player' ? { playerId: ids.player } : {}),
      ...(input.fromForm
        ? {
            participantResolution: {
              resolution: 'canonical', sportId: 'NBA', eventId: game.id,
              home: { participantId: ids.home }, away: { participantId: ids.away },
            },
          }
        : {}),
      ...input.pick,
    },
  }));
  const run = () =>
    runGradingPass(repositories, {
      restrictToPickIds: new Set([pick.id]),
      now: () => new Date(input.now ?? '2026-12-23T12:00:00.000Z'),
    });
  const graded = await run();
  assert.equal(graded.errors, 0, JSON.stringify(graded.details));
  const settlements = await repositories.settlements.listByPick(pick.id);
  return { repositories, pickId: pick.id, game, run, settlements, outcome: graded.details[0]?.result ?? graded.details[0]?.reason };
}

test('WORK-2026122514: a game cancelled, moved or still postponed after 48 hours voids its picks', async () => {
  for (const bet of ['total', 'moneyline', 'player'] as const) {
    for (const [name, game] of [
      ['cancelled', { status: 'cancelled' }],
      ['moved three days', { status: 'scheduled', startsAt: '2026-12-24T00:00:00.000Z' }],
      ['moved three days and played', { status: 'completed', startsAt: '2026-12-24T00:00:00.000Z', now: '2026-12-25T00:00:00.000Z' }],
      ['still postponed', { status: 'postponed' }],
    ] as const) {
      const { outcome, settlements, repositories, pickId, run } = await gradeUnplayedGame({ bet, ...game });
      assert.equal(outcome, 'void', `${bet}: ${name}`);
      const [settlement] = settlements;
      const payload = asRecord(settlement?.payload);
      assert.equal(settlement?.result, 'void');
      assert.equal(payload?.profitLossUnits, 0);
      assert.equal(payload?.clv, null);
      assert.equal(payload?.clvUnavailableReason, 'voided');
      assert.equal(asRecord(payload?.gradingContext)?.voidReason, 'event_called_off');
      assert.match(settlement?.evidence_ref ?? '', /^event:/);
      assert.deepEqual(await repositories.outbox.listByPickId(pickId), [], 'nothing is sent');

      await run();
      assert.equal((await repositories.settlements.listByPick(pickId)).length, 1, 'voided once');
    }
  }
});

test('WORK-2026122514: a pick is not voided until the feed proves its game was not played in time', async () => {
  const cancelled = { status: 'cancelled' } as const;
  const postponed = { status: 'postponed' } as const;
  for (const [name, input, reason] of [
    ['one minute before 48 hours', { ...cancelled, now: '2026-12-22T23:59:00.000Z' }, 'event_not_completed'],
    ['the feed only stopped updating', { status: 'scheduled' }, 'event_not_completed'],
    ['a game left in progress', { status: 'in_progress' }, 'event_not_completed'],
    ['postponed, not seen since', { ...postponed, updatedAt: '2026-12-21T06:00:00.000Z' }, 'event_not_completed'],
    // It may have started inside the window and still be on.
    ['postponed, last seen just after the window', { ...postponed, updatedAt: '2026-12-23T03:00:00.000Z' }, 'event_not_completed'],
    ['moved to the next day', { status: 'scheduled', startsAt: '2026-12-22T00:00:00.000Z' }, 'event_rescheduled'],
    ['moved, before 48 hours', { status: 'scheduled', startsAt: '2026-12-24T00:00:00.000Z', now: '2026-12-22T00:00:00.000Z' }, 'event_rescheduled'],
    ['the same teams play the next day', { ...cancelled, otherGameAt: '2026-12-22T00:00:00.000Z' }, 'event_called_off_replay_possible'],
    ['the same game relisted at the same time', { ...cancelled, otherGameAt: '2026-12-21T00:00:00.000Z' }, 'event_called_off_replay_possible'],
    ['the same game moved up an hour', { ...cancelled, otherGameAt: '2026-12-20T23:00:00.000Z' }, 'event_called_off_replay_possible'],
    ['another game 16 hours earlier', { ...cancelled, otherGameAt: '2026-12-20T08:00:00.000Z' }, 'event_called_off_replay_possible'],
    ['an unknown team', { ...cancelled, sides: ['home'] }, 'event_not_completed'],
    ['an untrusted source', { ...cancelled, eventMetadata: { providerKey: 'unknown' } }, 'event_provenance_untrusted_provider'],
    ['no scheduled start', { ...cancelled, pick: { eventTime: null, date: null } }, 'event_not_completed'],
  ] as const) {
    const { outcome, settlements } = await gradeUnplayedGame(input);
    assert.equal(outcome, reason, name);
    assert.equal(settlements.length, 0, name);
  }
});

test('WORK-2026122514: other games between the teams, outside the window, do not stop a void', async () => {
  for (const otherGameAt of ['2026-12-20T07:59:00.000Z', '2026-12-27T00:00:00.000Z']) {
    assert.equal((await gradeUnplayedGame({ status: 'cancelled', otherGameAt })).outcome, 'void');
  }
});

test('WORK-2026122514: the 48 hours count from the start the pick was made with', async () => {
  // The feed now says December 24. A pick with only a date counts from the end of that day.
  const moved = { status: 'scheduled', startsAt: '2026-12-24T00:00:00.000Z', pick: { eventTime: null } } as const;
  assert.equal((await gradeUnplayedGame({ ...moved, now: '2026-12-23T04:59:00.000Z' })).outcome, 'event_rescheduled');
  assert.equal((await gradeUnplayedGame({ ...moved, now: '2026-12-23T05:00:00.000Z' })).outcome, 'void');
});

test('WORK-2026122514: a player marked as sitting out voids the prop, and nothing else', async () => {
  const satOut: [string, number] = [PLAYER_DID_NOT_PLAY_RESULT_KEY, 1];
  const prop = { bet: 'player', status: 'completed' } as const;
  const voided = await gradeUnplayedGame({ ...prop, results: [satOut] });
  assert.equal(voided.outcome, 'void');
  const [settlement] = voided.settlements;
  assert.equal(asRecord(asRecord(settlement?.payload)?.gradingContext)?.voidReason, 'player_did_not_play');
  assert.match(settlement?.evidence_ref ?? '', /^game-result:/);

  assert.equal(
    (await gradeUnplayedGame({ ...prop, results: [satOut, ['player_points_ou', 12]] })).outcome,
    'player_participation_conflict',
  );
  assert.equal((await gradeUnplayedGame({ ...prop, results: [['player_points_ou', 0]] })).outcome, 'loss', 'played, and scored 0');
  assert.equal((await gradeUnplayedGame({ ...prop, results: [] })).outcome, 'game_result_not_found');
  assert.equal(
    (await gradeUnplayedGame({ bet: 'total', status: 'completed', results: [satOut] })).outcome,
    'game_result_not_found',
  );
});

test('a sat-out mark the feed has since taken back is not voided, and waits for a person', async () => {
  const prop = {
    bet: 'player', status: 'completed', results: [[PLAYER_DID_NOT_PLAY_RESULT_KEY, 1]] as Array<[string, number]>,
  } as const;
  const held = await gradeUnplayedGame({ ...prop, changes: [[PLAYER_DID_NOT_PLAY_RESULT_KEY, 1, 0]] });
  assert.equal(held.outcome, 'result_score_disputed');
  assert.deepEqual(held.settlements, []);
  // A change to another of the player's results says nothing about the mark.
  assert.equal((await gradeUnplayedGame({ ...prop, changes: [['player_rebounds_ou', 4, 5]] })).outcome, 'void');
});

test('WORK-2026122514: a posted pick is voided through its normal lifecycle', async () => {
  const { outcome, settlements, repositories, pickId } = await gradeUnplayedGame({ status: 'cancelled', posted: true });
  assert.equal(outcome, 'void');
  assert.equal(settlements[0]?.result, 'void');
  assert.equal(asRecord(settlements[0]?.payload)?.clvUnavailableReason, 'voided');
  assert.equal((await repositories.picks.findPickById(pickId))?.status, 'settled');
});
