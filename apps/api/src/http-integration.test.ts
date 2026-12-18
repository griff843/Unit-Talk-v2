import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { AppEnv } from '@unit-talk/config';
import {
  createErrorTracker,
  createLogger,
  createMetricsCollector,
  type StructuredLogEntry,
} from '@unit-talk/observability';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { processSubmission } from './submission-service.js';
import { transitionPickLifecycle } from './lifecycle-service.js';
import {
  createApiRuntimeDependencies,
  createApiServer,
  type ApiRuntimeDependencies,
} from './server.js';
import { loadAuthConfig, signCapperToken } from './auth.js';
import { handleSubmitPick } from './handlers/submit-pick.js';
import { readRuntimeVersionInfoFromProcessEnv } from './runtime-version.js';

test('createApiRuntimeDependencies fails closed when database config is unavailable', () => {
  assert.throws(
    () =>
      createApiRuntimeDependencies({
        environment: createTestEnvironment({
          UNIT_TALK_APP_ENV: 'ci',
          UNIT_TALK_API_RUNTIME_MODE: 'fail_closed',
          SUPABASE_URL: undefined,
          SUPABASE_ANON_KEY: undefined,
          SUPABASE_SERVICE_ROLE_KEY: undefined,
        }),
      }),
    /fail_closed/i,
  );
});

test('createApiRuntimeDependencies rejects production in-memory rate limiting', () => {
  assert.throws(
    () =>
      createApiRuntimeDependencies({
        environment: createTestEnvironment({
          NODE_ENV: 'production',
          UNIT_TALK_APP_ENV: 'production',
          UNIT_TALK_API_RUNTIME_MODE: 'fail_closed',
          SUPABASE_URL: 'https://unit-talk.test',
          SUPABASE_ANON_KEY: 'anon-key',
          SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
          UNIT_TALK_API_KEY_SUBMITTER: 'submitter-key',
          UNIT_TALK_API_RATE_LIMIT_STORE: 'memory',
          UNIT_TALK_API_RATE_LIMIT_KEY_STRATEGY: 'authenticated_identity',
        }),
      }),
    /shared rate limiting/i,
  );
});

test('POST /api/submissions rejects request bodies larger than the configured cap', async () => {
  const server = createApiServer({
    runtime: createTestRuntime({
      bodyLimitBytes: 128,
    }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/submissions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          source: 'api',
          market: 'NBA points',
          selection: 'Player Over 18.5',
          stakeUnits: 1,
          notes: 'x'.repeat(512),
        }),
      },
    );
    const body = (await response.json()) as {
      ok: boolean;
      error?: { code: string };
    };

    assert.equal(response.status, 413);
    assert.equal(body.ok, false);
    assert.equal(body.error?.code, 'REQUEST_BODY_TOO_LARGE');
  } finally {
    server.close();
  }
});

test('POST /api/submissions rate limits repeat callers and exposes reset metadata', async () => {
  let now = 1_000;
  const server = createApiServer({
    runtime: createTestRuntime({
      now: () => now,
      submissionRateLimit: {
        maxRequests: 1,
        windowMs: 60_000,
        keyStrategy: 'submitted_identity',
        store: 'memory',
      },
    }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const first = await submitTestPick(address.port, {
      'x-forwarded-for': '203.0.113.5',
    });
    assert.equal(first.status, 201);
    assert.equal(first.headers.get('x-ratelimit-remaining'), '0');

    now += 1_000;
    const second = await submitTestPick(address.port, {
      'x-forwarded-for': '203.0.113.5',
    });
    const body = (await second.json()) as {
      ok: boolean;
      error?: { code: string };
    };

    assert.equal(second.status, 429);
    assert.equal(body.error?.code, 'RATE_LIMIT_EXCEEDED');
    assert.equal(second.headers.get('retry-after'), '59');
    assert.equal(second.headers.get('x-ratelimit-limit'), '1');
    assert.equal(second.headers.get('x-ratelimit-remaining'), '0');
  } finally {
    server.close();
  }
});

test('POST /api/submissions allows requests up to the configured limit', async () => {
  const now = 1_000;
  const server = createApiServer({
    runtime: createTestRuntime({
      now: () => now,
      submissionRateLimit: {
        maxRequests: 3,
        windowMs: 60_000,
        keyStrategy: 'submitted_identity',
        store: 'memory',
      },
    }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    for (let i = 0; i < 3; i++) {
      const response = await submitTestPick(address.port, {
        'x-forwarded-for': '203.0.113.10',
      });
      assert.equal(response.status, 201, `request ${i + 1} should pass`);
    }
  } finally {
    server.close();
  }
});

test('POST /api/submissions keys rate limit by Discord user ID from body when present', async () => {
  let now = 1_000;
  const server = createApiServer({
    runtime: createTestRuntime({
      now: () => now,
      submissionRateLimit: {
        maxRequests: 1,
        windowMs: 60_000,
        keyStrategy: 'submitted_identity',
        store: 'memory',
      },
    }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    // First Discord user uses one bucket
    const firstUserFirst = await submitTestPickWithDiscordId(
      address.port,
      'user-alice',
    );
    assert.equal(firstUserFirst.status, 201);
    assert.equal(firstUserFirst.headers.get('x-ratelimit-remaining'), '0');

    now += 1_000;

    // Second Discord user gets a separate bucket — should not be rate limited
    const secondUserFirst = await submitTestPickWithDiscordId(
      address.port,
      'user-bob',
    );
    assert.equal(
      secondUserFirst.status,
      201,
      'different Discord user ID should get a fresh bucket',
    );

    now += 1_000;

    // First user is now rate-limited
    const firstUserSecond = await submitTestPickWithDiscordId(
      address.port,
      'user-alice',
    );
    const body = (await firstUserSecond.json()) as {
      ok: boolean;
      error?: { code: string };
    };
    assert.equal(firstUserSecond.status, 429);
    assert.equal(body.error?.code, 'RATE_LIMIT_EXCEEDED');
    assert.ok(
      firstUserSecond.headers.get('retry-after'),
      'Retry-After header should be set',
    );
  } finally {
    server.close();
  }
});

test('POST /api/submissions keys rate limit by submittedBy when discordUserId absent', async () => {
  let now = 1_000;
  const server = createApiServer({
    runtime: createTestRuntime({
      now: () => now,
      submissionRateLimit: {
        maxRequests: 1,
        windowMs: 60_000,
        keyStrategy: 'submitted_identity',
        store: 'memory',
      },
    }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const firstRequest = await submitTestPickWithSubmittedBy(
      address.port,
      'capper-griff',
    );
    assert.equal(firstRequest.status, 201);

    now += 1_000;

    // Same submittedBy — should be rate-limited
    const secondRequest = await submitTestPickWithSubmittedBy(
      address.port,
      'capper-griff',
    );
    const body = (await secondRequest.json()) as {
      ok: boolean;
      error?: { code: string };
    };
    assert.equal(secondRequest.status, 429);
    assert.equal(body.error?.code, 'RATE_LIMIT_EXCEEDED');

    now += 1_000;

    // Different submittedBy — separate bucket
    const otherCapper = await submitTestPickWithSubmittedBy(
      address.port,
      'capper-dalton',
    );
    assert.equal(
      otherCapper.status,
      201,
      'different submittedBy should get a fresh bucket',
    );
  } finally {
    server.close();
  }
});

test('POST /api/submissions resists body identity spoofing when keyed by authenticated actor', async () => {
  let now = 1_000;
  const server = createApiServer({
    runtime: createTestRuntime({
      now: () => now,
      authConfig: {
        enabled: true,
        keys: new Map([
          [
            'submitter-key',
            { role: 'submitter', identity: 'submitter:discord-bot' },
          ],
        ]),
      },
      submissionRateLimit: {
        maxRequests: 1,
        windowMs: 60_000,
        keyStrategy: 'authenticated_identity',
        store: 'memory',
      },
    }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const first = await submitTestPickWithDiscordIdAndAuth(
      address.port,
      'spoofed-user-a',
      'submitter-key',
    );
    assert.equal(first.status, 201);

    now += 1_000;

    const second = await submitTestPickWithDiscordIdAndAuth(
      address.port,
      'spoofed-user-b',
      'submitter-key',
    );
    const body = (await second.json()) as {
      ok: boolean;
      error?: { code: string };
    };

    assert.equal(second.status, 429);
    assert.equal(body.error?.code, 'RATE_LIMIT_EXCEEDED');
  } finally {
    server.close();
  }
});

test('capper JWT submissions cannot spoof source or opt into member delivery', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const jwtSecret = 'utv2-1787-test-secret-that-is-long-enough';
  const token = await signCapperToken(
    { sub: 'capper-user', capperId: 'capper-canonical', displayName: 'Canonical Capper' },
    jwtSecret,
    '5m',
  );
  const server = createApiServer({
    runtime: createTestRuntime({
      repositories,
      authConfig: {
        enabled: true,
        keys: new Map([['operator-key', { role: 'operator', identity: 'operator:test' }]]),
        jwtSecret,
      },
    }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;
  const request = (body: Record<string, unknown>) => fetch(
    `http://127.0.0.1:${address.port}/api/submissions`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  const basePayload = {
    source: 'smart-form',
    submittedBy: 'spoofed-capper',
    market: 'NBA moneyline',
    selection: 'Supersonics ML',
    stakeUnits: 1,
    eventName: 'Supersonics vs Bullets',
    metadata: {
      sport: 'NBA',
      participantResolution: {
        resolution: 'manual',
        sportId: 'NBA',
        eventId: null,
        manualOverride: true,
        reason: 'canonical-coverage-gap',
        enteredEventName: 'Supersonics vs Bullets',
        enteredParticipants: [
          { role: 'away', displayName: 'Supersonics', canonicalParticipantId: null },
          { role: 'home', displayName: 'Bullets', canonicalParticipantId: null },
        ],
      },
    },
  };

  try {
    const spoofedSource = await request({ ...basePayload, source: 'api' });
    assert.equal(spoofedSource.status, 403);
    assert.equal(
      ((await spoofedSource.json()) as { error?: { code?: string } }).error?.code,
      'CAPPER_SOURCE_FORBIDDEN',
    );

    const deliveryEligible = await request({
      ...basePayload,
      metadata: { ...basePayload.metadata, distributionMode: 'delivery-eligible' },
    });
    assert.equal(deliveryEligible.status, 403);
    assert.equal(
      ((await deliveryEligible.json()) as { error?: { code?: string } }).error?.code,
      'CAPPER_TRACK_ONLY_REQUIRED',
    );

    const accepted = await request(basePayload);
    assert.equal(accepted.status, 201);
    const acceptedBody = (await accepted.json()) as { data?: { pickId?: string; outboxEnqueued?: boolean } };
    const pickId = acceptedBody.data?.pickId;
    assert.ok(pickId);
    assert.equal(acceptedBody.data?.outboxEnqueued, false);
    const pick = await repositories.picks.findPickById(pickId);
    assert.equal((pick?.metadata as Record<string, unknown>)['capper'], 'capper-canonical');
    assert.equal((pick?.metadata as Record<string, unknown>)['distributionMode'], 'track-only');
    assert.deepEqual(await repositories.outbox.listByPickId(pickId), []);
  } finally {
    server.close();
  }
});

test('API requests preserve inbound correlation ids in response headers and logs', async () => {
  const entries: StructuredLogEntry[] = [];
  const server = createApiServer({
    runtime: createTestRuntime({
      logger: createLogger({
        service: 'api',
        writer: {
          write(_level, entry) {
            entries.push(entry);
          },
        },
      }),
    }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const response = await submitTestPick(address.port, {
      'x-correlation-id': 'corr-http-test',
    });

    assert.equal(response.status, 201);
    assert.equal(response.headers.get('x-correlation-id'), 'corr-http-test');
    assert.equal(
      entries.some(
        (entry) =>
          entry.correlationId === 'corr-http-test' &&
          entry.message === 'request completed',
      ),
      true,
    );
  } finally {
    server.close();
  }
});

test('POST /api/submissions accepts a body within the configured cap', async () => {
  const server = createApiServer({
    runtime: createTestRuntime({ bodyLimitBytes: 512 }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/submissions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'api',
          market: 'NBA points',
          selection: 'Player Over 18.5',
          stakeUnits: 1,
        }),
      },
    );

    assert.equal(response.status, 201);
    const body = (await response.json()) as { ok: boolean };
    assert.equal(body.ok, true);
  } finally {
    server.close();
  }
});

test('POST /api/picks/:id/settle rejects bodies exceeding the configured cap', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await processSubmission(
    {
      source: 'api',
      market: 'NBA rebounds',
      selection: 'Player Over 10.5',
      stakeUnits: 1,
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

  const server = createApiServer({
    runtime: createTestRuntime({ bodyLimitBytes: 64, repositories }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/settle`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          status: 'settled',
          result: 'win',
          source: 'operator',
          confidence: 'confirmed',
          evidenceRef: 'boxscore://body-size-test',
          settledBy: 'operator',
          notes: 'x'.repeat(256),
        }),
      },
    );
    const body = (await response.json()) as {
      ok: boolean;
      error?: { code: string };
    };

    assert.equal(response.status, 413);
    assert.equal(body.ok, false);
    assert.equal(body.error?.code, 'REQUEST_BODY_TOO_LARGE');
  } finally {
    server.close();
  }
});

test('POST /api/recap/post rejects bodies exceeding the configured cap', async () => {
  const server = createApiServer({
    runtime: createTestRuntime({ bodyLimitBytes: 32 }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/recap/post`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ period: 'daily', notes: 'x'.repeat(256) }),
      },
    );
    const body = (await response.json()) as {
      ok: boolean;
      error?: { code: string };
    };

    assert.equal(response.status, 413);
    assert.equal(body.ok, false);
    assert.equal(body.error?.code, 'REQUEST_BODY_TOO_LARGE');
  } finally {
    server.close();
  }
});

test('POST /api/member-tiers rejects bodies exceeding the configured cap', async () => {
  const server = createApiServer({
    runtime: createTestRuntime({ bodyLimitBytes: 32 }),
  });

  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/member-tiers`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          discord_id: 'user-123',
          tier: 'vip',
          action: 'activate',
          source: 'api',
          notes: 'x'.repeat(256),
        }),
      },
    );
    const body = (await response.json()) as {
      ok: boolean;
      error?: { code: string };
    };

    assert.equal(response.status, 413);
    assert.equal(body.ok, false);
    assert.equal(body.error?.code, 'REQUEST_BODY_TOO_LARGE');
  } finally {
    server.close();
  }
});

test('UNIT_TALK_API_MAX_BODY_BYTES env var sets the body limit on createApiRuntimeDependencies', () => {
  const previousValue = process.env.UNIT_TALK_API_MAX_BODY_BYTES;
  process.env.UNIT_TALK_API_MAX_BODY_BYTES = '8192';

  try {
    const runtime = createApiRuntimeDependencies({
      repositories: createInMemoryRepositoryBundle(),
    });
    assert.equal(runtime.bodyLimitBytes, 8192);
  } finally {
    if (previousValue === undefined) {
      delete process.env.UNIT_TALK_API_MAX_BODY_BYTES;
    } else {
      process.env.UNIT_TALK_API_MAX_BODY_BYTES = previousValue;
    }
  }
});

test('POST /api/qa/seed-pick requires operator auth before QA seed guard', async () => {
  const previousQaSeedEnabled = process.env.UNIT_TALK_QA_SEED_ENABLED;
  process.env.UNIT_TALK_QA_SEED_ENABLED = 'false';

  const entries: StructuredLogEntry[] = [];
  const server = createApiServer({
    runtime: createTestRuntime({
      authConfig: loadAuthConfig({
        UNIT_TALK_API_KEY_OPERATOR: 'operator-key',
        UNIT_TALK_API_KEY_SUBMITTER: 'submitter-key',
      }),
      logger: createLogger({
        service: 'api',
        writer: {
          write(_level, entry) {
            entries.push(entry);
          },
        },
      }),
    }),
  });
  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const unauthorized = await fetch(
      `http://127.0.0.1:${address.port}/api/qa/seed-pick`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
    );
    const unauthorizedBody = (await unauthorized.json()) as {
      error?: { code?: string };
    };

    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorizedBody.error?.code, 'UNAUTHORIZED');

    const forbidden = await fetch(
      `http://127.0.0.1:${address.port}/api/qa/seed-pick`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer submitter-key',
        },
      },
    );
    const forbiddenBody = (await forbidden.json()) as {
      error?: { code?: string };
    };

    assert.equal(forbidden.status, 403);
    assert.equal(forbiddenBody.error?.code, 'FORBIDDEN');

    const authorized = await fetch(
      `http://127.0.0.1:${address.port}/api/qa/seed-pick`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer operator-key',
        },
      },
    );

    assert.equal(authorized.status, 501);
    assert.equal(
      entries.some(
        (entry) =>
          entry.message === 'api privileged action authorized' &&
          entry.actor === 'operator:operator' &&
          entry.route === '/api/qa/seed-pick',
      ),
      true,
    );
  } finally {
    server.close();
    restoreEnv('UNIT_TALK_QA_SEED_ENABLED', previousQaSeedEnabled);
  }
});

function createTestRuntime(
  overrides: Partial<ApiRuntimeDependencies> = {},
): ApiRuntimeDependencies {
  return {
    repositories: createInMemoryRepositoryBundle(),
    persistenceMode: 'in_memory',
    runtimeMode: 'fail_open',
    authConfig: { enabled: false, keys: new Map() },
    bodyLimitBytes: 64 * 1024,
    submissionRateLimit: {
      maxRequests: 10,
      windowMs: 60_000,
      keyStrategy: 'submitted_identity',
      store: 'memory',
    },
    logger: createLogger({ service: 'api', fields: { env: 'test' } }),
    errorTracker: createErrorTracker({ service: 'api' }),
    now: Date.now,
    metricsCollector: createMetricsCollector(),
    versionInfo: readRuntimeVersionInfoFromProcessEnv(),
    rateLimitStore: {
      consume(key, limit, now) {
        const bucket = testRateLimitBuckets.get(key);
        if (!bucket || bucket.resetAt <= now) {
          const freshBucket = { count: 1, resetAt: now + limit.windowMs };
          testRateLimitBuckets.set(key, freshBucket);
          return {
            exceeded: false,
            limit: limit.maxRequests,
            remaining: Math.max(limit.maxRequests - 1, 0),
            resetAt: freshBucket.resetAt,
          };
        }

        bucket.count += 1;
        return {
          exceeded: bucket.count > limit.maxRequests,
          limit: limit.maxRequests,
          remaining: Math.max(limit.maxRequests - bucket.count, 0),
          resetAt: bucket.resetAt,
        };
      },
    },
    ...overrides,
  };
}

const testRateLimitBuckets = new Map<
  string,
  { count: number; resetAt: number }
>();

function createTestEnvironment(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    NODE_ENV: 'test',
    UNIT_TALK_APP_ENV: 'local',
    UNIT_TALK_ACTIVE_WORKSPACE: 'C:\\dev\\unit-talk-v2',
    UNIT_TALK_LEGACY_WORKSPACE: 'C:\\dev\\unit-talk-production',
    LINEAR_TEAM_KEY: 'UNIT',
    LINEAR_TEAM_NAME: 'Unit Talk',
    NOTION_WORKSPACE_NAME: 'Unit Talk',
    SLACK_WORKSPACE_NAME: 'Unit Talk',
    ...overrides,
  };
}

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
    return;
  }

  process.env[name] = value;
}

async function submitTestPick(port: number, headers: Record<string, string>) {
  return fetch(`http://127.0.0.1:${port}/api/submissions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({
      source: 'api',
      market: 'NBA points',
      selection: 'Player Over 18.5',
      stakeUnits: 1,
    }),
  });
}

async function submitTestPickWithDiscordId(
  port: number,
  discordUserId: string,
) {
  return fetch(`http://127.0.0.1:${port}/api/submissions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      source: 'discord',
      market: 'NBA points',
      selection: 'Player Over 18.5',
      stakeUnits: 1,
      discordUserId,
    }),
  });
}

async function submitTestPickWithDiscordIdAndAuth(
  port: number,
  discordUserId: string,
  token: string,
) {
  return fetch(`http://127.0.0.1:${port}/api/submissions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      source: 'discord',
      market: 'NBA points',
      selection: 'Player Over 18.5',
      stakeUnits: 1,
      discordUserId,
    }),
  });
}

async function submitTestPickWithSubmittedBy(
  port: number,
  submittedBy: string,
) {
  return fetch(`http://127.0.0.1:${port}/api/submissions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      source: 'discord',
      market: 'NBA points',
      selection: 'Player Over 18.5',
      stakeUnits: 1,
      submittedBy,
    }),
  });
}

async function listen(server: ReturnType<typeof createApiServer>) {
  server.listen(0);
  await once(server, 'listening');
  testRateLimitBuckets.clear();
}

// ---------------------------------------------------------------------------
// POST /api/member-tiers tests
// ---------------------------------------------------------------------------

test('POST /api/member-tiers activates a valid tier and returns 200', async () => {
  const server = createApiServer({ runtime: createTestRuntime() });
  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/member-tiers`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          discord_id: 'user-123',
          tier: 'vip',
          action: 'activate',
          source: 'api',
        }),
      },
    );
    const body = (await response.json()) as {
      ok: boolean;
      tier: string;
      action: string;
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.tier, 'vip');
    assert.equal(body.action, 'activate');
  } finally {
    server.close();
  }
});

test('POST /api/member-tiers deactivates a valid tier and returns 200', async () => {
  const server = createApiServer({ runtime: createTestRuntime() });
  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/member-tiers`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          discord_id: 'user-456',
          tier: 'trial',
          action: 'deactivate',
          source: 'api',
        }),
      },
    );
    const body = (await response.json()) as {
      ok: boolean;
      tier: string;
      action: string;
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.action, 'deactivate');
  } finally {
    server.close();
  }
});

test('POST /api/member-tiers returns 400 for invalid tier', async () => {
  const server = createApiServer({ runtime: createTestRuntime() });
  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/member-tiers`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          discord_id: 'user-789',
          tier: 'super-premium-tier',
          action: 'activate',
          source: 'api',
        }),
      },
    );
    const body = (await response.json()) as { error: string };

    assert.equal(response.status, 400);
    assert.ok(body.error, 'response should have an error field');
  } finally {
    server.close();
  }
});

test('POST /api/member-tiers returns 400 for invalid action', async () => {
  const server = createApiServer({ runtime: createTestRuntime() });
  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/member-tiers`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          discord_id: 'user-789',
          tier: 'vip',
          action: 'grant',
          source: 'api',
        }),
      },
    );
    const body = (await response.json()) as { error: string };

    assert.equal(response.status, 400);
    assert.ok(body.error, 'response should have an error field');
  } finally {
    server.close();
  }
});

test('POST /api/member-tiers returns 400 when discord_id is missing', async () => {
  const server = createApiServer({ runtime: createTestRuntime() });
  await listen(server);
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/member-tiers`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tier: 'vip',
          action: 'activate',
          source: 'api',
        }),
      },
    );
    const body = (await response.json()) as { error: string };

    assert.equal(response.status, 400);
    assert.ok(body.error, 'response should have an error field');
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------
// UTV2-1672: mutation controls for the server-authoritative capper pins.
//
// The integration test above proves the guarded build refuses spoofing. These
// controls prove the refusal comes from the named guards and not from some
// incidental property of the fixture: each deletes one guard from
// handlers/submit-pick.ts and asserts the mutant admits exactly the request the
// guard exists to refuse.
// ---------------------------------------------------------------------------

async function withCapperGuardRemoved<T>(
  guardName: string,
  run: (mutant: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  const sourcePath = fileURLToPath(new URL('./handlers/submit-pick.ts', import.meta.url));
  const suffix = `__mutant_${guardName}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const mutantPath = sourcePath.replace(/\.ts$/u, `${suffix}.ts`);
  const source = await readFile(sourcePath, 'utf8');
  const guardPattern = new RegExp(
    `[ ]*// UTV2-1672 ${guardName}_START[\\s\\S]*?// UTV2-1672 ${guardName}_END\\r?\\n`,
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

const CAPPER_AUTH = { role: 'capper', capperId: 'capper-canonical', identity: 'capper:test' };

function capperBody(overrides: Record<string, unknown> = {}) {
  return {
    source: 'smart-form',
    submittedBy: 'spoofed-capper',
    market: 'NBA moneyline',
    selection: 'Supersonics ML',
    stakeUnits: 1,
    eventName: 'Supersonics vs Bullets',
    metadata: {
      sport: 'NBA',
      participantResolution: {
        resolution: 'manual',
        sportId: 'NBA',
        eventId: null,
        manualOverride: true,
        reason: 'canonical-coverage-gap',
        enteredEventName: 'Supersonics vs Bullets',
        enteredParticipants: [
          { role: 'away', displayName: 'Supersonics', canonicalParticipantId: null },
          { role: 'home', displayName: 'Bullets', canonicalParticipantId: null },
        ],
      },
    },
    ...overrides,
  };
}

test('mutation control: removing CAPPER_SOURCE_PIN_GUARD lets an authenticated capper spoof the pick source', async () => {
  // Baseline: the guard refuses.
  const guarded = await handleSubmitPick(
    { body: capperBody({ source: 'api' }), auth: CAPPER_AUTH as never },
    createInMemoryRepositoryBundle(),
  );
  assert.equal(guarded.status, 403);
  assert.ok(!guarded.body.ok);
  if (!guarded.body.ok) assert.equal(guarded.body.error.code, 'CAPPER_SOURCE_FORBIDDEN');

  // Mutant: the spoofed source is admitted and persisted.
  await withCapperGuardRemoved('CAPPER_SOURCE_PIN_GUARD', async (mutant) => {
    const mutantHandle = mutant.handleSubmitPick as typeof handleSubmitPick;
    const repositories = createInMemoryRepositoryBundle();
    const result = await mutantHandle(
      { body: capperBody({ source: 'api' }), auth: CAPPER_AUTH as never },
      repositories,
    );
    assert.notEqual(result.status, 403, 'mutant must no longer refuse the spoofed source');
    assert.ok(result.body.ok, 'mutant must admit the submission');
    if (!result.body.ok) return;
    const persisted = await repositories.picks.findPickById(result.body.data.pickId);
    assert.equal(persisted?.source, 'api', 'mutant must persist the spoofed source');
  });
});

test('mutation control: removing CAPPER_TRACK_ONLY_PIN_GUARD lets an authenticated capper opt into member delivery', async () => {
  const deliveryEligibleBody = () =>
    capperBody({
      metadata: {
        ...(capperBody().metadata as Record<string, unknown>),
        distributionMode: 'delivery-eligible',
      },
    });

  // Baseline: the guard refuses.
  const guarded = await handleSubmitPick(
    { body: deliveryEligibleBody(), auth: CAPPER_AUTH as never },
    createInMemoryRepositoryBundle(),
  );
  assert.equal(guarded.status, 403);
  assert.ok(!guarded.body.ok);
  if (!guarded.body.ok) assert.equal(guarded.body.error.code, 'CAPPER_TRACK_ONLY_REQUIRED');

  // Mutant: the capper's own client-supplied distributionMode survives, the
  // pick is persisted as delivery-eligible, and the Track Only short-circuit in
  // submit-pick-controller no longer applies to it.
  await withCapperGuardRemoved('CAPPER_TRACK_ONLY_PIN_GUARD', async (mutant) => {
    const mutantHandle = mutant.handleSubmitPick as typeof handleSubmitPick;
    const repositories = createInMemoryRepositoryBundle();
    const result = await mutantHandle(
      { body: deliveryEligibleBody(), auth: CAPPER_AUTH as never },
      repositories,
    );
    assert.ok(result.body.ok, 'mutant must admit the delivery-eligible submission');
    if (!result.body.ok) return;
    const persisted = await repositories.picks.findPickById(result.body.data.pickId);
    assert.equal(
      (persisted?.metadata as Record<string, unknown>)['distributionMode'],
      'delivery-eligible',
      'mutant must persist client-chosen delivery eligibility',
    );
  });
});

// ---------------------------------------------------------------------------
// UTV2-1672: the HTTP boundary closes the SMART_FORM_TRIGGER_SCOPE exemption.
//
// smart-form-validation.ts keys its canonical contract on the presence of the
// Smart Form fields, because `smart-form` is also a legacy plain source label
// used by in-process service callers. Over HTTP that exemption would be a
// bypass: `submitter` and `operator` are allowed on POST /api/submissions, the
// fail-open bypass context is `operator`, and only `capper` gets the pins -- so
// a non-capper key could post `source: 'smart-form'` with a fabricated event and
// skip every canonical check while still landing in LIVE_SOURCES.
// ---------------------------------------------------------------------------

const OPERATOR_AUTH = { role: 'operator', identity: 'operator:test' };

function bareSmartFormBody(overrides: Record<string, unknown> = {}) {
  return {
    source: 'smart-form',
    market: 'NBA moneyline',
    selection: 'Fabricated ML',
    stakeUnits: 1,
    eventName: 'Totally Fake Matchup',
    metadata: { sport: 'NBA', eventId: 'nope', teamId: 'nope' },
    ...overrides,
  };
}

test('an operator cannot post a Smart Form submission that omits the Smart Form contract', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await handleSubmitPick(
    { body: bareSmartFormBody(), auth: OPERATOR_AUTH as never },
    repositories,
  );
  assert.equal(result.status, 400);
  assert.ok(!result.body.ok);
  if (!result.body.ok) assert.equal(result.body.error.code, 'SMART_FORM_CONTRACT_REQUIRED');
});

test('a Smart Form submission that declares distributionMode but no participantResolution is refused', async () => {
  const result = await handleSubmitPick(
    {
      body: bareSmartFormBody({
        metadata: { sport: 'NBA', distributionMode: 'delivery-eligible' },
      }),
      auth: OPERATOR_AUTH as never,
    },
    createInMemoryRepositoryBundle(),
  );
  assert.equal(result.status, 400);
  assert.ok(!result.body.ok);
  if (!result.body.ok) assert.equal(result.body.error.code, 'SMART_FORM_CONTRACT_REQUIRED');
});

test('mutation control: removing SMART_FORM_HTTP_CONTRACT_GUARD lets a non-capper post an unvalidated Smart Form pick', async () => {
  // Baseline asserted above. The mutant must admit the same body AND persist it
  // with the fabricated identity intact -- proving the guard, not the canonical
  // validator, is what refuses it.
  await withCapperGuardRemoved('SMART_FORM_HTTP_CONTRACT_GUARD', async (mutant) => {
    const mutantHandle = mutant.handleSubmitPick as typeof handleSubmitPick;
    const repositories = createInMemoryRepositoryBundle();
    const result = await mutantHandle(
      { body: bareSmartFormBody(), auth: OPERATOR_AUTH as never },
      repositories,
    );
    assert.ok(result.body.ok, 'mutant must admit the contract-free Smart Form submission');
    if (!result.body.ok) return;
    const persisted = await repositories.picks.findPickById(result.body.data.pickId);
    assert.equal(persisted?.source, 'smart-form');
    assert.equal(
      (persisted?.metadata as Record<string, unknown>)['eventId'],
      'nope',
      'mutant must persist the fabricated canonical identity unchecked',
    );
  });
});

test('an authenticated capper is unaffected: the track-only pin supplies distributionMode', async () => {
  // The pin runs before the contract guard, so a capper never has to send
  // distributionMode. participantResolution is still required of them.
  const repositories = createInMemoryRepositoryBundle();
  const result = await handleSubmitPick(
    { body: capperBody(), auth: CAPPER_AUTH as never },
    repositories,
  );
  assert.ok(result.body.ok, JSON.stringify(result.body));
});

test('pick size: /pick and API submissions take 1 to 5 units in half steps, and a refused pick is not saved', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const submit = (source: string, size: Record<string, unknown>) =>
    handleSubmitPick(
      {
        body: { source, market: 'NBA points', selection: `Pick ${source} ${JSON.stringify(size)}`, odds: -110, ...size },
      },
      repositories,
    );
  const saved = async () =>
    (await repositories.picks.listByLifecycleStates(['validated', 'awaiting_approval', 'queued'])).length;

  for (const source of ['discord-bot', 'api', 'feed', 'system', 'API', 'api ', 'made-up']) {
    for (const units of [0.5, 0.99, 1.25, 5.5, 1000]) {
      for (const size of [{ stakeUnits: units }, { stake_units: units }]) {
        const before = await saved();
        const refused = await submit(source, size);
        assert.equal(refused.status, 400, `${source} ${JSON.stringify(size)}`);
        assert.match(JSON.stringify(refused.body), /between 1 and 5, in steps of 0\.5/);
        assert.equal(await saved(), before);
      }
    }
    if (source !== 'discord-bot' && source !== 'api') continue;
    for (const units of [1, 1.5, 5]) {
      const accepted = await submit(source, { stakeUnits: units });
      assert.equal(accepted.status, 201, `${source} ${units}`);
    }
  }
  // The automated sources are sized separately and keep their default.
  for (const source of ['alert-agent', 'model-driven', 'system-pick-scanner']) {
    assert.equal((await submit(source, {})).status, 201, source);
    assert.equal((await submit(source, { stakeUnits: 0.5 })).status, 201, source);
  }
});
