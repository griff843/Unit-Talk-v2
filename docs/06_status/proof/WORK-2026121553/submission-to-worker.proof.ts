/**
 * WORK-2026121553: a real Smart Form submission, followed to the card.
 *
 * It starts at the API's submission route over HTTP, as a signed-in capper, and
 * uses the real official-picks release path and the worker's own loop. Storage is
 * in memory, and Discord and the photo server are stand-ins, so it says nothing
 * about the real database.
 *
 * One-time evidence for this order, not part of the regular test run: the API and
 * the worker may not import each other, so no app's own tests can hold it. Run it
 * from the repo root, and again if the submission, release or worker code changes:
 *   npx tsx --test docs/06_status/proof/WORK-2026121553/submission-to-worker.proof.ts
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRuntimeVersionInfoFromProcessEnv } from '../../../../apps/api/src/runtime-version.js';
import { signCapperToken } from '../../../../apps/api/src/auth.js';
import { createApiServer } from '../../../../apps/api/src/server.js';
import { createDiscordDeliveryAdapter } from '../../../../apps/worker/src/delivery-adapters.js';
import { createPickCardStep } from '../../../../apps/worker/src/pick-card.js';
import { runWorkerCycles } from '../../../../apps/worker/src/runner.js';
import { resolveTargetRegistry, V1_REFERENCE_DATA } from '../../../../packages/contracts/src/index.js';
import {
  createInMemoryRepositoryBundle,
  InMemoryParticipantRepository,
  InMemoryReferenceDataRepository,
  type InMemoryCapperRepository,
} from '../../../../packages/db/src/index.js';
import {
  createErrorTracker,
  createLogger,
  createMetricsCollector,
} from '../../../../packages/observability/src/index.js';

const CHANNEL = '100000000000000002',
  GUILD = '100000000000000001',
  PHOTO = 'https://cdn.nba.com/headshots/nba/latest/1040x760/1628369.png',
  SECRET = 'made-up-secret-that-is-long-enough-for-this-test';
const ids = {
  knicks: '00000000-0000-4000-8000-000000000001',
  celtics: '00000000-0000-4000-8000-000000000002',
  player: '00000000-0000-4000-8000-000000000003',
};
const now = new Date().toISOString();
const row = (id: string, name: string, type: string, externalId: string, metadata = {}) => ({
  id,
  display_name: name,
  external_id: externalId,
  participant_type: type,
  league: 'NBA',
  sport: 'NBA',
  metadata,
  created_at: now,
  updated_at: now,
});

async function follow(market: string, pick: Record<string, unknown>, metadata: Record<string, unknown>) {
  Object.assign(process.env, {
    UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: 'true',
    UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'griff843',
    UNIT_TALK_ENABLED_TARGETS: 'official-picks',
    DISCORD_GUILD_ID: GUILD,
    DISCORD_CAPPER_CHANNEL_ID: '100000000000000004',
  });
  const rows = [
    row(ids.knicks, 'Knicks', 'team', 'NEW_YORK_KNICKS_NBA'),
    row(ids.celtics, 'Celtics', 'team', 'BOSTON_CELTICS_NBA'),
    row(ids.player, 'Jayson Tatum', 'player', 'JAYSON_TATUM_1_NBA', {
      team_external_id: 'BOSTON_CELTICS_NBA',
      headshot_url: PHOTO,
    }),
  ] as never[];
  const repositories = {
    ...createInMemoryRepositoryBundle(),
    participants: new InMemoryParticipantRepository(rows),
    referenceData: new InMemoryReferenceDataRepository(V1_REFERENCE_DATA, { participants: rows }),
  };
  (repositories.cappers as InMemoryCapperRepository).seed({
    id: 'griff843',
    display_name: 'griff843',
    active: true,
    metadata: { discord: { guildId: GUILD, picksChannelId: CHANNEL, discussionChannelId: '100000000000000003' } },
    created_at: now,
    updated_at: now,
  });
  await repositories.killSwitch!.setKilled({ target: 'official-picks', killed: false, actor: 'test' } as never);

  const participantResolution = {
    resolution: 'canonical',
    sportId: 'NBA',
    eventId: null,
    away: { participantId: ids.knicks, participantType: 'team', displayName: 'Knicks' },
    home: { participantId: ids.celtics, participantType: 'team', displayName: 'Celtics' },
    team: { participantId: ids.celtics, participantType: 'team', displayName: 'Celtics' },
    ...(market === 'player-prop'
      ? { player: { participantId: ids.player, participantType: 'player', displayName: 'Jayson Tatum' } }
      : {}),
  };
  const server = createApiServer({
    runtime: {
      repositories,
      persistenceMode: 'in_memory',
      runtimeMode: 'fail_open',
      authConfig: { enabled: true, keys: new Map(), jwtSecret: SECRET },
      bodyLimitBytes: 64 * 1024,
      submissionRateLimit: { maxRequests: 10, windowMs: 60_000, keyStrategy: 'submitted_identity', store: 'memory' },
      logger: createLogger({ service: 'api', writer: { write() {} } }),
      errorTracker: createErrorTracker({ service: 'api' }),
      now: Date.now,
      metricsCollector: createMetricsCollector(),
      versionInfo: readRuntimeVersionInfoFromProcessEnv(),
      rateLimitStore: { consume: () => ({ exceeded: false, limit: 10, remaining: 9, resetAt: 0 }) },
    } as never,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // The API confirms a photo against the league's own player list. Nothing here may reach the internet.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
    if (!url.startsWith('https://stats.nba.com/stats/commonallplayers')) throw new Error(`no stand-in for ${url}`);
    return Response.json({
      resultSets: [
        {
          headers: ['PERSON_ID', 'DISPLAY_FIRST_LAST', 'TEAM_CITY', 'TEAM_NAME', 'TEAM_ABBREVIATION'],
          rowSet: [[1628369, 'Jayson Tatum', 'Boston', 'Celtics', 'BOS']],
        },
      ],
    });
  }) as typeof fetch;
  let pickId: string;
  try {
    const token = await signCapperToken({ sub: 'griff843', capperId: 'griff843', displayName: 'griff843' }, SECRET, '5m');
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/submissions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'smart-form',
        ...pick,
        eventName: 'Knicks @ Celtics',
        metadata: {
          ticketType: 'single',
          sport: 'NBA',
          marketType: market,
          capper: 'griff843',
          eventName: 'Knicks @ Celtics',
          distributionMode: 'delivery-eligible',
          participantResolution,
          ...metadata,
        },
      }),
    });
    const body = (await response.json()) as { data?: { pickId: string; deliveryPosture: string } };
    assert.equal(response.status, 201, JSON.stringify(body));
    assert.equal(body.data?.deliveryPosture, 'delivered');
    pickId = body.data!.pickId;
  } finally {
    globalThis.fetch = realFetch;
    server.close();
  }

  // What the API queued, before the worker touches it.
  const [queued, ...more] = await repositories.outbox.listByPickId(pickId);
  assert.equal(more.length, 0);
  const saved = (queued!.payload as { metadata: Record<string, unknown> }).metadata;
  assert.deepEqual(saved['participantResolution'], participantResolution, 'the checked ids reach the queue unchanged');

  const alt: string[] = [],
    photos: string[] = [],
    logs: unknown[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (!url.startsWith('https://discord.com/')) {
      photos.push(url);
      const file = await readFile('packages/presentation-cards/assets/fixtures/nba-1628369.png');
      return new Response(new Uint8Array(file), { headers: { 'content-type': 'image/png' } });
    }
    if (init.method === 'POST') return Response.json({ id: '9001' });
    if (init.method === 'PATCH') {
      const json = JSON.parse(String((init.body as FormData).get('payload_json'))) as {
        attachments: { description: string }[];
      };
      alt.push(json.attachments[0]!.description);
      return Response.json({ id: '9001' });
    }
    return Response.json({ id: CHANNEL, guild_id: GUILD, type: 11, thread_metadata: { archived: false, locked: true } });
  }) as typeof fetch;
  const seen: unknown[] = [];
  const step = createPickCardStep({
    repositories,
    botToken: 'made-up',
    fetchImpl,
    photoFetchImpl: fetchImpl,
    cacheDir: await mkdtemp(join(tmpdir(), 'pick-card-proof-')),
    log: (line) => void logs.push(line),
  });
  const [cycle] = await runWorkerCycles({
    repositories,
    workerId: 'proof',
    targets: ['discord:official-picks'],
    targetRegistry: resolveTargetRegistry({ UNIT_TALK_ENABLED_TARGETS: 'official-picks' }),
    deliver: createDiscordDeliveryAdapter({ dryRun: false, botToken: 'made-up', targetMap: {}, fetchImpl }),
    maxCycles: 1,
    persistenceMode: 'in_memory',
    afterSent: async (result) => {
      const payload = result.outbox.payload as { metadata: Record<string, unknown> };
      seen.push(payload.metadata['participantResolution']);
      await step(result);
    },
  });
  assert.equal(cycle?.results[0]?.status, 'sent');
  assert.deepEqual(seen, [participantResolution], 'the checked ids reach the card step unchanged');
  assert.equal(alt.length, 1, JSON.stringify(logs));
  return { alt: alt[0]!, photos };
}

test('WORK-2026121553: a submitted moneyline reaches the card with its checked teams', async () => {
  const { alt, photos } = await follow(
    'moneyline',
    { market: 'moneyline', selection: 'Celtics', odds: -150, stakeUnits: 2 },
    { team: 'Celtics', teamId: ids.celtics },
  );
  // City names come only from the checked team list: the submission never had them.
  assert.match(alt, /Boston Celtics/u);
  assert.match(alt, /New York Knicks/u);
  assert.deepEqual(photos, []);
});

test('WORK-2026121553: a submitted player prop reaches the card with the confirmed photo', async () => {
  const { alt, photos } = await follow(
    'player-prop',
    { market: 'player.points', selection: 'Jayson Tatum Points O 27.5', line: 27.5, odds: -115, stakeUnits: 1 },
    {
      player: 'Jayson Tatum',
      playerId: ids.player,
      participantId: ids.player,
      statType: 'Points',
      overUnder: 'over',
      team: 'Celtics',
      teamId: ids.celtics,
    },
  );
  assert.match(alt, /Jayson Tatum/u);
  assert.deepEqual(photos, [PHOTO]);
});
