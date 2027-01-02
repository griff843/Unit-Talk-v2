import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  capperDiscordRoutingVersion,
  humanCapperDeliveryAuthorizationVersion,
} from '@unit-talk/contracts';
import { InMemoryCapperRepository } from '@unit-talk/db';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { getResultsRecord } from './results-record-service.js';
import { createApiRuntimeDependencies, createApiServer } from './server.js';

const now = Date.parse('2026-12-20T12:00:00.000Z');
const channelId = '1288600096682016789';
const guildId = '1284478946171293736';

function world() {
  const repositories = createInMemoryRepositoryBundle();
  const cappers = repositories.cappers;
  assert.ok(cappers instanceof InMemoryCapperRepository);
  for (const [id, name] of [
    ['internal-1', 'Griff'],
    ['internal-2', 'Griff'],
    ['internal-3', 'José B.'],
  ] as const)
    cappers.seed({
      id,
      display_name: name,
      active: true,
      metadata: {},
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
    });
  return repositories;
}

/** A pick posted to Discord with its receipt, and settled when `result` is given. */
async function add(
  repositories: ReturnType<typeof world>,
  options: {
    result?: 'win' | 'loss' | 'push' | 'void';
    capper?: string;
    odds?: number;
    stakeUnits?: number;
    day?: number;
    selection?: string;
    posted?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    delivered?: boolean;
  } = {},
) {
  const capper = options.capper ?? 'internal-1';
  const at = `2026-12-${String(options.day ?? 10).padStart(2, '0')}T12:00:00.000Z`;
  const shown = {
    market: 'moneyline',
    selection: options.selection ?? 'Heat',
    odds: options.odds ?? 150,
    stakeUnits: options.stakeUnits ?? 2,
  };
  const pick = await repositories.picks.savePick({
    id: randomUUID(),
    submissionId: randomUUID(),
    ...shown,
    source: 'smart-form',
    approvalStatus: 'approved',
    promotionStatus: 'not_eligible',
    lifecycleState: options.result ? 'settled' : 'posted',
    createdAt: at,
    metadata: {
      capper,
      sport: 'NBA',
      eventName: 'Hornets vs. Heat',
      eventStartTime: at,
      thesis: 'PRIVATE THESIS',
      distributionMode: 'delivery-eligible',
      deliveryAuthorization: {
        version: humanCapperDeliveryAuthorizationVersion,
        decision: 'authorized',
        capperId: capper,
        authority: 'server-allowlist',
        allowlistSource: 'UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST',
        decidedAt: at,
      },
      ...options.metadata,
    },
  });
  pick.posted_at = options.delivered === false ? null : at;
  pick.settled_at = options.result ? at : null;
  if (options.delivered !== false) {
    const outbox = await repositories.outbox.enqueue({
      pickId: pick.id,
      target: 'discord:official-picks',
      idempotencyKey: randomUUID(),
      payload: {
        ...shown,
        ...options.posted,
        deliveryDestination: {
          version: capperDiscordRoutingVersion,
          capperId: capper,
          guildId,
          channelId,
          source: 'capper-metadata',
        },
      },
    });
    await repositories.receipts.record({
      outboxId: outbox.id,
      receiptType: 'discord.message',
      status: 'sent',
      channel: channelId,
      externalId: '1560064200447885323',
      payload: {
        adapter: 'discord',
        dryRun: false,
        target: 'discord:official-picks',
        outboxId: outbox.id,
        messageId: '1560064200447885323',
        channelId,
        route: 'capper-pinned',
        capperId: capper,
        guildId,
      },
    });
  }
  const settlement = options.result
    ? await repositories.settlements.record({
        pickId: pick.id,
        status: 'settled',
        result: options.result,
        source: 'operator',
        confidence: 'confirmed',
        evidenceRef: 'https://example.test/score',
        settledBy: 'operator',
        settledAt: at,
        payload: { clvPercent: 76.5 },
      })
    : null;
  return { pick, settlement, at };
}

test('wins, losses, pushes and voids are all in the record, newest first, with their units', async () => {
  const repositories = world();
  await add(repositories, { result: 'win', day: 10 });
  await add(repositories, { result: 'loss', day: 11, odds: -425, stakeUnits: 3 });
  await add(repositories, { result: 'push', day: 12 });
  await add(repositories, { result: 'void', day: 13 });
  const { rows } = await getResultsRecord(repositories, now);
  assert.deepEqual(
    rows.map((row) => [row.result, row.profitLossUnits, row.riskedUnits]),
    [
      ['void', 0, 0],
      ['push', 0, 2],
      ['loss', -3, 3],
      ['win', 3, 2],
    ],
  );
});

test('open, Track Only and undelivered picks never appear; overdue ones are only counted', async () => {
  const repositories = world();
  await add(repositories, { selection: 'OPEN PICK', day: 20 });
  await add(repositories, { selection: 'OVERDUE PICK', day: 17 });
  await add(repositories, {
    result: 'win',
    selection: 'TRACK ONLY',
    delivered: false,
    metadata: { distributionMode: 'track-only' },
  });
  await add(repositories, { result: 'loss', selection: 'UNDELIVERED', delivered: false });
  const record = await getResultsRecord(repositories, now);
  assert.deepEqual(record.rows, []);
  assert.equal(record.awaitingResult, 1);
  assert.doesNotMatch(JSON.stringify(record), /OPEN|OVERDUE|TRACK|UNDELIVERED/);
});

test('a pick changed after posting keeps its result and posted price, without units', async () => {
  const repositories = world();
  await add(repositories, { result: 'loss', posted: { odds: 120 } });
  await add(repositories, { result: 'win', day: 9 });
  const [changed, clean] = (await getResultsRecord(repositories, now)).rows;
  assert.equal(changed?.changedAfterPosting, true);
  assert.equal(changed?.odds, 120);
  assert.equal(changed?.result, 'loss');
  assert.equal(changed?.profitLossUnits, null);
  // One changed pick must not take the units off the rest of the record.
  assert.equal(clean?.profitLossUnits, 3);
});

test('a price saved as text is the same price', async () => {
  const repositories = world();
  await add(repositories, { result: 'win', posted: { stakeUnits: '2.00' } });
  const [row] = (await getResultsRecord(repositories, now)).rows;
  assert.equal(row?.changedAfterPosting, false);
  assert.equal(row?.stakeUnits, 2);
});

test('a corrected result shows the new result and the one it replaced', async () => {
  const repositories = world();
  const { pick, settlement, at } = await add(repositories, { result: 'win' });
  await repositories.settlements.record({
    pickId: pick.id,
    status: 'settled',
    result: 'loss',
    source: 'operator',
    confidence: 'confirmed',
    evidenceRef: 'https://example.test/correction',
    settledBy: 'operator',
    settledAt: at,
    correctsId: settlement!.id,
    payload: {},
  });
  const { rows } = await getResultsRecord(repositories, now);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    [rows[0]?.result, rows[0]?.corrected, rows[0]?.previousResult],
    ['loss', true, 'win'],
  );
});

test('a capper keeps one address when someone with the same name joins the record', async () => {
  const repositories = world();
  const slugs = async () =>
    (await getResultsRecord(repositories, now)).rows.map((row) => row.capperSlug);
  await add(repositories, { result: 'win', capper: 'internal-2', day: 10 });
  const [before] = await slugs();
  assert.match(before!, /^griff-[0-9a-f]{6}$/);
  await add(repositories, { result: 'loss', capper: 'internal-1', day: 11 });
  await add(repositories, { result: 'win', capper: 'internal-3', day: 12 });
  const [jose, other, after] = await slugs();
  assert.equal(after, before);
  assert.match(other!, /^griff-/);
  assert.notEqual(other, before);
  assert.match(jose!, /^jose-b-/);
});

test('the public address needs no key and returns nothing private', async () => {
  const repositories = world();
  const { pick } = await add(repositories, { result: 'win' });
  const runtime = createApiRuntimeDependencies({ repositories });
  let clock = now;
  runtime.now = () => clock;
  let reads = 0;
  const receipts = repositories.receipts.findLatestByOutboxIds.bind(repositories.receipts);
  repositories.receipts.findLatestByOutboxIds = async (...args) => {
    reads += 1;
    return receipts(...args);
  };
  const setting = process.env['UNIT_TALK_PUBLIC_RESULTS_ENABLED'];
  delete process.env['UNIT_TALK_PUBLIC_RESULTS_ENABLED'];
  runtime.authConfig = { enabled: true, failClosed: true, jwtSecret: 'test', keys: new Map() };
  const server = createApiServer({ runtime });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/public/results`;
    assert.equal((await fetch(address)).status, 404, 'off unless switched on');
    assert.equal(reads, 0);
    process.env['UNIT_TALK_PUBLIC_RESULTS_ENABLED'] = 'true';
    const [response, ...others] = await Promise.all([1, 2, 3].map(() => fetch(address)));
    assert.ok(response);
    assert.equal(response.status, 200);
    const readsForOne = reads;
    assert.ok(readsForOne > 0 && readsForOne <= 2, 'three visitors share one snapshot');
    for (const other of others) assert.equal(other.status, 200);
    clock += 59_000;
    assert.equal((await fetch(address)).status, 200);
    assert.equal(reads, readsForOne, 'a copy under a minute old is reused');
    const body = await response.text();
    // The CLV number can't be part of a time, which has real seconds and milliseconds here.
    for (const secret of [pick.id, channelId, guildId, 'internal-1', 'PRIVATE', 'clv', '76.5'])
      assert.ok(!body.includes(secret), secret);
    repositories.receipts.findLatestByOutboxIds = async () => {
      reads += 1;
      throw new Error('database secret');
    };
    clock += 2_000;
    const failed = await fetch(address);
    assert.equal(failed.status, 503);
    assert.doesNotMatch(await failed.text(), /database secret/);
    const readsAfterFailure = reads;
    assert.equal((await fetch(address)).status, 503);
    assert.equal(reads, readsAfterFailure, 'a failure is not retried by every visitor');
    repositories.receipts.findLatestByOutboxIds = receipts;
    clock += 11_000;
    assert.equal((await fetch(address)).status, 200);
  } finally {
    if (setting === undefined) delete process.env['UNIT_TALK_PUBLIC_RESULTS_ENABLED'];
    else process.env['UNIT_TALK_PUBLIC_RESULTS_ENABLED'] = setting;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
