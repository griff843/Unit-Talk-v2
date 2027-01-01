import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateSubmissionPayload } from '@unit-talk/contracts';
import type { CanonicalPick, PickSource, SubmissionPayload } from '@unit-talk/contracts';
import {
  evaluatePromotionEligibility,
  exclusiveInsightsPromotionPolicy,
} from '@unit-talk/domain';
import { handleSubmitPick } from './handlers/index.js';
import { applyPromotionOverride, checkExposureGate, enrichPickAtPromotionTime } from './promotion-service.js';
import { recordDistributionReceipt } from './distribution-receipt-service.js';
import { enqueueDistributionWork, isGovernanceBrakeSource } from './distribution-service.js';
import {
  claimDistributionWork,
  completeDistributionWork,
  failDistributionWork,
} from './distribution-worker-service.js';
import { transitionPickLifecycle } from './lifecycle-service.js';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { waivesEventExistenceGate } from './smart-form-validation.js';
import { enqueueDistributionWithRunTracking } from './run-audit-service.js';
import {
  computeSubmissionIdempotencyKey,
  processShadowSubmission,
  processSubmission,
} from './submission-service.js';
import { recordPickSettlement } from './settlement-service.js';
import {
  submitPickController,
  type SubmitPickControllerResult,
} from './controllers/submit-pick-controller.js';
import {
  assertEveryAutomatedSourceIsBraked,
  AutomatedWriteBoundaryError,
  detectAutomatedDirectToValidatedWrite,
  isAutomatedProducerSubmission,
  prepareAutomatedSubmission,
} from './automated-write-boundary.js';

// This file's tests assert delivery-target routing directly (discord:best-bets,
// discord:trader-insights, etc.), which depends on three ambient env vars read by
// distribution-service.ts (via promotion.ts's resolveTargetRegistry) at enqueue time:
//   - UNIT_TALK_APP_ENV === 'local' redirects ALL non-canary targets to
//     discord:canary (resolveDeliveryTarget) — an intentional local-dev safety net.
//   - UNIT_TALK_DISTRIBUTION_TARGETS, when present, restricts which targets the
//     "worker" is considered to cover (readConfiguredWorkerTargets); a mismatch
//     throws DistributionTargetMismatchError.
//   - UNIT_TALK_ENABLED_TARGETS, when present, restricts which promotion targets
//     the registry considers enabled at all (resolveTargetRegistry / isTargetEnabled);
//     a target missing from this list is rejected as target-disabled.
// Sourcing the repo's local.env sets UNIT_TALK_APP_ENV=local and
// UNIT_TALK_DISTRIBUTION_TARGETS=discord:canary, which silently reroutes (or, once
// only some are neutralized, outright rejects) every non-canary enqueue in
// this file — not a flake, a real ambient-env dependency. Neutralize all three for
// the whole file so results don't depend on the caller's shell env; the one test that
// specifically exercises the local-mode redirect manages its own temporary override
// (see "handleSubmitPick in local env keeps promotion target...").
const previousFileAppEnv = process.env.UNIT_TALK_APP_ENV;
const hadFileDistributionTargets = Object.prototype.hasOwnProperty.call(
  process.env,
  'UNIT_TALK_DISTRIBUTION_TARGETS',
);
const previousFileDistributionTargets = process.env.UNIT_TALK_DISTRIBUTION_TARGETS;
const hadFileEnabledTargets = Object.prototype.hasOwnProperty.call(
  process.env,
  'UNIT_TALK_ENABLED_TARGETS',
);
const previousFileEnabledTargets = process.env.UNIT_TALK_ENABLED_TARGETS;
before(() => {
  process.env.UNIT_TALK_APP_ENV = 'test';
  delete process.env.UNIT_TALK_DISTRIBUTION_TARGETS;
  delete process.env.UNIT_TALK_ENABLED_TARGETS;
});
after(() => {
  if (previousFileAppEnv === undefined) {
    delete process.env.UNIT_TALK_APP_ENV;
  } else {
    process.env.UNIT_TALK_APP_ENV = previousFileAppEnv;
  }
  if (hadFileDistributionTargets) {
    process.env.UNIT_TALK_DISTRIBUTION_TARGETS = previousFileDistributionTargets;
  } else {
    delete process.env.UNIT_TALK_DISTRIBUTION_TARGETS;
  }
  if (hadFileEnabledTargets) {
    process.env.UNIT_TALK_ENABLED_TARGETS = previousFileEnabledTargets;
  } else {
    delete process.env.UNIT_TALK_ENABLED_TARGETS;
  }
});

// ─── Enqueue-gap fix tests ────────────────────────────────────────────────────

test('handleSubmitPick auto-enqueues a qualified pick and returns outboxEnqueued:true', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const response = await handleSubmitPick(
    {
      body: {
        source: 'enqueue-gap-test',
        market: 'player.passing_yards',
        selection: 'QB Over 287.5',
        line: 287.5,
        odds: -115,
        stakeUnits: 1.5,
        confidence: 0.75,
        eventName: 'NFL Proof Game',
        metadata: {
          sport: 'NFL',
          promotionScores: { edge: 88, trust: 88, readiness: 85, uniqueness: 85, boardFit: 90 },
        },
      },
    },
    repositories,
  );

  assert.equal(response.status, 201);
  if (!response.body.ok) throw new Error('expected ok response');

  const data = response.body.data as SubmitPickControllerResult;

  // Promotion should have qualified for trader-insights (edge≥85, trust≥85, score≥80).
  assert.equal(data.promotionStatus, 'qualified');
  assert.equal(data.promotionTarget, 'trader-insights');
  assert.equal(data.outboxEnqueued, true);

  // Lifecycle state must be 'queued' — enqueue transitions validated → queued.
  assert.equal(data.lifecycleState, 'queued');

  // Outbox entry must exist and be pending.
  const claimed = await claimDistributionWork(
    repositories.outbox,
    'discord:trader-insights',
    'test-worker',
  );
  assert.ok(claimed.outboxRecord, 'outbox entry must exist after auto-enqueue');
  assert.equal(claimed.outboxRecord?.pick_id, data.pickId);
  assert.equal(claimed.outboxRecord?.target, 'discord:trader-insights');

  // Pick must be in 'queued' state in the DB.
  const stored = await repositories.picks.findPickById(data.pickId);
  assert.equal(stored?.status, 'queued');
});

test('handleSubmitPick does not enqueue a not-eligible pick and returns outboxEnqueued:false', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const response = await handleSubmitPick(
    {
      body: {
        source: 'enqueue-gap-test',
        market: 'NBA points',
        selection: 'Player Over 18.5',
        stakeUnits: 1,
        // No confidence, no promotionScores → confidenceFloor fails → not_eligible
      },
    },
    repositories,
  );

  assert.equal(response.status, 201);
  if (!response.body.ok) throw new Error('expected ok response');

  const data = response.body.data as SubmitPickControllerResult;

  assert.equal(data.promotionStatus, 'not_eligible');
  assert.equal(data.promotionTarget, null);
  assert.equal(data.outboxEnqueued, false);
  assert.equal(data.lifecycleState, 'validated');

  // No outbox entry should exist.
  const claimed = await claimDistributionWork(
    repositories.outbox,
    'discord:best-bets',
    'test-worker-2',
  );
  assert.equal(claimed.outboxRecord, null);
});

test('handleSubmitPick model-driven pick in routing shadow mode persists without promotion or enqueue', async () => {
  const previousShadowMode = process.env.UNIT_TALK_SHADOW_MODE;
  process.env.UNIT_TALK_SHADOW_MODE = 'routing';

  try {
    const repositories = createInMemoryRepositoryBundle();
    const response = await handleSubmitPick(
      {
        body: {
          source: 'model-driven',
          market: 'NBA spread',
          selection: 'Knicks -4.5',
          line: -4.5,
          confidence: 0.81,
          eventName: 'Knicks vs Celtics',
          metadata: {
            sport: 'NBA',
            modelName: 'nba-spread-shadow',
          },
        },
      },
      repositories,
    );

    assert.equal(response.status, 201);
    if (!response.body.ok) throw new Error('expected ok response');

    const data = response.body.data as SubmitPickControllerResult;
    assert.equal(data.lifecycleState, 'validated');
    assert.equal(data.promotionStatus, 'not_eligible');
    assert.equal(data.promotionTarget, null);
    assert.equal(data.outboxEnqueued, false);
    assert.equal(data.shadowMode, true);

    const stored = await repositories.picks.findPickById(data.pickId);
    assert.equal(stored?.status, 'validated');
    assert.equal(stored?.promotion_status, 'not_eligible');

    const metadata = stored?.metadata as Record<string, unknown> | null;
    assert.ok(metadata);
    const shadowMode = metadata?.['shadowMode'] as Record<string, unknown> | undefined;
    assert.equal(shadowMode?.['enabled'], true);
    assert.equal(shadowMode?.['subsystem'], 'routing');
    assert.equal(shadowMode?.['publicPromotionBlocked'], true);
    assert.equal(typeof shadowMode?.['recordedAt'], 'string');

    const claimed = await claimDistributionWork(
      repositories.outbox,
      'discord:best-bets',
      'test-worker-shadow',
    );
    assert.equal(claimed.outboxRecord, null);
  } finally {
    if (previousShadowMode === undefined) {
      delete process.env.UNIT_TALK_SHADOW_MODE;
    } else {
      process.env.UNIT_TALK_SHADOW_MODE = previousShadowMode;
    }
  }
});

test('handleSubmitPick qualified for best-bets enqueues to discord:best-bets', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const response = await handleSubmitPick(
    {
      body: {
        source: 'enqueue-gap-test',
        market: 'NBA assists',
        selection: 'Player Over 8.5',
        stakeUnits: 1,
        confidence: 0.9,
        metadata: {
          sport: 'NBA',
          distributionMode: 'delivery-eligible',
          participantResolution: {
            resolution: 'manual', sportId: 'NBA', eventId: null, manualOverride: true,
            reason: 'canonical-coverage-gap', enteredEventName: 'Supersonics vs Bullets',
            enteredParticipants: [
              { role: 'away', displayName: 'Supersonics', canonicalParticipantId: null },
              { role: 'home', displayName: 'Bullets', canonicalParticipantId: null },
            ],
          },
          eventName: 'Supersonics vs Bullets',
          // edge=78 < 85 → trader-insights suppressed; bb qualifies (score ≥ 70).
          promotionScores: { edge: 78, trust: 79, readiness: 88, uniqueness: 82, boardFit: 90 },
        },
      },
    },
    repositories,
  );

  assert.equal(response.status, 201);
  if (!response.body.ok) throw new Error('expected ok response');

  const data = response.body.data as SubmitPickControllerResult;

  assert.equal(data.promotionStatus, 'qualified');
  assert.equal(data.promotionTarget, 'best-bets');
  assert.equal(data.outboxEnqueued, true);
  assert.equal(data.lifecycleState, 'queued');

  const claimed = await claimDistributionWork(
    repositories.outbox,
    'discord:best-bets',
    'test-worker-3',
  );
  assert.ok(claimed.outboxRecord);
  assert.equal(claimed.outboxRecord?.target, 'discord:best-bets');
});

test('handleSubmitPick in local env keeps promotion target but enqueues to discord:canary', async () => {
  const previousAppEnv = process.env.UNIT_TALK_APP_ENV;
  process.env.UNIT_TALK_APP_ENV = 'local';

  try {
    const repositories = createInMemoryRepositoryBundle();
    const response = await handleSubmitPick(
      {
        body: {
          source: 'enqueue-gap-test',
          market: 'NBA assists',
        selection: 'Player Over 8.5',
        stakeUnits: 1,
          confidence: 0.9,
          metadata: {
            sport: 'NBA',
            eventName: 'Suns vs Nuggets',
            promotionScores: { edge: 78, trust: 79, readiness: 88, uniqueness: 82, boardFit: 90 },
          },
        },
      },
      repositories,
    );

    assert.equal(response.status, 201);
    if (!response.body.ok) throw new Error('expected ok response');

    const data = response.body.data as SubmitPickControllerResult;
    assert.equal(data.promotionStatus, 'qualified');
    assert.equal(data.promotionTarget, 'best-bets');
    assert.equal(data.outboxEnqueued, true);

    const claimed = await claimDistributionWork(
      repositories.outbox,
      'discord:canary',
      'test-worker-local',
    );
    assert.ok(claimed.outboxRecord);
    assert.equal(claimed.outboxRecord?.target, 'discord:canary');
  } finally {
    if (previousAppEnv === undefined) {
      delete process.env.UNIT_TALK_APP_ENV;
    } else {
      process.env.UNIT_TALK_APP_ENV = previousAppEnv;
    }
  }
});

test('UTV2-1902: handleSubmitPick smart-form pick below promotion threshold is not promoted or enqueued', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const response = await handleSubmitPick(
    {
      body: {
        source: 'smart-form',
        submittedBy: 'griff843',
        market: 'NBA total',
        selection: 'Over 224.5',
        line: 224.5,
        odds: -110,
        stakeUnits: 1.5,
        confidence: 0.4,
        eventName: 'Supersonics vs Bullets',
        metadata: {
          sport: 'NBA',
          distributionMode: 'delivery-eligible',
          participantResolution: {
            resolution: 'manual', sportId: 'NBA', eventId: null, manualOverride: true,
            reason: 'canonical-coverage-gap', enteredEventName: 'Supersonics vs Bullets',
            enteredParticipants: [
              { role: 'away', displayName: 'Supersonics', canonicalParticipantId: null },
              { role: 'home', displayName: 'Bullets', canonicalParticipantId: null },
            ],
          },
          capper: 'griff843',
          capperConviction: 4,
          promotionScores: { edge: 45, trust: 40, readiness: 50, uniqueness: 40, boardFit: 35 },
        },
      },
    },
    repositories,
  );

  assert.equal(response.status, 201);
  if (!response.body.ok) throw new Error('expected ok response');

  // Source alone never qualifies a pick: below threshold is below threshold.
  const data = response.body.data as SubmitPickControllerResult;
  assert.notEqual(data.promotionStatus, 'qualified');
  assert.equal(data.promotionTarget, null);
  assert.equal(data.outboxEnqueued, false);
  assert.equal(data.lifecycleState, 'validated');
  assert.deepEqual(await repositories.outbox.listByPickId(data.pickId), []);

  const claimed = await claimDistributionWork(
    repositories.outbox,
    'discord:best-bets',
    'test-worker-smart-form-threshold',
  );
  assert.equal(claimed.outboxRecord, null);
});

test('handleSubmitPick smart-form same-game exposure is decided by score, not by the exposure gate', async () => {
  const repositories = createInMemoryRepositoryBundle();

  const first = await handleSubmitPick(
    {
      body: {
        source: 'smart-form',
        submittedBy: 'griff843',
        market: 'NBA moneyline',
        selection: 'Lakers',
        odds: 120,
        stakeUnits: 1,
        confidence: 0.8,
        eventName: 'Supersonics vs Bullets',
        metadata: {
          sport: 'NBA',
          distributionMode: 'delivery-eligible',
          participantResolution: {
            resolution: 'manual', sportId: 'NBA', eventId: null, manualOverride: true,
            reason: 'canonical-coverage-gap', enteredEventName: 'Supersonics vs Bullets',
            enteredParticipants: [
              { role: 'away', displayName: 'Supersonics', canonicalParticipantId: null },
              { role: 'home', displayName: 'Bullets', canonicalParticipantId: null },
            ],
          },
          capper: 'griff843',
          capperConviction: 8,
          promotionScores: { edge: 78, trust: 80, readiness: 85, uniqueness: 82, boardFit: 83 },
        },
      },
    },
    repositories,
  );

  assert.equal(first.status, 201);
  if (!first.body.ok) throw new Error('expected ok response');

  const second = await handleSubmitPick(
    {
      body: {
        source: 'smart-form',
        submittedBy: 'griff843',
        market: 'NBA spread',
        selection: 'Lakers -4.5',
        line: -4.5,
        odds: -110,
        stakeUnits: 1,
        confidence: 0.7,
        eventName: 'Supersonics vs Bullets',
        metadata: {
          sport: 'NBA',
          distributionMode: 'delivery-eligible',
          participantResolution: {
            resolution: 'manual', sportId: 'NBA', eventId: null, manualOverride: true,
            reason: 'canonical-coverage-gap', enteredEventName: 'Supersonics vs Bullets',
            enteredParticipants: [
              { role: 'away', displayName: 'Supersonics', canonicalParticipantId: null },
              { role: 'home', displayName: 'Bullets', canonicalParticipantId: null },
            ],
          },
          capper: 'griff843',
          capperConviction: 8,
          promotionScores: { edge: 78, trust: 80, readiness: 85, uniqueness: 82, boardFit: 83 },
        },
      },
    },
    repositories,
  );

  assert.equal(second.status, 201);
  if (!second.body.ok) throw new Error('expected ok response');

  // Smart Form skips the exposure gate, so the same-game second pick is scored
  // rather than exposure-rejected. UTV2-1902: it is no longer force-promoted;
  // board fit accounts for the correlated first pick, and the verdict is the
  // score's.
  const data = second.body.data as SubmitPickControllerResult;
  const persisted = await repositories.picks.findPickById(data.pickId);
  assert.match(persisted?.promotion_reason ?? '', /promotion score [\d.]+ (meets|is below) threshold/);
  assert.equal(data.outboxEnqueued, data.promotionStatus === 'qualified');
});

// ─── End enqueue-gap fix tests ────────────────────────────────────────────────

test('validateSubmissionPayload rejects empty required fields', () => {
  const result = validateSubmissionPayload({
    source: '' as import('@unit-talk/contracts').PickSource,
    market: '',
    selection: '',
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, [
    'source is required',
    'market is required',
    'selection is required',
  ]);
});

test('handleSubmitPick accepts snake_case stake_units from request bodies', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const response = await handleSubmitPick(
    {
      body: {
        source: 'api',
        market: 'NBA assists',
        selection: 'Player Over 7.5',
        odds: -110,
        stake_units: 1.5,
      },
    },
    repositories,
  );

  assert.equal(response.status, 201);
  assert.ok(response.body.ok);
  if (!response.body.ok) return;

  const stored = await repositories.picks.findPickById(response.body.data.pickId);
  assert.equal(stored?.stake_units, 1.5);
});

test('handleSubmitPick rejects human request bodies that omit stakeUnits', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const response = await handleSubmitPick(
    {
      body: {
        source: 'api',
        market: 'NBA assists',
        selection: 'Player Over 7.5',
        odds: -110,
      },
    },
    repositories,
  );

  assert.equal(response.status, 400);
  assert.equal(response.body.ok, false);
  if (response.body.ok) return;
  assert.equal(response.body.error.code, 'INVALID_SUBMISSION');
  assert.match(response.body.error.message, /stakeUnits must be a positive number/i);
});

test('processSubmission defaults direct service payloads without stakeUnits to measurable 1u', async () => {
  const repositories = createInMemoryRepositoryBundle();

  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 7.5',
      odds: -110,
    },
    repositories,
  );

  assert.equal(result.pickRecord.stake_units, 1);
  assert.equal(
    (result.pickRecord.metadata as Record<string, unknown>)['stakeUnitsSource'],
    'service_default_flat_1u',
  );
});

test('processSubmission materializes canonical records and submission event', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      submittedBy: 'tester',
      market: 'NBA assists',
      selection: 'Player Over 7.5',
      line: 7.5,
      odds: -115,
      stakeUnits: 1.25,
    },
    repositories,
  );

  assert.equal(result.submissionRecord.status, 'validated');
  assert.equal(result.submissionEventRecord!.event_name, 'submission.accepted');
  assert.equal(result.pickRecord.market, 'assists-all-game-ou');
  assert.equal(result.pickRecord.stake_units, 1.25);
  assert.equal(result.pickRecord.approval_status, 'approved');
  assert.equal(result.pickRecord.promotion_status, 'not_eligible');
  assert.equal(result.pickRecord.status, 'validated');
  assert.equal(result.lifecycleEventRecord.to_state, 'validated');
});

test('processSubmission normalizes known market keys before persisting the pick', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'MLB batting hits',
      selection: 'Player Over 1.5',
    },
    repositories,
  );

  assert.equal(result.pick.market, 'batting-hits-all-game-ou');
  assert.equal(result.pickRecord.market, 'batting-hits-all-game-ou');
  assert.equal(result.submission.payload.market, 'batting-hits-all-game-ou');
});

test('processSubmission leaves unknown market keys unchanged', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'exotic market type',
      selection: 'Player Over 1.5',
    },
    repositories,
  );

  assert.equal(result.pick.market, 'exotic market type');
  assert.equal(result.pickRecord.market, 'exotic market type');
});

// UTV2-1898: an `*-all-game-ou` market prices one player, so its offers and the
// pick's recorded scope must both name that player. These fixtures previously
// carried `providerParticipantId: null` on both sides, which is the shape the
// repair refuses — an offer that prices one participant but names none cannot
// be attributed to this pick's selection.
//
// UTV2-1898: provider offers are only usable inside a freshness window, so
// fixtures must be dated relative to the run rather than pinned to a literal
// past date. The two constants preserve the old fixtures' relative ordering
// (an older snapshot superseded by a newer one) without pinning either to a
// date that is now 6+ months stale.
const OFFER_OLD_AT = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
const OFFER_NEW_AT = new Date(Date.now() - 60 * 60 * 1000).toISOString();

test('processSubmission attaches deviggingResult when a matching market offer exists', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'assists-all-game-ou',
      providerParticipantId: 'nba-player-assists',
      sportKey: 'NBA',
      line: 7.5,
      overOdds: -105,
      underOdds: -115,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: OFFER_OLD_AT,
      idempotencyKey: 'offer-old',
      bookmakerKey: null,
    },
    {
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'assists-all-game-ou',
      providerParticipantId: 'nba-player-assists',
      sportKey: 'NBA',
      line: 7.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: OFFER_NEW_AT,
      idempotencyKey: 'offer-new',
      bookmakerKey: null,
    },
  ]);

  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 7.5',
      line: 7.5,
      // UTV2-1898: the scope the seeded offer must match on.
      metadata: {
        sport: 'NBA',
        providerEventId: 'evt-1',
        providerParticipantId: 'nba-player-assists',
      },
    },
    repositories,
  );

  const metadata = result.pick.metadata as Record<string, unknown>;
  const deviggingResult = metadata.deviggingResult as Record<string, unknown> | undefined;

  assert.ok(deviggingResult);
  assert.equal(deviggingResult?.providerMarketKey, 'assists-all-game-ou');
  assert.equal(deviggingResult?.snapshotAt, OFFER_NEW_AT);
  assert.equal(deviggingResult?.overFair, 0.5);
  assert.equal(deviggingResult?.underFair, 0.5);
  assert.equal(deviggingResult?.overround, 1.04762);
});

test('processSubmission resolves deviggingResult via SGO alias when canonical key differs from provider format (UTV2-903)', async () => {
  // Simulates the production case where pick.market = 'player_assists_ou' (canonical)
  // but provider_offers stores 'player-assists-game-ou' (SGO format).
  // resolveProviderMarketKey is stubbed to return the SGO key.
  const repositories = createInMemoryRepositoryBundle();

  const originalResolve = repositories.providerOffers.resolveProviderMarketKey.bind(repositories.providerOffers);
  repositories.providerOffers.resolveProviderMarketKey = async (canonicalKey: string, provider: string) => {
    if (canonicalKey === 'player_assists_ou' && provider === 'sgo') return 'player-assists-game-ou';
    return originalResolve(canonicalKey, provider);
  };

  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-alias-sub',
      providerMarketKey: 'player-assists-game-ou', // SGO provider format
      providerParticipantId: 'nba-player-assists',
      sportKey: 'NBA',
      line: 6.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: OFFER_NEW_AT,
      idempotencyKey: 'alias-offer-1',
      bookmakerKey: null,
    },
  ]);

  const result = await processSubmission(
    {
      source: 'api',
      market: 'player_assists_ou', // canonical — must be resolved via alias
      selection: 'Player Over 6.5',
      line: 6.5,
      odds: 150, // positive odds → positive Kelly edge so has_edge=true
      confidence: 0.6,
      // UTV2-1898: the scope the seeded offer must match on.
      metadata: {
        sport: 'NBA',
        providerEventId: 'evt-alias-sub',
        providerParticipantId: 'nba-player-assists',
      },
    },
    repositories,
  );

  const metadata = result.pick.metadata as Record<string, unknown>;
  const deviggingResult = metadata.deviggingResult as Record<string, unknown> | undefined;
  assert.ok(deviggingResult, 'deviggingResult should be populated when alias translation finds SGO offer');
  assert.equal(deviggingResult?.providerMarketKey, 'player-assists-game-ou');

  // Kelly sizing must also be populated when deviggingResult and odds are present (UTV2-901)
  const kellySizing = metadata.kellySizing as Record<string, unknown> | undefined;
  assert.ok(kellySizing, 'kellySizing should be computed when deviggingResult and odds are present');
  assert.ok(typeof kellySizing?.recommended_fraction === 'number', 'recommended_fraction should be a number');
});

test('processSubmission matches moneyline provider offers by canonical market key and selection team', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'odds-api:pinnacle',
      providerEventId: 'evt-moneyline',
      providerMarketKey: 'moneyline',
      providerParticipantId: 'Bills',
      sportKey: 'NFL',
      line: null,
      overOdds: -135,
      underOdds: 115,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: OFFER_NEW_AT,
      idempotencyKey: 'offer-bills',
      bookmakerKey: null,
    },
    {
      providerKey: 'odds-api:pinnacle',
      providerEventId: 'evt-moneyline',
      providerMarketKey: 'moneyline',
      providerParticipantId: 'Chiefs',
      sportKey: 'NFL',
      line: null,
      overOdds: 115,
      underOdds: -135,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: OFFER_NEW_AT,
      idempotencyKey: 'offer-chiefs',
      bookmakerKey: null,
    },
  ]);

  const result = await processSubmission(
    {
      source: 'api',
      market: 'NFL - Moneyline',
      selection: 'Bills',
      odds: -120,
      confidence: 0.62,
      // UTV2-1898: the scope the seeded offer must match on.
      metadata: {
        sport: 'NFL',
        providerEventId: 'evt-moneyline',
        providerParticipantId: 'Bills',
      },
    },
    repositories,
  );

  const metadata = result.pick.metadata as Record<string, unknown>;
  const deviggingResult = metadata.deviggingResult as Record<string, unknown> | undefined;
  const realEdgeSource = metadata.realEdgeSource;

  assert.equal(result.pick.market, 'moneyline');
  assert.ok(deviggingResult);
  assert.equal(deviggingResult?.providerMarketKey, 'moneyline');
  assert.equal(deviggingResult?.providerKey, 'odds-api:pinnacle');
  assert.equal(deviggingResult?.overOdds, -135);
  assert.equal(deviggingResult?.underOdds, 115);
  assert.equal(realEdgeSource, 'pinnacle');
});

test('processSubmission uses single non-SGO book before confidence-delta fallback', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'odds-api:draftkings',
      providerEventId: 'evt-single-book',
      providerMarketKey: 'assists-all-game-ou',
      providerParticipantId: 'nba-player-assists',
      sportKey: 'NBA',
      line: 7.5,
      overOdds: -105,
      underOdds: -115,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: OFFER_NEW_AT,
      idempotencyKey: 'offer-dk-single',
      bookmakerKey: null,
    },
  ]);

  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 7.5',
      line: 7.5,
      odds: 150,
      confidence: 0.60,
      // UTV2-1898: the scope the seeded offer must match on.
      metadata: {
        sport: 'NBA',
        providerEventId: 'evt-single-book',
        providerParticipantId: 'nba-player-assists',
      },
    },
    repositories,
  );

  const metadata = result.pick.metadata as Record<string, unknown>;
  const domainAnalysis = metadata.domainAnalysis as Record<string, unknown> | undefined;

  assert.equal(metadata.realEdgeSource, 'single-book');
  assert.equal(metadata.realEdgeBookCount, 1);
  assert.equal(domainAnalysis?.realEdgeSource, 'single-book');
  assert.equal(domainAnalysis?.realEdgeBookCount, 1);
});

test('processSubmission attaches kellySizing when deviggingResult exists and odds are finite', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'assists-all-game-ou',
      providerParticipantId: 'nba-player-assists',
      sportKey: 'NBA',
      line: 7.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: OFFER_NEW_AT,
      idempotencyKey: 'offer-new',
      bookmakerKey: null,
    },
  ]);

  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 7.5',
      line: 7.5,
      odds: 150,
      // UTV2-1898: the scope the seeded offer must match on.
      metadata: {
        sport: 'NBA',
        providerEventId: 'evt-1',
        providerParticipantId: 'nba-player-assists',
      },
    },
    repositories,
  );

  const metadata = result.pick.metadata as Record<string, unknown>;
  const kellySizing = metadata.kellySizing as Record<string, unknown> | undefined;

  assert.ok(kellySizing);
  assert.equal(kellySizing?.has_edge, true);
  assert.equal(kellySizing?.capped, false);
  assert.equal(kellySizing?.recommended_fraction, 0.041667);
  assert.equal(kellySizing?.recommended_units, 41.67);
});

test('an under written the way Smart Form writes it is priced from the under side', async () => {
  // The first live threes prop: under 2.5, with the over at +100 and the under at -132.
  const submit = async (selection: string) => {
    const repositories = createInMemoryRepositoryBundle();
    await repositories.providerOffers.upsertBatch([
      {
        providerKey: 'sgo',
        providerEventId: 'evt-1',
        providerMarketKey: 'assists-all-game-ou',
        providerParticipantId: 'nba-player-assists',
        sportKey: 'NBA',
        line: 2.5,
        overOdds: 100,
        underOdds: -132,
        devigMode: 'PAIRED',
        isOpening: false,
        isClosing: false,
        snapshotAt: OFFER_NEW_AT,
        idempotencyKey: 'offer-under',
        bookmakerKey: null,
      },
      {
        // Another book, same moment, different line: never this pick's price.
        providerKey: 'sgo',
        providerEventId: 'evt-1',
        providerMarketKey: 'assists-all-game-ou',
        providerParticipantId: 'nba-player-assists',
        sportKey: 'NBA',
        line: 3.5,
        overOdds: 220,
        underOdds: -280,
        devigMode: 'PAIRED',
        isOpening: false,
        isClosing: false,
        snapshotAt: OFFER_NEW_AT,
        idempotencyKey: 'offer-other-line',
        bookmakerKey: 'draftkings',
      },
    ]);
    const result = await processSubmission(
      {
        source: 'api',
        market: 'NBA assists',
        selection,
        line: 2.5,
        odds: -140,
        confidence: 0.8,
        metadata: { sport: 'NBA', providerEventId: 'evt-1', providerParticipantId: 'nba-player-assists' },
      },
      repositories,
    );
    const metadata = result.pick.metadata as Record<string, unknown>;
    return {
      fair: Number((metadata.marketProbability as number).toFixed(4)),
      edge: Number((metadata.realEdge as number).toFixed(4)),
      rawKelly: Number(((metadata.kellySizing as Record<string, number>).raw_kelly ?? NaN).toFixed(4)),
    };
  };

  const under = { fair: 0.5323, edge: 0.2677, rawKelly: -0.1226 };
  assert.deepEqual(await submit('Test Player Threes U 2.5'), under);
  assert.deepEqual(await submit('Test Player Threes Under 2.5'), under);
  const over = { fair: 0.4677, edge: 0.3323, rawKelly: -0.2774 };
  assert.deepEqual(await submit('Test Player Threes O 2.5'), over);
  // A letter in a name is not a side.
  assert.deepEqual(await submit('Jordan U. Smith Threes O 2.5'), over);
});

for (const { name, market, participant, prefix } of [
  { name: 'a player prop', market: 'player_points_ou', participant: 'player-1', prefix: 'Jalen Brunson Points ' },
  { name: 'a full-game total', market: 'game_total_ou', participant: null, prefix: '' },
  { name: 'a team total', market: 'team_total_ou', participant: 'team-1', prefix: 'Knicks ' },
  { name: 'a first-half total', market: '1h_total_ou', participant: null, prefix: '' },
  { name: 'a first-quarter total', market: '1q_total_ou', participant: null, prefix: '' },
]) {
  test(`${name} is priced from its own side at submission, in Kelly and at promotion, however it is written`, async () => {
    const price = async (side: string) => {
      const repositories = createInMemoryRepositoryBundle();
      await repositories.providerOffers.upsertBatch([
        {
          providerKey: 'sgo',
          providerEventId: 'evt-1',
          providerMarketKey: market,
          providerParticipantId: participant,
          sportKey: 'NBA',
          line: 110.5,
          overOdds: 100,
          underOdds: -132,
          devigMode: 'PAIRED',
          isOpening: false,
          isClosing: false,
          snapshotAt: new Date().toISOString(),
          idempotencyKey: 'offer-side-matrix',
          bookmakerKey: null,
        },
      ]);
      const { pick } = await processSubmission(
        {
          source: 'api',
          market,
          selection: `${prefix}${side} 110.5`,
          line: 110.5,
          odds: 120,
          confidence: 0.6,
          metadata: {
            sport: 'NBA',
            providerEventId: 'evt-1',
            ...(participant ? { providerParticipantId: participant } : {}),
          },
        },
        repositories,
      );
      const metadata = pick.metadata as Record<string, unknown>;
      // A pick that was saved before its market had a price gets its edge at promotion instead.
      const promoted = await enrichPickAtPromotionTime(
        {
          ...pick,
          metadata: { edgeScope: metadata.edgeScope, domainAnalysis: { impliedProbability: 0.4545 } },
        },
        repositories.providerOffers,
      );
      const round = (value: unknown) => (typeof value === 'number' ? Number(value.toFixed(4)) : null);
      return {
        source: metadata.realEdgeSource,
        fair: round(metadata.marketProbability),
        edge: round(metadata.realEdge),
        rawKelly: round((metadata.kellySizing as Record<string, number> | null | undefined)?.raw_kelly),
        promotionFair: round((promoted.metadata.domainAnalysis as Record<string, unknown>).marketProbability),
      };
    };

    // Period totals have no market price behind them yet, so neither side may claim one.
    const unpriced = { source: 'confidence-delta', fair: 0.4545, edge: 0.1455, rawKelly: null, promotionFair: null };
    const isPeriod = market.startsWith('1');
    const over = isPeriod ? unpriced : { source: 'sgo', fair: 0.4677, edge: 0.1323, rawKelly: 0.0242, promotionFair: 0.4677 };
    const under = isPeriod ? unpriced : { source: 'sgo', fair: 0.5323, edge: 0.0677, rawKelly: 0.1425, promotionFair: 0.5323 };
    assert.deepEqual(await price('O'), over);
    assert.deepEqual(await price('Over'), over);
    assert.deepEqual(await price('U'), under);
    assert.deepEqual(await price('Under'), under);
  });
}

test('processSubmission stores null kellySizing when odds are missing', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'assists-all-game-ou',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: 7.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: OFFER_NEW_AT,
      idempotencyKey: 'offer-new',
      bookmakerKey: null,
    },
  ]);

  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 7.5',
    },
    repositories,
  );

  const metadata = result.pick.metadata as Record<string, unknown>;
  assert.equal(metadata.kellySizing, null);
});

test('processSubmission leaves deviggingResult absent when no matching market offer exists', async () => {
  const repositories = createInMemoryRepositoryBundle();

  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 7.5',
    },
    repositories,
  );

  const metadata = result.pick.metadata as Record<string, unknown>;
  assert.equal(metadata.deviggingResult, undefined);
});

test('processSubmission fails closed when provider offer lookup throws', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.providerOffers.listByProvider = async () => {
    throw new Error('provider unavailable');
  };

  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 7.5',
    },
    repositories,
  );

  const metadata = result.pick.metadata as Record<string, unknown>;
  assert.equal(metadata.deviggingResult, undefined);
  assert.equal(result.pick.market, 'assists-all-game-ou');
});

test('a saved pick with a size the form no longer accepts still settles at its own size', async () => {
  for (const stakeUnits of [0.5, 10]) {
    const repositories = createInMemoryRepositoryBundle();
    const { pick } = await processSubmission(
      { source: 'api', market: 'NBA points', selection: 'Over 18.5', odds: 100, stakeUnits },
      repositories,
    );
    await transitionPickLifecycle(repositories.picks, pick.id, 'queued', 'test');
    await transitionPickLifecycle(repositories.picks, pick.id, 'posted', 'test', 'poster');
    const result = await recordPickSettlement(
      pick.id,
      {
        status: 'settled',
        result: 'win',
        source: 'operator',
        confidence: 'confirmed',
        evidenceRef: 'boxscore://old-size',
        settledBy: 'operator',
      },
      repositories,
    );
    assert.equal(result.finalLifecycleState, 'settled');
    assert.equal(result.pickRecord.stake_units, stakeUnits);
  }
});

test('transitionPickLifecycle allows valid transitions', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA rebounds',
      selection: 'Player Under 10.5',
    },
    repositories,
  );

  const transitioned = await transitionPickLifecycle(
    repositories.picks,
    result.pick.id,
    'queued',
    'queue for posting',
  );

  assert.equal(transitioned.lifecycleState, 'queued');
  assert.equal(transitioned.lifecycleEvent.from_state, 'validated');
  assert.equal(transitioned.lifecycleEvent.to_state, 'queued');
});

test('transitionPickLifecycle rejects invalid transitions', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA threes',
      selection: 'Player Over 2.5',
    },
    repositories,
  );

  await assert.rejects(
    () =>
      transitionPickLifecycle(
        repositories.picks,
        result.pick.id,
        'settled',
        'invalid skip',
      ),
    /Invalid lifecycle transition: validated -> settled/,
  );
});

test('enqueueDistributionWork creates an outbox record with idempotency key', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA steals',
      selection: 'Player Over 1.5',
    },
    repositories,
  );

  const queued = await transitionPickLifecycle(
    repositories.picks,
    result.pick.id,
    'queued',
    'ready for downstream distribution',
  );

  const distributionResult = await enqueueDistributionWork(
    {
      ...result.pick,
      lifecycleState: queued.lifecycleState,
    },
    repositories.outbox,
    'discord:canary',
  );
  assert.ok(!('enqueued' in distributionResult), 'expected DistributionEnqueueResult');
  const distribution = distributionResult;

  assert.equal(distribution.outboxRecord.pick_id, result.pick.id);
  assert.equal(distribution.outboxRecord.target, 'discord:canary');
  assert.equal(distribution.outboxRecord.status, 'pending');
  assert.equal(
    distribution.outboxRecord.idempotency_key,
    `${result.pick.id}:discord:canary:distribution`,
  );
});

test('handleSubmitPick returns success payload for valid requests', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const response = await handleSubmitPick(
    {
      body: {
        source: 'handler-test',
        market: 'NBA points',
        selection: 'Player Over 22.5',
        stakeUnits: 1,
      },
    },
    repositories,
  );

  assert.equal(response.status, 201);
  assert.equal(response.body.ok, true);
  if (response.body.ok) {
    assert.equal(response.body.data.lifecycleState, 'validated');
  }
});

test('handleSubmitPick returns typed error payload for invalid requests', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const response = await handleSubmitPick(
    {
      body: {
        source: '',
        market: '',
        selection: '',
      },
    },
    repositories,
  );

  assert.equal(response.status, 400);
  assert.equal(response.body.ok, false);
  if (!response.body.ok) {
    assert.equal(response.body.error.code, 'INVALID_SUBMISSION');
  }
});

test('enqueueDistributionWithRunTracking records run and audit metadata', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA blocks',
      selection: 'Player Over 1.5',
    },
    repositories,
  );

  const queued = await transitionPickLifecycle(
    repositories.picks,
    result.pick.id,
    'queued',
    'ready for tracked enqueue',
  );

  const tracked = await enqueueDistributionWithRunTracking(
    {
      ...result.pick,
      lifecycleState: queued.lifecycleState,
    },
    'discord:canary',
    'api',
    repositories.picks,
    repositories.outbox,
    repositories.runs,
    repositories.audit,
  );

  assert.equal(tracked.run.run_type, 'distribution.enqueue');
  assert.equal(tracked.run.status, 'succeeded');
  assert.ok(tracked.run.finished_at != null, 'finished_at must be set on succeeded run');
  assert.ok(
    new Date(tracked.run.finished_at) >= new Date(tracked.run.started_at),
    `finished_at must not be earlier than started_at (clock skew regression)`,
  );
  assert.equal(tracked.audit.action, 'distribution.enqueue');
  assert.equal(tracked.audit.entity_type, 'distribution_outbox');
  const updatedPick = await repositories.picks.findPickById(result.pick.id);
  assert.equal(updatedPick?.status, 'queued');
});

test('claimDistributionWork claims the next pending outbox record for a worker', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA rebounds',
      selection: 'Player Over 11.5',
    },
    repositories,
  );

  await enqueueDistributionWork(
    result.pick,
    repositories.outbox,
    'discord:canary',
  );

  const claimed = await claimDistributionWork(
    repositories.outbox,
    'discord:canary',
    'worker-1',
  );

  assert.ok(claimed.outboxRecord);
  assert.equal(claimed.outboxRecord?.status, 'processing');
  assert.equal(claimed.outboxRecord?.claimed_by, 'worker-1');
});

test('failDistributionWork marks claimed work failed and increments attempt count', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Under 6.5',
    },
    repositories,
  );

  await enqueueDistributionWork(
    result.pick,
    repositories.outbox,
    'discord:canary',
  );

  const claimed = await claimDistributionWork(
    repositories.outbox,
    'discord:canary',
    'worker-2',
  );

  assert.ok(claimed.outboxRecord);

  const failed = await failDistributionWork(
    repositories.outbox,
    claimed.outboxRecord!.id,
    'discord unavailable',
  );

  assert.equal(failed.status, 'pending');
  assert.equal(failed.attempt_count, 1);
  assert.equal(failed.last_error, 'discord unavailable');
  assert.equal(failed.claimed_by, null);
});

test('completeDistributionWork marks claimed work sent', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA threes',
      selection: 'Player Under 3.5',
    },
    repositories,
  );

  await enqueueDistributionWork(
    result.pick,
    repositories.outbox,
    'discord:canary',
  );

  const claimed = await claimDistributionWork(
    repositories.outbox,
    'discord:canary',
    'worker-3',
  );

  assert.ok(claimed.outboxRecord);

  const sent = await completeDistributionWork(
    repositories.outbox,
    claimed.outboxRecord!.id,
  );

  assert.equal(sent.status, 'sent');
});

test('recordDistributionReceipt stores a first-class delivery receipt', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA points',
      selection: 'Player Under 25.5',
    },
    repositories,
  );

  await enqueueDistributionWork(
    result.pick,
    repositories.outbox,
    'discord:canary',
  );

  const claimed = await claimDistributionWork(
    repositories.outbox,
    'discord:canary',
    'worker-4',
  );

  assert.ok(claimed.outboxRecord);

  await completeDistributionWork(
    repositories.outbox,
    claimed.outboxRecord!.id,
  );

  const receiptResult = await recordDistributionReceipt(repositories.receipts, {
    outboxId: claimed.outboxRecord!.id,
    receiptType: 'discord.message',
    status: 'sent',
    channel: 'discord:#picks-general',
    externalId: 'discord-message-123',
    payload: {
      provider: 'discord',
      messageId: 'discord-message-123',
    },
  });

  assert.equal(receiptResult.receipt.outbox_id, claimed.outboxRecord!.id);
  assert.equal(receiptResult.receipt.receipt_type, 'discord.message');
  assert.equal(receiptResult.receipt.status, 'sent');
  assert.equal(receiptResult.receipt.channel, 'discord:#picks-general');
});

test('approval does not imply best-bets promotion in runtime', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA points',
      selection: 'Player Over 23.5',
      odds: -115,
      confidence: 0.85,
      metadata: {
        sport: 'NBA',
        eventName: 'Knicks vs Heat',
        // UTV2-1022: scores boosted to survive 15% risk modifier (Kelly computed from odds+confidence)
        promotionScores: {
          edge: 95,
          trust: 90,
          readiness: 87,
          uniqueness: 80,
          boardFit: 92,
        },
      },
    },
    repositories,
  );

  assert.equal(result.pickRecord.approval_status, 'approved');
  // With eager eval at submission, edge=95 trust=90 qualify for exclusive-insights (highest priority).
  // picks.promotion_target = 'exclusive-insights', not 'best-bets'.
  assert.equal(result.pickRecord.promotion_status, 'qualified');
  assert.equal(result.pickRecord.promotion_target, 'exclusive-insights');

  await assert.rejects(
    () =>
      enqueueDistributionWork(
        result.pick,
        repositories.outbox,
        'discord:best-bets',
      ),
    /Best Bets routing is blocked/,
  );
});

test('non-qualified picks are blocked from best-bets enqueue during tracked runtime flow', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA rebounds',
      selection: 'Player Over 11.5',
      confidence: 0.42,
      metadata: {
        sport: 'NBA',
        eventName: 'Celtics vs Bucks',
        promotionScores: {
          edge: 45,
          trust: 44,
          readiness: 55,
          uniqueness: 50,
          boardFit: 48,
        },
      },
    },
    repositories,
  );

  await assert.rejects(
    () =>
      enqueueDistributionWithRunTracking(
        result.pick,
        'discord:best-bets',
        'api',
        repositories.picks,
        repositories.outbox,
        repositories.runs,
        repositories.audit,
      ),
    /Best Bets routing is blocked/,
  );

  const stored = await repositories.picks.findPickById(result.pick.id);
  assert.equal(stored?.promotion_status, 'not_eligible');
  assert.equal(stored?.promotion_target, null);
  assert.match(stored?.promotion_reason ?? '', /below threshold|confidence|blocked|duplicate/i);

  const claimed = await claimDistributionWork(
    repositories.outbox,
    'discord:best-bets',
    'worker-promo-blocked',
  );
  assert.equal(claimed.outboxRecord, null);
});

test('qualified picks are allowed to route to best-bets', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // edge=78 < 85 → trader-insights suppressed; bb qualifies → promotion_target = 'best-bets'.
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 8.5',
      confidence: 0.9,
      metadata: {
        sport: 'NBA',
        eventName: 'Suns vs Nuggets',
        promotionScores: {
          edge: 78,
          trust: 79,
          readiness: 88,
          uniqueness: 82,
          boardFit: 90,
        },
      },
    },
    repositories,
  );

  const tracked = await enqueueDistributionWithRunTracking(
    result.pick,
    'discord:best-bets',
    'api',
    repositories.picks,
    repositories.outbox,
    repositories.runs,
    repositories.audit,
  );

  const stored = await repositories.picks.findPickById(result.pick.id);
  assert.equal(stored?.promotion_status, 'qualified');
  assert.equal(stored?.promotion_target, 'best-bets');
  assert.equal(tracked.target, 'discord:best-bets');
});

test('force-promote override persists and allows best-bets routing', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA steals',
      selection: 'Player Over 1.5',
      confidence: 0.31,
      metadata: {
        sport: 'NBA',
        eventName: 'Magic vs Pistons',
        promotionScores: {
          edge: 30,
          trust: 35,
          readiness: 38,
          uniqueness: 60,
          boardFit: 55,
        },
      },
    },
    repositories,
  );

  const override = await applyPromotionOverride(
    {
      pickId: result.pick.id,
      actor: 'operator',
      action: 'force_promote',
      reason: 'operator selected as marquee board play',
    },
    repositories.picks,
    repositories.audit,
  );

  assert.equal(override.pickRecord.promotion_status, 'qualified');
  assert.equal(override.history.override_action, 'force_promote');
  assert.equal(override.audit.action, 'promotion.force_promote');

  const tracked = await enqueueDistributionWithRunTracking(
    override.pick,
    'discord:best-bets',
    'api',
    repositories.picks,
    repositories.outbox,
    repositories.runs,
    repositories.audit,
  );

  assert.equal(tracked.target, 'discord:best-bets');
});

test('suppression override persists and blocks best-bets routing', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA threes',
      selection: 'Player Over 2.5',
      confidence: 0.88,
      metadata: {
        sport: 'NBA',
        eventName: 'Mavs vs Kings',
        promotionScores: {
          edge: 92,
          trust: 91,
          readiness: 90,
          uniqueness: 80,
          boardFit: 89,
        },
      },
    },
    repositories,
  );

  const override = await applyPromotionOverride(
    {
      pickId: result.pick.id,
      actor: 'operator',
      action: 'suppress_from_best_bets',
      reason: 'duplicate thesis reserved for later slate',
    },
    repositories.picks,
    repositories.audit,
  );

  assert.equal(override.pickRecord.promotion_status, 'not_eligible');
  assert.equal(override.history.override_action, 'suppress_from_best_bets');
  assert.match(override.pickRecord.promotion_reason ?? '', /duplicate thesis reserved/i);

  await assert.rejects(
    () =>
      enqueueDistributionWithRunTracking(
        override.pick,
        'discord:best-bets',
        'api',
        repositories.picks,
        repositories.outbox,
        repositories.runs,
        repositories.audit,
      ),
    /Best Bets routing is blocked/,
  );
});

test('qualified picks are allowed to route to trader-insights', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 9.5',
      confidence: 0.93,
      metadata: {
        sport: 'NBA',
        eventName: 'Bulls vs Knicks',
        promotionScores: {
          edge: 88,
          trust: 90,
          readiness: 88,
          uniqueness: 84,
          boardFit: 89,
        },
      },
    },
    repositories,
  );

  const tracked = await enqueueDistributionWithRunTracking(
    result.pick,
    'discord:trader-insights',
    'api',
    repositories.picks,
    repositories.outbox,
    repositories.runs,
    repositories.audit,
  );

  const stored = await repositories.picks.findPickById(result.pick.id);
  assert.equal(stored?.promotion_status, 'qualified');
  assert.equal(stored?.promotion_target, 'trader-insights');
  assert.equal(stored?.promotion_version, 'trader-insights-v2');
  assert.equal(tracked.target, 'discord:trader-insights');
});

test('trader-insights blocks picks below minimum score', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 8.5',
      confidence: 0.9,
      metadata: {
        sport: 'NBA',
        eventName: 'Jazz vs Pelicans',
        promotionScores: {
          edge: 84,
          trust: 84,
          readiness: 84,
          uniqueness: 84,
          boardFit: 84,
        },
      },
    },
    repositories,
  );

  await assert.rejects(
    () =>
      enqueueDistributionWithRunTracking(
        result.pick,
        'discord:trader-insights',
        'api',
        repositories.picks,
        repositories.outbox,
        repositories.runs,
        repositories.audit,
      ),
    /Trader Insights routing is blocked/,
  );

  // edge=84 < 85 → trader-insights suppressed; bb qualifies (score 84 ≥ 70).
  // picks.promotion_target = 'best-bets'; ti suppression reason is in history row only.
  const stored = await repositories.picks.findPickById(result.pick.id);
  assert.equal(stored?.promotion_target, 'best-bets');
  assert.equal(stored?.promotion_status, 'qualified');
});

test('trader-insights blocks picks below edge threshold', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA points',
      selection: 'Player Over 21.5',
      confidence: 0.92,
      metadata: {
        sport: 'NBA',
        eventName: 'Spurs vs Rockets',
        promotionScores: {
          edge: 82,
          trust: 92,
          readiness: 90,
          uniqueness: 88,
          boardFit: 91,
        },
      },
    },
    repositories,
  );

  await assert.rejects(
    () =>
      enqueueDistributionWithRunTracking(
        result.pick,
        'discord:trader-insights',
        'api',
        repositories.picks,
        repositories.outbox,
        repositories.runs,
        repositories.audit,
      ),
    /Trader Insights routing is blocked/,
  );

  // edge=82 < 85 → trader-insights suppressed; bb qualifies (score 87.60 ≥ 70).
  // picks.promotion_target = 'best-bets'; ti edge suppression reason is in history row only.
  const stored = await repositories.picks.findPickById(result.pick.id);
  assert.equal(stored?.promotion_target, 'best-bets');
  assert.equal(stored?.promotion_status, 'qualified');
});

test('trader-insights blocks picks below trust threshold', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA rebounds',
      selection: 'Player Over 10.5',
      confidence: 0.92,
      metadata: {
        sport: 'NBA',
        eventName: 'Heat vs Sixers',
        promotionScores: {
          edge: 90,
          trust: 80,
          readiness: 92,
          uniqueness: 88,
          boardFit: 91,
        },
      },
    },
    repositories,
  );

  await assert.rejects(
    () =>
      enqueueDistributionWithRunTracking(
        result.pick,
        'discord:trader-insights',
        'api',
        repositories.picks,
        repositories.outbox,
        repositories.runs,
        repositories.audit,
      ),
    /Trader Insights routing is blocked/,
  );

  // trust=80 < 85 → trader-insights suppressed; bb qualifies (score 87.80 ≥ 70).
  // picks.promotion_target = 'best-bets'; ti trust suppression reason is in history row only.
  const stored = await repositories.picks.findPickById(result.pick.id);
  assert.equal(stored?.promotion_target, 'best-bets');
  assert.equal(stored?.promotion_status, 'qualified');
});

test('best-bets qualified pick does not automatically qualify for trader-insights', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA points',
      selection: 'Player Over 24.5',
      confidence: 0.88,
      metadata: {
        sport: 'NBA',
        eventName: 'Nets vs Cavs',
        promotionScores: {
          edge: 78,
          trust: 79,
          readiness: 89,
          uniqueness: 87,
          boardFit: 88,
        },
      },
    },
    repositories,
  );

  const bestBets = await enqueueDistributionWithRunTracking(
    result.pick,
    'discord:best-bets',
    'api',
    repositories.picks,
    repositories.outbox,
    repositories.runs,
    repositories.audit,
  );
  assert.equal(bestBets.target, 'discord:best-bets');

  await assert.rejects(
    () =>
      enqueueDistributionWithRunTracking(
        result.pick,
        'discord:trader-insights',
        'api',
        repositories.picks,
        repositories.outbox,
        repositories.runs,
        repositories.audit,
      ),
    /Trader Insights routing is blocked/,
  );
});

test('force-promote override persists and allows trader-insights routing', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA steals',
      selection: 'Player Over 1.5',
      confidence: 0.35,
      metadata: {
        sport: 'NBA',
        eventName: 'Hornets vs Hawks',
        promotionScores: {
          edge: 45,
          trust: 44,
          readiness: 50,
          uniqueness: 60,
          boardFit: 58,
        },
      },
    },
    repositories,
  );

  const override = await applyPromotionOverride(
    {
      pickId: result.pick.id,
      actor: 'operator',
      action: 'force_promote',
      reason: 'operator escalated market-alert play',
      target: 'trader-insights',
    },
    repositories.picks,
    repositories.audit,
  );

  assert.equal(override.pickRecord.promotion_target, 'trader-insights');
  assert.equal(override.pickRecord.promotion_status, 'qualified');

  const tracked = await enqueueDistributionWithRunTracking(
    override.pick,
    'discord:trader-insights',
    'api',
    repositories.picks,
    repositories.outbox,
    repositories.runs,
    repositories.audit,
  );

  assert.equal(tracked.target, 'discord:trader-insights');
});

test('generic suppression override persists and blocks trader-insights routing', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA threes',
      selection: 'Player Over 3.5',
      confidence: 0.94,
      metadata: {
        sport: 'NBA',
        eventName: 'Pacers vs Bucks',
        promotionScores: {
          edge: 92,
          trust: 91,
          readiness: 90,
          uniqueness: 87,
          boardFit: 92,
        },
      },
    },
    repositories,
  );

  const override = await applyPromotionOverride(
    {
      pickId: result.pick.id,
      actor: 'operator',
      action: 'suppress',
      reason: 'trader-insights reserved for a different market thesis',
      target: 'trader-insights',
    },
    repositories.picks,
    repositories.audit,
  );

  assert.equal(override.pickRecord.promotion_status, 'not_eligible');
  assert.equal(override.pickRecord.promotion_target, null);
  assert.equal(override.history.override_action, 'suppress');

  await assert.rejects(
    () =>
      enqueueDistributionWithRunTracking(
        override.pick,
        'discord:trader-insights',
        'api',
        repositories.picks,
        repositories.outbox,
        repositories.runs,
        repositories.audit,
      ),
    /Trader Insights routing is blocked/,
  );
});

test('board cap suppresses otherwise qualified best-bets candidates', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const seededSports = ['NBA', 'NFL', 'NHL', 'MLB', 'NCAAB'];

  for (let index = 0; index < 15; index += 1) {
    const seeded = await processSubmission(
      {
        source: 'smart-form',
        market: `NBA points ${index}`,
        selection: `Player Over ${20 + index}.5`,
        confidence: 0.95,
        metadata: {
          sport: seededSports[index % seededSports.length],
          eventName: `Game ${index}`,
          promotionScores: {
            edge: 95,
            trust: 94,
            readiness: 90,
            uniqueness: 90,
            boardFit: 92,
          },
        },
      },
      repositories,
    );

    await applyPromotionOverride(
      {
        pickId: seeded.pick.id,
        actor: 'operator',
        action: 'force_promote',
        reason: 'seed board state',
      },
      repositories.picks,
      repositories.audit,
    );
  }

  // edge=78 < 85 → trader-insights suppressed; bb hits the board cap of 15.
  // Neither qualifies; bb's suppression data (board cap) is persisted on picks.
  const candidate = await processSubmission(
    {
      source: 'api',
      market: 'NBA rebounds',
      selection: 'Player Over 9.5',
      confidence: 0.92,
      metadata: {
        sport: 'NBA',
        eventName: 'Late Game',
        promotionScores: {
          edge: 78,
          trust: 79,
          readiness: 90,
          uniqueness: 88,
          boardFit: 90,
        },
      },
    },
    repositories,
  );

  await assert.rejects(
    () =>
      enqueueDistributionWithRunTracking(
        candidate.pick,
        'discord:best-bets',
        'api',
        repositories.picks,
        repositories.outbox,
        repositories.runs,
        repositories.audit,
      ),
    /Best Bets routing is blocked/,
  );

  const stored = await repositories.picks.findPickById(candidate.pick.id);
  assert.match(stored?.promotion_reason ?? '', /board cap/i);
});

test('settled best-bets picks do not consume board capacity', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const seededPickIds: string[] = [];
  const seededSports = ['NBA', 'NFL', 'NHL', 'MLB', 'NCAAB'];

  for (let index = 0; index < 5; index += 1) {
    const seeded = await processSubmission(
      {
        source: 'smart-form',
        market: `NBA points ${index}`,
        selection: `Player Over ${20 + index}.5`,
        confidence: 0.95,
        metadata: {
          sport: seededSports[index],
          eventName: `Game ${index}`,
          promotionScores: {
            edge: 95,
            trust: 94,
            readiness: 90,
            uniqueness: 90,
            boardFit: 92,
          },
        },
      },
      repositories,
    );

    await applyPromotionOverride(
      {
        pickId: seeded.pick.id,
        actor: 'operator',
        action: 'force_promote',
        reason: 'seed board state',
      },
      repositories.picks,
      repositories.audit,
    );

    seededPickIds.push(seeded.pick.id);
  }

  const settledPickId = seededPickIds[0];
  assert.ok(settledPickId);

  await transitionPickLifecycle(
    repositories.picks,
    settledPickId,
    'queued',
    'seed board slot queued',
  );
  await transitionPickLifecycle(
    repositories.picks,
    settledPickId,
    'posted',
    'seed board slot posted',
  );
  await transitionPickLifecycle(
    repositories.picks,
    settledPickId,
    'settled',
    'seed board slot settled',
  );

  const candidate = await processSubmission(
    {
      source: 'smart-form',
      market: 'NBA rebounds',
      selection: 'Player Over 9.5',
      confidence: 0.92,
      metadata: {
        sport: 'NBA',
        eventName: 'Late Game',
        promotionScores: {
          edge: 78,
          trust: 79,
          readiness: 90,
          uniqueness: 88,
          boardFit: 90,
        },
      },
    },
    repositories,
  );

  assert.equal(candidate.pick.promotionStatus, 'qualified');
  assert.equal(candidate.pick.promotionTarget, 'best-bets');

  const boardState = await repositories.picks.getPromotionBoardState({
    target: 'best-bets',
    sport: 'NBA',
    eventName: 'Late Game',
    market: 'rebounds-all-game-ou',
    selection: 'Player Over 9.5',
  });

  assert.equal(boardState.currentBoardCount, 5);
  assert.equal(boardState.sameSportCount, 1);
  assert.equal(boardState.sameGameCount, 1);
  assert.equal(boardState.duplicateCount, 1);
});

test('settled pick keeps persisted band in metadata and promotion history payload', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await processSubmission(
    {
      source: 'smart-form',
      market: 'NBA assists',
      selection: 'Player Over 8.5',
      confidence: 0.9,
      odds: -110,
      metadata: {
        sport: 'NBA',
        eventName: 'Band Proof Game',
        promotionScores: {
          edge: 78,
          trust: 79,
          readiness: 88,
          uniqueness: 82,
          boardFit: 90,
        },
      },
    },
    repositories,
  );

  await transitionPickLifecycle(
    repositories.picks,
    created.pick.id,
    'queued',
    'band persistence proof queued',
  );

  await transitionPickLifecycle(
    repositories.picks,
    created.pick.id,
    'posted',
    'band persistence proof posted',
  );

  await recordPickSettlement(
    created.pick.id,
    {
      status: 'settled',
      result: 'win',
      source: 'operator',
      confidence: 'confirmed',
      evidenceRef: 'proof://utv2-906',
      settledBy: 'operator',
    },
    repositories,
  );

  const settledPick = await repositories.picks.findPickById(created.pick.id);
  const metadata = (settledPick?.metadata ?? {}) as Record<string, unknown>;
  assert.equal(typeof metadata['band'], 'string');
  assert.notEqual(metadata['band'], '');

  const promotionHistory = (repositories.picks as { promotionHistory?: Array<{ pick_id: string; payload: unknown }> })
    .promotionHistory
    ?.filter((row) => row.pick_id === created.pick.id) ?? [];
  assert.ok(promotionHistory.length > 0, 'expected promotion history rows for settled pick');

  const payloadBands = promotionHistory.map((row) => (row.payload as Record<string, unknown>)['band']);
  assert.ok(payloadBands.every((band) => typeof band === 'string' && band.length > 0));
  assert.ok(payloadBands.includes(metadata['band']));
});

test('duplicate suppression blocks repeated best-bets thesis', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // edge=78 < 85 → trader-insights suppressed for both picks; bb sees the duplicate.
  const first = await processSubmission(
    {
      source: 'smart-form',
      market: 'NBA points',
      selection: 'Player Over 27.5',
      confidence: 0.94,
      metadata: {
        sport: 'NBA',
        eventName: 'Warriors vs Lakers',
        promotionScores: {
          edge: 78,
          trust: 79,
          readiness: 91,
          uniqueness: 93,
          boardFit: 92,
        },
      },
    },
    repositories,
  );

  await applyPromotionOverride(
    {
      pickId: first.pick.id,
      actor: 'operator',
      action: 'force_promote',
      reason: 'seed duplicate check',
    },
    repositories.picks,
    repositories.audit,
  );

  const duplicate = await processSubmission(
    {
      source: 'smart-form',
      market: 'NBA points',
      selection: 'Player Over 27.5',
      confidence: 0.94,
      metadata: {
        sport: 'NBA',
        eventName: 'Warriors vs Lakers',
        promotionScores: {
          edge: 78,
          trust: 79,
          readiness: 91,
          uniqueness: 93,
          boardFit: 92,
        },
      },
    },
    repositories,
  );

  await assert.rejects(
    () =>
      enqueueDistributionWithRunTracking(
        duplicate.pick,
        'discord:best-bets',
        'api',
        repositories.picks,
        repositories.outbox,
        repositories.runs,
        repositories.audit,
      ),
    /Best Bets routing is blocked/,
  );

  const stored = await repositories.picks.findPickById(duplicate.pick.id);
  assert.match(stored?.promotion_reason ?? '', /duplicate/i);
});

// A8: dual-qualifying pick routes exclusively to trader-insights
test('dual-qualifying pick routes exclusively to trader-insights and is blocked from best-bets', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // Scores clear both trader-insights (edge ≥ 85, trust ≥ 85, overall ≥ 80) and
  // best-bets (overall ≥ 70) thresholds. Priority order: exclusive-insights wins.
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA points',
      selection: 'Player Over 30.5',
      odds: -115,
      confidence: 0.95,
      metadata: {
        sport: 'NBA',
        eventName: 'Lakers vs Celtics',
        // UTV2-1022: scores boosted to survive 15% risk modifier (Kelly computed from odds+confidence)
        promotionScores: {
          edge: 95,
          trust: 92,
          readiness: 93,
          uniqueness: 90,
          boardFit: 94,
        },
      },
    },
    repositories,
  );

  // After eager eval: exclusive-insights wins (all three qualify, ei has highest priority).
  assert.equal(result.pick.promotionTarget, 'exclusive-insights');
  assert.equal(result.pick.promotionStatus, 'qualified');

  // Routes successfully to exclusive-insights.
  const tiTracked = await enqueueDistributionWithRunTracking(
    result.pick,
    'discord:exclusive-insights',
    'api',
    repositories.picks,
    repositories.outbox,
    repositories.runs,
    repositories.audit,
  );
  assert.equal(tiTracked.target, 'discord:exclusive-insights');

  // Best-bets routing is blocked even though the pick would qualify on score alone.
  await assert.rejects(
    () =>
      enqueueDistributionWithRunTracking(
        result.pick,
        'discord:best-bets',
        'api',
        repositories.picks,
        repositories.outbox,
        repositories.runs,
        repositories.audit,
      ),
    /Best Bets routing is blocked/,
  );
});

test('exclusive-insights qualifies at its minimum threshold', () => {
  const pick: CanonicalPick = {
    id: 'pick-exclusive-threshold',
    submissionId: 'submission-exclusive-threshold',
    market: 'player.points',
    selection: 'Player Over 30.5',
    odds: -130,
    confidence: 0.95,
    source: 'api',
    approvalStatus: 'approved',
    promotionStatus: 'not_eligible',
    lifecycleState: 'validated',
    // UTV2-1022: kellySizing required to avoid risk modifier; low Kelly fraction (safe)
    metadata: { sport: 'NBA', kellySizing: { fractional_kelly: 0.03 } },
    createdAt: '2026-03-28T00:00:00.000Z',
  };

  const decision = evaluatePromotionEligibility(
    {
      target: 'exclusive-insights',
      pick,
      approvalStatus: pick.approvalStatus,
      hasRequiredFields: true,
      isStale: false,
      withinPostingWindow: true,
      marketStillValid: true,
      riskBlocked: false,
      scoreInputs: {
        edge: 90,
        trust: 90,
        readiness: 90,
        uniqueness: 90,
        boardFit: 90,
      },
      minimumScore: exclusiveInsightsPromotionPolicy.minimumScore,
      confidenceFloor: exclusiveInsightsPromotionPolicy.confidenceFloor,
      boardCaps: exclusiveInsightsPromotionPolicy.boardCaps,
      boardState: {
        currentBoardCount: 0,
        sameSportCount: 0,
        sameGameCount: 0,
        duplicateCount: 0,
      },
      decidedAt: '2026-03-28T00:00:00.000Z',
      decidedBy: 'test',
      version: exclusiveInsightsPromotionPolicy.version,
    },
    exclusiveInsightsPromotionPolicy,
  );

  assert.equal(decision.status, 'qualified');
  assert.equal(decision.qualified, true);
  assert.equal(decision.target, 'exclusive-insights');
});

test('exclusive-insights rejects picks below its score threshold', () => {
  const pick: CanonicalPick = {
    id: 'pick-exclusive-below-threshold',
    submissionId: 'submission-exclusive-below-threshold',
    market: 'NBA points',
    selection: 'Player Over 30.5',
    confidence: 0.95,
    source: 'api',
    approvalStatus: 'approved',
    promotionStatus: 'not_eligible',
    lifecycleState: 'validated',
    metadata: {},
    createdAt: '2026-03-28T00:00:00.000Z',
  };

  const decision = evaluatePromotionEligibility(
    {
      target: 'exclusive-insights',
      pick,
      approvalStatus: pick.approvalStatus,
      hasRequiredFields: true,
      isStale: false,
      withinPostingWindow: true,
      marketStillValid: true,
      riskBlocked: false,
      scoreInputs: {
        edge: 90,
        trust: 88,
        readiness: 85,
        uniqueness: 85,
        boardFit: 85,
      },
      minimumScore: exclusiveInsightsPromotionPolicy.minimumScore,
      confidenceFloor: exclusiveInsightsPromotionPolicy.confidenceFloor,
      boardCaps: exclusiveInsightsPromotionPolicy.boardCaps,
      boardState: {
        currentBoardCount: 0,
        sameSportCount: 0,
        sameGameCount: 0,
        duplicateCount: 0,
      },
      decidedAt: '2026-03-28T00:00:00.000Z',
      decidedBy: 'test',
      version: exclusiveInsightsPromotionPolicy.version,
    },
    exclusiveInsightsPromotionPolicy,
  );

  assert.equal(decision.status, 'suppressed');
  assert.equal(decision.qualified, false);
  assert.equal(decision.target, undefined);
});

test('exclusive-insights outranks trader-insights in eager evaluation', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA points',
      selection: 'Player Over 31.5',
      odds: -115,
      confidence: 0.96,
      metadata: {
        sport: 'NBA',
        eventName: 'Lakers vs Celtics',
        // UTV2-1022: scores boosted to survive 15% risk modifier (Kelly computed from odds+confidence)
        promotionScores: {
          edge: 96,
          trust: 93,
          readiness: 95,
          uniqueness: 92,
          boardFit: 94,
        },
      },
    },
    repositories,
  );

  assert.equal(result.pick.promotionTarget, 'exclusive-insights');
  assert.equal(result.pick.promotionStatus, 'qualified');

  await assert.rejects(
    () =>
      enqueueDistributionWithRunTracking(
        result.pick,
        'discord:trader-insights',
        'api',
        repositories.picks,
        repositories.outbox,
        repositories.runs,
        repositories.audit,
      ),
    /Trader Insights routing is blocked/,
  );
});

test('distribution gate rejects blocked discord:exclusive-insights even for qualified picks', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 11.5',
      odds: -115,
      confidence: 0.95,
      metadata: {
        sport: 'NBA',
        eventName: 'Warriors vs Suns',
        // UTV2-1022: scores boosted to survive 15% risk modifier (Kelly computed from odds+confidence)
        promotionScores: {
          edge: 95,
          trust: 92,
          readiness: 93,
          uniqueness: 91,
          boardFit: 94,
        },
      },
    },
    repositories,
  );

  const tracked = await enqueueDistributionWork(
    result.pick,
    repositories.outbox,
    'discord:exclusive-insights',
    [
      { target: 'best-bets', enabled: true, rolloutPct: 100 },
      { target: 'trader-insights', enabled: true, rolloutPct: 100 },
      { target: 'exclusive-insights', enabled: true, rolloutPct: 100 },
    ],
  );

  assert.equal(result.pick.promotionTarget, 'exclusive-insights');
  assert.equal(result.pick.promotionStatus, 'qualified');
  assert.deepEqual(tracked, {
    enqueued: false,
    reason: 'target-disabled',
    target: 'discord:exclusive-insights',
  });
  assert.deepEqual(await repositories.outbox.listByPickId(result.pick.id), []);
});

// A3: UTV2-985 fail-closed — picks without explicit edge and no market data are suppressed
test('best-bets qualified pick with absent edge and trust scores still qualifies', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // No edge/trust in promotionScores, no provider offers → confidence-delta fallback.
  // UTV2-985: edge contribution = 0 (fail-closed — confidence-delta must not inflate edge).
  const result = await processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Player Over 6.5',
      confidence: 0.85,
      metadata: {
        sport: 'NBA',
        eventName: 'Hawks vs Celtics',
        promotionScores: {
          readiness: 82,
          uniqueness: 80,
          boardFit: 78,
          // edge and trust intentionally absent — no market data → edge=0
        },
      },
    },
    repositories,
  );

  // edge=0, trust≈85 (confidence fallback), readiness=82, uniqueness=80, boardFit=78
  // score = 0*0.35 + 85*0.25 + 82*0.2 + 80*0.1 + 78*0.1 = 0+21.25+16.4+8+7.8 = 53.45 < 70 → suppressed
  assert.equal(result.pick.promotionStatus, 'suppressed');
  assert.ok(result.pick.promotionTarget == null, 'confidence-delta pick must not qualify without market-backed edge (UTV2-985)');
});

// ─── Exposure Gate Tests ────────────────────────────────────────────────────

function makeTestPick(overrides: Partial<CanonicalPick> = {}): CanonicalPick {
  return {
    id: 'pick-test',
    submissionId: 'sub-1',
    market: 'NFL passing yards',
    selection: 'Over 287.5',
    source: 'smart-form',
    approvalStatus: 'approved',
    promotionStatus: 'not_eligible',
    lifecycleState: 'validated',
    metadata: { eventName: 'Game A', sport: 'NFL' },
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

test('checkExposureGate returns null when under game limit', () => {
  const pick = makeTestPick({ id: 'pick-new' });
  const openPicks = [
    makeTestPick({ id: 'pick-1' }),
    makeTestPick({ id: 'pick-2' }),
  ];
  const result = checkExposureGate(pick, openPicks, {
    maxPicksPerGame: 3,
    maxPicksPerDay: 15,
    enabled: true,
  });
  assert.equal(result, null);
});

test('checkExposureGate returns exposure-game-limit when at game limit', () => {
  const pick = makeTestPick({ id: 'pick-new' });
  const openPicks = [
    makeTestPick({ id: 'pick-1' }),
    makeTestPick({ id: 'pick-2' }),
    makeTestPick({ id: 'pick-3' }),
  ];
  const result = checkExposureGate(pick, openPicks, {
    maxPicksPerGame: 3,
    maxPicksPerDay: 15,
    enabled: true,
  });
  assert.equal(result, 'exposure-game-limit');
});

test('checkExposureGate does not count picks from different submitters', () => {
  const pick = makeTestPick({ id: 'pick-new', source: 'smart-form' });
  const openPicks = [
    makeTestPick({ id: 'pick-1', source: 'smart-form', metadata: { eventName: 'Game A', sport: 'NFL', capper: 'other-capper' } }),
    makeTestPick({ id: 'pick-2', source: 'smart-form', metadata: { eventName: 'Game A', sport: 'NFL', capper: 'other-capper' } }),
    makeTestPick({ id: 'pick-3', source: 'smart-form', metadata: { eventName: 'Game A', sport: 'NFL', capper: 'other-capper' } }),
  ];
  const result = checkExposureGate(pick, openPicks, {
    maxPicksPerGame: 3,
    maxPicksPerDay: 15,
    enabled: true,
  });
  assert.equal(result, null);
});

test('checkExposureGate does not count picks on different events', () => {
  const pick = makeTestPick({ id: 'pick-new', metadata: { eventName: 'Game A', sport: 'NFL' } });
  const openPicks = [
    makeTestPick({ id: 'pick-1', metadata: { eventName: 'Game B', sport: 'NFL' } }),
    makeTestPick({ id: 'pick-2', metadata: { eventName: 'Game B', sport: 'NFL' } }),
    makeTestPick({ id: 'pick-3', metadata: { eventName: 'Game B', sport: 'NFL' } }),
  ];
  const result = checkExposureGate(pick, openPicks, {
    maxPicksPerGame: 3,
    maxPicksPerDay: 15,
    enabled: true,
  });
  assert.equal(result, null);
});

test('checkExposureGate returns exposure-daily-limit when at daily limit', () => {
  const today = new Date().toISOString();
  const pick = makeTestPick({ id: 'pick-new', metadata: { sport: 'NFL' } }); // no eventName
  const openPicks = Array.from({ length: 15 }, (_, i) =>
    makeTestPick({
      id: `pick-${i}`,
      metadata: { eventName: `Game ${i}`, sport: 'NFL' },
      createdAt: today,
    }),
  );
  const result = checkExposureGate(pick, openPicks, {
    maxPicksPerGame: 3,
    maxPicksPerDay: 15,
    enabled: true,
  });
  assert.equal(result, 'exposure-daily-limit');
});

test('checkExposureGate does not count picks from other days for daily limit', () => {
  const yesterday = new Date(Date.now() - 86400000).toISOString();
  const pick = makeTestPick({ id: 'pick-new' });
  const openPicks = Array.from({ length: 15 }, (_, i) =>
    makeTestPick({
      id: `pick-${i}`,
      metadata: { eventName: `Game ${i}`, sport: 'NFL' },
      createdAt: yesterday,
    }),
  );
  const result = checkExposureGate(pick, openPicks, {
    maxPicksPerGame: 3,
    maxPicksPerDay: 15,
    enabled: true,
  });
  assert.equal(result, null);
});

test('checkExposureGate does not count the pick itself', () => {
  const pick = makeTestPick({ id: 'pick-same' });
  const openPicks = [
    makeTestPick({ id: 'pick-same' }),
    makeTestPick({ id: 'pick-1' }),
    makeTestPick({ id: 'pick-2' }),
  ];
  const result = checkExposureGate(pick, openPicks, {
    maxPicksPerGame: 3,
    maxPicksPerDay: 15,
    enabled: true,
  });
  assert.equal(result, null);
});

test('checkExposureGate game limit takes priority over daily limit', () => {
  const today = new Date().toISOString();
  const pick = makeTestPick({ id: 'pick-new' });
  // 15 picks on same game = hits both game and daily limit; game should trigger first
  const openPicks = Array.from({ length: 15 }, (_, i) =>
    makeTestPick({ id: `pick-${i}`, createdAt: today }),
  );
  const result = checkExposureGate(pick, openPicks, {
    maxPicksPerGame: 3,
    maxPicksPerDay: 15,
    enabled: true,
  });
  assert.equal(result, 'exposure-game-limit');
});

// ─── Exposure gate capper identity tests (UTV2-200) ─────────────────────────

test('checkExposureGate uses metadata.capper for identity instead of source', () => {
  // Pick submitted from source "intake-form" but with metadata.capper = "sharp-capper"
  const pick = makeTestPick({
    id: 'pick-new',
    source: 'smart-form',
    metadata: { capper: 'sharp-capper', eventName: 'Game A', sport: 'NFL' },
  });
  // Open picks from the same capper identity (metadata.capper), different source
  const openPicks = [
    makeTestPick({ id: 'pick-1', source: 'api', metadata: { capper: 'sharp-capper', eventName: 'Game A', sport: 'NFL' } }),
    makeTestPick({ id: 'pick-2', source: 'api', metadata: { capper: 'sharp-capper', eventName: 'Game A', sport: 'NFL' } }),
    makeTestPick({ id: 'pick-3', source: 'smart-form', metadata: { capper: 'sharp-capper', eventName: 'Game A', sport: 'NFL' } }),
  ];
  const result = checkExposureGate(pick, openPicks, {
    maxPicksPerGame: 3,
    maxPicksPerDay: 15,
    enabled: true,
  });
  // Should hit game limit because all share capper identity "sharp-capper"
  assert.equal(result, 'exposure-game-limit');
});

test('checkExposureGate does not conflate picks with same source but different capper', () => {
  // Pick with metadata.capper = "capper-A" submitted via "smart-form"
  const pick = makeTestPick({
    id: 'pick-new',
    source: 'smart-form',
    metadata: { capper: 'capper-A', eventName: 'Game A', sport: 'NFL' },
  });
  // Open picks from a different capper via the same source
  const openPicks = [
    makeTestPick({ id: 'pick-1', source: 'smart-form', metadata: { capper: 'capper-B', eventName: 'Game A', sport: 'NFL' } }),
    makeTestPick({ id: 'pick-2', source: 'smart-form', metadata: { capper: 'capper-B', eventName: 'Game A', sport: 'NFL' } }),
    makeTestPick({ id: 'pick-3', source: 'smart-form', metadata: { capper: 'capper-B', eventName: 'Game A', sport: 'NFL' } }),
  ];
  const result = checkExposureGate(pick, openPicks, {
    maxPicksPerGame: 3,
    maxPicksPerDay: 15,
    enabled: true,
  });
  // Should NOT hit limit because cappers are different despite same source
  assert.equal(result, null);
});

// ─── Submission idempotency tests (UTV2-183) ────────────────────────────────

test('duplicate submission returns existing pick without creating a new row', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const payload: SubmissionPayload = {
    source: 'api',
    market: 'NFL passing yards',
    selection: 'QB Over 287.5',
    line: 287.5,
    odds: -115,
    confidence: 0.75,
    eventName: 'NFL Dedup Game',
    metadata: {
      sport: 'NFL',
      promotionScores: { edge: 50, trust: 50, readiness: 50, uniqueness: 50, boardFit: 50 },
    },
  };

  const first = await processSubmission(payload, repositories);
  assert.ok(first.pickRecord.id, 'first submission should create a pick');
  assert.equal(first.duplicate, undefined, 'first submission is not a duplicate');

  const second = await processSubmission(payload, repositories);
  assert.equal(second.duplicate, true, 'second submission should be flagged as duplicate');
  assert.equal(second.pickRecord.id, first.pickRecord.id, 'duplicate returns same pick id');

  // Verify only one pick exists in the repository
  const stored = await repositories.picks.findPickById(first.pickRecord.id);
  assert.ok(stored, 'pick should exist');
  assert.equal(stored?.idempotency_key, computeSubmissionIdempotencyKey({
    ...payload,
    market: first.pick.market,
  }));
});

test('submissions with different payloads produce different picks', async () => {
  const repositories = createInMemoryRepositoryBundle();

  const first = await processSubmission(
    {
      source: 'api',
      market: 'NFL passing yards',
      selection: 'QB Over 287.5',
      line: 287.5,
      odds: -115,
    },
    repositories,
  );

  const second = await processSubmission(
    {
      source: 'api',
      market: 'NFL passing yards',
      selection: 'QB Over 300.5',
      line: 300.5,
      odds: -110,
    },
    repositories,
  );

  assert.notEqual(first.pickRecord.id, second.pickRecord.id, 'different payloads create different picks');
  assert.equal(second.duplicate, undefined, 'different payload is not a duplicate');
});

test('processSubmission normalizes event identity fields into pick metadata', async () => {
  const repositories = createInMemoryRepositoryBundle();

  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-lal-bos-1',
    sportId: 'NBA',
    eventName: 'Lakers vs Celtics',
    eventDate: '2026-04-14',
    status: 'scheduled',
    metadata: { starts_at: '2026-04-14T19:30:00.000Z' },
  });

  const created = await processSubmission(
    {
      source: 'smart-form',
      submittedBy: 'griff843',
      market: 'player_points_ou',
      selection: 'LeBron James Over 27.5',
      line: 27.5,
      odds: -110,
      eventName: 'Lakers vs Celtics',
      metadata: {
        eventId: event.id,
      },
    },
    repositories,
  );

  const metadata = created.pick.metadata as Record<string, unknown>;
  assert.equal(metadata['eventId'], event.id);
  assert.equal(metadata['eventName'], 'Lakers vs Celtics');
  assert.equal(metadata['eventTime'], '2026-04-14T19:30:00.000Z');
  assert.equal(metadata['eventStartTime'], '2026-04-14T19:30:00.000Z');
  assert.equal(metadata['sport'], 'NBA');
  assert.equal(metadata['submittedBy'], 'griff843');
});

test('a game with a date but no start gives members no start time', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-no-start', sportId: 'NBA', eventName: 'Lakers vs Celtics', eventDate: '2026-04-14',
    status: 'scheduled', metadata: { starts_at: null },
  });
  const created = await processSubmission(
    {
      source: 'smart-form', submittedBy: 'griff843', market: 'player_points_ou', selection: 'LeBron James Over 27.5',
      line: 27.5, odds: -110, eventName: 'Lakers vs Celtics', metadata: { eventId: event.id },
    },
    repositories,
  );
  const metadata = created.pick.metadata as Record<string, unknown>;
  // Midnight UTC on the date would read as 8 PM the evening before.
  assert.equal(metadata['eventTime'], undefined);
  assert.equal(metadata['eventStartTime'], '2026-04-14T00:00:00Z');
});

test('processSubmission upgrades smart-form playerId metadata into canonical participantId', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'player-lebron',
    displayName: 'LeBron James',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });

  const created = await processSubmission(
    {
      source: 'smart-form',
      submittedBy: 'griff843',
      market: 'player_points_ou',
      selection: 'LeBron James Over 27.5',
      line: 27.5,
      odds: -110,
      eventName: 'Lakers vs Celtics',
      metadata: {
        playerId: participant.id,
      },
    },
    repositories,
  );

  const metadata = created.pick.metadata as Record<string, unknown>;
  assert.equal(created.pickRecord.player_id, participant.id);
  assert.equal(created.pickRecord.participant_id, participant.id);
  assert.equal(metadata['participantId'], participant.id);
});

test('processShadowSubmission records a shadow capture audit row', async () => {
  const repositories = createInMemoryRepositoryBundle();
  let capturedAuditAction: string | null = null;
  let capturedAuditRef: string | null = null;
  const originalAuditRecord = repositories.audit.record.bind(repositories.audit);
  repositories.audit.record = async (input) => {
    capturedAuditAction = input.action;
    capturedAuditRef = input.entityRef ?? null;
    return originalAuditRecord(input);
  };

  const result = await processShadowSubmission(
    {
      source: 'model-driven',
      market: 'MLB total',
      selection: 'Over 8.5',
      line: 8.5,
      confidence: 0.7,
      eventName: 'Yankees vs Red Sox',
      metadata: {
        sport: 'MLB',
        modelName: 'mlb-total-v1',
      },
    },
    repositories,
  );

  assert.equal(result.pick.lifecycleState, 'validated');
  assert.equal(result.pick.promotionStatus, 'not_eligible');
  assert.equal(result.shadowMode.subsystem, 'routing');
  assert.equal(capturedAuditAction, 'shadow.prediction.recorded');
  assert.equal(capturedAuditRef, result.pick.id);
});

// ─── Event existence gate tests ───────────────────────────────────────────────

test('event gate: pick with matching event in populated repo is accepted', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // Seed a real event so the gate is active
  await repositories.events.upsertByExternalId({
    externalId: 'evt-lakers-celtics-001',
    sportId: 'nba',
    eventName: 'Lakers vs Celtics',
    eventDate: new Date().toISOString().slice(0, 10),
    status: 'scheduled',
    metadata: {},
  });

  const result = await processSubmission(
    {
      source: 'smart-form',
      market: 'NBA Player Props',
      selection: 'LeBron James Over 25.5 pts',
      odds: -110,
      confidence: 0.72,
      eventName: 'Lakers vs Celtics',
      metadata: { sport: 'NBA' },
    },
    repositories,
  );

  assert.equal(result.pick.lifecycleState, 'validated');
});

test('event gate: pick with unknown eventName is rejected when events repo is populated', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // Seed an event (activates the gate) but for a different game
  await repositories.events.upsertByExternalId({
    externalId: 'evt-knicks-heat-001',
    sportId: 'nba',
    eventName: 'Knicks vs Heat',
    eventDate: new Date().toISOString().slice(0, 10),
    status: 'scheduled',
    metadata: {},
  });

  await assert.rejects(
    () => processSubmission(
      {
        source: 'smart-form',
        market: 'NBA Player Props',
        selection: 'LeBron James Over 25.5 pts',
        odds: -110,
        confidence: 0.72,
        eventName: 'Lakers vs Celtics',  // does not match seeded event
        metadata: { sport: 'NBA' },
      },
      repositories,
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('EVENT_NOT_FOUND') || err.message.includes('Lakers vs Celtics'));
      return true;
    },
  );
});

test('event gate: pick without eventName is accepted even when events repo is populated', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.events.upsertByExternalId({
    externalId: 'evt-any-001',
    sportId: 'nba',
    eventName: 'Any Game',
    eventDate: new Date().toISOString().slice(0, 10),
    status: 'scheduled',
    metadata: {},
  });

  const result = await processSubmission(
    {
      source: 'smart-form',
      market: 'NBA Player Props',
      selection: 'Player Over 10.5 pts',
      odds: -110,
      confidence: 0.65,
      // no eventName
      metadata: { sport: 'NBA' },
    },
    repositories,
  );

  assert.equal(result.pick.lifecycleState, 'validated');
});

test('event gate: pick with eventName is accepted when events repo is empty (cold start)', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // events repo is empty — gate is skipped

  const result = await processSubmission(
    {
      source: 'smart-form',
      market: 'NBA Player Props',
      selection: 'Player Over 10.5 pts',
      odds: -110,
      confidence: 0.65,
      eventName: 'Nonexistent Game',
      metadata: { sport: 'NBA' },
    },
    repositories,
  );

  assert.equal(result.pick.lifecycleState, 'validated');
});

// ---------------------------------------------------------------------------
// UTV2-1611 automated write boundary
//
// These cases live here (rather than in a standalone module) because
// submission-service.ts is where the boundary is actually invoked, and this
// file is named directly by the `test:apps-api-core` package script — so the
// coverage is physically reachable from a wired root instead of depending on
// one test file importing another.
// ---------------------------------------------------------------------------

function automatedBoardPayload(overrides: Partial<SubmissionPayload> = {}): SubmissionPayload {
  return {
    source: 'board-construction',
    submittedBy: 'scheduler:board-pick-writer',
    market: 'player_points_ou',
    selection: 'Automated Boundary Over 24.5',
    line: 24.5,
    odds: -110,
    stakeUnits: 1,
    confidence: 0.55,
    metadata: {
      systemGenerated: true,
      marketUniverseId: 'universe-boundary-1',
      providerKey: 'sgo',
      providerMarketKey: 'points-all-game-ou',
      snapshot_at: new Date().toISOString(),
      sportKey: 'nba',
    },
    ...overrides,
  };
}

test('automated write boundary materializes a board pick directly into awaiting_approval', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(automatedBoardPayload(), repositories);

  assert.equal(result.pick.lifecycleState, 'awaiting_approval');
  assert.equal(result.pickRecord.status, 'awaiting_approval');
  assert.equal(result.lifecycleEvent.toState, 'awaiting_approval');
  assert.equal(result.lifecycleEvent.writerRole, 'promoter');
  assert.match(result.lifecycleEvent.reason, /scheduler:board-pick-writer requires operator approval/);

  const metadata = result.pickRecord.metadata as Record<string, unknown>;
  const boundary = metadata['automatedWriteBoundary'] as Record<string, unknown>;
  assert.equal(boundary['producer'], 'scheduler:board-pick-writer');
  assert.equal(boundary['source'], 'board-construction');
  assert.equal(boundary['requiredState'], 'awaiting_approval');
  assert.equal(boundary['transitionActor'], 'scheduler:board-pick-writer');
  assert.equal(typeof boundary['sourceSnapshotAgeMs'], 'number');
});

test('a source-only automated submission is left to the Phase 7A source brake', async () => {
  // Minimal source-only fixtures carry no producer identity and no market
  // evidence. They are governed by GOVERNANCE_BRAKE_SOURCES in
  // distribution-service.ts, not by this boundary, and
  // t1-proof-awaiting-approval.test.ts asserts that path end to end. This
  // boundary must not claim them, or that ratified proof breaks.
  const payload = automatedBoardPayload({
    source: 'system-pick-scanner' as PickSource,
    selection: 'Source Only Belongs To The Phase 7A Brake',
    metadata: { proof_fixture_id: 'boundary-source-only' },
  });

  assert.equal(isAutomatedProducerSubmission(payload), false);
  const decision = prepareAutomatedSubmission(payload);
  assert.equal(decision.automated, false);
  assert.equal(decision.initialLifecycleState, undefined);
});

test('automated write boundary preserves the human/manual validated path', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(
    {
      source: 'smart-form',
      submittedBy: 'capper:test',
      market: 'player_points_ou',
      selection: 'Human Boundary Over 24.5',
      line: 24.5,
      odds: -110,
      stakeUnits: 1,
    },
    repositories,
  );

  assert.equal(result.pick.lifecycleState, 'validated');
  assert.equal(result.pickRecord.status, 'validated');
  assert.equal(result.lifecycleEvent.toState, 'validated');
});

test('synthetic future system producer cannot bypass the governed boundary', async () => {
  const futureSource = 'syndicate-machine-v2' as PickSource;
  const payload = automatedBoardPayload({
    source: futureSource,
    submittedBy: 'system:syndicate-machine-v2',
    selection: 'Synthetic Future Producer Over 24.5',
    metadata: {
      systemGenerated: true,
      marketUniverseId: 'universe-future-producer',
      providerKey: 'sgo',
      providerMarketKey: 'points-all-game-ou',
      snapshot_at: new Date().toISOString(),
      sportKey: 'nba',
    },
  });

  assert.equal(isAutomatedProducerSubmission(payload), true);

  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(payload, repositories);

  assert.equal(result.pick.lifecycleState, 'awaiting_approval');
  assert.equal(result.pickRecord.status, 'awaiting_approval');
  assert.equal(result.lifecycleEvent.toState, 'awaiting_approval');
  const metadata = result.pickRecord.metadata as Record<string, unknown>;
  const boundary = metadata['automatedWriteBoundary'] as Record<string, unknown>;
  assert.equal(boundary['source'], futureSource);
  assert.equal(boundary['requiredState'], 'awaiting_approval');
});

test('automated write boundary rejects missing market evidence before persistence', () => {
  const payload = automatedBoardPayload({
    metadata: {
      systemGenerated: true,
      marketUniverseId: 'universe-boundary-1',
      providerKey: 'sgo',
      snapshot_at: new Date().toISOString(),
    },
  });

  assert.throws(
    () => prepareAutomatedSubmission(payload),
    (error: unknown) =>
      error instanceof AutomatedWriteBoundaryError &&
      error.code === 'MISSING_PROVIDER_MARKET_KEY',
  );
});

test('automated write boundary rejects a stale source snapshot before persistence', () => {
  const payload = automatedBoardPayload({
    metadata: {
      ...(automatedBoardPayload().metadata ?? {}),
      snapshot_at: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString(),
    },
  });

  assert.throws(
    () => prepareAutomatedSubmission(payload),
    (error: unknown) =>
      error instanceof AutomatedWriteBoundaryError && error.code === 'STALE_PRICE_SNAPSHOT',
  );
});

test('readiness detects an automated direct-to-validated write', () => {
  assert.deepEqual(
    detectAutomatedDirectToValidatedWrite({
      source: 'board-construction',
      status: 'validated',
      metadata: { systemGenerated: true },
    }),
    {
      code: 'AUTOMATED_DIRECT_TO_VALIDATED',
      source: 'board-construction',
      status: 'validated',
    },
  );
  assert.equal(
    detectAutomatedDirectToValidatedWrite({
      source: 'smart-form',
      status: 'validated',
      metadata: {},
    }),
    null,
  );

  const futureSource = 'syndicate-machine-v2' as PickSource;
  assert.deepEqual(
    detectAutomatedDirectToValidatedWrite({
      source: futureSource,
      status: 'validated',
      metadata: { systemGenerated: true },
    }),
    {
      code: 'AUTOMATED_DIRECT_TO_VALIDATED',
      source: futureSource,
      status: 'validated',
    },
  );
});

// ---------------------------------------------------------------------------
// UTV2-1611 acceptance regressions
//
// Each test below fails against the pre-correction implementation and passes
// after it. They drive the real production path (processSubmission /
// submitPickController against in-memory repositories) and assert the
// PERSISTED row, not a decision object.
// ---------------------------------------------------------------------------

function unmarkedBoardPayload(overrides: Partial<SubmissionPayload> = {}): SubmissionPayload {
  // Deliberately carries NO `systemGenerated` marker while carrying complete,
  // valid market evidence. This is the exact bypass shape.
  return automatedBoardPayload({
    selection: 'Unmarked Board Production Over 24.5',
    metadata: {
      marketUniverseId: 'universe-unmarked-1',
      providerKey: 'sgo',
      providerMarketKey: 'points-all-game-ou',
      snapshot_at: new Date().toISOString(),
      sportKey: 'nba',
    },
    ...overrides,
  });
}

test('REGRESSION UTV2-1611: an unmarked board-construction production never persists as validated', async () => {
  const payload = unmarkedBoardPayload();
  assert.equal(payload.metadata?.['systemGenerated'], undefined, 'fixture must carry no marker');

  const repositories = createInMemoryRepositoryBundle();
  const result = await processSubmission(payload, repositories);

  assert.equal(
    result.pickRecord.status,
    'awaiting_approval',
    `persisted status was "${result.pickRecord.status}" — board-construction has no direct-to-validated release class`,
  );
  assert.equal(result.pick.lifecycleState, 'awaiting_approval');
  assert.equal(result.lifecycleEvent.toState, 'awaiting_approval');
  assert.equal(result.lifecycleEvent.writerRole, 'promoter');
});

test('REGRESSION UTV2-1611: an unmarked board production without producer identity fails closed', async () => {
  const repositories = createInMemoryRepositoryBundle();

  await assert.rejects(
    () => processSubmission(unmarkedBoardPayload({ submittedBy: '   ' }), repositories),
    (error: unknown) =>
      error instanceof AutomatedWriteBoundaryError &&
      error.code === 'MISSING_AUTOMATED_PRODUCER',
    'a board production with no producer identity must fail closed, not persist',
  );
});

test('REGRESSION UTV2-1611: an unmarked board production without market evidence fails closed', () => {
  assert.throws(
    () =>
      prepareAutomatedSubmission(
        unmarkedBoardPayload({
          metadata: {
            providerKey: 'sgo',
            providerMarketKey: 'points-all-game-ou',
            snapshot_at: new Date().toISOString(),
            sportKey: 'nba',
          },
        }),
      ),
    (error: unknown) =>
      error instanceof AutomatedWriteBoundaryError &&
      error.code === 'MISSING_MARKET_UNIVERSE_ID',
  );
});

test('REGRESSION UTV2-1611: board-construction carries a source-keyed fallback brake', () => {
  // Governance safety must not depend on a producer remembering to stamp the
  // marker. The source itself is braked, so even a submission that never
  // reaches the boundary cannot auto-enqueue.
  assert.equal(isGovernanceBrakeSource('board-construction'), true);
  assert.equal(isAutomatedProducerSubmission(unmarkedBoardPayload()), true);
});

test('REGRESSION UTV2-1611: the submit controller does not re-apply awaiting_approval after atomic materialization', async () => {
  const repositories = createInMemoryRepositoryBundle();

  // Count every lifecycle transition attempt made after the atomic birth write.
  const picks = repositories.picks as unknown as {
    transitionPickLifecycleAtomic: (input: unknown) => Promise<unknown>;
  };
  const originalAtomic = picks.transitionPickLifecycleAtomic.bind(repositories.picks);
  let postBirthTransitionAttempts = 0;
  picks.transitionPickLifecycleAtomic = async (input: unknown) => {
    postBirthTransitionAttempts += 1;
    return originalAtomic(input);
  };

  const response = await submitPickController(
    automatedBoardPayload({ selection: 'Controller Double Brake Over 24.5' }),
    repositories,
  );

  assert.equal(response.status, 201);
  assert.ok(response.body.ok);
  if (!response.body.ok) return;
  assert.equal(response.body.data.lifecycleState, 'awaiting_approval');
  assert.equal(response.body.data.governanceBrake, true);
  assert.equal(response.body.data.outboxEnqueued, false);
  assert.equal(
    postBirthTransitionAttempts,
    0,
    'the pick was already born in awaiting_approval; re-applying the brake is an invalid awaiting_approval -> awaiting_approval transition',
  );

  const persisted = await repositories.picks.findPickById(response.body.data.pickId);
  assert.equal(persisted?.status, 'awaiting_approval');
});

test('REGRESSION UTV2-1611: the source-only Phase 7A brake path is still governed by the controller', async () => {
  // A source-only fixture carries no producer identity and no market evidence.
  // It must NOT be claimed by the boundary (it would fail closed and drop a
  // ratified governed path), and the controller brake must still park it.
  const repositories = createInMemoryRepositoryBundle();
  const response = await submitPickController(
    {
      source: 'system-pick-scanner',
      market: 'NBA points',
      selection: 'Source Only Brake Over 18.5',
      line: 18.5,
      odds: -110,
      stakeUnits: 1,
      confidence: 0.7,
    },
    repositories,
  );

  assert.ok(response.body.ok);
  if (!response.body.ok) return;
  assert.equal(response.body.data.lifecycleState, 'awaiting_approval');
  assert.equal(response.body.data.governanceBrake, true);
  const persisted = await repositories.picks.findPickById(response.body.data.pickId);
  assert.equal(persisted?.status, 'awaiting_approval');
});

test('REGRESSION UTV2-1611: the live proof cleans up through the lifecycle FSM, not a direct status PATCH', () => {
  // The live staging assertions for this lane live in the already-wired,
  // already-classified `t1-proof-awaiting-approval.test.ts`. Its fixture
  // cleanup must void through the FSM so every status change carries a
  // matching `pick_lifecycle` audit row.
  const proofPath = fileURLToPath(
    new URL('./t1-proof-awaiting-approval.test.ts', import.meta.url),
  );
  const source = readFileSync(proofPath, 'utf8');

  assert.equal(
    /method:\s*'PATCH'/.test(source),
    false,
    'live proof cleanup must not write picks.status directly — it bypasses the FSM and writes no pick_lifecycle audit row',
  );
  assert.match(
    source,
    /transitionPickLifecycle\(\s*\n?\s*repositories\.picks,/,
    'live proof cleanup must void fixtures through transitionPickLifecycle',
  );
  assert.match(
    source,
    /'voided',[\s\S]{0,200}?'operator_override'/,
    'the board-boundary fixture cleanup must void via operator_override through the FSM',
  );
  assert.match(
    source,
    /to_state=eq\.voided/,
    'the live proof must assert the voiding cleanup wrote its own pick_lifecycle audit row',
  );
});

test('REGRESSION UTV2-1611: the automated/braked drift invariant fails on the condition it names', () => {
  // Presence of a guard proves nothing; this drives it down the failing path.
  // A source classified as automated but missing from GOVERNANCE_BRAKE_SOURCES
  // is exactly the state board-construction was in, and must not be reachable.
  assert.throws(
    () =>
      assertEveryAutomatedSourceIsBraked(
        { 'board-construction': 'boundary-required' },
        new Set(['system-pick-scanner']),
      ),
    /absent from GOVERNANCE_BRAKE_SOURCES/,
  );
  assert.throws(
    () =>
      assertEveryAutomatedSourceIsBraked(
        { 'system-pick-scanner': 'boundary-when-marked' },
        new Set<string>(),
      ),
    /absent from GOVERNANCE_BRAKE_SOURCES/,
  );
  // A human-ingress source needs no brake membership.
  assertEveryAutomatedSourceIsBraked({ 'smart-form': 'human-ingress' }, new Set<string>());
  // And the live configuration satisfies it — importing this module already
  // ran the same assertion against the real policy and the real brake set.
  assert.equal(isGovernanceBrakeSource('board-construction'), true);
});

test('REGRESSION UTV2-1611: validated is a legal transient for a marker-less Phase 7A brake source', () => {
  // The source brake moves these validated -> awaiting_approval, so a
  // marker-less row observed in validated is in flight, not a violation.
  assert.equal(
    detectAutomatedDirectToValidatedWrite({
      source: 'system-pick-scanner',
      status: 'validated',
      metadata: {},
    }),
    null,
  );
  // The same source WITH the marker is a genuine automated production and must
  // never rest in validated.
  assert.deepEqual(
    detectAutomatedDirectToValidatedWrite({
      source: 'system-pick-scanner',
      status: 'validated',
      metadata: { systemGenerated: true },
    }),
    {
      code: 'AUTOMATED_DIRECT_TO_VALIDATED',
      source: 'system-pick-scanner',
      status: 'validated',
    },
  );
  // board-construction is flagged by source alone — it has no legal validated
  // state at all, marker or not.
  assert.deepEqual(
    detectAutomatedDirectToValidatedWrite({
      source: 'board-construction',
      status: 'validated',
      metadata: {},
    }),
    {
      code: 'AUTOMATED_DIRECT_TO_VALIDATED',
      source: 'board-construction',
      status: 'validated',
    },
  );
});

// UTV2-1842 EVENT_GATE_FALLBACK_WAIVER_TESTS_START
// The waiver added in UTV2-1842 lets a Track Only Smart Form submission that took a
// server-validated fallback path past the event-existence gate. These tests fix its exact
// boundary: two kinds waive when Track Only, the third does not, an absent outcome does not,
// and a delivery-eligible submission does not whatever its kind. The fail-closed default is
// also covered by 'event gate: pick with unknown eventName is rejected when events repo is
// populated' above, which calls processSubmission with no third argument at all.

async function seedUnrelatedEvent(repositories: ReturnType<typeof createInMemoryRepositoryBundle>) {
  // Populating the repo is what activates the gate; the seeded name deliberately does not
  // match the eventName each submission below sends.
  await repositories.events.upsertByExternalId({
    externalId: 'evt-utv2-1842-unrelated',
    sportId: 'nba',
    eventName: 'Knicks vs Heat',
    eventDate: new Date().toISOString().slice(0, 10),
    status: 'scheduled',
    metadata: {},
  });
}

const fallbackPayload = {
  source: 'smart-form' as const,
  market: 'NBA Player Props',
  selection: 'LeBron James Over 25.5 pts',
  odds: -110,
  confidence: 0.72,
  eventName: 'Lakers vs Celtics',
  metadata: { sport: 'NBA' },
};

test('UTV2-1842: manual coverage-gap outcome waives the event existence gate', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedUnrelatedEvent(repositories);

  const result = await processSubmission(fallbackPayload, repositories, {
    kind: 'manual-coverage-gap',
    distributionMode: 'track-only',
    serverAuthorizedHumanDelivery: false,
  });

  assert.equal(result.pick.lifecycleState, 'validated');
});

test('UTV2-1842: structured team fallback outcome waives the event existence gate', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedUnrelatedEvent(repositories);

  const result = await processSubmission(fallbackPayload, repositories, {
    kind: 'structured-team-fallback',
    distributionMode: 'track-only',
    serverAuthorizedHumanDelivery: false,
  });

  assert.equal(result.pick.lifecycleState, 'validated');
});

test('UTV2-1842: canonical-event outcome does NOT waive the event existence gate', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedUnrelatedEvent(repositories);

  // A submission that resolved a canonical event has no excuse for naming an event the
  // catalog does not contain. Widening the waiver to "any smart-form outcome" turns this red.
  await assert.rejects(
    () =>
      processSubmission(fallbackPayload, repositories, {
        kind: 'canonical-event',
        eventId: 'evt-utv2-1842-unrelated',
        distributionMode: 'track-only',
        serverAuthorizedHumanDelivery: false,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('EVENT_NOT_FOUND') || err.message.includes('Lakers vs Celtics'));
      return true;
    },
  );
});

test('UTV2-1842: not-smart-form outcome does NOT waive the event existence gate', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedUnrelatedEvent(repositories);

  // `not-smart-form` is what validateSmartFormRelationships returns for a service-role caller
  // using `smart-form` as a plain label with none of the Smart Form fields. Nothing about that
  // shape has been validated, so it must not reach the waiver. This is the test that fails if
  // the predicate is ever rewritten as `smartFormOutcome?.kind !== 'canonical-event'`.
  await assert.rejects(
    () => processSubmission(fallbackPayload, repositories, { kind: 'not-smart-form' }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('EVENT_NOT_FOUND') || err.message.includes('Lakers vs Celtics'));
      return true;
    },
  );
});

// The delivery-eligible half of the predicate, for a caller the server did NOT authorize.
// Both fallback kinds are exercised, because a waiver that checked only one of them would
// still admit the other. An operator or service-role caller is not pinned upstream, and a
// qualified delivery-eligible pick proceeds to the outbox-enqueue path -- so this is the
// assertion standing between the contained persistence repair and admission of a nonexistent
// event for member delivery.
//
// UTV2-1938: `serverAuthorizedHumanDelivery: false` is now what makes these refusals hold.
// It is passed explicitly rather than omitted so that the absence of authorization is a
// stated fact of each case rather than a default nobody reads. The authorized counterpart --
// which DOES waive -- is the UTV2-1938 test immediately below.
for (const kind of ['manual-coverage-gap', 'structured-team-fallback'] as const) {
  test(`UTV2-1842: a delivery-eligible ${kind} outcome does NOT waive the event existence gate`, async () => {
    const repositories = createInMemoryRepositoryBundle();
    await seedUnrelatedEvent(repositories);

    await assert.rejects(
      () =>
        processSubmission(fallbackPayload, repositories, {
          kind,
          distributionMode: 'delivery-eligible',
          serverAuthorizedHumanDelivery: false,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes('EVENT_NOT_FOUND') || err.message.includes('Lakers vs Celtics'));
        return true;
      },
    );
  });
}

// UTV2-1938: the case UTV2-1842 could not have anticipated, because the caller it describes
// did not exist yet. UTV2-1923 made the server pin an allow-listed human capper to
// `delivery-eligible` BEFORE this validator runs, so the Track-Only-only waiver excluded the
// one caller the human-capper path exists to serve: their structured-team-fallback submission
// naming no canonical event was refused 422 EVENT_NOT_FOUND and persisted nothing.
//
// What distinguishes this caller from the operator in the tests above is not the distribution
// mode -- both are `delivery-eligible` -- but whether the SERVER wrote an authorization record
// for them. `isHumanCapperDeliveryAuthorized` reads only that server-authored record, which
// handlers/submit-pick.ts deletes off the client payload unconditionally before re-authoring it
// from the env allowlist and the authenticated identity. A client cannot reach this branch by
// asserting anything.
for (const kind of ['manual-coverage-gap', 'structured-team-fallback'] as const) {
  test(`UTV2-1938: a server-authorized delivery-eligible ${kind} outcome waives the event existence gate`, async () => {
    const repositories = createInMemoryRepositoryBundle();
    await seedUnrelatedEvent(repositories);

    const result = await processSubmission(fallbackPayload, repositories, {
      kind,
      distributionMode: 'delivery-eligible',
      serverAuthorizedHumanDelivery: true,
    });

    // Persisted, not refused. Reverting `waivesEventExistenceGate` to its UTV2-1842 body
    // (`return outcome.distributionMode === 'track-only'`) turns this red and leaves every
    // refusal test above green -- which is the whole point of adding it here.
    assert.equal(result.pick.lifecycleState, 'validated');
  });
}

test('UTV2-1842: waivesEventExistenceGate is the whole predicate, and it is fail-closed', () => {
  // Read directly rather than through processSubmission so the truth table is exhaustive
  // over every outcome shape rather than over the two the gate tests happen to construct.
  assert.equal(waivesEventExistenceGate(undefined), false, 'an absent outcome must not waive');
  assert.equal(waivesEventExistenceGate({ kind: 'not-smart-form' }), false);
  for (const distributionMode of ['track-only', 'delivery-eligible'] as const) {
    for (const serverAuthorizedHumanDelivery of [false, true]) {
      assert.equal(
        waivesEventExistenceGate({
          kind: 'canonical-event',
          eventId: 'e1',
          distributionMode,
          serverAuthorizedHumanDelivery,
        }),
        false,
        `canonical-event must never waive (${distributionMode}, authorized=${serverAuthorizedHumanDelivery})`,
      );
    }
  }
  for (const kind of ['manual-coverage-gap', 'structured-team-fallback'] as const) {
    // Track Only waives regardless of authorization -- it cannot reach delivery at all.
    assert.equal(
      waivesEventExistenceGate({ kind, distributionMode: 'track-only', serverAuthorizedHumanDelivery: false }),
      true,
    );
    assert.equal(
      waivesEventExistenceGate({ kind, distributionMode: 'track-only', serverAuthorizedHumanDelivery: true }),
      true,
    );
    // UTV2-1938: delivery-eligible now turns on the server's own authorization record, and
    // on nothing the client sent. Unauthorized stays refused -- that is the UTV2-1842
    // protection, unchanged.
    assert.equal(
      waivesEventExistenceGate({ kind, distributionMode: 'delivery-eligible', serverAuthorizedHumanDelivery: false }),
      false,
      `an unauthorized delivery-eligible ${kind} must not waive`,
    );
    assert.equal(
      waivesEventExistenceGate({ kind, distributionMode: 'delivery-eligible', serverAuthorizedHumanDelivery: true }),
      true,
      `a server-authorized human-capper ${kind} must waive`,
    );
  }
});
// UTV2-1842 EVENT_GATE_FALLBACK_WAIVER_TESTS_END

const scopedWager: SubmissionPayload = {
  source: 'api', market: 'moneyline', selection: 'WORK0309 home', odds: -110,
  stakeUnits: 1, eventName: 'WORK0309 fixture',
};

test('WORK0309 cross-capper: identical wagers create separate attributed picks; same-capper retry creates no rows', async () => {
  const repositories = createInMemoryRepositoryBundle();
  let writes = 0;
  const save = repositories.picks.savePick.bind(repositories.picks);
  repositories.picks.savePick = async (...args) => { writes++; return save(...args); };
  const first = await processSubmission({ ...scopedWager, submittedBy: 'capper-a' }, repositories);
  const second = await processSubmission({ ...scopedWager, submittedBy: 'capper-b' }, repositories);
  assert.notEqual(first.pick.id, second.pick.id);
  assert.equal(first.pickRecord.capper_id, 'capper-a');
  assert.equal(second.pickRecord.capper_id, 'capper-b');
  const snapshot = structuredClone(second.pickRecord);
  const unexpectedWrite = async (): Promise<never> => { assert.fail('retry attempted persistence'); };
  repositories.submissions.processSubmissionAtomic = unexpectedWrite;
  repositories.submissions.saveSubmission = unexpectedWrite;
  repositories.submissions.saveSubmissionEvent = unexpectedWrite;
  repositories.picks.savePick = unexpectedWrite;
  repositories.picks.saveLifecycleEvent = unexpectedWrite;
  repositories.audit.record = unexpectedWrite;
  const retry = await processSubmission({ ...scopedWager, submittedBy: 'capper-b' }, repositories);
  assert.equal(retry.pick.id, second.pick.id);
  assert.equal(retry.duplicate, true);
  assert.equal(writes, 2);
  assert.deepEqual(await repositories.picks.findPickById(second.pick.id), snapshot);
});

for (const modes of [
  ['track-only', 'delivery-eligible'], ['delivery-eligible', 'track-only'],
] as const) {
  test(`WORK0309 distribution isolation: ${modes.join(' then ')} bypasses conflict guards with separate immutable picks`, async () => {
    const repositories = createInMemoryRepositoryBundle();
    const payload = (distributionMode: string): SubmissionPayload => ({
      ...scopedWager, submittedBy: 'capper-a', metadata: { distributionMode },
    });
    const first = await submitPickController(payload(modes[0]), repositories);
    assert.ok(first.body.ok);
    if (!first.body.ok) return;
    const id = first.body.data.pickId;
    const snapshot = structuredClone(await repositories.picks.findPickById(id));
    const outbox = structuredClone(await repositories.outbox.listByPickId(id));
    const second = await submitPickController(payload(modes[1]), repositories);
    assert.ok(second.body.ok);
    if (!second.body.ok) return;
    assert.notEqual(second.body.data.pickId, id);
    assert.deepEqual(await repositories.picks.findPickById(id), snapshot);
    assert.deepEqual(await repositories.outbox.listByPickId(id), outbox);
    const trackedId = modes[0] === 'track-only' ? id : second.body.data.pickId;
    assert.deepEqual(await repositories.outbox.listByPickId(trackedId), []);
    const retry = await processSubmission(payload(modes[1]), repositories);
    assert.equal(retry.duplicate, true);
    assert.equal(retry.pick.id, second.body.data.pickId);
  });
}

test('WORK0309 attribution precedence matches persistence, including materialization capper pin and metadata strings', async () => {
  const repositories = createInMemoryRepositoryBundle();
  for (const [submittedBy, metadata, expected] of [
    ['payload', { capper: 'capper', submittedBy: 'metadata' }, 'payload'],
    [undefined, { capper: 'capper', submittedBy: 'metadata' }, 'capper'],
    [undefined, { submittedBy: 'metadata' }, 'metadata'],
    [' payload ', {}, ' payload '],
    [undefined, { capper: '', submittedBy: 'metadata' }, ''],
    [undefined, { capper: 123, submittedBy: 'metadata' }, 'metadata'],
  ] as const) {
    const payload = { ...scopedWager, submittedBy, metadata };
    const result = await processSubmission(payload, repositories);
    assert.equal(result.pickRecord.capper_id, expected);
    assert.equal(computeSubmissionIdempotencyKey(payload), computeSubmissionIdempotencyKey({
      ...scopedWager, metadata: { capper: expected },
    }));
  }
});

test('WORK0309 scope encoding cannot alias identities containing separators', () => {
  assert.notEqual(
    computeSubmissionIdempotencyKey({ ...scopedWager, submittedBy: 'a|track-only' }),
    computeSubmissionIdempotencyKey({ ...scopedWager, submittedBy: 'a', metadata: { distributionMode: 'track-only' } }),
  );
});

test('WORK0309 historical scoped retry creates a new pick without rewriting the legacy row or key', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const legacyKey = computeSubmissionIdempotencyKey(scopedWager);
  const created = await processSubmission({ ...scopedWager, submittedBy: 'capper-a' }, repositories);
  const legacy = await repositories.picks.savePick(created.pick, legacyKey);
  const snapshot = structuredClone(legacy);
  const retry = await processSubmission({ ...scopedWager, submittedBy: 'capper-a' }, repositories);
  assert.notEqual(retry.pick.id, legacy.id);
  assert.equal(retry.duplicate, undefined);
  assert.deepEqual(await repositories.picks.findPickById(legacy.id), snapshot);
  assert.equal((await repositories.picks.findPickByIdempotencyKey(legacyKey))?.id, legacy.id);
});


test('WORK0309 legacy producers retain the exact six-field key bytes without submitter or mode', () => {
  for (const source of ['board-construction', 'system-pick-scanner', 'alert-agent', 'api'] as const) {
    const payload = { ...scopedWager, source };
    const legacy = createHash('sha256').update([
      source, payload.market, payload.selection, '', '-110', payload.eventName,
    ].join('|')).digest('hex').slice(0, 32);
    assert.equal(computeSubmissionIdempotencyKey(payload), legacy);
    assert.equal(computeSubmissionIdempotencyKey({ ...payload, metadata: { unrelated: true } }), legacy);
  }
});

// ─── WORK-2026110302: identity-bound, verified-only Discord artwork ───────────

const ARTWORK_LEBRON_URL = 'https://cdn.nba.com/headshots/nba/latest/1040x760/2544.png';
const ARTWORK_MAHOMES_URL = 'https://a.espncdn.com/i/headshots/nfl/players/full/3139477.png';

function confirmingArtwork(url: string) {
  const calls: string[] = [];
  return {
    calls,
    options: {
      resolveHeadshot: async (name: string) => {
        calls.push(name);
        return { url, reason: 'confirmed' as const };
      },
    },
  };
}

async function seedArtworkPlayer(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  externalId: string,
  displayName: string,
  sport: string,
  metadata: Record<string, unknown>,
) {
  return repositories.participants.upsertByExternalId({
    externalId,
    displayName,
    participantType: 'player',
    sport,
    league: sport,
    metadata,
  });
}

test('WORK-2026110302: a last-name-only selection never attaches a thumbnail', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedArtworkPlayer(repositories, 'player-mahomes', 'Patrick Mahomes', 'NFL', {
    headshot_url: ARTWORK_MAHOMES_URL,
  });
  const artwork = confirmingArtwork(ARTWORK_MAHOMES_URL);

  const created = await processSubmission(
    {
      source: 'smart-form',
      submittedBy: 'griff843',
      market: 'player_passing_tds_ou',
      selection: 'Mahomes Over 2.5 TDs',
      line: 2.5,
      odds: -110,
      eventName: 'Chiefs vs Bills',
      metadata: { sport: 'NFL' },
    },
    repositories,
    undefined,
    artwork.options,
  );

  const metadata = created.pick.metadata as Record<string, unknown>;
  assert.equal(metadata['thumbnailUrl'], undefined);
  assert.equal(metadata['thumbnailVerified'], undefined);
  assert.deepEqual(artwork.calls, []);
});

test('WORK-2026110302: the selection text never substitutes an unrelated player\'s photo', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedArtworkPlayer(repositories, 'player-lebron', 'LeBron James', 'NBA', {
    headshot_url: ARTWORK_LEBRON_URL,
  });
  const davis = await seedArtworkPlayer(repositories, 'player-davis', 'Anthony Davis', 'NBA', {});
  const artwork = confirmingArtwork(ARTWORK_LEBRON_URL);

  const created = await processSubmission(
    {
      source: 'smart-form',
      submittedBy: 'griff843',
      market: 'player_points_ou',
      selection: 'LeBron James Over 27.5',
      line: 27.5,
      odds: -110,
      eventName: 'Lakers vs Celtics',
      metadata: { sport: 'NBA', participantId: davis.id },
    },
    repositories,
    undefined,
    artwork.options,
  );

  const metadata = created.pick.metadata as Record<string, unknown>;
  assert.equal(metadata['participantId'], davis.id);
  assert.equal(metadata['thumbnailUrl'], undefined);
  assert.equal(metadata['thumbnailVerified'], undefined);
});

test('WORK-2026110302: a verified headshot for the resolved participant is persisted with thumbnailVerified', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const lebron = await seedArtworkPlayer(repositories, 'player-lebron', 'LeBron James', 'NBA', {
    headshot_url: ARTWORK_LEBRON_URL,
  });
  const artwork = confirmingArtwork(ARTWORK_LEBRON_URL);

  const created = await processSubmission(
    {
      source: 'smart-form',
      submittedBy: 'griff843',
      market: 'player_points_ou',
      selection: 'Over 27.5',
      line: 27.5,
      odds: -110,
      eventName: 'Lakers vs Celtics',
      metadata: { playerId: lebron.id },
    },
    repositories,
    undefined,
    artwork.options,
  );

  const metadata = created.pick.metadata as Record<string, unknown>;
  assert.equal(metadata['thumbnailUrl'], ARTWORK_LEBRON_URL);
  assert.equal(metadata['thumbnailVerified'], true);
  assert.deepEqual(artwork.calls, ['LeBron James']);
  const stored = await repositories.picks.findPickById(created.pick.id);
  const storedMetadata = (stored?.metadata ?? {}) as Record<string, unknown>;
  assert.equal(storedMetadata['thumbnailVerified'], true);
});

test('WORK-2026110302: caller-supplied thumbnailUrl and thumbnailVerified are stripped before persisting', async () => {
  const repositories = createInMemoryRepositoryBundle();

  const created = await processSubmission(
    {
      source: 'smart-form',
      submittedBy: 'griff843',
      market: 'player_points_ou',
      selection: 'Someone Over 20.5',
      line: 20.5,
      odds: -110,
      eventName: 'Lakers vs Celtics',
      metadata: {
        sport: 'NBA',
        thumbnailUrl: 'https://example.com/someone-else.png',
        thumbnailVerified: true,
      },
    },
    repositories,
  );

  const metadata = created.pick.metadata as Record<string, unknown>;
  assert.equal(metadata['thumbnailUrl'], undefined);
  assert.equal(metadata['thumbnailVerified'], undefined);
  const stored = await repositories.picks.findPickById(created.pick.id);
  const storedMetadata = (stored?.metadata ?? {}) as Record<string, unknown>;
  assert.equal(storedMetadata['thumbnailUrl'], undefined);
  assert.equal(storedMetadata['thumbnailVerified'], undefined);
});

test('WORK-2026110302: a caller-supplied thumbnailVerified cannot upgrade an unverified resolver result', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const lebron = await seedArtworkPlayer(repositories, 'player-lebron', 'LeBron James', 'NBA', {
    headshot_url: ARTWORK_LEBRON_URL,
  });

  const created = await processSubmission(
    {
      source: 'smart-form',
      submittedBy: 'griff843',
      market: 'player_points_ou',
      selection: 'Over 27.5',
      line: 27.5,
      odds: -110,
      eventName: 'Lakers vs Celtics',
      metadata: { participantId: lebron.id, thumbnailVerified: true, thumbnailUrl: ARTWORK_LEBRON_URL },
    },
    repositories,
    undefined,
    { resolveHeadshot: async () => ({ url: null, reason: 'ambiguous' as const }) },
  );

  const metadata = created.pick.metadata as Record<string, unknown>;
  assert.equal(metadata['thumbnailUrl'], undefined);
  assert.equal(metadata['thumbnailVerified'], undefined);
});

test('WORK-2026110302: a resolver that never returns cannot hold submission past the 5s artwork budget', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const lebron = await seedArtworkPlayer(repositories, 'player-lebron', 'LeBron James', 'NBA', {
    headshot_url: ARTWORK_LEBRON_URL,
  });
  const started = Date.now();

  const created = await processSubmission(
    {
      source: 'smart-form',
      submittedBy: 'griff843',
      market: 'player_points_ou',
      selection: 'Over 27.5',
      line: 27.5,
      odds: -110,
      eventName: 'Lakers vs Celtics',
      metadata: { participantId: lebron.id },
    },
    repositories,
    undefined,
    // Default budget (5s): only the matcher is replaced, with one that never settles.
    { resolveHeadshot: () => new Promise(() => {}) },
  );

  const elapsedMs = Date.now() - started;
  const metadata = created.pick.metadata as Record<string, unknown>;
  assert.ok(created.pick.id, 'submission completed');
  assert.equal(metadata['thumbnailUrl'], undefined);
  assert.equal(metadata['thumbnailVerified'], undefined);
  assert.ok(elapsedMs >= 4_900, `deadline enforced at ~5s, elapsed ${elapsedMs}ms`);
  assert.ok(elapsedMs < 6_500, `submission finished within the budget, elapsed ${elapsedMs}ms`);
});

test('WORK-2026110302: shadow submissions strip caller artwork and use the same verified resolver', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const lebron = await seedArtworkPlayer(repositories, 'player-lebron', 'LeBron James', 'NBA', {
    headshot_url: ARTWORK_LEBRON_URL,
  });

  const stripped = await processShadowSubmission(
    {
      source: 'model-driven',
      market: 'player_points_ou',
      selection: 'LeBron James Over 27.5',
      line: 27.5,
      confidence: 0.7,
      eventName: 'Lakers vs Celtics',
      metadata: {
        sport: 'NBA',
        thumbnailUrl: 'https://example.com/x.png',
        thumbnailVerified: true,
      },
    },
    repositories,
    confirmingArtwork(ARTWORK_LEBRON_URL).options,
  );
  const strippedMetadata = stripped.pick.metadata as Record<string, unknown>;
  assert.equal(strippedMetadata['thumbnailUrl'], undefined);
  assert.equal(strippedMetadata['thumbnailVerified'], undefined);

  const verified = await processShadowSubmission(
    {
      source: 'model-driven',
      market: 'player_rebounds_ou',
      selection: 'Over 7.5',
      line: 7.5,
      confidence: 0.7,
      eventName: 'Lakers vs Celtics',
      metadata: { participantId: lebron.id },
    },
    repositories,
    confirmingArtwork(ARTWORK_LEBRON_URL).options,
  );
  const verifiedMetadata = verified.pick.metadata as Record<string, unknown>;
  assert.equal(verifiedMetadata['thumbnailUrl'], ARTWORK_LEBRON_URL);
  assert.equal(verifiedMetadata['thumbnailVerified'], true);
});

test('WORK-2026121511: a name ties a pick to a game only on the date it gives; nothing else changes', async () => {
  const name = 'San Antonio Spurs vs. New York Knicks';
  const repositories = createInMemoryRepositoryBundle();
  const game = await repositories.events.upsertByExternalId({
    externalId: 'november',
    sportId: 'NBA',
    eventName: name,
    eventDate: '2026-11-03',
    status: 'completed',
    metadata: { starts_at: '2026-11-04T00:30:00.000Z' },
  });
  const other = await repositories.events.upsertByExternalId({
    externalId: 'listed',
    sportId: 'NBA',
    eventName: 'Listed game',
    eventDate: '2026-12-20',
    status: 'scheduled',
    metadata: { starts_at: '2026-12-21T01:30:00.000Z' },
  });
  // Each case has its own odds: bets that differ only in date count as one.
  let odds = -110;
  for (const [label, metadata, eventId] of [
    // Accepted and saved, with no game chosen.
    ['no date', {}, undefined],
    ['another date', { date: '2026-12-20' }, undefined],
    // As before: a date that agrees, or a game the caller named.
    ['the same date', { date: '2026-11-03' }, game.id],
    ['the same start', { eventTime: '2026-11-04T00:30:00.000Z' }, game.id],
    ['a listed game', { eventId: other.id }, other.id],
    ["the feed's id", { providerEventId: 'listed' }, other.id],
  ] as const) {
    const { pickRecord } = await processSubmission(
      {
        source: 'api',
        market: 'game_total',
        selection: 'Over 212.5',
        line: 212.5,
        odds: (odds -= 1),
        stakeUnits: 1,
        eventName: name,
        metadata: { distributionMode: 'track-only', sport: 'NBA', ...metadata },
      },
      repositories,
    );
    const saved = (await repositories.picks.findPickById(pickRecord.id))?.metadata as Record<string, unknown>;
    assert.equal(saved['eventId'], eventId, label);
    if (!eventId) assert.equal(saved['eventStartTime'], undefined, label);
  }
});

test('WORK-2026121511: a shadow submission keeps the name of a moneyline on part of a game', async () => {
  const repositories = createInMemoryRepositoryBundle();
  for (const market of ['1h_moneyline', 'moneyline']) {
    const { pick } = await processShadowSubmission(
      {
        source: 'model-driven',
        market,
        selection: 'Lakers',
        confidence: 0.7,
        eventName: 'Lakers vs Celtics',
        metadata: { sport: 'NBA' },
      },
      repositories,
    );
    const saved = await repositories.picks.findPickById(pick.id);
    assert.equal(saved?.market, market);
  }
});

test('WORK-2026122403: the same slip for another game day, player or team is a new pick; a same-day retry is not', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const slip = (metadata: Record<string, unknown>) => ({
    source: 'smart-form' as const,
    submittedBy: 'capper-a',
    market: 'player-prop',
    selection: 'River Tradewell Points O 20.5',
    line: 20.5,
    odds: -110,
    eventName: 'Celtics @ Heat',
    metadata: { distributionMode: 'track-only', date: '2026-12-24', participantId: 'player-1', teamId: 'team-celtics', ...metadata },
  });
  const first = await processSubmission(slip({}), repositories);
  const retry = await processSubmission(slip({}), repositories);
  assert.equal(retry.pick.id, first.pick.id, 'a double submit of the same slip is one pick');
  assert.equal(retry.duplicate, true);
  const laterGame = await processSubmission(slip({ date: '2027-01-02' }), repositories);
  assert.notEqual(laterGame.pick.id, first.pick.id, 'a later game day is a new pick');
  const afterTransfer = await processSubmission(slip({ teamId: 'team-heat' }), repositories);
  assert.notEqual(afterTransfer.pick.id, first.pick.id, 'another team is a new pick');
  const otherPlayer = await processSubmission(slip({ participantId: 'player-2' }), repositories);
  assert.notEqual(otherPlayer.pick.id, first.pick.id, 'another player with the same name is a new pick');
  // A hand-entered school has no team or event id, so the sport is all that tells its teams apart.
  const school = (sport: string) =>
    slip({ sport, participantId: null, teamId: null });
  const football = await processSubmission(school('NCAAF'), repositories);
  const basketball = await processSubmission(school('NCAAB'), repositories);
  assert.notEqual(basketball.pick.id, football.pick.id, 'the same school in another sport is a new pick');
  const footballRetry = await processSubmission(school('NCAAF'), repositories);
  assert.equal(footballRetry.pick.id, football.pick.id, 'a repeat in the same sport is one pick');
  // Without any occasion field the key keeps its earlier bytes.
  const bare = { ...slip({}), metadata: { distributionMode: 'track-only' } };
  assert.equal(
    computeSubmissionIdempotencyKey(bare),
    createHash('sha256').update([bare.source, bare.market, bare.selection, '20.5', '-110', bare.eventName,
      JSON.stringify({ submitter: 'capper-a', distributionMode: 'track-only' })].join('|')).digest('hex').slice(0, 32),
  );
});
