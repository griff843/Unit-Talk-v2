/**
 * UTV2-1923 — human capper delivery authorization (W1).
 *
 * The allow-list is the first of the two keys that make member delivery
 * possible for a human capper's pick, so every way it could fail OPEN is
 * asserted here, not just the happy path.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { releaseHumanCapperDeliveryWithRunTracking } from './run-audit-service.js';

import {
  CAPPER_DELIVERY_ALLOWLIST_ENV,
  evaluateCapperDeliveryAuthorization,
  isHumanCapperDeliveryPostureEnabled,
  parseCapperDeliveryAllowlist,
  filterMemberVisibleDeliveryPicks,
  recordTrackOnlyRequest,
} from './capper-delivery-authorization.js';
import {
  isHumanCapperDeliveryAuthorized,
  readHumanCapperDeliveryAuthorization,
  isMemberVisibleDeliveryAudience,
  readCapperDiscordRouting,
  readPinnedDeliveryDestination,
  type DeliveryAudience,
} from '@unit-talk/contracts';

test('WORK-2026103005: audience is legacy-compatible and fails closed for private, malformed and disagreeing pins', () => {
  for (const audience of [undefined, 'members', 'staff-canary', 'unknown', null, 1, false, {}]) {
    const metadata = { deliveryAuthorization: { ...(audience === undefined ? {} : { audience }) } };
    assert.equal(isMemberVisibleDeliveryAudience(metadata), audience === undefined || audience === 'members');
  }
  assert.equal(isMemberVisibleDeliveryAudience({}), true);
  assert.equal(isMemberVisibleDeliveryAudience({ deliveryAuthorization: { audience: 'members' } }, [
    { deliveryDestination: { audience: 'staff-canary' } },
  ]), false);
  assert.equal(isMemberVisibleDeliveryAudience({}, [{ deliveryDestination: { audience: 'unknown' } }]), false);
  assert.equal(isMemberVisibleDeliveryAudience({}, [{ deliveryDestination: { audience: null } }]), false);
  assert.equal(isMemberVisibleDeliveryAudience({}, [{ deliveryDestination: { audience: 'members' } }]), true);
});

test('WORK-2026103005: canonical routing recognizes staff-canary and refuses every malformed audience', () => {
  for (const audience of [undefined, 'members', 'staff-canary', 'unknown', null, 42]) {
    const result = readCapperDiscordRouting({ discord: {
      guildId: '1284478946171293736', picksChannelId: '1384052464189440120',
      ...(audience === undefined ? {} : { audience }),
    } });
    if (audience === undefined || audience === 'members' || audience === 'staff-canary') {
      assert.equal(result.ok, true);
      if (result.ok) assert.equal(result.routing.audience, audience ?? 'members');
    } else {
      assert.deepEqual(result, { ok: false, reason: 'audience-unrecognized' });
    }
  }
});

const POSTURE_ON = { UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: 'true' };

test('WORK-2026103005: release pins staff audience on its own outbox, never the shared destination map', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const id = randomUUID();
  const authorization = evaluateCapperDeliveryAuthorization({ capperId: 'test-capper', isAuthenticatedCapper: true,
    env: { ...POSTURE_ON, UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'test-capper' } });
  assert.equal(authorization.decision, 'authorized');
  await repositories.picks.savePick({ id, submissionId: randomUUID(), market: 'moneyline', selection: 'test-pick',
    odds: 100, stakeUnits: 1, source: 'smart-form', approvalStatus: 'approved', promotionStatus: 'not_eligible',
    lifecycleState: 'validated', createdAt: '2026-10-30T12:00:00.000Z',
    metadata: { sport: 'NBA', distributionMode: 'delivery-eligible', deliveryAuthorization: authorization } });
  const changes = { UNIT_TALK_ENABLED_TARGETS: 'official-picks', UNIT_TALK_APP_ENV: 'production',
    DISCORD_GUILD_ID: '100000000000000001', DISCORD_CAPPER_CHANNEL_ID: '100000000000000004' };
  const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  Object.assign(process.env, changes);
  try {
    const result = await releaseHumanCapperDeliveryWithRunTracking(id, 'operator:test', 'audience test',
      repositories.picks, repositories.outbox, repositories.runs, repositories.audit, 'submission', {
        findById: async () => ({ metadata: { discord: { guildId: changes.DISCORD_GUILD_ID,
          picksChannelId: '100000000000000002', audience: 'staff-canary' } } }),
      });
    assert.equal(result.enqueued, true);
    const rows = await repositories.outbox.listByPickId(id);
    assert.equal(rows.length, 1);
    assert.deepEqual((rows[0]!.payload as Record<string, unknown>)['deliveryDestination'], {
      version: 'capper-discord-routing/v1', capperId: 'test-capper', guildId: changes.DISCORD_GUILD_ID,
      channelId: '100000000000000002', source: 'cappers.metadata.discord.picksChannelId', audience: 'staff-canary',
    });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('parseCapperDeliveryAllowlist: every empty shape yields an empty list', () => {
  for (const raw of [undefined, null, '', '   ', ',', ' , , ']) {
    assert.deepEqual(
      parseCapperDeliveryAllowlist(raw as string | undefined),
      [],
      `"${String(raw)}" must parse to an empty allow-list`,
    );
  }
});

test('parseCapperDeliveryAllowlist: trims, lowercases and de-duplicates', () => {
  assert.deepEqual(
    parseCapperDeliveryAllowlist(' Griff843 , griff843,  another-capper '),
    ['griff843', 'another-capper'],
  );
});

test('posture is off unless the deployment says exactly "true"', () => {
  for (const value of [undefined, '', 'false', 'TRUE', 'True', '1', 'yes']) {
    assert.equal(
      isHumanCapperDeliveryPostureEnabled({
        UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: value,
      }),
      false,
      `"${String(value)}" must not enable the human delivery posture`,
    );
  }
  assert.equal(isHumanCapperDeliveryPostureEnabled(POSTURE_ON), true);
});

test('fail closed: an unset allow-list authorizes nobody, even with the posture on', () => {
  const decision = evaluateCapperDeliveryAuthorization({
    capperId: 'griff843',
    isAuthenticatedCapper: true,
    env: { ...POSTURE_ON },
  });
  assert.equal(decision.decision, 'refused');
  assert.equal(decision.reason, 'allowlist-unset');
});

test('fail closed: an empty allow-list authorizes nobody', () => {
  const decision = evaluateCapperDeliveryAuthorization({
    capperId: 'griff843',
    isAuthenticatedCapper: true,
    env: { ...POSTURE_ON, UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: '  ,  ' },
  });
  assert.equal(decision.decision, 'refused');
  assert.equal(decision.reason, 'allowlist-unset');
});

test('fail closed: the posture switch alone refuses a fully allow-listed capper', () => {
  // Both controls are required. An allow-list left behind in a config file
  // must not by itself open the path on a deployment that never asked for it.
  const decision = evaluateCapperDeliveryAuthorization({
    capperId: 'griff843',
    isAuthenticatedCapper: true,
    env: { UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'griff843' },
  });
  assert.equal(decision.decision, 'refused');
  assert.equal(decision.reason, 'human-delivery-posture-off');
});

test('fail closed: an allow-listed identity with no authenticated capper role is refused', () => {
  const decision = evaluateCapperDeliveryAuthorization({
    capperId: 'griff843',
    isAuthenticatedCapper: false,
    env: { ...POSTURE_ON, UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'griff843' },
  });
  assert.equal(decision.decision, 'refused');
  assert.equal(decision.reason, 'no-capper-identity');
});

test('fail closed: a capper who is not on a populated allow-list is refused', () => {
  const decision = evaluateCapperDeliveryAuthorization({
    capperId: 'someone-else',
    isAuthenticatedCapper: true,
    env: { ...POSTURE_ON, UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'griff843' },
  });
  assert.equal(decision.decision, 'refused');
  assert.equal(decision.reason, 'capper-not-allowlisted');
});

test('authorizes only an allow-listed, authenticated capper under an enabled posture', () => {
  const decision = evaluateCapperDeliveryAuthorization({
    capperId: 'Griff843',
    isAuthenticatedCapper: true,
    env: { ...POSTURE_ON, UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'griff843' },
    now: new Date('2026-09-17T00:00:00.000Z'),
  });
  assert.equal(decision.decision, 'authorized');
  assert.equal(decision.capperId, 'Griff843');
  assert.equal(decision.authority, 'server-allowlist');
  assert.equal(decision.allowlistSource, CAPPER_DELIVERY_ALLOWLIST_ENV);
  assert.equal(decision.decidedAt, '2026-09-17T00:00:00.000Z');
  assert.equal(decision.reason, undefined);
});

test('every decision, including refusals, is an auditable record', () => {
  // A refusal that recorded nothing would leave no evidence the question was
  // ever asked, which is the failure mode this record exists to prevent.
  for (const input of [
    { capperId: 'griff843', isAuthenticatedCapper: true, env: { ...POSTURE_ON } },
    { capperId: null, isAuthenticatedCapper: false, env: { ...POSTURE_ON } },
    {
      capperId: 'griff843',
      isAuthenticatedCapper: true,
      env: { ...POSTURE_ON, UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'griff843' },
    },
  ]) {
    const decision = evaluateCapperDeliveryAuthorization(input);
    assert.ok(
      readHumanCapperDeliveryAuthorization({ deliveryAuthorization: decision }),
      'every decision must round-trip through the contract reader',
    );
    assert.equal(typeof decision.decidedAt, 'string');
    assert.equal(decision.allowlistSource, CAPPER_DELIVERY_ALLOWLIST_ENV);
  }
});

test('the allow-list contents are never recorded — only the env var name is', () => {
  const decision = evaluateCapperDeliveryAuthorization({
    capperId: 'griff843',
    isAuthenticatedCapper: true,
    env: {
      ...POSTURE_ON,
      UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'griff843,secret-capper-two',
    },
  });
  const serialized = JSON.stringify(decision);
  assert.ok(
    !serialized.includes('secret-capper-two'),
    'the authorization record must not carry the rest of the allow-list',
  );
});

test('a malformed authorization record never reads as permission', () => {
  // Anything that is not a complete, current-version, server-shaped record
  // must read as "no authorization", not as an authorization with defaults.
  const malformed: unknown[] = [
    null,
    'authorized',
    ['authorized'],
    {},
    { decision: 'authorized' },
    { version: 'human-capper-delivery/v1', decision: 'authorized' },
    {
      version: 'human-capper-delivery/v2',
      decision: 'authorized',
      authority: 'server-allowlist',
      decidedAt: '2026-09-17T00:00:00.000Z',
    },
    {
      version: 'human-capper-delivery/v1',
      decision: 'authorized',
      authority: 'client',
      decidedAt: '2026-09-17T00:00:00.000Z',
    },
    {
      version: 'human-capper-delivery/v1',
      decision: 'yes',
      authority: 'server-allowlist',
      decidedAt: '2026-09-17T00:00:00.000Z',
    },
  ];

  for (const value of malformed) {
    assert.equal(
      readHumanCapperDeliveryAuthorization({ deliveryAuthorization: value }),
      null,
      `${JSON.stringify(value)} must not read as an authorization record`,
    );
  }
});

test('recordTrackOnlyRequest: a Track Only request is a readable refusal that never authorizes', () => {
  const now = new Date('2026-09-28T02:13:06.495Z');
  const record = recordTrackOnlyRequest({ capperId: '  griff843  ', now });
  assert.deepEqual(record, {
    version: 'human-capper-delivery/v1',
    decision: 'refused',
    capperId: 'griff843',
    reason: 'track-only-requested',
    authority: 'server-allowlist',
    allowlistSource: CAPPER_DELIVERY_ALLOWLIST_ENV,
    decidedAt: now.toISOString(),
  });
  // It must survive the reader, or the pick would carry no record at all.
  const metadata = { deliveryAuthorization: record };
  assert.deepEqual(readHumanCapperDeliveryAuthorization(metadata), record);
  assert.equal(isHumanCapperDeliveryAuthorized(metadata), false);
});

test('recordTrackOnlyRequest: does not consult the allow-list, even when it would authorize', () => {
  const previous = { ...process.env };
  process.env['UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED'] = 'true';
  process.env[CAPPER_DELIVERY_ALLOWLIST_ENV] = 'griff843';
  try {
    assert.equal(
      evaluateCapperDeliveryAuthorization({ capperId: 'griff843', isAuthenticatedCapper: true }).decision,
      'authorized',
      'precondition: the allow-list would authorize this capper',
    );
    assert.equal(recordTrackOnlyRequest({ capperId: 'griff843' }).decision, 'refused');
  } finally {
    for (const key of ['UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED', CAPPER_DELIVERY_ALLOWLIST_ENV]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('recordTrackOnlyRequest: an absent or blank capper id is recorded as null', () => {
  for (const capperId of [undefined, null, '', '   ']) {
    assert.equal(recordTrackOnlyRequest({ capperId }).capperId, null);
  }
});

/*
 * WORK-2026122102 — private capper routing, offline.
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
    metadata: { sport: 'NBA', distributionMode: 'delivery-eligible', deliveryAuthorization: authorization },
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

test('WORK-2026122102: destination identity: each capper\'s pick is pinned to that capper\'s channel only', async () => {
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

test('WORK-2026122102: destination identity: a pin made at release does not follow a later routing edit', async () => {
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

test('WORK-2026122102: intended audience: a staff-canary pick is kept out of member reads; a members pick is not', async () => {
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

test('WORK-2026122102: no unintended copies: a repeated release is refused and leaves one row, one target, per pick', async () => {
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
