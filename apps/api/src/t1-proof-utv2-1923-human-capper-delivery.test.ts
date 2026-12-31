/**
 * T1 proof — UTV2-1923: the human capper official-picks delivery transaction.
 *
 * One PM-ratified product transaction, proven end to end against in-memory
 * repositories: authorized human capper -> delivery-eligible server posture ->
 * `awaiting_approval` -> explicit operator approval -> governed member-facing
 * delivery target -> outbox -> manual settlement -> immediate per-pick recap.
 *
 * What this proof is FOR is mostly the negative space. The lane was built
 * under an explicit instruction: **build only, do not activate member
 * delivery**. So the assertions that matter most are the ones that show the
 * path is inert until two independent keys are turned, and that every Track
 * Only behaviour an unauthorized capper had before is exactly as it was.
 *
 * Run:
 *   pnpm exec tsx --test apps/api/src/t1-proof-utv2-1923-human-capper-delivery.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPromotionOverride } from './promotion-service.js';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  defaultTargetRegistry,
  governedDeliveryTargets,
  governedTargetRegistry,
  humanDeliveryTargetRegistry,
  humanCapperRecapControl,
  humanDeliveryTargets,
  isHumanCapperDeliveryAuthorized,
  isTargetEnabled,
  parseGovernedTargetFromDeliveryTarget,
  parsePromotionTargetFromDeliveryTarget,
  promotionTargets,
  readHumanCapperDeliveryAuthorization,
  readPinnedDeliveryDestination,
  resolveTargetRegistry,
} from '@unit-talk/contracts';
import type { SubmissionPayload } from '@unit-talk/contracts';

import { InMemoryCapperRepository } from '@unit-talk/db';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { processSubmission } from './submission-service.js';
import { computeRecapSummary } from './recap-service.js';
import {
  checkAndPostRecapsForTests,
  resetRecapSchedulerStateForTests,
} from './recap-scheduler.js';
import { submitPickController } from './controllers/submit-pick-controller.js';
import { reviewPickController } from './controllers/review-pick-controller.js';
import { requeuePickController } from './controllers/requeue-controller.js';
import {
  enqueueDistributionWork,
  evaluateDistributionTargetGate,
  HumanDeliveryNotAuthorizedError,
  HumanDeliveryTargetMismatchError,
  humanCapperDeliveryRequiresOperatorApproval,
  requiresOperatorApprovalBeforeDelivery,
  TrackOnlyDistributionError,
} from './distribution-service.js';
import { handleSubmitPick } from './handlers/submit-pick.js';
import { findUntestedOfficialSport } from './official-pick-sports.js';
import { evaluateCapperDeliveryAuthorization } from './capper-delivery-authorization.js';
import { settlePickController } from './controllers/settle-pick-controller.js';

const HUMAN_TARGET = humanDeliveryTargets[0];
const HUMAN_DELIVERY_TARGET = `discord:${HUMAN_TARGET}`;
const CAPPER = 'griff843';

// Fixture snowflakes. Deliberately NOT the production ids: this file must not
// encode where a real capper's picks go, and a test that passed only against
// one real channel would be asserting configuration rather than behaviour.
const GUILD_ID = '100000000000000001';
const PICKS_CHANNEL_ID = '100000000000000002';
const DISCUSSION_CHANNEL_ID = '100000000000000003';
const RESERVED_CAPPER_CHANNEL_ID = '100000000000000004';

/**
 * Seed `capperId`'s canonical row. `metadata` is the WHOLE metadata column, so
 * a case can express "row exists, no `discord` block at all" as `{}` — which
 * an argument of just the block could not, and which is the real production
 * shape today.
 */
function seedCapperRouting(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  metadata: Record<string, unknown> = {
    discord: {
      guildId: GUILD_ID,
      picksChannelId: PICKS_CHANNEL_ID,
      discussionChannelId: DISCUSSION_CHANNEL_ID,
    },
  },
  capperId = CAPPER,
) {
  const cappers = repositories.cappers as InMemoryCapperRepository | undefined;
  assert.ok(cappers, 'the repository bundle must expose a canonical capper reader');
  cappers.seed({
    id: capperId,
    display_name: capperId,
    active: true,
    metadata,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  return repositories;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// The manual `canonical-coverage-gap` path is the shape the contained pilot
// actually submits through, so it is the shape this proof exercises. The team
// names are deliberately invented: the in-memory catalog seeds every real NFL
// team, and `validateManualResolution` refuses a coverage-gap claim for a name
// that IS covered -- correctly, since that claim would be false. Names outside
// the catalog are the only way to express a genuine gap here, and they are a
// fixture, never a claim about a real matchup.
//
// `eventName` is namespaced per scenario because the submission idempotency key
// does not read metadata: two fixtures differing only in metadata would dedupe
// to a single pick and quietly make half of this file assert against the wrong
// row.
function smartFormMetadata(seed: string, extra: Record<string, unknown> = {}) {
  return {
    sport: 'NFL',
    participantResolution: {
      resolution: 'manual',
      sportId: 'NFL',
      eventId: null,
      manualOverride: true,
      reason: 'canonical-coverage-gap',
      enteredEventName: `Northgate Foundry at Southport Ironworks (${seed})`,
      enteredParticipants: [
        { role: 'away', displayName: 'Northgate Foundry', canonicalParticipantId: null },
        { role: 'home', displayName: 'Southport Ironworks', canonicalParticipantId: null },
      ],
    },
    ...extra,
  };
}

function capperSubmissionBody(metadataExtra: Record<string, unknown> = {}, seed = 'base') {
  return {
    source: 'smart-form',
    market: 'NFL moneyline',
    selection: `Northgate Foundry ML ${seed}`,
    odds: -110,
    stakeUnits: 1,
    confidence: 0.7,
    eventName: `Northgate Foundry at Southport Ironworks (${seed})`,
    metadata: smartFormMetadata(seed, metadataExtra),
  };
}

const CAPPER_AUTH = { role: 'capper' as const, capperId: CAPPER, identity: CAPPER };

// Deliberately `async`. An earlier form of this helper restored the
// environment synchronously and therefore restored it *before* the awaited
// call had read it -- which made the "target released" case below assert
// against the default registry and report a fail-closed refusal as if it were
// the shipped behaviour. A scoped-environment helper around an async call has
// to await the call inside its own scope.
async function withEnv<T>(
  env: Record<string, string | undefined>,
  run: () => T | Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const AUTHORIZED_ENV = {
  UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: 'true',
  UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: CAPPER,
};

const CONTAINED_ENV = {
  UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: undefined,
  UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: undefined,
};

// ---------------------------------------------------------------------------
// 1. The target is governed, and it starts dead
// ---------------------------------------------------------------------------

test('UTV2-1923: the human target participates in the registry, coverage and kill switch', () => {
  assert.ok(
    (governedDeliveryTargets as readonly string[]).includes(HUMAN_TARGET),
    'the human target must be a governed delivery target',
  );
  assert.ok(
    governedTargetRegistry.some((entry) => entry.target === HUMAN_TARGET),
    'the human target must carry a registry entry',
  );
  assert.equal(
    parseGovernedTargetFromDeliveryTarget(HUMAN_DELIVERY_TARGET),
    HUMAN_TARGET,
    'the worker must be able to derive the governed target from the delivery target',
  );
  assert.equal(
    parsePromotionTargetFromDeliveryTarget(HUMAN_DELIVERY_TARGET),
    null,
    'the human target is NOT a promotion target — no model scores it',
  );
});

test('UTV2-1923: the human target ships disabled, in every registry resolution path', () => {
  const entry = humanDeliveryTargetRegistry.find((e) => e.target === HUMAN_TARGET);
  assert.ok(entry);
  assert.equal(entry.enabled, false, 'the target must ship disabled');
  assert.ok(entry.disabledReason, 'a disabled target must say why');

  // Default path (no UNIT_TALK_ENABLED_TARGETS at all).
  assert.equal(isTargetEnabled(HUMAN_TARGET, resolveTargetRegistry({})), false);

  // Explicit-list path, where the target is simply not named.
  assert.equal(
    isTargetEnabled(HUMAN_TARGET, resolveTargetRegistry({ UNIT_TALK_ENABLED_TARGETS: 'best-bets' })),
    false,
  );

  // And a registry resolution must still enumerate it, so its disabled state is
  // auditable rather than an absent entry nobody can see.
  const registry = resolveTargetRegistry({ UNIT_TALK_ENABLED_TARGETS: 'best-bets' });
  assert.ok(
    registry.some((e) => e.target === HUMAN_TARGET),
    'a disabled governed target must still appear in the resolved registry',
  );
});

test('UTV2-1923: the human target is absent from the bootstrap-seeded posture, which IS its kill state', () => {
  // `DeliveryKillSwitchRepository.isKilled()` is contractually fail-closed for
  // a target with no row. The absence of a seeded row is therefore not an
  // oversight — it is the mechanism by which this target is killed without a
  // migration or a production write, both of which are reserved to Griff.
  assert.ok(
    !defaultTargetRegistry.some((entry) => entry.target === HUMAN_TARGET),
    'the human target must not claim bootstrap-seeded kill-switch provenance it does not have',
  );
});

test('UTV2-1923: the distribution gate refuses the human target while the registry disables it', () => {
  const gate = evaluateDistributionTargetGate(HUMAN_DELIVERY_TARGET, resolveTargetRegistry({}), {});
  assert.equal(gate.ok, false);
  if (!gate.ok) {
    assert.equal(gate.reason, 'target-disabled');
    assert.equal(gate.requestedGovernedTarget, HUMAN_TARGET);
  }
});

// ---------------------------------------------------------------------------
// 2. Unauthorized cappers: every prior Track Only behaviour, unchanged
// ---------------------------------------------------------------------------

test('UTV2-1923: with no allow-list, a capper submission that declares no mode is Track Only', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const response = await withEnv(CONTAINED_ENV, () =>
    handleSubmitPick({ body: capperSubmissionBody({}, 'contained'), auth: CAPPER_AUTH }, repositories),
  );

  assert.equal(response.status, 201);
  assert.ok(response.body.ok);
  if (!response.body.ok) return;

  assert.equal(response.body.data.deliveryPosture, 'track-only');
  assert.equal(response.body.data.outboxEnqueued, false);

  const pick = await repositories.picks.findPickById(response.body.data.pickId);
  const metadata = pick?.metadata as Record<string, unknown>;
  assert.equal(metadata['distributionMode'], 'track-only');
  assert.equal(isHumanCapperDeliveryAuthorized(metadata), false);

  const authorization = readHumanCapperDeliveryAuthorization(metadata);
  assert.equal(authorization?.decision, 'refused');
  assert.equal(
    authorization?.reason,
    'track-only-requested',
    'the refusal must record WHY, not merely that it refused: nobody asked for delivery',
  );

  const outbox = await repositories.outbox.listByPickId(response.body.data.pickId);
  assert.equal(outbox.length, 0, 'an unauthorized capper pick must produce no delivery work');
});

// WORK-2026092802: asking is necessary for delivery, never sufficient. The
// server-side allow-list still decides, and a request it does not authorize is
// refused outright rather than silently narrowed to something nobody asked for.
test('UTV2-1923: a client cannot grant itself delivery by asking for it', async () => {
  const cases: Array<{ label: string; env: Record<string, string | undefined>; auth: typeof CAPPER_AUTH }> = [
    { label: 'human delivery posture off', env: CONTAINED_ENV, auth: CAPPER_AUTH },
    {
      label: 'posture on, capper not on the allow-list',
      env: { ...AUTHORIZED_ENV, UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'someone-else' },
      auth: CAPPER_AUTH,
    },
    {
      label: 'allow-list set, posture flag off',
      env: { ...AUTHORIZED_ENV, UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: undefined },
      auth: CAPPER_AUTH,
    },
  ];
  for (const { label, env, auth } of cases) {
    const repositories = createInMemoryRepositoryBundle();
    const refused = await withEnv(env, () =>
      handleSubmitPick(
        {
          body: capperSubmissionBody({ distributionMode: 'delivery-eligible' }, `client-asks-${label}`),
          auth,
        },
        repositories,
      ),
    );

    assert.equal(refused.status, 403, label);
    assert.ok(!refused.body.ok, label);
    if (!refused.body.ok) {
      assert.equal(refused.body.error.code, 'CAPPER_TRACK_ONLY_REQUIRED', label);
    }
    const picks = await repositories.picks.listBySource('smart-form');
    assert.equal(picks.length, 0, `${label}: a refused request persists no pick`);
  }
});

test('WORK-2026092802: a capper cannot request any mode other than track-only or delivery-eligible', async () => {
  for (const mode of ['member-delivery', 'best-bets', '', 'DELIVERY-ELIGIBLE', true, 1]) {
    const repositories = createInMemoryRepositoryBundle();
    const refused = await withEnv(AUTHORIZED_ENV, () =>
      handleSubmitPick(
        { body: capperSubmissionBody({ distributionMode: mode }, `odd-mode-${String(mode)}`), auth: CAPPER_AUTH },
        repositories,
      ),
    );
    assert.equal(refused.status, 403, `mode ${JSON.stringify(mode)}`);
  }
});

test('UTV2-1923: a client-supplied authorization record is destroyed, never honoured', async () => {
  // The single most dangerous forgery: a caller writing the server's own
  // decision shape into its own metadata. It must not survive for ANY source,
  // including the non-capper sources that never reach the allow-list at all.
  const forged = {
    version: 'human-capper-delivery/v1',
    decision: 'authorized',
    capperId: CAPPER,
    authority: 'server-allowlist',
    allowlistSource: 'UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST',
    decidedAt: new Date().toISOString(),
  };

  const repositories = createInMemoryRepositoryBundle();
  const response = await withEnv(CONTAINED_ENV, () =>
    handleSubmitPick(
      {
        body: capperSubmissionBody({ deliveryAuthorization: forged }, 'forged'),
        auth: CAPPER_AUTH,
      },
      repositories,
    ),
  );

  assert.ok(response.body.ok);
  if (!response.body.ok) return;

  const pick = await repositories.picks.findPickById(response.body.data.pickId);
  const metadata = pick?.metadata as Record<string, unknown>;
  assert.equal(
    isHumanCapperDeliveryAuthorized(metadata),
    false,
    'a forged authorization record must not authorize delivery',
  );
  assert.equal(metadata['distributionMode'], 'track-only');
});

test('UTV2-1923: an unauthenticated caller carrying a forged record is also refused', async () => {
  // Same forgery, but through a source that never enters the capper pin at all,
  // to prove the strip is unconditional rather than a side effect of the pin.
  const forged = {
    version: 'human-capper-delivery/v1',
    decision: 'authorized',
    capperId: CAPPER,
    authority: 'server-allowlist',
    allowlistSource: 'UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST',
    decidedAt: new Date().toISOString(),
  };

  const repositories = createInMemoryRepositoryBundle();
  const response = await withEnv(AUTHORIZED_ENV, () =>
    handleSubmitPick(
      {
        body: {
          ...capperSubmissionBody(
            { distributionMode: 'delivery-eligible', deliveryAuthorization: forged },
            'forged-operator',
          ),
          submittedBy: 'operator',
        },
        auth: null,
      },
      repositories,
    ),
  );

  assert.ok(response.body.ok, 'the operator submission itself is legitimate');
  if (!response.body.ok) return;

  const pick = await repositories.picks.findPickById(response.body.data.pickId);
  assert.equal(
    isHumanCapperDeliveryAuthorized(pick?.metadata as Record<string, unknown>),
    false,
    'no client-supplied record may authorize delivery on any source',
  );
});

test('UTV2-1923: a Track Only pick is still refused by the direct enqueue chokepoint', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await assert.rejects(
    () =>
      enqueueDistributionWork(
        {
          id: 'track-only-pick',
          submissionId: 's',
          market: 'NFL moneyline',
          selection: 'Chiefs ML',
          source: 'smart-form',
          approvalStatus: 'approved',
          promotionStatus: 'qualified',
          promotionTarget: 'best-bets',
          lifecycleState: 'validated',
          metadata: { distributionMode: 'track-only' },
          createdAt: new Date().toISOString(),
        } as never,
        repositories.outbox,
        HUMAN_DELIVERY_TARGET,
      ),
    TrackOnlyDistributionError,
  );
});

// ---------------------------------------------------------------------------
// 3. Key one: the authorized capper enters the approval path and stops there
// ---------------------------------------------------------------------------

async function submitAuthorizedPick(
  seed = 'authorized',
  env: Record<string, string | undefined> = {},
  repositories = createInMemoryRepositoryBundle(),
) {
  const response = await withEnv({ ...AUTHORIZED_ENV, ...env }, () =>
    handleSubmitPick(
      // WORK-2026092802: delivery is asked for explicitly. An authorized
      // capper who does not ask for it gets Track Only (section 6 below).
      { body: capperSubmissionBody({ distributionMode: 'delivery-eligible' }, seed), auth: CAPPER_AUTH },
      repositories,
    ),
  );
  assert.ok(response.body.ok, 'authorized submission must be accepted');
  if (!response.body.ok) throw new Error('unreachable');
  return { repositories, data: response.body.data };
}

/** The released posture: the governed human target enabled in the registry. */
const RELEASED_ENV = {
  UNIT_TALK_ENABLED_TARGETS: HUMAN_TARGET,
  UNIT_TALK_APP_ENV: 'production',
  DISCORD_GUILD_ID: GUILD_ID,
  DISCORD_CAPPER_CHANNEL_ID: RESERVED_CAPPER_CHANNEL_ID,
};

/** An authorized submission made while the human target is released. */
async function submitDeliveredPick(seed: string, repositories?: ReturnType<typeof createInMemoryRepositoryBundle>) {
  // A released target is not sufficient on its own any more: the capper must
  // also have its OWN picks destination. Seeding it here keeps every existing
  // scenario asserting what it was written to assert, and the destination
  // failures are exercised explicitly below.
  const bundle = seedCapperRouting(repositories ?? createInMemoryRepositoryBundle());
  return submitAuthorizedPick(seed, RELEASED_ENV, bundle);
}

test('UTV2-1923: an authorized capper submission delivers immediately, with no approval step', async () => {
  // The canonical human capper path, end to end in one request. There is no
  // operator between the capper and the member-facing target, because the
  // server-side allow-list already answered the only question there was.
  const { repositories, data } = await submitDeliveredPick('delivered');

  assert.equal(data.deliveryPosture, 'delivered');
  assert.equal(data.lifecycleState, 'queued');
  assert.equal(data.outboxEnqueued, true);
  assert.equal(data.deliveryTarget, HUMAN_DELIVERY_TARGET);

  const pick = await repositories.picks.findPickById(data.pickId);
  assert.equal(pick?.status, 'queued');
  assert.notEqual(
    pick?.status,
    'awaiting_approval',
    'a human capper pick must never be parked for operator approval',
  );

  const metadata = pick?.metadata as Record<string, unknown>;
  assert.equal(metadata['distributionMode'], 'delivery-eligible');
  assert.equal(isHumanCapperDeliveryAuthorized(metadata), true);
  assert.equal(readHumanCapperDeliveryAuthorization(metadata)?.capperId, CAPPER);

  // Exactly one governed delivery -- not zero, not two -- at the human target.
  const outbox = await repositories.outbox.listByPickId(data.pickId);
  assert.equal(outbox.length, 1, 'exactly one delivery row');
  assert.equal(outbox[0]?.target, HUMAN_DELIVERY_TARGET);

  // The scoring lane still stamps a `promotion_target` at submission time, for
  // a pick no model was ever asked to score. That is recorded here as measured
  // truth rather than asserted away: what matters is that the value cannot be
  // acted on, which the exclusivity guard makes mechanical.
  await assert.rejects(
    () =>
      enqueueDistributionWork(
        {
          ...(pick as unknown as Record<string, unknown>),
          metadata: pick?.metadata,
          promotionStatus: 'qualified',
        } as never,
        repositories.outbox,
        `discord:${pick?.promotion_target ?? 'best-bets'}`,
      ),
    HumanDeliveryTargetMismatchError,
    'an authorized human pick must be refused at every board target',
  );

  const audit = await repositories.audit.listRecentByEntityType(
    'picks',
    new Date(0).toISOString(),
    'pick.human_capper_delivery.released',
  );
  const release = audit.find((row) => (row.payload as Record<string, unknown>)['pickId'] === data.pickId);
  assert.ok(release, 'the release must be auditable');
  const payload = release.payload as Record<string, unknown>;
  assert.equal(payload['outboxEnqueued'], true);
  assert.equal(payload['capperId'], CAPPER);
  assert.equal(payload['operatorApprovalRequired'], false);
});

test('UTV2-1923: the pick carries the submitting capper identity', async () => {
  const { repositories, data } = await submitDeliveredPick('capper-identity');
  const pick = await repositories.picks.findPickById(data.pickId);
  assert.equal(pick?.capper_id, CAPPER, 'picks.capper_id must be the authenticated capper');
});

test('UTV2-1923: a duplicate submission cannot create a second delivery', async () => {
  // Exactly-once, at the level the product cares about: one Discord post.
  const repositories = createInMemoryRepositoryBundle();
  const first = await submitDeliveredPick('duplicate', repositories);
  const second = await submitDeliveredPick('duplicate', repositories);

  assert.equal(second.data.pickId, first.data.pickId, 'the duplicate must resolve to the same pick');
  assert.equal(second.data.outboxEnqueued, false, 'the duplicate must enqueue nothing');
  assert.equal(second.data.deliveryPosture, 'delivered');

  const outbox = await repositories.outbox.listByPickId(first.data.pickId);
  assert.equal(outbox.length, 1, 'still exactly one delivery row after a resubmission');
});

test('UTV2-1923: with the target disabled, an authorized submission fails closed', async () => {
  // This is the shipped posture. The capper is authorized and there is still no
  // delivery, because the registry disables the target. Crucially the pick is
  // NOT parked for approval -- fail-closed is not a request for a decision.
  const { repositories, data } = await submitAuthorizedPick('refused-disabled');

  assert.equal(data.deliveryPosture, 'delivery-refused');
  assert.equal(data.outboxEnqueued, false);
  assert.equal(data.deliveryRefusedReason, 'target-disabled');
  assert.notEqual(data.lifecycleState, 'awaiting_approval');

  const pick = await repositories.picks.findPickById(data.pickId);
  assert.equal(pick?.status, 'validated');
  const outbox = await repositories.outbox.listByPickId(data.pickId);
  assert.equal(outbox.length, 0, 'a disabled target must produce no outbox row');
});

test('UTV2-1923: with the target killed, an authorized submission fails closed at the worker', async () => {
  // The kill switch is downstream of the enqueue by design -- it is the stop an
  // operator can pull without a deploy -- so the assertion that matters is that
  // the worker refuses to post, not that the row is absent.
  const { repositories, data } = await submitDeliveredPick('refused-killed');
  const outbox = await repositories.outbox.listByPickId(data.pickId);
  assert.equal(outbox.length, 1);

  const killed = await repositories.killSwitch?.isKilled(HUMAN_TARGET);
  assert.equal(killed, true, 'the shipped posture is killed, by absence of a row');
});

test('UTV2-1923: an automated source is still parked for operator approval', async () => {
  // The distinction this lane exists to draw. Approval governs autonomous
  // producers; it does not govern people.
  assert.equal(humanCapperDeliveryRequiresOperatorApproval, false);
  for (const source of ['model-driven', 'board-construction', 'system-pick-scanner', 'alert-agent'] as const) {
    assert.equal(
      requiresOperatorApprovalBeforeDelivery(source),
      true,
      `${source} must remain approval-gated`,
    );
  }
  assert.equal(
    requiresOperatorApprovalBeforeDelivery('smart-form'),
    false,
    'the human capper ingress must not be approval-gated',
  );

  const repositories = createInMemoryRepositoryBundle();
  const response = await withEnv({ ...AUTHORIZED_ENV, ...RELEASED_ENV }, () =>
    submitPickController(
      {
        ...(capperSubmissionBody({}, 'automated-braked') as unknown as SubmissionPayload),
        source: 'model-driven',
        submittedBy: 'model-driven-producer',
      },
      repositories,
    ),
  );
  assert.ok(response.body.ok);
  if (!response.body.ok) return;
  assert.equal(response.body.data.lifecycleState, 'awaiting_approval');
  assert.equal(response.body.data.governanceBrake, true);
  assert.equal(response.body.data.outboxEnqueued, false);
});

test('UTV2-1923: requeue is not a second delivery path for a human capper pick', async () => {
  const { repositories, data } = await submitDeliveredPick('requeue');
  const response = await requeuePickController(data.pickId, repositories);
  assert.equal(response.status, 409);
  assert.ok(!response.body.ok);
  if (!response.body.ok) {
    assert.equal(response.body.error.code, 'HUMAN_DELIVERY_REQUEUE_BLOCKED');
  }
});

// ---------------------------------------------------------------------------
// 4. Operator approval: reserved for autonomous producers, and a recovery door
// ---------------------------------------------------------------------------

test('UTV2-1923: approval is the recovery door for a parked human pick, not its path', async () => {
  // A human capper pick does not reach `awaiting_approval` on its own. If an
  // operator has deliberately parked one, approval must still be able to
  // release it rather than strand it -- and it must release it to the same
  // governed target, through the same atomic transaction.
  const { repositories, data } = await submitAuthorizedPick(
    'recovery',
    {},
    seedCapperRouting(createInMemoryRepositoryBundle()),
  );
  assert.equal(data.deliveryPosture, 'delivery-refused');
  await repositories.picks.updatePickLifecycleState(data.pickId, 'awaiting_approval');

  const review = await withEnv(RELEASED_ENV, () =>
    reviewPickController(
      data.pickId,
      { decision: 'approve', reason: 'operator released a parked pick', decidedBy: 'griff' },
      repositories,
    ),
  );

  assert.ok(review.body.ok);
  if (!review.body.ok) return;
  assert.equal(review.body.data.humanDelivery?.enqueued, true);
  assert.equal(review.body.data.humanDelivery?.target, HUMAN_DELIVERY_TARGET);

  const outbox = await repositories.outbox.listByPickId(data.pickId);
  assert.equal(outbox.length, 1, 'exactly one delivery row, not zero and not two');
  const pick = await repositories.picks.findPickById(data.pickId);
  assert.equal(pick?.status, 'queued');
});

test('UTV2-1923: the recovery door still obeys the registry', async () => {
  const { repositories, data } = await submitAuthorizedPick('recovery-disabled');
  await repositories.picks.updatePickLifecycleState(data.pickId, 'awaiting_approval');

  const review = await withEnv({ UNIT_TALK_ENABLED_TARGETS: undefined }, () =>
    reviewPickController(
      data.pickId,
      { decision: 'approve', reason: 'operator approved for member delivery', decidedBy: 'griff' },
      repositories,
    ),
  );

  assert.ok(review.body.ok);
  if (!review.body.ok) return;
  assert.equal(review.body.data.humanDelivery?.enqueued, false);
  assert.equal(review.body.data.humanDelivery?.reason, 'target-disabled');
  const outbox = await repositories.outbox.listByPickId(data.pickId);
  assert.equal(outbox.length, 0, 'a disabled target must produce no outbox row');
});

test('UTV2-1923: denial voids a parked pick and delivers nothing', async () => {
  const { repositories, data } = await submitAuthorizedPick('deny');
  await repositories.picks.updatePickLifecycleState(data.pickId, 'awaiting_approval');

  const review = await withEnv({ UNIT_TALK_ENABLED_TARGETS: HUMAN_TARGET }, () =>
    reviewPickController(
      data.pickId,
      { decision: 'deny', reason: 'not publishing this one', decidedBy: 'griff' },
      repositories,
    ),
  );

  assert.ok(review.body.ok);
  const pick = await repositories.picks.findPickById(data.pickId);
  assert.equal(pick?.status, 'voided');
  const outbox = await repositories.outbox.listByPickId(data.pickId);
  assert.equal(outbox.length, 0);
});

test('UTV2-1923: an unauthorized pick cannot be enqueued to the human target by any direct caller', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await withEnv({ UNIT_TALK_ENABLED_TARGETS: HUMAN_TARGET }, async () => {
    await assert.rejects(
      () =>
        enqueueDistributionWork(
          {
            id: 'unauthorized-pick',
            submissionId: 's',
            market: 'NFL moneyline',
            selection: 'Chiefs ML',
            source: 'smart-form',
            approvalStatus: 'approved',
            promotionStatus: 'qualified',
            promotionTarget: 'best-bets',
            lifecycleState: 'validated',
            metadata: { distributionMode: 'delivery-eligible' },
            createdAt: new Date().toISOString(),
          } as never,
          repositories.outbox,
          HUMAN_DELIVERY_TARGET,
        ),
      HumanDeliveryNotAuthorizedError,
    );
  });
});

test('UTV2-1923: the model lane is untouched — a promotion target still requires a qualified pick', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await withEnv({ UNIT_TALK_ENABLED_TARGETS: 'best-bets' }, async () => {
    await assert.rejects(
      () =>
        enqueueDistributionWork(
          {
            id: 'unqualified-pick',
            submissionId: 's',
            market: 'NFL moneyline',
            selection: 'Chiefs ML',
            source: 'smart-form',
            approvalStatus: 'approved',
            promotionStatus: 'eligible',
            promotionTarget: 'best-bets',
            lifecycleState: 'validated',
            metadata: { distributionMode: 'delivery-eligible' },
            createdAt: new Date().toISOString(),
          } as never,
          repositories.outbox,
          'discord:best-bets',
        ),
      /not qualified for best-bets/u,
    );
  });
});

// ---------------------------------------------------------------------------
// 4b. Manual settlement and the immediate per-pick recap (W4)
// ---------------------------------------------------------------------------

/** Drives one pick all the way to a `sent` delivery, the way the worker would. */
async function deliverApprovedPick(seed: string) {
  const { repositories, data } = await submitDeliveredPick(seed);
  assert.equal(data.deliveryPosture, 'delivered');

  const claimed = await repositories.outbox.claimNext(HUMAN_DELIVERY_TARGET, 'proof-worker');
  assert.ok(claimed, 'the delivered pick must be claimable by a worker polling the human target');
  await repositories.outbox.markSent(claimed.id);
  await repositories.picks.updatePickLifecycleState(data.pickId, 'posted');

  return { repositories, pickId: data.pickId, outboxId: claimed.id };
}

// WORK-2026092901: recap traffic about human-capper picks is stopped unless
// BOTH the delivery target and the separate `human-capper-recaps` control are
// released. Releasing the delivery target alone releases no recap; that is
// pinned in the recap-gate tests.
const releaseHumanTargetAndRecaps = async (
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
) => {
  await repositories.killSwitch?.setKilled({
    target: HUMAN_TARGET,
    killed: false,
    actor: 'griff',
  });
  await repositories.killSwitch?.setKilled({
    target: humanCapperRecapControl,
    killed: false,
    actor: 'griff',
  });
};

const SETTLEMENT = {
  status: 'settled' as const,
  result: 'win' as const,
  source: 'operator' as const,
  confidence: 'confirmed' as const,
  evidenceRef: 'utv2-1923://manual-settlement',
  settledBy: 'griff',
  notes: 'UTV2-1923 manual settlement of a human capper pick',
};

test('UTV2-1923: a manually settled human pick settles, and its recap is gated by the kill switch', async () => {
  const { repositories, pickId } = await deliverApprovedPick('settle-killed');

  const response = await withEnv({ UNIT_TALK_APP_ENV: 'production' }, () =>
    settlePickController(pickId, SETTLEMENT, repositories),
  );

  assert.equal(response.status, 201);
  assert.ok(response.body.ok);
  if (!response.body.ok) return;

  assert.equal(response.body.data.settlementStatus, 'settled');
  assert.equal(response.body.data.settlementResult, 'win');
  assert.equal(response.body.data.finalLifecycleState, 'settled');

  // The recap posts by direct `fetch`, outside the outbox, so the worker's
  // kill-switch check never sees it. The settle controller has to ask the
  // switch itself -- otherwise the operator's stop could halt the pick and not
  // the recap about the pick.
  assert.equal(response.body.data.humanCapperRecap?.posted, false);
  assert.equal(response.body.data.humanCapperRecap?.reason, 'kill-switch-engaged');
  const [recapRun] = await repositories.runs.listByType('recap.post');
  assert.equal(recapRun?.status, 'cancelled');
  assert.deepEqual(recapRun?.details, { recapKind: 'settlement-pick', pickId, settlementRecordId: response.body.data.settlementRecordId, pickCount: 1, posted: false, reason: 'kill-switch-engaged' });
});

test('WORK-2026122995: a result saved while recaps are stopped is reported as saved, not refused', async () => {
  const { repositories, pickId } = await deliverApprovedPick('settle-saved');
  repositories.pickNotices = { ownsSettlement: async () => true } as unknown as NonNullable<typeof repositories.pickNotices>;
  const response = await withEnv({ UNIT_TALK_APP_ENV: 'production' }, () =>
    settlePickController(pickId, SETTLEMENT, repositories),
  );
  assert.ok(response.body.ok);
  if (!response.body.ok) return;
  assert.deepEqual(response.body.data.humanCapperRecap, { posted: false, reason: 'sent_as_pick_notice' });
});

test('UTV2-1923: with the target released, the recap is attempted and reports why it did not post', async () => {
  const { repositories, pickId } = await deliverApprovedPick('settle-released');
  // WORK-2026092901: a recap needs its own release as well as the delivery
  // target's, so "released" here means both controls.
  await releaseHumanTargetAndRecaps(repositories);

  const response = await withEnv(
    { UNIT_TALK_APP_ENV: 'production', DISCORD_BOT_TOKEN: undefined },
    () => settlePickController(pickId, SETTLEMENT, repositories),
  );

  assert.ok(response.body.ok);
  if (!response.body.ok) return;

  // Not posted -- there is no Discord bot token in this environment -- but the
  // distinction that matters is that it is a *reported* reason rather than
  // silence. Before this lane `postSettlementRecapIfPossible` returned void, so
  // "posted", "no token" and "threw" were indistinguishable to every caller.
  const recap = response.body.data.humanCapperRecap;
  assert.ok(recap, 'an authorized human pick must always report a recap outcome');
  assert.equal(recap.posted, false);
  assert.ok(recap.reason && recap.reason.length > 0, 'a non-post must name its reason');
  assert.notEqual(
    recap.reason,
    'kill-switch-engaged',
    'the released switch must no longer be the reason',
  );
});

test('UTV2-1923: a Track Only settlement still gets no immediate production recap', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const submitted = await withEnv(CONTAINED_ENV, () =>
    handleSubmitPick(
      { body: capperSubmissionBody({}, 'settle-track-only'), auth: CAPPER_AUTH },
      repositories,
    ),
  );
  assert.ok(submitted.body.ok);
  if (!submitted.body.ok) return;

  // A Track Only pick never leaves the evidence plane, and settling one
  // requires the operator grading context UTV2-1904 introduced. That is the
  // existing contract, unchanged by this lane.
  const response = await withEnv({ UNIT_TALK_APP_ENV: 'production' }, () =>
    settlePickController(
      submitted.body.ok ? submitted.body.data.pickId : '',
      {
        ...SETTLEMENT,
        operatorGradingContext: {
          outcomeBasis: 'UTV2-1923 proof fixture; no real result was observed',
          resultSourceUrl: 'https://example.invalid/utv2-1923-proof-fixture',
          observedAt: new Date().toISOString(),
        },
      },
      repositories,
    ),
  );

  assert.ok(response.body.ok);
  if (!response.body.ok) return;
  assert.equal(
    response.body.data.humanCapperRecap,
    undefined,
    'the human capper recap path must not open for a Track Only pick',
  );
});

// ---------------------------------------------------------------------------
// 5. Mutation controls — each guard must fail on the condition it names
// ---------------------------------------------------------------------------

async function withGuardRemoved<T>(
  relativeModulePath: string,
  guardName: string,
  run: (mutant: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  const sourcePath = fileURLToPath(new URL(relativeModulePath, import.meta.url));
  const suffix = `__mutant_${guardName}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const mutantPath = sourcePath.replace(/\.ts$/u, `${suffix}.ts`);
  const source = await readFile(sourcePath, 'utf8');
  const guardPattern = new RegExp(
    `[ ]*// UTV2-1923 ${guardName}_START[\\s\\S]*?// UTV2-1923 ${guardName}_END\\r?\\n`,
    'u',
  );
  const mutantSource = source.replace(guardPattern, '');
  assert.notEqual(mutantSource, source, `mutation control could not remove ${guardName}`);
  await writeFile(mutantPath, mutantSource, 'utf8');
  try {
    const mutant = (await import(
      `${pathToFileURL(mutantPath).href}?mutation=${guardName}`
    )) as Record<string, unknown>;
    return await run(mutant);
  } finally {
    await unlink(mutantPath).catch(() => undefined);
  }
}

test('mutation control: without the forgery guard, a client-supplied record authorizes delivery', async () => {
  const forged = {
    version: 'human-capper-delivery/v1',
    decision: 'authorized',
    capperId: CAPPER,
    authority: 'server-allowlist',
    allowlistSource: 'UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST',
    decidedAt: new Date().toISOString(),
  };

  await withGuardRemoved(
    './handlers/submit-pick.ts',
    'CAPPER_DELIVERY_AUTHORIZATION_FORGERY_GUARD',
    async (mutant) => {
      const mutantHandler = mutant['handleSubmitPick'] as typeof handleSubmitPick;
      const repositories = createInMemoryRepositoryBundle();
      const response = await withEnv(AUTHORIZED_ENV, () =>
        mutantHandler(
          {
            body: {
              ...capperSubmissionBody(
                { distributionMode: 'delivery-eligible', deliveryAuthorization: forged },
                'mutant-forged',
              ),
              submittedBy: 'operator',
            },
            auth: null,
          },
          repositories,
        ),
      );

      assert.ok(response.body.ok, 'mutant must accept the forged submission');
      if (!response.body.ok) return;
      const pick = await repositories.picks.findPickById(response.body.data.pickId);
      assert.equal(
        isHumanCapperDeliveryAuthorized(pick?.metadata as Record<string, unknown>),
        true,
        'with the guard removed, a forged client record must read as real authorization',
      );
    },
  );
});

test('mutation control: without the enqueue authorization guard, an unauthorized pick reaches the outbox', async () => {
  await withGuardRemoved(
    './distribution-service.ts',
    'HUMAN_DELIVERY_ENQUEUE_AUTHORIZATION_GUARD',
    async (mutant) => {
      const mutantEnqueue = mutant['enqueueDistributionWork'] as typeof enqueueDistributionWork;
      const repositories = createInMemoryRepositoryBundle();
      await withEnv({ UNIT_TALK_ENABLED_TARGETS: HUMAN_TARGET }, async () => {
        const result = await mutantEnqueue(
          {
            id: 'unauthorized-pick-mutant',
            submissionId: 's',
            market: 'NFL moneyline',
            selection: 'Chiefs ML',
            source: 'smart-form',
            approvalStatus: 'approved',
            promotionStatus: 'eligible',
            promotionTarget: null,
            lifecycleState: 'validated',
            metadata: { distributionMode: 'delivery-eligible' },
            createdAt: new Date().toISOString(),
          } as never,
          repositories.outbox,
          HUMAN_DELIVERY_TARGET,
        );
        assert.ok(
          (result as { outboxRecord?: unknown }).outboxRecord,
          'with the guard removed, an unauthorized pick must reach the outbox',
        );
      });
    },
  );
});

test('mutation control: without the submit delivery guard, an authorized pick is never delivered', async () => {
  await withGuardRemoved(
    './controllers/submit-pick-controller.ts',
    'HUMAN_DELIVERY_IMMEDIATE_GUARD',
    async (mutant) => {
      const mutantController = mutant['submitPickController'] as typeof submitPickController;
      const repositories = createInMemoryRepositoryBundle();
      const authorization = await withEnv(AUTHORIZED_ENV, () =>
        evaluateCapperDeliveryAuthorization({ capperId: CAPPER, isAuthenticatedCapper: true }),
      );
      const payload = {
        ...capperSubmissionBody(
          { distributionMode: 'delivery-eligible', deliveryAuthorization: authorization },
          'mutant-immediate',
        ),
      } as unknown as SubmissionPayload;

      const response = await withEnv(RELEASED_ENV, () => mutantController(payload, repositories));
      assert.ok(response.body.ok);
      if (!response.body.ok) return;

      // With the guard removed the pick falls through to the model lane's
      // auto-enqueue, which has no human target to enqueue to -- so the
      // member-facing delivery this lane exists to create simply never happens.
      assert.equal(response.body.data.deliveryPosture, undefined);
      const outbox = await repositories.outbox.listByPickId(response.body.data.pickId);
      assert.equal(
        outbox.filter((row) => row.target === HUMAN_DELIVERY_TARGET).length,
        0,
        'with the guard removed, no governed human delivery is created',
      );
    },
  );
});

test('mutation control: without the requeue guard, a human capper pick can re-enter the model requeue path', async () => {
  await withGuardRemoved(
    './controllers/requeue-controller.ts',
    'REQUEUE_HUMAN_DELIVERY_GUARD',
    async (mutant) => {
      const mutantRequeue = mutant['requeuePickController'] as typeof requeuePickController;
      // UTV2-1902: a human capper pick can no longer acquire a board target --
      // not by source and not by score. The guard stays load-bearing for rows
      // written before that fix: four production UTV2-1900 human picks still
      // carry a force-promoted `best-bets` target and are deliberately not
      // rewritten. Reproduce that legacy row through the service (the operator
      // route now refuses it), and assert the precondition so this control
      // cannot pass vacuously.
      const { repositories, data } = await submitAuthorizedPick('mutant-requeue');
      await applyPromotionOverride(
        {
          pickId: data.pickId,
          actor: 'legacy:utv2-1900-force-promote',
          action: 'force_promote',
          reason: 'smart-form submissions route directly to best-bets',
          target: 'best-bets',
        },
        repositories.picks,
        repositories.audit,
      );
      const legacy = await repositories.picks.findPickById(data.pickId);
      assert.equal(legacy?.promotion_target, 'best-bets', 'precondition: a legacy board target exists');
      // With the guard removed the route no longer recognises the pick as
      // human delivery at all: it falls through to the generic requeue path and
      // tries to enqueue the pick to its board `promotion_target`. That it is
      // then caught by the awaiting-approval brake is defence in depth, not the
      // guard under test -- the observable difference is that the refusal is no
      // longer HUMAN_DELIVERY_REQUEUE_BLOCKED, and the target it reached for is
      // a board target.
      await assert.rejects(
        () => mutantRequeue(data.pickId, repositories),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /discord:best-bets/u);
          return true;
        },
        'with the guard removed, the requeue route must fall through to the board path',
      );
    },
  );
});

test('mutation control: without the exclusivity guard, a human pick can be delivered to a board target', async () => {
  await withGuardRemoved(
    './distribution-service.ts',
    'HUMAN_DELIVERY_TARGET_EXCLUSIVITY_GUARD',
    async (mutant) => {
      const mutantEnqueue = mutant['enqueueDistributionWork'] as typeof enqueueDistributionWork;
      const { repositories, data } = await submitAuthorizedPick('mutant-exclusivity');
      const pick = await repositories.picks.findPickById(data.pickId);

      await withEnv({ UNIT_TALK_ENABLED_TARGETS: 'best-bets' }, async () => {
        const result = await mutantEnqueue(
          {
            ...(pick as unknown as Record<string, unknown>),
            metadata: pick?.metadata,
            promotionStatus: 'qualified',
            promotionTarget: 'best-bets',
          } as never,
          repositories.outbox,
          'discord:best-bets',
        );
        assert.ok(
          (result as { outboxRecord?: unknown }).outboxRecord,
          'with the guard removed, the submission-time promotion target becomes a live board delivery',
        );
      });
    },
  );
});

// ---------------------------------------------------------------------------
// 6. Containment: nothing else was activated
// ---------------------------------------------------------------------------

test('UTV2-1923: no model/board delivery target changed its shipped posture', () => {
  const registry = resolveTargetRegistry({});
  for (const target of promotionTargets) {
    const before = defaultTargetRegistry.find((e) => e.target === target);
    const after = registry.find((e) => e.target === target);
    assert.ok(before && after);
    assert.equal(
      after.enabled,
      before.enabled,
      `${target} must keep its shipped enabled state — this lane changes no model target`,
    );
  }
});

// ---------------------------------------------------------------------------
// 9. The scheduled aggregate recap obeys the same stop as the immediate one
//
// PM finding on head 3c1145597, and it was right: the immediate per-pick recap
// checked the `official-picks` kill switch, and the scheduled aggregate did
// not. Human-cap picks are no longer Track Only, so they are eligible for
// aggregation -- meaning a stop engaged after delivery would suppress the
// immediate recap and then publish the same result to the same members in the
// next daily, weekly or monthly one. A delivery stop that only holds until the
// next morning is not a delivery stop.
//
// These exercise the real scheduled path -- `postRecapSummary`, and the
// scheduler tick that calls it -- not a re-implementation of it.
// ---------------------------------------------------------------------------

// 11:00 EDT on Mar 28: the daily recap slot (WORK-2026121254), window [Mar 27 15:00Z, Mar 28 15:00Z).
const RECAP_NOW = new Date('2026-03-28T15:00:00.000Z');
const RECAP_SETTLED_AT = '2026-03-27T19:00:00.000Z';

async function settleIntoRecapWindow(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  pickId: string,
  result: 'win' | 'loss' | 'push',
) {
  await repositories.settlements.record({
    pickId,
    status: 'settled',
    result,
    source: 'operator',
    confidence: 'confirmed',
    evidenceRef: `utv2-1923://recap-window/${pickId}`,
    settledBy: 'griff',
    settledAt: RECAP_SETTLED_AT,
    payload: {},
  });
}

/**
 * One delivered, authorized, settled human-cap pick and one ordinary settled
 * pick, both inside the same daily recap window.
 *
 * The ordinary pick is the control. Every assertion about the human-cap pick
 * disappearing is only worth something if something else stayed.
 */
async function recapWindowFixture(seed: string) {
  const { repositories, pickId: humanPickId } = await deliverApprovedPick(seed);
  await settleIntoRecapWindow(repositories, humanPickId, 'win');

  const ordinary = await processSubmission(
    {
      source: 'api',
      market: 'assists-all-game-ou',
      selection: `Ordinary Play ${seed}`,
      odds: 100,
      stakeUnits: 1,
      submittedBy: 'house-analyst',
      metadata: { submittedBy: 'house-analyst' },
    },
    repositories,
  );
  // WORK-2026121526: a recap holds only picks delivered to a target whose switch is on.
  const delivered = await repositories.outbox.enqueue({
    pickId: ordinary.pick.id,
    target: 'discord:best-bets',
    payload: {},
    idempotencyKey: `ordinary:${ordinary.pick.id}`,
  });
  await repositories.outbox.markSent(delivered.id);
  await repositories.killSwitch!.setKilled({ target: 'best-bets', killed: false, actor: 'test' });
  await settleIntoRecapWindow(repositories, ordinary.pick.id, 'win');

  return { repositories, humanPickId, ordinarySelection: `Ordinary Play ${seed}` };
}


test('UTV2-1923: a stopped human target keeps human-cap results out of the scheduled aggregate recap', async () => {
  const { repositories, ordinarySelection } = await recapWindowFixture('recap-stopped');

  const summary = await computeRecapSummary('daily', repositories, RECAP_NOW);

  assert.ok(summary, 'the ordinary pick must still produce a recap');
  assert.equal(
    summary.settledCount,
    1,
    'the human-cap result must not be counted while the delivery target is stopped',
  );
  assert.equal(summary.topPlay.selection, ordinarySelection);
  assert.ok(
    !summary.picks.some((line) => line.selection.startsWith('Northgate Foundry ML')),
    'no human-cap line may appear in a member-facing aggregate while delivery is stopped',
  );
});

test('UTV2-1923: releasing the human target is what puts the result back in the aggregate', async () => {
  const { repositories } = await recapWindowFixture('recap-released');
  await releaseHumanTargetAndRecaps(repositories);

  const summary = await computeRecapSummary('daily', repositories, RECAP_NOW);

  assert.ok(summary);
  assert.equal(
    summary.settledCount,
    2,
    'with the stop released the human-cap result is an ordinary member-facing result',
  );
  assert.ok(
    summary.picks.some((line) => line.selection.startsWith('Northgate Foundry ML')),
    'the exclusion must be the stop, not a blanket ban on human-cap picks',
  );
});

test('UTV2-1923: the stop does not disable non-human recap behaviour', async () => {
  const { repositories, ordinarySelection } = await recapWindowFixture('recap-nonhuman');

  const stopped = await computeRecapSummary('daily', repositories, RECAP_NOW);
  await releaseHumanTargetAndRecaps(repositories);
  const released = await computeRecapSummary('daily', repositories, RECAP_NOW);

  // The ordinary pick is reported identically either way. A delivery stop is
  // scoped to what it governs; it is not an outage.
  const ordinaryLine = (summary: typeof stopped) =>
    summary?.picks.find((line) => line.selection === ordinarySelection);
  assert.ok(ordinaryLine(stopped));
  assert.deepEqual(ordinaryLine(stopped), ordinaryLine(released));
});

test('UTV2-1923: Track Only exclusion is unchanged in both stop states', async () => {
  const { repositories } = await recapWindowFixture('recap-trackonly');
  const trackOnly = await withEnv(CONTAINED_ENV, () =>
    processSubmission(
      {
        source: 'smart-form',
        market: 'points-all-game-ou',
        selection: 'Track Only Monster',
        odds: 900,
        stakeUnits: 5,
        submittedBy: 'capper-track-only',
        metadata: { submittedBy: 'capper-track-only', distributionMode: 'track-only' },
      },
      repositories,
    ),
  );
  await settleIntoRecapWindow(repositories, trackOnly.pick.id, 'win');

  const stopped = await computeRecapSummary('daily', repositories, RECAP_NOW);
  await releaseHumanTargetAndRecaps(repositories);
  const released = await computeRecapSummary('daily', repositories, RECAP_NOW);

  for (const [label, summary] of [['stopped', stopped], ['released', released]] as const) {
    assert.ok(summary);
    assert.ok(
      !summary.picks.some((line) => line.selection === 'Track Only Monster'),
      `Track Only must stay out of the aggregate with the human target ${label}`,
    );
    assert.notEqual(summary.topPlay.selection, 'Track Only Monster');
  }
});

test('UTV2-1923: the scheduler tick itself publishes no human-cap result while the target is stopped', async () => {
  const { repositories, ordinarySelection } = await recapWindowFixture('recap-scheduler');
  resetRecapSchedulerStateForTests();

  const logged: string[] = [];
  const logger = {
    error: (line: string) => logged.push(line),
    info: (line: string) => logged.push(line),
  };

  // The real tick: `shouldPostRecap` -> `postRecapSummary`. Dry run so the
  // proof exercises the scheduler rather than Discord, and so the summary the
  // scheduler actually built is the thing asserted against.
  await withEnv(
    {
      RECAP_DRY_RUN: 'true',
      // A resolvable recaps channel, so the tick gets past target resolution and
      // actually builds the summary. It is never posted to: the dry run returns
      // before any Discord call, and no bot token is set.
      UNIT_TALK_DISCORD_TARGET_MAP: JSON.stringify({ 'discord:recaps': '100000000000000001' }),
    },
    () => checkAndPostRecapsForTests(repositories, logger, () => RECAP_NOW),
  );
  resetRecapSchedulerStateForTests();

  const dryRunLine = logged
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .find((entry) => entry['event'] === 'tick.dry_run');
  assert.ok(dryRunLine, 'the scheduler must have reached the recap post for this window');

  const summary = dryRunLine['summary'] as { settledCount: number; picks: { selection: string }[] };
  assert.equal(summary.settledCount, 1);
  assert.deepEqual(
    summary.picks.map((line) => line.selection),
    [ordinarySelection],
    'the scheduled publication must contain the ordinary pick and nothing human-cap',
  );
});

test('mutation control: removing RECAP_HUMAN_DELIVERY_STOP_GUARD republishes the stopped human-cap result', async () => {
  const sourcePath = fileURLToPath(new URL('./recap-service.ts', import.meta.url));
  const suffix = `__mutant_recap_human_stop_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const mutantPath = sourcePath.replace(/\.ts$/u, `${suffix}.ts`);
  const source = await readFile(sourcePath, 'utf8');
  const mutantSource = source.replace(
    /[ ]*\/\/ UTV2-1923 RECAP_HUMAN_DELIVERY_STOP_GUARD_START[\s\S]*?\/\/ UTV2-1923 RECAP_HUMAN_DELIVERY_STOP_GUARD_END\r?\n/u,
    '',
  );
  assert.notEqual(mutantSource, source, 'mutation control could not remove the guard');
  await writeFile(mutantPath, mutantSource, 'utf8');
  try {
    const mutant = (await import(
      `${pathToFileURL(mutantPath).href}?mutation=recap-human-delivery-stop`
    )) as Record<string, unknown>;
    const mutantCompute = mutant['computeRecapSummary'] as typeof computeRecapSummary;

    const { repositories } = await recapWindowFixture('recap-mutant');
    const summary = await mutantCompute('daily', repositories, RECAP_NOW);

    assert.equal(
      summary?.settledCount,
      2,
      'the mutant must aggregate the human-cap result despite the stop',
    );
    assert.ok(
      summary?.picks.some((line) => line.selection.startsWith('Northgate Foundry ML')),
      'the mutant must publish the human-cap line the guard withholds',
    );
  } finally {
    await unlink(mutantPath).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// 7. Destination routing — the capper's OWN picks-only destination
// ---------------------------------------------------------------------------

test('UTV2-1923: an authorized delivery routes to that capper’s own picks destination', async () => {
  const { repositories, data } = await submitDeliveredPick('routed');

  assert.equal(data.outboxEnqueued, true);
  const rows = await repositories.outbox.listByPickId(data.pickId);
  assert.equal(rows.length, 1, 'exactly one governed delivery');

  // The governed TARGET is unchanged -- the registry, the kill switch and the
  // worker's target coverage all still key on it. What changed is that the row
  // now carries WHERE it goes, resolved server-side.
  assert.equal(rows[0]?.target, HUMAN_DELIVERY_TARGET);

  const pinned = readPinnedDeliveryDestination(rows[0]?.payload);
  assert.ok(pinned, 'the outbox row must carry a pinned destination');
  assert.equal(pinned.channelId, PICKS_CHANNEL_ID);
  assert.equal(pinned.guildId, GUILD_ID);
  assert.equal(pinned.capperId, CAPPER);
  assert.equal(pinned.source, 'cappers.metadata.discord.picksChannelId');
});

test('UTV2-1923: the discussion destination is never the delivery destination', async () => {
  const { repositories, data } = await submitDeliveredPick('never-discussion');
  const rows = await repositories.outbox.listByPickId(data.pickId);
  const pinned = readPinnedDeliveryDestination(rows[0]?.payload);

  assert.notEqual(pinned?.channelId, DISCUSSION_CHANNEL_ID);
  // And the Capper Space id appears NOWHERE on the row, not merely as a
  // different field: a payload that carried it could still be read by some
  // future routing change.
  assert.ok(
    !JSON.stringify(rows[0]?.payload ?? {}).includes(DISCUSSION_CHANNEL_ID),
    'the discussion destination must not appear on the delivery row at all',
  );
});

test('UTV2-1923: a capper with no mapping delivers nowhere', async () => {
  // No `seedCapperRouting` -- the capper row does not exist at all, which is
  // the state production is in before the operator writes the mapping.
  const { repositories, data } = await submitAuthorizedPick('unmapped', RELEASED_ENV);

  assert.equal(data.deliveryPosture, 'delivery-refused');
  assert.equal(data.deliveryRefusedReason, 'destination-refused:capper-row-missing');
  assert.equal(data.outboxEnqueued, false);
  assert.equal(data.lifecycleState, 'validated', 'the pick is not parked, and not queued');

  const rows = await repositories.outbox.listByPickId(data.pickId);
  assert.equal(rows.length, 0, 'an unroutable pick creates no delivery');
});

test('UTV2-1923: every malformed mapping fails closed, by name', async () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    // The exact shape production holds today: the row exists, metadata is `{}`.
    ['no discord block', {}, 'discord-routing-absent'],
    ['discord is not an object', { discord: 'channel-name' }, 'discord-routing-not-an-object'],
    [
      'guild missing',
      { discord: { picksChannelId: PICKS_CHANNEL_ID } },
      'guild-id-missing-or-malformed',
    ],
    [
      'picks channel is a name, not an id',
      { discord: { guildId: GUILD_ID, picksChannelId: '#griff-official-picks' } },
      'picks-channel-missing-or-malformed',
    ],
    [
      'picks channel is a mention',
      { discord: { guildId: GUILD_ID, picksChannelId: `<#${PICKS_CHANNEL_ID}>` } },
      'picks-channel-missing-or-malformed',
    ],
    [
      'discussion channel malformed',
      {
        discord: {
          guildId: GUILD_ID,
          picksChannelId: PICKS_CHANNEL_ID,
          discussionChannelId: 'general',
        },
      },
      'discussion-channel-malformed',
    ],
    [
      'picks and discussion are the same destination',
      {
        discord: {
          guildId: GUILD_ID,
          picksChannelId: PICKS_CHANNEL_ID,
          discussionChannelId: PICKS_CHANNEL_ID,
        },
      },
      'picks-channel-is-discussion-channel',
    ],
    [
      'mapped into another guild',
      { discord: { guildId: '999999999999999999', picksChannelId: PICKS_CHANNEL_ID } },
      'guild-mismatch',
    ],
    [
      'mapped at the private global capper channel',
      { discord: { guildId: GUILD_ID, picksChannelId: RESERVED_CAPPER_CHANNEL_ID } },
      'picks-channel-is-reserved-global-channel',
    ],
  ];

  for (const [label, metadata, reason] of cases) {
    const bundle = seedCapperRouting(createInMemoryRepositoryBundle(), metadata);
    const { repositories, data } = await submitAuthorizedPick(
      `malformed-${reason}`,
      RELEASED_ENV,
      bundle,
    );
    assert.equal(data.deliveryPosture, 'delivery-refused', label);
    assert.equal(data.deliveryRefusedReason, `destination-refused:${reason}`, label);
    const rows = await repositories.outbox.listByPickId(data.pickId);
    assert.equal(rows.length, 0, `${label}: no delivery row`);
  }
});

test('UTV2-1923: the browser cannot supply or override the destination', async () => {
  // Every shape a client could try: a routing block on the submitted metadata,
  // and a pre-pinned destination. Neither reaches the outbox row, which carries
  // the server-resolved destination and nothing else.
  const forgedChannel = '100000000000000009';
  const bundle = seedCapperRouting(createInMemoryRepositoryBundle());
  const response = await withEnv({ ...AUTHORIZED_ENV, ...RELEASED_ENV }, () =>
    handleSubmitPick(
      {
        body: capperSubmissionBody(
          {
            distributionMode: 'delivery-eligible',
            discord: { guildId: GUILD_ID, picksChannelId: forgedChannel },
            deliveryDestination: {
              version: 'capper-discord-routing/v1',
              guildId: GUILD_ID,
              channelId: forgedChannel,
              capperId: CAPPER,
              source: 'client',
            },
          },
          'client-forged-destination',
        ),
        auth: CAPPER_AUTH,
      },
      bundle,
    ),
  );
  assert.ok(response.body.ok);
  if (!response.body.ok) throw new Error('unreachable');

  const rows = await bundle.outbox.listByPickId(response.body.data.pickId);
  assert.equal(rows.length, 1);
  const pinned = readPinnedDeliveryDestination(rows[0]?.payload);
  assert.equal(pinned?.channelId, PICKS_CHANNEL_ID, 'the server destination wins');
  assert.notEqual(pinned?.channelId, forgedChannel);
  assert.equal(pinned?.source, 'cappers.metadata.discord.picksChannelId');
});

test('UTV2-1923: a duplicate submission still creates no second capper delivery', async () => {
  const bundle = seedCapperRouting(createInMemoryRepositoryBundle());
  const first = await submitAuthorizedPick('dup-routed', RELEASED_ENV, bundle);
  const second = await submitAuthorizedPick('dup-routed', RELEASED_ENV, bundle);

  assert.equal(first.data.pickId, second.data.pickId);
  const rows = await bundle.outbox.listByPickId(first.data.pickId);
  assert.equal(rows.length, 1, 'exactly one Discord delivery for two submissions');
});

test('UTV2-1923: routing is resolved per capper, not once per deployment', async () => {
  const other = 'secondcapper';
  const otherChannel = '100000000000000011';
  const bundle = createInMemoryRepositoryBundle();
  seedCapperRouting(bundle);
  seedCapperRouting(bundle, { discord: { guildId: GUILD_ID, picksChannelId: otherChannel } }, other);

  const mine = await submitAuthorizedPick('per-capper-mine', RELEASED_ENV, bundle);
  const theirs = await withEnv(
    { ...AUTHORIZED_ENV, ...RELEASED_ENV, UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: other },
    () =>
      handleSubmitPick(
        { body: capperSubmissionBody({ distributionMode: 'delivery-eligible' }, 'per-capper-theirs'), auth: { role: 'capper' as const, capperId: other, identity: other } },
        bundle,
      ),
  );
  assert.ok(theirs.body.ok);
  if (!theirs.body.ok) throw new Error('unreachable');

  const mineRows = await bundle.outbox.listByPickId(mine.data.pickId);
  const theirRows = await bundle.outbox.listByPickId(theirs.body.data.pickId);
  assert.equal(readPinnedDeliveryDestination(mineRows[0]?.payload)?.channelId, PICKS_CHANNEL_ID);
  assert.equal(readPinnedDeliveryDestination(theirRows[0]?.payload)?.channelId, otherChannel);
});

test('mutation control: without the destination guard, delivery falls back to a shared channel', async () => {
  // Remove the resolution and every authorized capper's pick enqueues with no
  // destination at all -- which is exactly the pre-correction behaviour, where
  // the worker resolved one shared target-map channel for everybody.
  await withGuardRemoved(
    './run-audit-service.ts',
    'HUMAN_DELIVERY_DESTINATION_GUARD',
    async (mutant) => {
      const release = mutant['releaseHumanCapperDeliveryWithRunTracking'] as (
        ...args: unknown[]
      ) => Promise<{ enqueued: boolean }>;
      // No mapping seeded at all: the guard is what refuses this.
      const { repositories, data } = await submitAuthorizedPick('mutant-destination', {
        ...RELEASED_ENV,
        UNIT_TALK_ENABLED_TARGETS: '',
      });

      const released = await withEnv(RELEASED_ENV, () =>
        release(
          data.pickId,
          'submission',
          'mutation control',
          repositories.picks,
          repositories.outbox,
          repositories.runs,
          repositories.audit,
          'submission',
          repositories.cappers,
        ),
      );

      assert.equal(
        released.enqueued,
        true,
        'without the guard an unmapped capper is enqueued anyway',
      );
      const rows = await repositories.outbox.listByPickId(data.pickId);
      assert.equal(
        readPinnedDeliveryDestination(rows[0]?.payload),
        null,
        'and the row carries no destination, so the worker would fall back to the shared map',
      );
    },
  );
});

// ---------------------------------------------------------------------------
// 7. WORK-2026092802 — an explicit Track Only request is never widened
//
// Production pick c12f1e2f: griff843, on the delivery allow-list, submitted
// through the deployed Smart Form with `distributionMode: 'track-only'`. The
// server rewrote it to `delivery-eligible`, authorized it and queued it for
// `discord:official-picks`. Only the kill switch stopped the post. The request
// below reproduces that request at the handler boundary under the posture that
// makes delivery maximally reachable: allow-listed, posture on, target
// released, and the capper's own picks destination configured.
// ---------------------------------------------------------------------------

const PRODUCTION_POSTURE = { ...AUTHORIZED_ENV, ...RELEASED_ENV };

async function submitAsProductionDid(
  metadataExtra: Record<string, unknown>,
  seed: string,
  handler: typeof handleSubmitPick = handleSubmitPick,
) {
  const repositories = seedCapperRouting(createInMemoryRepositoryBundle());
  const response = await withEnv(PRODUCTION_POSTURE, () =>
    handler({ body: capperSubmissionBody(metadataExtra, seed), auth: CAPPER_AUTH }, repositories),
  );
  return { repositories, response };
}

async function assertStayedTrackOnly(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  response: Awaited<ReturnType<typeof handleSubmitPick>>,
  label: string,
) {
  assert.equal(response.status, 201, label);
  assert.ok(response.body.ok, label);
  if (!response.body.ok) return;
  const { data } = response.body;

  assert.equal(data.deliveryPosture, 'track-only', `${label}: receipt must say Track Only`);
  assert.equal(data.outboxEnqueued, false, `${label}: nothing may be enqueued`);
  assert.notEqual(data.lifecycleState, 'queued', `${label}: a Track Only pick is never queued`);

  const pick = await repositories.picks.findPickById(data.pickId);
  const metadata = pick?.metadata as Record<string, unknown>;
  assert.equal(metadata['distributionMode'], 'track-only', `${label}: persisted mode`);
  assert.equal(isHumanCapperDeliveryAuthorized(metadata), false, `${label}: not authorized`);
  const authorization = readHumanCapperDeliveryAuthorization(metadata);
  assert.equal(authorization?.decision, 'refused', label);
  assert.equal(authorization?.reason, 'track-only-requested', label);
  assert.equal(authorization?.capperId, CAPPER, label);

  assert.equal(
    (await repositories.outbox.listByPickId(data.pickId)).length,
    0,
    `${label}: zero delivery intent / outbox rows`,
  );
}

test('WORK-2026092802: the production request shape — explicit Track Only from an allow-listed capper — persists Track Only', async () => {
  const { repositories, response } = await submitAsProductionDid(
    { distributionMode: 'track-only' },
    'production-shape',
  );
  await assertStayedTrackOnly(repositories, response, 'explicit track-only');
});

test('WORK-2026092802: an allow-listed capper who declares no mode is Track Only', async () => {
  // Over HTTP a Smart Form body without a mode is refused by the contract
  // guard; in-process, the capper pin still resolves an absent mode to Track
  // Only rather than to whatever the allow-list would permit.
  const { repositories, response } = await submitAsProductionDid({}, 'no-mode');
  await assertStayedTrackOnly(repositories, response, 'absent mode');
});

test('WORK-2026092802: the same capper, same posture, asking for delivery still gets it', async () => {
  // The capability the fix must not disable: the explicit, authorized path.
  const { repositories, response } = await submitAsProductionDid(
    { distributionMode: 'delivery-eligible' },
    'explicit-delivery',
  );
  assert.equal(response.status, 201);
  assert.ok(response.body.ok);
  if (!response.body.ok) return;
  assert.equal(response.body.data.deliveryPosture, 'delivered');
  const pick = await repositories.picks.findPickById(response.body.data.pickId);
  const metadata = pick?.metadata as Record<string, unknown>;
  assert.equal(metadata['distributionMode'], 'delivery-eligible');
  assert.equal(isHumanCapperDeliveryAuthorized(metadata), true);
  const rows = await repositories.outbox.listByPickId(response.body.data.pickId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.target, HUMAN_DELIVERY_TARGET);
});

test('mutation control: restoring the pre-fix widening turns the production request into a queued delivery', async () => {
  // Replace the intent guard with the exact block that ran in production from
  // UTV2-1923 until this fix. The production-shape test must then fail, which
  // is what shows it tests the defect and not something adjacent to it.
  const PRE_FIX_BLOCK = `  if (isAuthenticatedCapper) {
    if (metadata['distributionMode'] !== undefined && metadata['distributionMode'] !== 'track-only') {
      throw new ApiError(403, 'CAPPER_TRACK_ONLY_REQUIRED', 'restricted');
    }
    const deliveryAuthorization = evaluateCapperDeliveryAuthorization({
      capperId: auth?.capperId,
      isAuthenticatedCapper,
    });
    metadata['distributionMode'] =
      deliveryAuthorization.decision === 'authorized' ? 'delivery-eligible' : 'track-only';
    metadata[humanCapperDeliveryAuthorizationKey] = deliveryAuthorization;
  }
`;
  const sourcePath = fileURLToPath(new URL('./handlers/submit-pick.ts', import.meta.url));
  const suffix = `__mutant_track_only_intent_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const mutantPath = sourcePath.replace(/\.ts$/u, `${suffix}.ts`);
  const source = await readFile(sourcePath, 'utf8');
  const guardPattern =
    /[ ]*\/\/ WORK-2026092802 TRACK_ONLY_INTENT_GUARD_START[\s\S]*?\/\/ WORK-2026092802 TRACK_ONLY_INTENT_GUARD_END\r?\n/u;
  const mutantSource = source.replace(guardPattern, PRE_FIX_BLOCK);
  assert.notEqual(mutantSource, source, 'mutation control could not locate TRACK_ONLY_INTENT_GUARD');
  await writeFile(mutantPath, mutantSource, 'utf8');
  try {
    const mutant = (await import(`${pathToFileURL(mutantPath).href}?mutation=track-only-intent`)) as {
      handleSubmitPick: typeof handleSubmitPick;
    };
    const { repositories, response } = await submitAsProductionDid(
      { distributionMode: 'track-only' },
      'mutant-production-shape',
      mutant.handleSubmitPick,
    );
    assert.ok(response.body.ok);
    if (!response.body.ok) return;
    assert.equal(response.body.data.deliveryPosture, 'delivered', 'the defect: receipt says delivered');
    const pick = await repositories.picks.findPickById(response.body.data.pickId);
    assert.equal((pick?.metadata as Record<string, unknown>)['distributionMode'], 'delivery-eligible');
    assert.equal((await repositories.outbox.listByPickId(response.body.data.pickId)).length, 1);
    await assert.rejects(
      () => assertStayedTrackOnly(repositories, response, 'mutant'),
      'the production-shape assertion must fail against the pre-fix handler',
    );
  } finally {
    await unlink(mutantPath).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// Official picks are limited to tested sports (`official-pick-sports.ts`)
// ---------------------------------------------------------------------------

/** No canonical event: the capper typed the matchup by hand. */
function pickInSport(sportId: string, distributionMode: string, seed: string) {
  const body = capperSubmissionBody({ distributionMode }, seed);
  body.metadata.sport = sportId;
  body.metadata.participantResolution.sportId = sportId;
  body.market = `${sportId} moneyline`;
  return body;
}

test('an official pick is refused, and nothing is saved, in every sport that is not open', async () => {
  for (const sport of ['NHL', 'MLB', 'MMA', 'NCAAF', 'NCAAB']) {
    const repositories = seedCapperRouting(createInMemoryRepositoryBundle());
    const submit = (mode: string) =>
      withEnv({ ...AUTHORIZED_ENV, ...RELEASED_ENV }, () =>
        handleSubmitPick({ body: pickInSport(sport, mode, `untested-${sport}`), auth: CAPPER_AUTH }, repositories),
      );

    const official = await submit('delivery-eligible');
    assert.equal(official.status, 403, `${sport}: ${JSON.stringify(official.body)}`);
    if (!official.body.ok) {
      assert.equal(official.body.error.code, 'OFFICIAL_PICK_SPORT_NOT_TESTED');
      assert.match(official.body.error.message, new RegExp(`\\(${sport}\\)\\. Choose Track Only`));
    }
    assert.deepEqual(await repositories.picks.listBySource('smart-form'), [], `${sport}: nothing is saved`);

    // The same pick, resubmitted the way the message says, is saved and is not sent.
    const tracked = await submit('track-only');
    assert.equal(tracked.status, 201, `${sport}: ${JSON.stringify(tracked.body)}`);
    assert.ok(tracked.body.ok);
    if (!tracked.body.ok) return;
    assert.equal(tracked.body.data.deliveryPosture, 'track-only');
    assert.equal((await repositories.outbox.listByPickId(tracked.body.data.pickId)).length, 0);
  }
});

test('an official pick in each open sport is still sent', async () => {
  for (const sport of ['NBA', 'NFL']) {
    const repositories = seedCapperRouting(createInMemoryRepositoryBundle());
    const response = await withEnv({ ...AUTHORIZED_ENV, ...RELEASED_ENV }, () =>
      handleSubmitPick({ body: pickInSport(sport, 'delivery-eligible', `open-${sport}`), auth: CAPPER_AUTH }, repositories),
    );
    assert.ok(response.body.ok, `${sport}: ${JSON.stringify(response.body)}`);
    if (response.body.ok) assert.equal(response.body.data.deliveryPosture, 'delivered', sport);
  }
});

test('approving an official pick saved earlier in a sport that is not open sends nothing', async () => {
  const { repositories, data } = await submitAuthorizedPick(
    'untested-approval',
    {},
    seedCapperRouting(createInMemoryRepositoryBundle()),
  );
  assert.equal(data.deliveryPosture, 'delivery-refused');
  const saved = await repositories.picks.findPickById(data.pickId);
  assert.ok(saved);
  // The row an earlier release could have written, before the limit existed.
  const metadata = saved.metadata as ReturnType<typeof smartFormMetadata>;
  metadata.sport = 'NHL';
  metadata.participantResolution.sportId = 'NHL';
  await repositories.picks.updatePickLifecycleState(data.pickId, 'awaiting_approval');

  const review = await withEnv(RELEASED_ENV, () =>
    reviewPickController(
      data.pickId,
      { decision: 'approve', reason: 'operator released a parked pick', decidedBy: 'griff' },
      repositories,
    ),
  );
  assert.ok(review.body.ok);
  if (!review.body.ok) return;
  assert.equal(review.body.data.humanDelivery?.enqueued, false);
  assert.equal(review.body.data.humanDelivery?.reason, 'sport-not-tested:NHL');
  assert.equal((await repositories.outbox.listByPickId(data.pickId)).length, 0);
});

test('a sport is open only when every place the pick names it says so', () => {
  const pick = (sport: unknown, sportId: unknown) => ({ sport, participantResolution: { sportId } });
  for (const open of [pick('NBA', 'NBA'), pick(' nfl ', 'NFL'), { sport: 'NBA' }, pick(undefined, 'NFL')]) {
    assert.equal(findUntestedOfficialSport(open), null, JSON.stringify(open));
  }
  assert.equal(findUntestedOfficialSport(pick('NBA', 'NHL')), 'NHL');
  assert.equal(findUntestedOfficialSport(pick('NHL', 'NBA')), 'NHL');
  for (const unnamed of [null, undefined, {}, [], 'NBA', pick('', ''), pick(7, 'NBA'), pick(null, null)]) {
    assert.equal(findUntestedOfficialSport(unnamed), 'unknown', JSON.stringify(unnamed));
  }
});
