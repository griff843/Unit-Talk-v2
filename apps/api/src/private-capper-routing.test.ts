/**
 * Private capper routing, offline.
 *
 * A released human-capper pick must reach exactly one place: the channel
 * mapped to the capper who submitted it, for the audience that capper is
 * mapped to. These tests release picks for two cappers side by side through
 * the real release path on in-memory repositories and check three things:
 *
 *   1. destination identity: each pick is pinned to its own capper's channel
 *      and capper id, never the other capper's and never the shared map;
 *   2. intended audience: a staff-canary capper's pick stays out of every
 *      member read, and a members capper's pick stays in;
 *   3. no unintended copies: one outbox row per pick, for one target; a
 *      repeated release is refused rather than queued again.
 *
 * No network, database, Discord or provider is used.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { releaseHumanCapperDeliveryWithRunTracking } from './run-audit-service.js';
import {
  evaluateCapperDeliveryAuthorization,
  filterMemberVisibleDeliveryPicks,
} from './capper-delivery-authorization.js';
import {
  readPinnedDeliveryDestination,
  type DeliveryAudience,
} from '@unit-talk/contracts';

const GUILD_ID = '100000000000000001';
const SHARED_OFFICIAL_PICKS_CHANNEL = '100000000000000009';
const GLOBAL_CAPPER_CHANNEL = '100000000000000004';

interface CapperFixture {
  id: string;
  picksChannelId: string;
  audience: DeliveryAudience;
}

const PRIVATE_CAPPER: CapperFixture = {
  id: 'private-capper',
  picksChannelId: '100000000000000002',
  audience: 'staff-canary',
};
const MEMBER_CAPPER: CapperFixture = {
  id: 'member-capper',
  picksChannelId: '100000000000000003',
  audience: 'members',
};

const ENV = {
  UNIT_TALK_ENABLED_TARGETS: 'official-picks',
  UNIT_TALK_APP_ENV: 'production',
  DISCORD_GUILD_ID: GUILD_ID,
  DISCORD_CAPPER_CHANNEL_ID: GLOBAL_CAPPER_CHANNEL,
  UNIT_TALK_DISCORD_TARGET_MAP: JSON.stringify({
    'discord:official-picks': SHARED_OFFICIAL_PICKS_CHANNEL,
  }),
};

async function withEnv<T>(run: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(
    Object.keys(ENV).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, ENV);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const capperRepository = {
  findById: async (capperId: string) => {
    const capper = [PRIVATE_CAPPER, MEMBER_CAPPER].find((c) => c.id === capperId);
    return capper
      ? {
          metadata: {
            discord: {
              guildId: GUILD_ID,
              picksChannelId: capper.picksChannelId,
              audience: capper.audience,
            },
          },
        }
      : null;
  },
};

type Bundle = ReturnType<typeof createInMemoryRepositoryBundle>;

async function savePickFor(repositories: Bundle, capper: CapperFixture) {
  const authorization = evaluateCapperDeliveryAuthorization({
    capperId: capper.id,
    isAuthenticatedCapper: true,
    env: {
      UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: 'true',
      UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: `${PRIVATE_CAPPER.id},${MEMBER_CAPPER.id}`,
    },
  });
  assert.equal(authorization.decision, 'authorized');
  const id = randomUUID();
  await repositories.picks.savePick({
    id,
    submissionId: randomUUID(),
    market: 'moneyline',
    selection: `${capper.id}-pick`,
    odds: 100,
    stakeUnits: 1,
    source: 'smart-form',
    approvalStatus: 'approved',
    promotionStatus: 'not_eligible',
    lifecycleState: 'validated',
    createdAt: '2026-12-21T12:00:00.000Z',
    metadata: { distributionMode: 'delivery-eligible', deliveryAuthorization: authorization },
  });
  return id;
}

function release(repositories: Bundle, pickId: string) {
  return releaseHumanCapperDeliveryWithRunTracking(
    pickId,
    'operator:test',
    'private capper routing test',
    repositories.picks,
    repositories.outbox,
    repositories.runs,
    repositories.audit,
    'submission',
    capperRepository,
  );
}

test('destination identity: each capper\'s pick is pinned to that capper\'s channel only', async () => {
  await withEnv(async () => {
    const repositories = createInMemoryRepositoryBundle();
    const privatePick = await savePickFor(repositories, PRIVATE_CAPPER);
    const memberPick = await savePickFor(repositories, MEMBER_CAPPER);

    assert.equal((await release(repositories, privatePick)).enqueued, true);
    assert.equal((await release(repositories, memberPick)).enqueued, true);

    for (const [pickId, capper, other] of [
      [privatePick, PRIVATE_CAPPER, MEMBER_CAPPER],
      [memberPick, MEMBER_CAPPER, PRIVATE_CAPPER],
    ] as const) {
      const rows = await repositories.outbox.listByPickId(pickId);
      assert.equal(rows.length, 1);
      const pin = readPinnedDeliveryDestination(rows[0]!.payload);
      assert.ok(pin, 'the released row carries a readable pinned destination');
      assert.equal(pin.capperId, capper.id);
      assert.equal(pin.channelId, capper.picksChannelId);
      assert.equal(pin.guildId, GUILD_ID);
      assert.notEqual(pin.channelId, other.picksChannelId);
      assert.notEqual(pin.channelId, SHARED_OFFICIAL_PICKS_CHANNEL);
      assert.notEqual(pin.channelId, GLOBAL_CAPPER_CHANNEL);
    }
  });
});

test('destination identity: a pin made at release does not follow a later routing edit', async () => {
  await withEnv(async () => {
    const repositories = createInMemoryRepositoryBundle();
    const pickId = await savePickFor(repositories, PRIVATE_CAPPER);
    assert.equal((await release(repositories, pickId)).enqueued, true);

    // Editing the capper's mapping after release must not move a row that is
    // already queued; the row keeps the destination it was authorized for.
    const editedChannel = '100000000000000005';
    const original = PRIVATE_CAPPER.picksChannelId;
    PRIVATE_CAPPER.picksChannelId = editedChannel;
    try {
      // A second release of a queued pick is refused outright; it never
      // re-resolves the destination.
      await assert.rejects(release(repositories, pickId), /is queued, not validated/u);
    } finally {
      PRIVATE_CAPPER.picksChannelId = original;
    }
    const rows = await repositories.outbox.listByPickId(pickId);
    assert.equal(rows.length, 1);
    assert.equal(readPinnedDeliveryDestination(rows[0]!.payload)?.channelId, original);
  });
});

test('intended audience: a staff-canary pick is kept out of member reads; a members pick is not', async () => {
  await withEnv(async () => {
    const repositories = createInMemoryRepositoryBundle();
    const privatePick = await savePickFor(repositories, PRIVATE_CAPPER);
    const memberPick = await savePickFor(repositories, MEMBER_CAPPER);
    await release(repositories, privatePick);
    await release(repositories, memberPick);

    const privateRow = (await repositories.outbox.listByPickId(privatePick))[0]!;
    const memberRow = (await repositories.outbox.listByPickId(memberPick))[0]!;
    assert.equal(readPinnedDeliveryDestination(privateRow.payload)?.audience, 'staff-canary');
    assert.equal(readPinnedDeliveryDestination(memberRow.payload)?.audience, 'members');

    const picks = await Promise.all(
      [privatePick, memberPick].map(async (id) => {
        const pick = await repositories.picks.findPickById(id);
        assert.ok(pick);
        return pick;
      }),
    );
    const visible = await filterMemberVisibleDeliveryPicks(picks, repositories.outbox);
    assert.deepEqual(
      visible.map((pick) => pick.id),
      [memberPick],
    );
  });
});

test('no unintended copies: a repeated release is refused and leaves one row, one target, per pick', async () => {
  await withEnv(async () => {
    const repositories = createInMemoryRepositoryBundle();
    const privatePick = await savePickFor(repositories, PRIVATE_CAPPER);
    const memberPick = await savePickFor(repositories, MEMBER_CAPPER);

    assert.equal((await release(repositories, privatePick)).enqueued, true);
    assert.equal((await release(repositories, memberPick)).enqueued, true);
    // Repeating the release is refused, not re-enqueued.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(release(repositories, privatePick), /is queued, not validated/u);
      await assert.rejects(release(repositories, memberPick), /is queued, not validated/u);
    }

    for (const pickId of [privatePick, memberPick]) {
      const rows = await repositories.outbox.listByPickId(pickId);
      assert.equal(rows.length, 1, 'exactly one outbox row per released pick');
      assert.equal(rows[0]!.target, 'discord:official-picks');
    }
  });
});
