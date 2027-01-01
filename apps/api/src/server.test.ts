import assert from 'node:assert/strict';
import test, { before, after, type TestContext } from 'node:test';
import { once } from 'node:events';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import {
  createDatabaseClientFromConnection,
  DatabasePickRepository,
  type UnitTalkSupabaseClient,
} from '@unit-talk/db';
import { evaluateQueueHealth } from '@unit-talk/observability';
import {
  buildApiRuntimeTruth,
  createApiRuntimeDependencies,
  createApiServer,
  InMemoryApiRateLimitStore,
  SupabaseRpcApiRateLimitStore,
  type ApiRuntimeDependencies,
  type ApiSubmissionRateLimit,
} from './server.js';
import { getRecapWindow } from './recap-service.js';
import { createInMemoryRepositoryBundle } from './persistence.js';
import {
  processShadowSubmission,
  processSubmission,
} from './submission-service.js';
import { transitionPickLifecycle } from './lifecycle-service.js';
import { enqueueDistributionWithRunTracking } from './run-audit-service.js';
import { checkZombiePickHealth, readSchemaDriftCached } from './routes/health.js';
import { checkSchemaDrift, type SchemaDriftCheckResult } from './model-health-scanner.js';
import { POSTGREST_MAX_ROWS, readAllOrderedPages } from '@unit-talk/db';
import type { CanonicalPick, SubmissionPayload } from '@unit-talk/contracts';
import { OFFICIAL_PICK_SPORTS } from './official-pick-sports.js';
import { submitPickController } from './controllers/submit-pick-controller.js';

// Requeue/routing-preview tests assert delivery-target routing directly. This
// depends on three ambient env vars read by distribution-service.ts (via
// promotion.ts's resolveTargetRegistry) at enqueue time: UNIT_TALK_APP_ENV ===
// 'local' redirects all non-canary targets to discord:canary,
// UNIT_TALK_DISTRIBUTION_TARGETS (when present) restricts which targets are
// considered worker-covered, and UNIT_TALK_ENABLED_TARGETS (when present)
// restricts which promotion targets the registry considers enabled at all.
// Sourcing the repo's local.env sets these, which breaks the target-specific
// assertions below — not a flake, a real ambient-env dependency. Neutralize
// all three for this file so results don't depend on the caller's shell env.
// (See the identical fix + rationale in submission-service.test.ts.)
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

const RATE_LIMIT_TEST_CONFIG: ApiSubmissionRateLimit = {
  maxRequests: 2,
  windowMs: 60_000,
  keyStrategy: 'authenticated_identity',
  store: 'memory',
};

test('rate limit store increments a shared counter and resets after window expiry', () => {
  const store = new InMemoryApiRateLimitStore();

  const first = store.consume('submission:auth:submitter', RATE_LIMIT_TEST_CONFIG, 1_000);
  const second = store.consume('submission:auth:submitter', RATE_LIMIT_TEST_CONFIG, 2_000);
  const third = store.consume('submission:auth:submitter', RATE_LIMIT_TEST_CONFIG, 3_000);
  const reset = store.consume('submission:auth:submitter', RATE_LIMIT_TEST_CONFIG, 62_000);

  assert.equal(first.exceeded, false);
  assert.equal(first.remaining, 1);
  assert.equal(second.exceeded, false);
  assert.equal(second.remaining, 0);
  assert.equal(third.exceeded, true);
  assert.equal(third.remaining, 0);
  assert.equal(reset.exceeded, false);
  assert.equal(reset.remaining, 1);
});

test('rate limit RPC store shares state across simulated API instances', async () => {
  const client = createFakeRateLimitRpcClient();
  const instanceA = new SupabaseRpcApiRateLimitStore(client);
  const instanceB = new SupabaseRpcApiRateLimitStore(client);
  const sharedLimit: ApiSubmissionRateLimit = {
    ...RATE_LIMIT_TEST_CONFIG,
    store: 'supabase_rpc',
  };

  const first = await instanceA.consume('submission:auth:submitter', sharedLimit, 1_000);
  const second = await instanceB.consume('submission:auth:submitter', sharedLimit, 2_000);
  const third = await instanceA.consume('submission:auth:submitter', sharedLimit, 3_000);

  assert.equal(first.exceeded, false);
  assert.equal(second.exceeded, false);
  assert.equal(third.exceeded, true);
  assert.equal(third.remaining, 0);
});

test('rate limit RPC store fails closed when shared state is unavailable', async () => {
  const client = {
    async rpc() {
      return { data: null, error: { message: 'function missing' } };
    },
  } as unknown as UnitTalkSupabaseClient;
  const store = new SupabaseRpcApiRateLimitStore(client);

  await assert.rejects(
    () =>
      store.consume(
        'submission:auth:submitter',
        { ...RATE_LIMIT_TEST_CONFIG, store: 'supabase_rpc' },
        1_000,
      ),
    /Shared rate limit store unavailable/,
  );
});

test('GET /health returns degraded 503 when using in-memory repositories', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    const body = (await response.json()) as {
      status: string;
      service: string;
      persistenceMode: string;
      runtimeMode: string;
      dbReachable: boolean;
      version: {
        gitShaShort: string | null;
        deploymentIdentifier: string | null;
        scorerRuntimeVersion: string;
        metadataComplete: boolean;
      };
    };

    assert.equal(response.status, 503);
    assert.equal(body.status, 'degraded');
    assert.equal(body.service, 'api');
    assert.equal(body.persistenceMode, 'in_memory');
    assert.equal(body.dbReachable, false);
    assert.equal(typeof body.version.scorerRuntimeVersion, 'string');
  } finally {
    server.close();
  }
});

test('GET /health response body includes persistence mode indicators', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    const body = (await response.json()) as Record<string, unknown>;

    // All required persistence indicators must be present
    assert.ok('status' in body, 'response must include status');
    assert.ok(
      'persistenceMode' in body,
      'response must include persistenceMode',
    );
    assert.ok('dbReachable' in body, 'response must include dbReachable');
    assert.ok('runtimeMode' in body, 'response must include runtimeMode');
    assert.ok('version' in body, 'response must include version');
  } finally {
    server.close();
  }
});

test('GET /api/health/runtime returns runtime metadata for operator auth', async () => {
  const previousOperatorKey = process.env.UNIT_TALK_API_KEY_OPERATOR;
  const previousGitSha = process.env.UNIT_TALK_GIT_SHA;
  const previousBuildTimestamp = process.env.UNIT_TALK_BUILD_TIMESTAMP;
  const previousDeploymentId = process.env.UNIT_TALK_DEPLOYMENT_ID;

  process.env.UNIT_TALK_API_KEY_OPERATOR = 'op-runtime-test-key';
  process.env.UNIT_TALK_GIT_SHA = '1234567890abcdef1234567890abcdef12345678';
  process.env.UNIT_TALK_BUILD_TIMESTAMP = '2026-05-09T22:00:00.000Z';
  process.env.UNIT_TALK_DEPLOYMENT_ID = 'deploy-utv2-869';

  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/health/runtime`,
      {
        headers: {
          authorization: 'Bearer op-runtime-test-key',
        },
      },
    );
    const body = (await response.json()) as {
      build: {
        gitShaShort: string | null;
        deploymentIdentifier: string | null;
        metadataComplete: boolean;
      };
      scorer: {
        runtimeVersion: string;
        systemRunType: string;
      };
    };

    assert.equal(response.status, 200);
    assert.equal(body.build.gitShaShort, '1234567890ab');
    assert.equal(body.build.deploymentIdentifier, 'deploy-utv2-869');
    assert.equal(body.build.metadataComplete, true);
    assert.equal(body.scorer.runtimeVersion, 'candidate-scoring-ownership-v1');
    assert.equal(body.scorer.systemRunType, 'candidate.scoring');
  } finally {
    server.close();
    restoreEnv('UNIT_TALK_API_KEY_OPERATOR', previousOperatorKey);
    restoreEnv('UNIT_TALK_GIT_SHA', previousGitSha);
    restoreEnv('UNIT_TALK_BUILD_TIMESTAMP', previousBuildTimestamp);
    restoreEnv('UNIT_TALK_DEPLOYMENT_ID', previousDeploymentId);
  }
});

test('GET /api/runtime/truth returns redacted operator runtime truth', async () => {
  const previousOperatorKey = process.env.UNIT_TALK_API_KEY_OPERATOR;
  const previousGitSha = process.env.UNIT_TALK_GIT_SHA;
  const previousDeploymentId = process.env.UNIT_TALK_DEPLOYMENT_ID;

  process.env.UNIT_TALK_API_KEY_OPERATOR = 'op-runtime-truth-secret';
  process.env.UNIT_TALK_GIT_SHA = 'abcdef1234567890abcdef1234567890abcdef12';
  process.env.UNIT_TALK_DEPLOYMENT_ID = 'deploy-runtime-truth';

  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/runtime/truth`,
      {
        headers: {
          authorization: 'Bearer op-runtime-truth-secret',
        },
      },
    );
    const body = (await response.json()) as {
      service: string;
      runtimeMode: string;
      persistenceMode: string;
      auth: { enabled: boolean; mode: string };
      work: {
        doingRealWork: boolean;
        dryRun: boolean;
        workerTargets: string[];
        lastWorkAt: string | null;
      };
      details: {
        build: { gitShaShort: string | null; deploymentIdentifier: string | null };
        auth: { configuredKeyCount: number };
      };
      redaction: { secretsExposed: boolean };
    };

    assert.equal(response.status, 200);
    assert.equal(body.service, 'api');
    assert.equal(body.persistenceMode, 'in_memory');
    assert.equal(body.auth.enabled, true);
    assert.equal(body.auth.mode, 'enabled');
    assert.deepEqual(body.work.workerTargets, []);
    assert.equal(body.work.doingRealWork, false);
    assert.equal(body.work.dryRun, false);
    assert.equal(body.work.lastWorkAt, null);
    assert.equal(body.details.build.gitShaShort, 'abcdef123456');
    assert.equal(body.details.build.deploymentIdentifier, 'deploy-runtime-truth');
    assert.equal(body.details.auth.configuredKeyCount >= 1, true);
    assert.equal(body.redaction.secretsExposed, false);
    assert.equal(JSON.stringify(body).includes('op-runtime-truth-secret'), false);
  } finally {
    server.close();
    restoreEnv('UNIT_TALK_API_KEY_OPERATOR', previousOperatorKey);
    restoreEnv('UNIT_TALK_GIT_SHA', previousGitSha);
    restoreEnv('UNIT_TALK_DEPLOYMENT_ID', previousDeploymentId);
  }
});

test('buildApiRuntimeTruth marks database persistence as real API work', () => {
  const runtime = createApiRuntimeDependencies({
    repositories: createInMemoryRepositoryBundle(),
  });
  runtime.persistenceMode = 'database';

  const report = buildApiRuntimeTruth(runtime, '2026-05-13T12:00:00.000Z');

  assert.equal(report.observedAt, '2026-05-13T12:00:00.000Z');
  assert.equal(report.work.doingRealWork, true);
  assert.equal(report.work.reason, 'database persistence is active for API writes');
});

test('GET /health uses a valid UUID probe when persistenceMode is database', async () => {
  const previousSupabaseUrl = process.env.SUPABASE_URL;
  const previousSupabaseAnonKey = process.env.SUPABASE_ANON_KEY;
  const previousSupabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = 'not-a-url';
  process.env.SUPABASE_ANON_KEY = 'anon-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';

  const repositories = createInMemoryRepositoryBundle();
  let probedPickId: string | null = null;
  repositories.picks.findPickById = async (pickId: string) => {
    probedPickId = pickId;
    return null;
  };

  const runtime = createApiRuntimeDependencies({ repositories });
  runtime.persistenceMode = 'database';
  const server = createApiServer({ runtime });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    const body = (await response.json()) as {
      status: string;
      dbReachable: boolean;
    };

    assert.equal(response.status, 200);
    assert.equal(body.status, 'healthy');
    assert.equal(body.dbReachable, true);
    assert.equal(probedPickId, '00000000-0000-0000-0000-000000000000');
  } finally {
    server.close();
    restoreEnv('SUPABASE_URL', previousSupabaseUrl);
    restoreEnv('SUPABASE_ANON_KEY', previousSupabaseAnonKey);
    restoreEnv('SUPABASE_SERVICE_ROLE_KEY', previousSupabaseServiceRoleKey);
  }
});

test('GET /health exposes queue health and fails when pending work has no delivery truth', async () => {
  const previousSupabaseUrl = process.env.SUPABASE_URL;
  const previousSupabaseAnonKey = process.env.SUPABASE_ANON_KEY;
  const previousSupabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = 'not-a-url';
  process.env.SUPABASE_ANON_KEY = 'anon-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';

  const repositories = createInMemoryRepositoryBundle();
  repositories.picks.findPickById = async () => null;

  const runtime = createApiRuntimeDependencies({ repositories });
  runtime.persistenceMode = 'database';
  runtime.queueHealth = evaluateQueueHealth({
    observedAt: '2026-05-13T12:00:00.000Z',
    workerTargets: ['discord:best-bets'],
    outboxRows: [
      {
        id: 'pending-without-delivery',
        status: 'pending',
        target: 'discord:best-bets',
        createdAt: '2026-05-13T11:59:00.000Z',
        updatedAt: '2026-05-13T11:59:00.000Z',
      },
    ],
  });

  const server = createApiServer({ runtime });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    const body = (await response.json()) as {
      status: string;
      queueHealth: { status: string; pendingCount: number; alerts: Array<{ code: string }> };
      warnings: string[];
    };

    assert.equal(response.status, 503);
    assert.equal(body.status, 'down');
    assert.equal(body.queueHealth.status, 'down');
    assert.equal(body.queueHealth.pendingCount, 1);
    assert.ok(body.queueHealth.alerts.some((alert) => alert.code === 'delivery_missing'));
    assert.ok(body.warnings.some((warning) => warning.includes('no successful delivery')));
    assert.equal(
      runtime.metricsCollector.snapshot().gauges['distribution_outbox_pending_total']?.[0]?.value,
      1,
    );
  } finally {
    server.close();
    restoreEnv('SUPABASE_URL', previousSupabaseUrl);
    restoreEnv('SUPABASE_ANON_KEY', previousSupabaseAnonKey);
    restoreEnv('SUPABASE_SERVICE_ROLE_KEY', previousSupabaseServiceRoleKey);
  }
});

test('GET /health fails when a qualified pick has no active outbox row', async () => {
  const previousSupabaseUrl = process.env.SUPABASE_URL;
  const previousSupabaseAnonKey = process.env.SUPABASE_ANON_KEY;
  const previousSupabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = 'not-a-url';
  process.env.SUPABASE_ANON_KEY = 'anon-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';

  const repositories = createInMemoryRepositoryBundle();
  await createQualifiedPick(repositories);
  await releaseHealthTarget(repositories, 'best-bets');

  const runtime = createApiRuntimeDependencies({ repositories });
  runtime.persistenceMode = 'database';
  const server = createApiServer({ runtime });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    const body = (await response.json()) as {
      status: string;
      zombiePicks: {
        status: string;
        count: number;
        remediation: string | null;
      };
      warnings: string[];
    };

    assert.equal(response.status, 503);
    assert.equal(body.status, 'down');
    assert.equal(body.zombiePicks.status, 'down');
    assert.equal(body.zombiePicks.count, 1);
    assert.match(body.zombiePicks.remediation ?? '', /\/api\/picks\/:id\/requeue/);
    assert.ok(body.warnings.some((warning) => warning.includes('zombie picks detected')));
  } finally {
    server.close();
    restoreEnv('SUPABASE_URL', previousSupabaseUrl);
    restoreEnv('SUPABASE_ANON_KEY', previousSupabaseAnonKey);
    restoreEnv('SUPABASE_SERVICE_ROLE_KEY', previousSupabaseServiceRoleKey);
  }
});

test('WORK-2026100901: a thrown zombie check degrades /health with HTTP 503, never healthy', async () => {
  const previousSupabaseUrl = process.env.SUPABASE_URL;
  const previousSupabaseAnonKey = process.env.SUPABASE_ANON_KEY;
  const previousSupabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = 'not-a-url';
  process.env.SUPABASE_ANON_KEY = 'anon-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';

  const repositories = createInMemoryRepositoryBundle();
  await createQualifiedPick(repositories);
  await releaseHealthTarget(repositories, 'best-bets');
  repositories.outbox.findByPickAndTarget = async () => {
    throw new Error('zombie read exploded');
  };

  const runtime = createApiRuntimeDependencies({ repositories });
  runtime.persistenceMode = 'database';
  const server = createApiServer({ runtime });
  server.listen(0);
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    const body = (await response.json()) as {
      status: string;
      zombiePicks: { status: string; remediation: string | null };
      warnings: string[];
    };

    assert.equal(response.status, 503);
    assert.equal(body.status, 'degraded');
    assert.equal(body.zombiePicks.status, 'unknown');
    assert.match(body.zombiePicks.remediation ?? '', /zombie read exploded/u);
    assert.ok(
      body.warnings.some((warning) => warning.includes('zombie pick health unknown')),
    );
  } finally {
    server.close();
    restoreEnv('SUPABASE_URL', previousSupabaseUrl);
    restoreEnv('SUPABASE_ANON_KEY', previousSupabaseAnonKey);
    restoreEnv('SUPABASE_SERVICE_ROLE_KEY', previousSupabaseServiceRoleKey);
  }
});

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
    return;
  }

  process.env[name] = value;
}

test('createApiRuntimeDependencies logs redacted database credential failures in production', () => {
  const output = captureConsoleError(() => {
    assert.throws(
      () =>
        createApiRuntimeDependencies({
          environment: makeProductionApiEnvironment({
            SUPABASE_URL: undefined,
            SUPABASE_ANON_KEY: undefined,
            SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret',
            UNIT_TALK_API_KEY_OPERATOR: 'operator-secret',
          }),
        }),
      /missing required env vars: SUPABASE_URL, SUPABASE_ANON_KEY/i,
    );
  });

  assert.match(output, /\[api\] Startup config invalid:/);
  assert.match(output, /"category":"database_credentials"/);
  assert.match(output, /"service":"api"/);
  assert.match(output, /"runtimeMode":"fail_closed"/);
  assert.match(output, /"missingKeys":\["SUPABASE_URL","SUPABASE_ANON_KEY"\]/);
  assert.equal(output.includes('service-role-secret'), false);
  assert.equal(output.includes('operator-secret'), false);
});

test('createApiRuntimeDependencies logs redacted service auth failures in production', () => {
  const output = captureConsoleError(() => {
    assert.throws(
      () =>
        createApiRuntimeDependencies({
          environment: makeProductionApiEnvironment({
            UNIT_TALK_API_KEY_OPERATOR: undefined,
            UNIT_TALK_API_KEY_SUBMITTER: undefined,
            UNIT_TALK_API_KEY_SETTLER: undefined,
            UNIT_TALK_API_KEY_POSTER: undefined,
            UNIT_TALK_API_KEY_WORKER: undefined,
            UNIT_TALK_CC_API_KEY: undefined,
            UNIT_TALK_INGESTOR_API_KEY: undefined,
            UNIT_TALK_BOT_API_KEY: undefined,
          }),
        }),
      /requires at least one API auth env var/i,
    );
  });

  assert.match(output, /"category":"service_auth"/);
  assert.match(output, /"service":"api"/);
  assert.match(output, /"runtimeMode":"fail_closed"/);
  assert.match(output, /"missingKeys":\["UNIT_TALK_API_KEY_OPERATOR"/);
  assert.equal(output.includes('service-role-key'), false);
});

test('POST /api/submissions returns created submission payload', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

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
        }),
      },
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: {
        pickId: string;
        lifecycleState: string;
      };
    };

    assert.equal(response.status, 201);
    assert.equal(body.ok, true);
    assert.ok(body.data?.pickId);
    assert.equal(body.data?.lifecycleState, 'validated');
  } finally {
    server.close();
  }
});

test('GET /api/alerts/recent returns empty state when no detections exist', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/alerts/recent`,
    );
    const body = (await response.json()) as {
      detections: unknown[];
      total: number;
    };

    assert.equal(response.status, 200);
    assert.deepEqual(body, {
      detections: [],
      total: 0,
    });
  } finally {
    server.close();
  }
});

test('GET /api/alerts/status returns env-backed status and recent counts', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const currentSnapshotAt = new Date().toISOString();
  const baselineSnapshotAt = new Date(
    Date.now() - 30 * 60 * 1000,
  ).toISOString();
  await repositories.alertDetections.saveDetection({
    idempotencyKey: 'status-notable',
    eventId: 'event-1',
    participantId: null,
    marketKey: 'totals/nba',
    bookmakerKey: 'draftkings',
    baselineSnapshotAt,
    currentSnapshotAt,
    oldLine: 224.5,
    newLine: 226,
    lineChange: 1.5,
    lineChangeAbs: 1.5,
    velocity: 0.05,
    timeElapsedMinutes: 30,
    direction: 'up',
    marketType: 'total',
    tier: 'notable',
    steamDetected: false,
    metadata: {},
  });
  const failedDetection = await repositories.alertDetections.saveDetection({
    idempotencyKey: 'status-failed',
    eventId: 'event-2',
    participantId: null,
    marketKey: 'spreads/nba',
    bookmakerKey: 'fanduel',
    baselineSnapshotAt,
    currentSnapshotAt,
    oldLine: 4.5,
    newLine: 7,
    lineChange: 2.5,
    lineChangeAbs: 2.5,
    velocity: 0.083,
    timeElapsedMinutes: 30,
    direction: 'up',
    marketType: 'spread',
    tier: 'alert-worthy',
    steamDetected: true,
    metadata: {},
    notified: false,
  });
  assert.ok(failedDetection);
  await repositories.audit.record({
    entityType: 'alert_notification',
    entityId: failedDetection.id,
    entityRef: failedDetection.id,
    action: 'notify_attempt',
    actor: 'system:test',
    payload: {
      attempt: 3,
      statusCode: 500,
      error: 'discord returned 500',
    },
  });

  const previousEnabled = process.env.ALERT_AGENT_ENABLED;
  const previousDryRun = process.env.ALERT_DRY_RUN;
  const previousMinTier = process.env.ALERT_MIN_TIER;
  const previousLookback = process.env.ALERT_LOOKBACK_MINUTES;
  const previousSystemPicks = process.env.SYSTEM_PICKS_ENABLED;
  process.env.ALERT_AGENT_ENABLED = 'false';
  process.env.ALERT_DRY_RUN = 'false';
  process.env.ALERT_MIN_TIER = 'alert-worthy';
  process.env.ALERT_LOOKBACK_MINUTES = '120';
  process.env.SYSTEM_PICKS_ENABLED = 'true';

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/alerts/status`,
    );
    const body = (await response.json()) as {
      enabled: boolean;
      dryRun: boolean;
      systemPicksEnabled: boolean;
      effectiveMode: 'disabled' | 'dry-run' | 'live';
      minTier: string;
      lookbackMinutes: number;
      activeSports: string[];
      systemPickEligibleMarketTypes: string[];
      systemPickBlockedMarketTypes: string[];
      last1h: {
        notable: number;
        alertWorthy: number;
        notified: number;
        failedDeliveries: number;
        steamEvents: number;
      };
      lastDetectedAt: string | null;
    };

    assert.equal(response.status, 200);
    assert.equal(body.enabled, false);
    assert.equal(body.dryRun, false);
    assert.equal(body.systemPicksEnabled, true);
    assert.equal(body.effectiveMode, 'disabled');
    assert.equal(body.minTier, 'alert-worthy');
    assert.equal(body.lookbackMinutes, 120);
    assert.deepEqual(body.activeSports, ['NBA', 'NHL', 'MLB']);
    assert.deepEqual(body.systemPickEligibleMarketTypes, [
      'moneyline',
      'spread',
      'total',
    ]);
    assert.deepEqual(body.systemPickBlockedMarketTypes, ['player_prop']);
    assert.equal(body.last1h.notable, 1);
    assert.equal(body.last1h.alertWorthy, 1);
    assert.equal(body.last1h.notified, 0);
    assert.equal(body.last1h.failedDeliveries, 1);
    assert.equal(body.last1h.steamEvents, 1);
    assert.equal(body.lastDetectedAt, currentSnapshotAt);
  } finally {
    server.close();
    restoreEnv('ALERT_AGENT_ENABLED', previousEnabled);
    restoreEnv('ALERT_DRY_RUN', previousDryRun);
    restoreEnv('ALERT_MIN_TIER', previousMinTier);
    restoreEnv('ALERT_LOOKBACK_MINUTES', previousLookback);
    restoreEnv('SYSTEM_PICKS_ENABLED', previousSystemPicks);
  }
});

test('GET /api/alerts/signal-quality returns insufficient-data empty state when no settled alert-agent picks exist', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/alerts/signal-quality`,
    );
    const body = (await response.json()) as {
      periods: Record<
        string,
        {
          count: number;
          sufficientSample: boolean;
          avgClvPct: number | null;
          winRate: number | null;
        }
      >;
      bySport: Record<string, unknown>;
      insufficientData: boolean;
      minimumSampleRequired: number;
      dataGaps: string[];
    };

    assert.equal(response.status, 200);
    assert.equal(body.periods['30d']?.count, 0);
    assert.equal(body.periods['30d']?.sufficientSample, false);
    assert.equal(body.periods['30d']?.avgClvPct, null);
    assert.equal(body.periods['30d']?.winRate, null);
    assert.deepEqual(body.bySport, {});
    assert.equal(body.insufficientData, true);
    assert.equal(body.minimumSampleRequired, 10);
    assert.deepEqual(body.dataGaps, [
      'rlm_public_money_pct_not_available',
      'sharp_book_classification_requires_longitudinal_first_mover_data',
    ]);
  } finally {
    server.close();
  }
});

test('GET /api/alerts/signal-quality returns aggregated alert-agent CLV and bySport metrics', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const now = Date.now();
  for (let index = 0; index < 10; index += 1) {
    await createSettledAlertAgentPick(repositories, {
      selection: `NBA signal ${index}`,
      sport: 'NBA',
      settledAt: new Date(
        now - (index + 2) * 24 * 60 * 60 * 1000,
      ).toISOString(),
      result: index < 7 ? 'win' : 'loss',
      clvPercent: 2,
    });
  }
  await createSettledAlertAgentPick(repositories, {
    selection: 'MLB signal',
    sport: 'MLB',
    settledAt: new Date(now - 5 * 24 * 60 * 60 * 1000).toISOString(),
    result: 'push',
    clvPercent: 1,
  });

  const server = createApiServer({ repositories });
  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/alerts/signal-quality`,
    );
    const body = (await response.json()) as {
      periods: Record<
        string,
        {
          count: number;
          avgClvPct: number | null;
          winRate: number | null;
          sufficientSample: boolean;
        }
      >;
      bySport: Record<
        string,
        { count: number; avgClvPct: number | null; winRate: number | null }
      >;
      insufficientData: boolean;
    };

    assert.equal(response.status, 200);
    assert.deepEqual(body.periods['30d'], {
      count: 11,
      avgClvPct: 1.9091,
      winRate: 0.6364,
      sufficientSample: true,
    });
    assert.deepEqual(body.bySport, {
      MLB: {
        count: 1,
        avgClvPct: null,
        winRate: null,
      },
      NBA: {
        count: 10,
        avgClvPct: 2,
        winRate: 0.7,
      },
    });
    assert.equal(body.insufficientData, false);
  } finally {
    server.close();
  }
});

test('GET /api/shadow-models/summary returns grouped model-driven shadow outcomes', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const first = await processShadowSubmission(
    {
      source: 'model-driven',
      market: 'NBA spread',
      selection: 'Knicks -4.5',
      confidence: 0.82,
      eventName: 'Knicks vs Celtics',
      metadata: {
        sport: 'NBA',
        modelName: 'nba-spread-shadow',
      },
    },
    repositories,
  );

  await repositories.settlements.record({
    pickId: first.pick.id,
    status: 'settled',
    result: 'win',
    source: 'operator',
    confidence: 'confirmed',
    evidenceRef: 'shadow://route-test',
    settledBy: 'server-test',
    settledAt: '2026-04-03T19:15:00.000Z',
    payload: {},
  });

  const server = createApiServer({ repositories });
  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/shadow-models/summary`,
    );
    const body = (await response.json()) as {
      summaries: Array<{
        modelName: string;
        sport: string | null;
        wins: number;
        settledPredictions: number;
      }>;
      count: number;
    };

    assert.equal(response.status, 200);
    assert.equal(body.count, 1);
    assert.equal(body.summaries[0]?.modelName, 'nba-spread-shadow');
    assert.equal(body.summaries[0]?.sport, 'NBA');
    assert.equal(body.summaries[0]?.wins, 1);
    assert.equal(body.summaries[0]?.settledPredictions, 1);
  } finally {
    server.close();
  }
});

test('POST /api/picks/:id/settle settles a posted pick', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await processSubmission(
    {
      source: 'api',
      market: 'NBA rebounds',
      selection: 'Player Over 10.5',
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

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/settle`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          status: 'settled',
          result: 'win',
          source: 'operator',
          confidence: 'confirmed',
          evidenceRef: 'boxscore://server-test',
          settledBy: 'operator',
        }),
      },
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: {
        settlementStatus: string;
        finalLifecycleState: string;
        downstream: {
          effectiveSettlementResult: string | null;
          totalRecords: number;
          lossAttributionClassification: string | null;
        };
      };
    };

    assert.equal(response.status, 201);
    assert.equal(body.ok, true);
    assert.equal(body.data?.settlementStatus, 'settled');
    assert.equal(body.data?.finalLifecycleState, 'settled');
    assert.equal(body.data?.downstream.effectiveSettlementResult, 'win');
    assert.equal(body.data?.downstream.totalRecords, 1);
    assert.equal(body.data?.downstream.lossAttributionClassification, null);
  } finally {
    server.close();
  }
});

test('GET /api/reference-data/catalog returns full catalog', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/reference-data/catalog`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: {
        sports: {
          id: string;
          name: string;
          marketTypes: string[];
          statTypes: string[];
          teams: string[];
        }[];
        sportsbooks: { id: string; name: string }[];
        cappers: { id: string; displayName: string }[];
        ticketTypes: { id: string; name: string; enabled: boolean }[];
        officialPickSports: string[];
      };
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.ok(body.data);
    assert.deepEqual(body.data.officialPickSports, [...OFFICIAL_PICK_SPORTS]);
    assert.equal(body.data.sports.length, 10);
    assert.equal(body.data.sportsbooks.length, 10);
    assert.ok(
      body.data.sportsbooks.some((sportsbook) => sportsbook.id === 'fanatics'),
    );
    assert.ok(
      !body.data.sportsbooks.some(
        (sportsbook) => sportsbook.id === 'williamhill',
      ),
    );
    assert.ok(
      !body.data.sportsbooks.some((sportsbook) => sportsbook.id === 'sgo'),
    );
    assert.ok(body.data.cappers.some((capper) => capper.id === 'griff843'));

    const nba = body.data.sports.find((s) => s.id === 'NBA');
    assert.ok(nba);
    assert.ok(nba.marketTypes.includes('player-prop'));
    assert.ok(nba.statTypes.includes('Points'));
    assert.ok(nba.statTypes.includes('Points + Rebounds + Assists'));
    assert.equal(nba.teams.length, 30);

    const wnba = body.data.sports.find((s) => s.id === 'WNBA');
    assert.ok(wnba);
    assert.ok(wnba.marketTypes.includes('moneyline'));
    assert.ok(wnba.marketTypes.includes('spread'));
    assert.ok(wnba.marketTypes.includes('total'));
    assert.ok(wnba.statTypes.includes('Points'));
    assert.equal(wnba.teams.length, 0);
  } finally {
    server.close();
  }
});

test('WNBA Track Only team submission validates and persists governed participants and sport', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const participants = [
    { participantId: 'wnba-lynx', displayName: 'Minnesota Lynx' },
    { participantId: 'wnba-liberty', displayName: 'New York Liberty' },
  ] as const;
  repositories.referenceData.searchTeams = async (sportId, query) => {
    assert.equal(sportId, 'WNBA');
    return participants
      .filter((participant) => participant.displayName === query)
      .map((participant) => ({ ...participant, sport: 'WNBA' }));
  };

  const eventName = 'Minnesota Lynx @ New York Liberty';
  const payload: SubmissionPayload = {
    source: 'smart-form',
    market: 'wnba-spread',
    selection: 'Minnesota Lynx',
    line: 2.5,
    odds: -110,
    stakeUnits: 1,
    confidence: 0.7,
    eventName,
    metadata: {
      sport: 'WNBA',
      distributionMode: 'track-only',
      participantResolution: {
        resolution: 'canonical',
        sportId: 'WNBA',
        eventId: null,
        enteredEventName: eventName,
        away: {
          participantType: 'team',
          participantId: participants[0].participantId,
          displayName: participants[0].displayName,
        },
        home: {
          participantType: 'team',
          participantId: participants[1].participantId,
          displayName: participants[1].displayName,
        },
      },
    },
  };

  const response = await submitPickController(payload, repositories);
  assert.equal(response.status, 201);
  assert.ok(response.body.ok);
  if (!response.body.ok) return;
  assert.equal(response.body.data.outboxEnqueued, false);
  assert.equal(response.body.data.deliveryPosture, 'track-only');

  const persisted = await repositories.picks.findPickById(response.body.data.pickId);
  assert.ok(persisted);
  assert.equal(persisted.sport_id, 'WNBA');
  const metadata = persisted.metadata as Record<string, unknown>;
  const resolution = metadata['participantResolution'] as Record<string, unknown>;
  assert.equal((resolution['away'] as Record<string, unknown>)['participantId'], 'wnba-lynx');
  assert.equal((resolution['home'] as Record<string, unknown>)['participantId'], 'wnba-liberty');
});

test('a pick sent twice is answered as a duplicate, with the stake it was first saved at', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const payload: SubmissionPayload = {
    source: 'api',
    market: 'player.points',
    selection: 'Jalen Brunson Over 24.5',
    line: 24.5,
    odds: -110,
    stakeUnits: 1,
    eventName: 'Knicks vs Heat',
    metadata: { sport: 'NBA', distributionMode: 'track-only' },
  };
  const send = async (stakeUnits: number) => {
    const { body } = await submitPickController({ ...payload, stakeUnits }, repositories);
    assert.ok(body.ok);
    return body.data;
  };

  const first = await send(1);
  assert.equal(first.duplicate, undefined);
  assert.equal(first.savedAt, undefined);

  const second = await send(3);
  assert.equal(second.pickId, first.pickId);
  assert.equal(second.duplicate, true);
  assert.equal(second.savedUnits, 1);
  assert.ok(second.savedAt);
});

test('GET /api/reference-data/search/teams returns matching teams', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/reference-data/search/teams?sport=NBA&q=Kni`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: { displayName: string }[];
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.ok(body.data);
    assert.ok(body.data.length > 0);
    assert.ok(body.data.some((t) => t.displayName === 'Knicks'));
  } finally {
    server.close();
  }
});

test('GET /api/reference-data/availability distinguishes populated and empty sport datasets', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/reference-data/availability?sport=NBA`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: { sportId: string; teamsAvailable: boolean; playersAvailable: boolean };
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.data, {
      sportId: 'NBA',
      teamsAvailable: true,
      playersAvailable: false,
    });
  } finally {
    server.close();
  }
});

test('GET /api/reference-data/search/players constrains results to selected team and event', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.referenceData = {
    ...repositories.referenceData,
    async searchPlayers() {
      return [
        { participantId: 'player-lebron', displayName: 'LeBron James', sport: 'NBA', teamId: 'team-lakers' },
        { participantId: 'player-harden', displayName: 'James Harden', sport: 'NBA', teamId: 'team-clippers' },
      ];
    },
    async getEventBrowse(eventId: string) {
      if (eventId !== 'event-lakers-clippers') return null;
      return {
        eventId,
        externalId: null,
        eventName: 'Lakers vs Clippers',
        eventDate: '2026-08-30',
        startTime: null,
        status: 'scheduled',
        sportId: 'NBA',
        leagueId: 'nba',
        participants: [
          {
            participantId: 'player-lebron',
            canonicalId: 'player-lebron',
            participantType: 'player' as const,
            displayName: 'LeBron James',
            role: 'competitor',
            teamId: 'team-lakers',
            teamName: 'Lakers',
          },
        ],
        offers: [],
      };
    },
  };
  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/reference-data/search/players?sport=NBA&q=James&teamId=team-lakers&eventId=event-lakers-clippers`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: Array<{ participantId: string; teamId: string | null }>;
    };

    assert.equal(response.status, 200);
    assert.deepEqual(body.data, [
      { participantId: 'player-lebron', displayName: 'LeBron James', sport: 'NBA', teamId: 'team-lakers' },
    ]);
  } finally {
    server.close();
  }
});

test('GET /api/reference-data/leagues returns canonical leagues for a sport', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.referenceData = {
    ...repositories.referenceData,
    async listLeagues(sportId: string) {
      return sportId === 'NBA'
        ? [{ id: 'nba', sportId: 'NBA', displayName: 'NBA' }]
        : [];
    },
    async listMatchups() {
      return [];
    },
    async getEventBrowse() {
      return null;
    },
  };

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/reference-data/leagues?sport=NBA`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: Array<{ id: string; sportId: string }>;
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.data, [
      { id: 'nba', sportId: 'NBA', displayName: 'NBA' },
    ]);
  } finally {
    server.close();
  }
});

test('GET /api/reference-data/matchups returns canonical matchup browse rows', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.referenceData = {
    ...repositories.referenceData,
    async listLeagues() {
      return [];
    },
    async listMatchups(sportId: string, date: string) {
      if (sportId !== 'NBA' || date !== '2026-04-02') {
        return [];
      }
      return [
        {
          eventId: 'event-1',
          externalId: 'NBA_20260402_DEN_UTA',
          eventName: 'Nuggets vs Jazz',
          eventDate: '2026-04-02',
          startTime: null,
          status: 'scheduled',
          sportId: 'NBA',
          leagueId: 'nba',
          teams: [
            {
              participantId: 'team-uta',
              teamId: 'nba:jazz',
              displayName: 'Jazz',
              role: 'home' as const,
            },
            {
              participantId: 'team-den',
              teamId: 'nba:nuggets',
              displayName: 'Nuggets',
              role: 'away' as const,
            },
          ],
        },
      ];
    },
    async getEventBrowse() {
      return null;
    },
  };

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/reference-data/matchups?sport=NBA&date=2026-04-02`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: Array<{
        eventId: string;
        teams: Array<{ teamId: string | null; role: string }>;
      }>;
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.data?.[0]?.eventId, 'event-1');
    assert.equal(body.data?.[0]?.teams[0]?.teamId, 'nba:jazz');
    assert.equal(body.data?.[0]?.teams[1]?.role, 'away');
  } finally {
    server.close();
  }
});

test('GET /api/reference-data/events/:id/browse returns grouped live offers with canonical entities', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.referenceData = {
    ...repositories.referenceData,
    async listLeagues() {
      return [];
    },
    async listMatchups() {
      return [];
    },
    async getEventBrowse(eventId: string) {
      if (eventId !== 'event-1') {
        return null;
      }
      return {
        eventId: 'event-1',
        externalId: 'NBA_20260402_DEN_UTA',
        eventName: 'Nuggets vs Jazz',
        eventDate: '2026-04-02',
        startTime: null,
        status: 'scheduled',
        sportId: 'NBA',
        leagueId: 'nba',
        participants: [
          {
            participantId: 'player-murray',
            canonicalId: 'player-murray',
            participantType: 'player' as const,
            displayName: 'Jamal Murray',
            role: 'competitor',
            teamId: 'nba:nuggets',
            teamName: 'Nuggets',
          },
        ],
        offers: [
          {
            sportsbookId: 'draftkings',
            sportsbookName: 'DraftKings',
            marketTypeId: 'player_assists_ou',
            marketDisplayName: 'Player Assists',
            participantId: 'player-murray',
            participantName: 'Jamal Murray',
            line: 7,
            overOdds: -140,
            underOdds: 110,
            snapshotAt: '2026-04-02T00:00:00.000Z',
            providerKey: 'odds-api:draftkings',
            providerMarketKey: 'assists-all-game-ou',
            providerParticipantId: 'JAMAL_MURRAY_1_NBA',
          },
        ],
      };
    },
  };

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/reference-data/events/event-1/browse`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: {
        participants: Array<{ canonicalId: string | null }>;
        offers: Array<{
          sportsbookId: string | null;
          marketTypeId: string | null;
          participantName: string | null;
        }>;
      };
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.data?.participants[0]?.canonicalId, 'player-murray');
    assert.equal(body.data?.offers[0]?.sportsbookId, 'draftkings');
    assert.equal(body.data?.offers[0]?.marketTypeId, 'player_assists_ou');
    assert.equal(body.data?.offers[0]?.participantName, 'Jamal Murray');
  } finally {
    server.close();
  }
});

test('GET /api/reference-data/search returns canonical browse search results with matchup context', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.referenceData = {
    ...repositories.referenceData,
    async searchBrowse(sportId: string, date: string, query: string) {
      if (sportId !== 'NBA' || date !== '2026-04-02' || query !== 'Jam') {
        return [];
      }

      return [
        {
          resultType: 'player' as const,
          participantId: 'player-murray',
          displayName: 'Jamal Murray',
          contextLabel: 'Nuggets · Jazz @ Nuggets · Apr 2, 7:00 PM',
          teamId: 'nba:nuggets',
          teamName: 'Nuggets',
          matchup: {
            eventId: 'event-1',
            externalId: 'NBA_20260402_DEN_UTA',
            eventName: 'Nuggets vs Jazz',
            eventDate: '2026-04-02T23:00:00.000Z',
            startTime: null,
            status: 'scheduled',
            sportId: 'NBA',
            leagueId: 'nba',
            teams: [
              {
                participantId: 'team-uta',
                teamId: 'nba:jazz',
                displayName: 'Jazz',
                role: 'away' as const,
              },
              {
                participantId: 'team-den',
                teamId: 'nba:nuggets',
                displayName: 'Nuggets',
                role: 'home' as const,
              },
            ],
          },
        },
      ];
    },
  };

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/reference-data/search?sport=NBA&date=2026-04-02&q=Jam`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: Array<{
        resultType: string;
        displayName: string;
        matchup: { eventId: string };
      }>;
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.data?.[0]?.resultType, 'player');
    assert.equal(body.data?.[0]?.displayName, 'Jamal Murray');
    assert.equal(body.data?.[0]?.matchup.eventId, 'event-1');
  } finally {
    server.close();
  }
});

test('GET /api/reference-data/search/teams returns 400 without sport param', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/reference-data/search/teams?q=Kni`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      error: { code: string };
    };

    assert.equal(response.status, 400);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'MISSING_PARAM');
  } finally {
    server.close();
  }
});

test('GET /api/reference-data/search/teams returns 400 for short query', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/reference-data/search/teams?sport=NBA&q=K`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      error: { code: string };
    };

    assert.equal(response.status, 400);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'QUERY_TOO_SHORT');
  } finally {
    server.close();
  }
});

test('POST /api/picks/:id/settle returns downstream loss attribution when inputs exist', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await processSubmission(
    {
      source: 'api',
      market: 'NBA rebounds',
      selection: 'Player Over 10.5',
      metadata: {
        lossAttribution: {
          ev: 5.2,
          clvAtBet: -4.2,
          clvAtClose: -4.1,
          hasFeatureSnapshot: true,
        },
      },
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

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/settle`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          status: 'settled',
          result: 'loss',
          source: 'operator',
          confidence: 'confirmed',
          evidenceRef: 'boxscore://server-test-loss',
          settledBy: 'operator',
        }),
      },
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: {
        downstream: {
          effectiveSettlementResult: string | null;
          lossAttributionClassification: string | null;
        };
      };
    };

    assert.equal(response.status, 201);
    assert.equal(body.ok, true);
    assert.equal(body.data?.downstream.effectiveSettlementResult, 'loss');
    assert.equal(
      body.data?.downstream.lossAttributionClassification,
      'PRICE_MISS',
    );
  } finally {
    server.close();
  }
});

test('POST /api/picks/:id/requeue returns 404 when pick does not exist', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/missing-pick/requeue`,
      { method: 'POST' },
    );
    const body = (await response.json()) as {
      ok: boolean;
      error: { code: string };
    };

    assert.equal(response.status, 404);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'PICK_NOT_FOUND');
  } finally {
    server.close();
  }
});

test('POST /api/picks/:id/requeue returns 422 when pick is not qualified', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await processSubmission(
    {
      source: 'api',
      market: 'NBA points',
      selection: 'Player Over 18.5',
    },
    repositories,
  );

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/requeue`,
      { method: 'POST' },
    );
    const body = (await response.json()) as {
      ok: boolean;
      error: { code: string };
    };

    assert.equal(response.status, 422);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'PICK_NOT_QUALIFIED');
  } finally {
    server.close();
  }
});

test('POST /api/picks/:id/requeue returns 409 when pick is already queued in outbox', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await createQualifiedPick(repositories);
  await enqueueDistributionWithRunTracking(
    created.pick,
    'discord:best-bets',
    'server-test',
    repositories.picks,
    repositories.outbox,
    repositories.runs,
    repositories.audit,
  );

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/requeue`,
      { method: 'POST' },
    );
    const body = (await response.json()) as {
      ok: boolean;
      error: { code: string };
    };

    assert.equal(response.status, 409);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'ALREADY_QUEUED');
  } finally {
    server.close();
  }
});

test('POST /api/picks/:id/requeue returns 409 when pick is already terminal', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await createQualifiedPick(repositories);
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
  await transitionPickLifecycle(
    repositories.picks,
    created.pick.id,
    'settled',
    'settled',
    'settler',
  );

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/requeue`,
      { method: 'POST' },
    );
    const body = (await response.json()) as {
      ok: boolean;
      error: { code: string };
    };

    assert.equal(response.status, 409);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'PICK_TERMINAL');
  } finally {
    server.close();
  }
});

test('POST /api/picks/:id/requeue returns 200 and enqueues orphaned qualified pick', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await createQualifiedPick(repositories);
  await releaseHealthTarget(repositories, 'best-bets');
  const runtime = createApiRuntimeDependencies({ repositories });

  const beforeRecovery = await checkZombiePickHealth(runtime);
  assert.equal(beforeRecovery.status, 'down');
  assert.equal(beforeRecovery.count, 1);

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/requeue`,
      { method: 'POST' },
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: { outboxId: string; target: string; pickId: string };
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.data?.pickId, created.pick.id);
    assert.equal(body.data?.target, 'discord:best-bets');
    assert.ok(body.data?.outboxId);

    const afterRecovery = await checkZombiePickHealth(runtime);
    assert.equal(afterRecovery.status, 'healthy');
    assert.equal(afterRecovery.count, 0);

    const claimed = await repositories.outbox.claimNext(
      'discord:best-bets',
      'requeue-test',
    );
    assert.ok(claimed, 'expected requeued outbox record');
    assert.equal(claimed?.pick_id, created.pick.id);
  } finally {
    server.close();
  }
});

test('POST /api/recap/post returns ok true and posts a recap embed when settled picks exist', async (t) => {
  freezeClockAtNow(t);
  const repositories = createInMemoryRepositoryBundle();
  await createSettledRecapPick(repositories, {
    settledAt: insideCurrentDailyRecapWindow(),
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: 150,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
  });

  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousTargetMap = process.env.UNIT_TALK_DISCORD_TARGET_MAP;
  const prevPosterKeyRecap = process.env.UNIT_TALK_API_KEY_POSTER;
  const previousFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedBody = '';
  process.env.DISCORD_BOT_TOKEN = 'test-token';
  process.env.UNIT_TALK_API_KEY_POSTER = 'test-poster-key';
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = JSON.stringify({
    'discord:recaps': '1300411261854547968',
  });
  globalThis.fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedBody = String(init?.body ?? '');
    return new Response(JSON.stringify({ id: 'message-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const server = createApiServer({ repositories });
  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await previousFetch(
      `http://127.0.0.1:${address.port}/api/recap/post`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': 'Bearer test-poster-key',
        },
        body: JSON.stringify({ period: 'daily' }),
      },
    );
    const body = (await response.json()) as {
      ok: boolean;
      postsCount?: number;
      channel?: string;
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.postsCount, 1);
    assert.equal(body.channel, 'discord:recaps');
    assert.equal(
      capturedUrl,
      'https://discord.com/api/v10/channels/1300411261854547968/messages',
    );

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
  } finally {
    server.close();
    globalThis.fetch = previousFetch;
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
    if (prevPosterKeyRecap === undefined) {
      delete process.env.UNIT_TALK_API_KEY_POSTER;
    } else {
      process.env.UNIT_TALK_API_KEY_POSTER = prevPosterKeyRecap;
    }
  }
});

test('POST /api/recap/post returns no settled picks reason when the requested window is empty', async () => {
  const prevPosterKey = process.env.UNIT_TALK_API_KEY_POSTER;
  process.env.UNIT_TALK_API_KEY_POSTER = 'test-poster-key';

  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/recap/post`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': 'Bearer test-poster-key',
        },
        body: JSON.stringify({ period: 'daily' }),
      },
    );
    const body = (await response.json()) as { ok: boolean; reason?: string };

    assert.equal(response.status, 200);
    assert.equal(body.ok, false);
    assert.equal(body.reason, 'no settled picks in window');
  } finally {
    server.close();
    if (prevPosterKey === undefined) delete process.env.UNIT_TALK_API_KEY_POSTER;
    else process.env.UNIT_TALK_API_KEY_POSTER = prevPosterKey;
  }
});

test('POST /api/recap/post returns DISCORD_BOT_TOKEN not configured when picks exist but token is absent', async (t) => {
  freezeClockAtNow(t);
  const repositories = createInMemoryRepositoryBundle();
  await createSettledRecapPick(repositories, {
    settledAt: insideCurrentDailyRecapWindow(),
    selection: 'Over 24.5',
    market: 'points-all-game-ou',
    odds: -110,
    stakeUnits: 1,
    submittedBy: 'griff843',
    result: 'win',
  });

  const previousToken = process.env.DISCORD_BOT_TOKEN;
  const previousTargetMap = process.env.UNIT_TALK_DISCORD_TARGET_MAP;
  const prevPosterKey = process.env.UNIT_TALK_API_KEY_POSTER;
  delete process.env.DISCORD_BOT_TOKEN;
  process.env.UNIT_TALK_API_KEY_POSTER = 'test-poster-key';
  process.env.UNIT_TALK_DISCORD_TARGET_MAP = JSON.stringify({
    'discord:recaps': '1300411261854547968',
  });

  const server = createApiServer({ repositories });
  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/recap/post`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': 'Bearer test-poster-key',
        },
        body: JSON.stringify({ period: 'daily' }),
      },
    );
    const body = (await response.json()) as { ok: boolean; reason?: string };

    assert.equal(response.status, 200);
    assert.equal(body.ok, false);
    assert.equal(body.reason, 'DISCORD_BOT_TOKEN not configured');
  } finally {
    server.close();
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
    if (prevPosterKey === undefined) delete process.env.UNIT_TALK_API_KEY_POSTER;
    else process.env.UNIT_TALK_API_KEY_POSTER = prevPosterKey;
  }
});

async function createQualifiedPick(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
) {
  return processSubmission(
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
}

async function releaseHealthTarget(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  target: string,
) {
  assert.ok(repositories.killSwitch);
  await repositories.killSwitch.setKilled({
    target,
    killed: false,
    actor: 'health-test',
    reason: 'exercise delivery-eligible zombie health',
  });
}

async function createSettledAlertAgentPick(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  input: {
    selection: string;
    sport: string;
    settledAt: string;
    result: 'win' | 'loss' | 'push';
    clvPercent: number;
  },
) {
  const created = await processSubmission(
    {
      source: 'alert-agent',
      market: `${input.sport} moneyline`,
      selection: input.selection,
      confidence: 0.65,
      metadata: {
        sport: input.sport,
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
    evidenceRef: `server-alert-signal://${created.pick.id}`,
    settledBy: 'server-test',
    settledAt: input.settledAt,
    payload: {
      clvPercent: input.clvPercent,
      closeTrusted: true, clvVersion: 2,
    },
  });
}

async function createSettledRecapPick(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  input: {
    settledAt: string;
    selection: string;
    market: string;
    odds: number;
    stakeUnits: number;
    submittedBy: string;
    result: 'win' | 'loss' | 'push';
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
      },
    },
    repositories,
  );

  // A recap holds only picks delivered to a target whose switch is on.
  const delivery = await repositories.outbox.enqueue({
    pickId: created.pick.id,
    target: 'discord:best-bets',
    payload: {},
    idempotencyKey: `delivery:${created.pick.id}`,
  });
  await repositories.outbox.markSent(delivery.id);
  assert.ok(repositories.killSwitch);
  await repositories.killSwitch.setKilled({ target: 'best-bets', killed: false, actor: 'test' });
  await repositories.settlements.record({
    pickId: created.pick.id,
    status: 'settled',
    result: input.result,
    source: 'operator',
    confidence: 'confirmed',
    evidenceRef: `server-test://${created.pick.id}`,
    settledBy: 'server-test',
    settledAt: input.settledAt,
    payload: {},
  });

  return created.pick.id;
}

/** Stops Date moving, so the fixture and the request see the same recap window. */
function freezeClockAtNow(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
}

/** Midpoint of the daily window the recap route uses right now. */
function insideCurrentDailyRecapWindow() {
  const { startsAt, endsAt } = getRecapWindow('daily', new Date());
  return new Date((Date.parse(startsAt) + Date.parse(endsAt)) / 2).toISOString();
}

function captureConsoleError(callback: () => void) {
  const original = console.error;
  const messages: string[] = [];
  console.error = (...args: unknown[]) => {
    messages.push(args.map((value) => String(value)).join(' '));
  };

  try {
    callback();
  } finally {
    console.error = original;
  }

  return messages.join('\n');
}

function makeProductionApiEnvironment(
  overrides: Record<string, string | undefined> = {},
) {
  return {
    NODE_ENV: 'production' as const,
    UNIT_TALK_APP_ENV: 'production' as const,
    UNIT_TALK_ACTIVE_WORKSPACE: 'C:\\dev\\unit-talk-v2',
    UNIT_TALK_LEGACY_WORKSPACE: 'C:\\dev\\unit-talk-production',
    LINEAR_TEAM_KEY: 'UTV2',
    LINEAR_TEAM_NAME: 'unit-talk-v2',
    NOTION_WORKSPACE_NAME: 'unit-talk-v2',
    SLACK_WORKSPACE_NAME: 'unit-talk-v2',
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    UNIT_TALK_API_RUNTIME_MODE: 'fail_closed',
    UNIT_TALK_API_KEY_OPERATOR: 'operator-key',
    ...overrides,
  };
}

// --- Pick query endpoint ---

test('GET /api/picks returns 400 without status param', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/picks`);
    const body = (await response.json()) as {
      ok: boolean;
      error: { code: string };
    };

    assert.equal(response.status, 400);
    assert.equal(body.error.code, 'MISSING_STATUS');
  } finally {
    server.close();
  }
});

test('GET /api/picks?status=validated returns picks in that state', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await processSubmission(
    { source: 'api', market: 'NBA', selection: 'Over 200.5' },
    repositories,
  );

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks?status=validated`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      picks: unknown[];
      count: number;
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.count, 1);
    assert.equal(body.picks.length, 1);
  } finally {
    server.close();
  }
});

test('GET /api/picks?status=settled returns empty when no settled picks', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await processSubmission(
    { source: 'api', market: 'NBA', selection: 'Over 200.5' },
    repositories,
  );

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks?status=settled`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      picks: unknown[];
      count: number;
    };

    assert.equal(response.status, 200);
    assert.equal(body.count, 0);
  } finally {
    server.close();
  }
});

test('GET /api/picks/:id/trace returns the full pick lifecycle aggregate', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await createQualifiedPick(repositories);

  await enqueueDistributionWithRunTracking(
    created.pick,
    'discord:best-bets',
    'server-test',
    repositories.picks,
    repositories.outbox,
    repositories.runs,
    repositories.audit,
  );
  const [outboxEntry] = await repositories.outbox.listByPickId(created.pick.id);
  assert.ok(outboxEntry, 'expected trace seed outbox entry');
  await transitionPickLifecycle(
    repositories.picks,
    created.pick.id,
    'posted',
    'posted',
    'poster',
  );

  await repositories.receipts.record({
    outboxId: outboxEntry.id,
    receiptType: 'discord.message',
    status: 'sent',
    channel: 'discord:best-bets',
    externalId: 'message-1',
    idempotencyKey: 'trace-receipt-1',
    payload: { ok: true },
  });

  await repositories.settlements.record({
    pickId: created.pick.id,
    status: 'settled',
    result: 'win',
    source: 'operator',
    confidence: 'confirmed',
    evidenceRef: `trace://${created.pick.id}`,
    settledBy: 'trace-tester',
    settledAt: new Date().toISOString(),
    payload: {},
  });
  await transitionPickLifecycle(
    repositories.picks,
    created.pick.id,
    'settled',
    'settled',
    'settler',
  );
  await repositories.audit.record({
    entityType: 'trace_seed',
    entityId: 'trace-seed-1',
    entityRef: created.pick.id,
    action: 'trace.seeded',
    actor: 'server-test',
    payload: { pickId: created.pick.id },
  });

  const server = createApiServer({ repositories });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/trace`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: {
        pick: { id: string };
        submissionEvents: Array<{ submission_id: string }>;
        promotionHistory: Array<{ pick_id: string }>;
        outboxEntries: Array<{ pick_id: string }>;
        distributionReceipts: Array<{ outbox_id: string }>;
        settlementRecords: Array<{ pick_id: string }>;
        auditLogEntries: Array<{ entity_ref: string }>;
        lifecycleEvents: Array<{ pick_id: string; to_state: string }>;
      };
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.data?.pick.id, created.pick.id);
    assert.equal(
      body.data?.submissionEvents[0]?.submission_id,
      created.submission.id,
    );
    assert.equal(body.data?.promotionHistory[0]?.pick_id, created.pick.id);
    assert.equal(body.data?.outboxEntries[0]?.pick_id, created.pick.id);
    assert.equal(body.data?.distributionReceipts[0]?.outbox_id, outboxEntry.id);
    assert.equal(body.data?.settlementRecords[0]?.pick_id, created.pick.id);
    assert.ok(
      body.data?.auditLogEntries.some(
        (entry) => entry.entity_ref === created.pick.id,
      ),
    );
    assert.ok(
      body.data?.lifecycleEvents.some((entry) => entry.to_state === 'queued'),
    );
    assert.ok(
      body.data?.lifecycleEvents.some((entry) => entry.to_state === 'settled'),
    );
  } finally {
    server.close();
  }
});

test('GET /api/picks/:id/trace returns 404 for unknown pick', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/missing-pick/trace`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      error: { code: string };
    };

    assert.equal(response.status, 404);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'PICK_NOT_FOUND');
  } finally {
    server.close();
  }
});

test('GET /api/picks/:id/routing-preview returns live promotion and outbox routing state', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await createQualifiedPick(repositories);
  await enqueueDistributionWithRunTracking(
    created.pick,
    'discord:best-bets',
    'server-test',
    repositories.picks,
    repositories.outbox,
    repositories.runs,
    repositories.audit,
  );

  const server = createApiServer({ repositories });
  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/routing-preview`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data: {
        pickId: string;
        promotionTarget: string | null;
        distributionTarget: string | null;
        outboxStatus: string;
        routingExplanation: string;
        gateChecks: Array<{ gate: string; passed: boolean; detail: string }>;
      };
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.data.pickId, created.pick.id);
    assert.equal(body.data.promotionTarget, 'best-bets');
    assert.equal(body.data.distributionTarget, 'discord:best-bets');
    assert.match(
      body.data.outboxStatus,
      /pending|processing|sent|failed|dead_letter/,
    );
    assert.ok(
      typeof body.data.routingExplanation === 'string' &&
        body.data.routingExplanation.length > 0,
      'routingExplanation should be a non-empty string',
    );
    assert.ok(
      Array.isArray(body.data.gateChecks),
      'gateChecks should be an array',
    );
  } finally {
    server.close();
  }
});

test('GET /api/picks/:id/promotion-preview dry-runs the promotion engine', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await createQualifiedPick(repositories);

  const server = createApiServer({ repositories });
  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/promotion-preview`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      data: {
        pickId: string;
        wouldPromoteTo: string | null;
        score: number | null;
        reasons: string[];
        qualifies: boolean;
      };
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.data.pickId, created.pick.id);
    assert.equal(body.data.qualifies, true);
    assert.equal(body.data.wouldPromoteTo, 'best-bets');
    assert.equal(typeof body.data.score, 'number');
    assert.ok(body.data.reasons.length > 0);
  } finally {
    server.close();
  }
});

// --- Settlement query endpoint ---

test('GET /api/settlements/recent returns empty array when no settlements', async () => {
  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });

  server.listen(0);
  await once(server, 'listening');

  const address = server.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/settlements/recent`,
    );
    const body = (await response.json()) as {
      ok: boolean;
      settlements: unknown[];
      count: number;
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.count, 0);
    assert.deepEqual(body.settlements, []);
  } finally {
    server.close();
  }
});

function createFakeRateLimitRpcClient(): UnitTalkSupabaseClient {
  const buckets = new Map<string, { count: number; resetAt: string }>();

  return {
    async rpc(_fn: string, args: Record<string, unknown>) {
      const key = `${String(args['p_key'])}:${String(args['p_window_start'])}`;
      const limit = Number(args['p_limit']);
      const existing = buckets.get(key);
      const bucket = existing ?? {
        count: 0,
        resetAt: String(args['p_window_expires_at']),
      };
      bucket.count += 1;
      buckets.set(key, bucket);

      return {
        data: [
          {
            exceeded: bucket.count > limit,
            limit,
            remaining: Math.max(limit - bucket.count, 0),
            reset_at: bucket.resetAt,
          },
        ],
        error: null,
      };
    },
  } as unknown as UnitTalkSupabaseClient;
}

// ---------------------------------------------------------------------------
// UTV2-1672: a Track Only pick is force-qualified to best-bets and then never
// enqueued. Two subsystems read that state as a fault. Both exclusions below
// exist because of an adversarial review finding on PR #1466.
// ---------------------------------------------------------------------------

async function createTrackOnlyQualifiedPick(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
) {
  return processSubmission(
    {
      source: 'api',
      market: 'NBA assists',
      selection: 'Track Only Over 8.5',
      confidence: 0.9,
      metadata: {
        sport: 'NBA',
        eventName: 'Suns vs Nuggets',
        distributionMode: 'track-only',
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
}

async function withHealthGuardRemoved<T>(
  guardName: string,
  run: (mutant: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  const sourcePath = fileURLToPath(new URL('./routes/health.ts', import.meta.url));
  const suffix = `__mutant_${guardName}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const mutantPath = sourcePath.replace(/\.ts$/u, `${suffix}.ts`);
  const source = await readFile(sourcePath, 'utf8');
  const mutantSource = source.replace(
    new RegExp(
      `[ ]*// [A-Z0-9-]+ ${guardName}_START[\\s\\S]*?// [A-Z0-9-]+ ${guardName}_END\\r?\\n`,
      'gu',
    ),
    '',
  );
  assert.notEqual(mutantSource, source, `mutation control could not remove ${guardName}`);
  await writeFile(mutantPath, mutantSource, 'utf8');
  try {
    return await run(
      (await import(`${pathToFileURL(mutantPath).href}?mutation=${guardName}`)) as Record<
        string,
        unknown
      >,
    );
  } finally {
    await unlink(mutantPath).catch(() => undefined);
  }
}

async function withZombieFailureGuardReverted<T>(
  run: (mutant: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  const sourcePath = fileURLToPath(new URL('./routes/health.ts', import.meta.url));
  const mutantPath = sourcePath.replace(
    /\.ts$/u,
    `__mutant_failure_reverted_${process.pid}_${Math.random().toString(36).slice(2, 8)}.ts`,
  );
  const source = await readFile(sourcePath, 'utf8');
  const mutantSource = source.replace(
    /[ ]*\/\/ WORK-2026100901 ZOMBIE_HEALTH_FAILURE_UNKNOWN_GUARD_START[\s\S]*?\/\/ WORK-2026100901 ZOMBIE_HEALTH_FAILURE_UNKNOWN_GUARD_END\r?\n/u,
    `  const zombiePicks: ZombiePickHealth = dbReachable
    ? await checkZombiePickHealth(runtime).catch(() => ({
        status: 'healthy' as const,
        count: 0,
        fixtureCount: 0,
        checkedAt: new Date(runtime.now()).toISOString(),
        remediation: null,
      }))
    : {
        status: 'healthy' as const,
        count: 0,
        fixtureCount: 0,
        checkedAt: new Date(runtime.now()).toISOString(),
        remediation: null,
      };
`,
  );
  assert.notEqual(mutantSource, source, 'mutation control could not revert zombie failure guard');
  await writeFile(mutantPath, mutantSource, 'utf8');
  try {
    return await run(
      (await import(`${pathToFileURL(mutantPath).href}?mutation=failure-reverted`)) as Record<
        string,
        unknown
      >,
    );
  } finally {
    await unlink(mutantPath).catch(() => undefined);
  }
}

test('WORK-2026100901 mutation control: reverting the zombie failure guard makes an unreadable check report healthy', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await createQualifiedPick(repositories);
  await releaseHealthTarget(repositories, 'best-bets');
  repositories.outbox.findByPickAndTarget = async () => {
    throw new Error('zombie read exploded');
  };
  const runtime = createApiRuntimeDependencies({ repositories });
  runtime.persistenceMode = 'database';
  // Isolate this mutation to zombie-health semantics. Hosted CI configures the
  // ops webhook while local runs may not, so make that independent health
  // dimension deterministically healthy in both environments.
  assert.ok(runtime.environment);
  runtime.environment.UNIT_TALK_OPS_ALERT_WEBHOOK_URL =
    'https://example.invalid/unit-talk-ops-test';

  await withZombieFailureGuardReverted(async (mutant) => {
    let statusCode = 0;
    let responseBody = '';
    const response = {
      setHeader() {},
      end(body: string) {
        responseBody = body;
      },
      get statusCode() {
        return statusCode;
      },
      set statusCode(value: number) {
        statusCode = value;
      },
    } as unknown as import('node:http').ServerResponse;
    const handle = mutant['handleHealth'] as (
      response: import('node:http').ServerResponse,
      runtime: ReturnType<typeof createApiRuntimeDependencies>,
    ) => Promise<void>;

    await handle(response, runtime);

    const body = JSON.parse(responseBody) as {
      zombiePicks: { status: string };
    };
    assert.equal(body.zombiePicks.status, 'healthy');
  });
});

test('a Track Only pick is not a zombie: it is force-qualified and deliberately never enqueued', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await createTrackOnlyQualifiedPick(repositories);
  await releaseHealthTarget(repositories, 'best-bets');
  const runtime = createApiRuntimeDependencies({ repositories });

  const health = await checkZombiePickHealth(runtime);
  assert.equal(health.count, 0);
  assert.equal(health.status, 'healthy');
  assert.equal(health.remediation, null);
});

async function saveHumanCapperHealthCandidate(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
  lifecycleState: CanonicalPick['lifecycleState'] = 'validated',
) {
  await repositories.picks.savePick({
    id: '00000000-0000-0000-0000-000000000901',
    submissionId: `health-human-${lifecycleState}`,
    market: 'NBA points',
    selection: 'Human Capper Over 24.5',
    source: 'api',
    approvalStatus: 'approved',
    promotionStatus: 'not_eligible',
    lifecycleState,
    metadata: {
      distributionMode: 'delivery-eligible',
      deliveryAuthorization: {
        version: 'human-capper-delivery/v1',
        decision: 'authorized',
        capperId: 'griff843',
        authority: 'server-allowlist',
        allowlistSource: 'UNIT_TALK_HUMAN_CAPPER_ALLOWLIST',
        decidedAt: '2026-10-09T00:00:00.000Z',
      },
    },
    createdAt: '2026-10-09T00:00:00.000Z',
  });
}

test('WORK-2026100901: a delivery-eligible human-capper pick with no official-picks row is a zombie', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await saveHumanCapperHealthCandidate(repositories);
  await releaseHealthTarget(repositories, 'official-picks');

  const health = await checkZombiePickHealth(
    createApiRuntimeDependencies({ repositories }),
  );

  assert.equal(health.status, 'down');
  assert.equal(health.count, 1);
});

test('WORK-2026100901: a human-capper pick held by the official-picks kill switch is not a zombie', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await saveHumanCapperHealthCandidate(repositories);
  const runtime = createApiRuntimeDependencies({ repositories });

  assert.equal((await checkZombiePickHealth(runtime)).status, 'healthy');

  await withHealthGuardRemoved(
    'ZOMBIE_HEALTH_KILLED_TARGET_EXCLUSION_GUARD',
    async (mutant) => {
      const check = mutant['checkZombiePickHealth'] as typeof checkZombiePickHealth;
      const mutated = await check(runtime);
      assert.equal(mutated.status, 'down');
      assert.equal(mutated.count, 1);
    },
  );
});

test('WORK-2026100901: voided and settled human-capper picks are excluded from zombie health', async () => {
  for (const lifecycleState of ['voided', 'settled'] as const) {
    const repositories = createInMemoryRepositoryBundle();
    await saveHumanCapperHealthCandidate(repositories, lifecycleState);
    await releaseHealthTarget(repositories, 'official-picks');

    const health = await checkZombiePickHealth(
      createApiRuntimeDependencies({ repositories }),
    );

    assert.equal(health.status, 'healthy', lifecycleState);
    assert.equal(health.count, 0, lifecycleState);
  }
});

test('WORK-2026100901: database zombie reads paginate only promoted or authorized human candidates', async () => {
  interface RecordedPickQuery {
    table: string;
    select: string | null;
    inFilters: Array<{ column: string; values: readonly unknown[] }>;
    eqFilters: Array<{ column: string; value: unknown }>;
    notFilters: Array<{ column: string; operator: string; value: unknown }>;
    orders: Array<{ column: string; ascending: boolean | undefined }>;
    ranges: Array<{ from: number; to: number }>;
  }

  const queries: RecordedPickQuery[] = [];
  const client = {
    from(table: string) {
      const recorded: RecordedPickQuery = {
        table,
        select: null,
        inFilters: [],
        eqFilters: [],
        notFilters: [],
        orders: [],
        ranges: [],
      };
      queries.push(recorded);
      const builder = {
        select(columns: string) {
          recorded.select = columns;
          return builder;
        },
        in(column: string, values: readonly unknown[]) {
          recorded.inFilters.push({ column, values });
          return builder;
        },
        eq(column: string, value: unknown) {
          recorded.eqFilters.push({ column, value });
          return builder;
        },
        not(column: string, operator: string, value: unknown) {
          recorded.notFilters.push({ column, operator, value });
          return builder;
        },
        order(column: string, options: { ascending?: boolean }) {
          recorded.orders.push({ column, ascending: options.ascending });
          return builder;
        },
        range(from: number, to: number) {
          recorded.ranges.push({ from, to });
          return Promise.resolve({ data: [], error: null });
        },
      };
      return builder;
    },
  } as unknown as UnitTalkSupabaseClient;
  const repository = Object.create(DatabasePickRepository.prototype) as DatabasePickRepository;
  (repository as unknown as { client: UnitTalkSupabaseClient }).client = client;

  const candidates = await repository.listPromotedByLifecycleStates(
    ['draft', 'validated'],
    ['qualified', 'promoted'],
  );

  assert.deepEqual(candidates, []);
  assert.equal(queries.length, 2);
  for (const query of queries) {
    assert.equal(query.table, 'picks');
    assert.equal(
      query.select,
      'id,status,promotion_status,promotion_target,metadata,selection,created_at',
    );
    assert.deepEqual(query.inFilters[0], {
      column: 'status',
      values: ['draft', 'validated'],
    });
    assert.deepEqual(query.orders, [
      { column: 'created_at', ascending: true },
      { column: 'id', ascending: true },
    ]);
    assert.deepEqual(query.ranges, [{ from: 0, to: POSTGREST_MAX_ROWS - 1 }]);
  }

  const promotedQuery = queries.find((query) =>
    query.inFilters.some((filter) => filter.column === 'promotion_status'),
  );
  assert.ok(promotedQuery, 'promoted candidate branch must be queried');
  assert.deepEqual(promotedQuery.inFilters[1], {
    column: 'promotion_status',
    values: ['qualified', 'promoted'],
  });
  assert.deepEqual(promotedQuery.notFilters, [
    { column: 'promotion_target', operator: 'is', value: null },
  ]);

  const humanQuery = queries.find((query) => query.eqFilters.length > 0);
  assert.ok(humanQuery, 'authorized human-capper candidate branch must be queried');
  assert.deepEqual(humanQuery.eqFilters, [
    { column: 'metadata->>distributionMode', value: 'delivery-eligible' },
    {
      column: 'metadata->deliveryAuthorization->>decision',
      value: 'authorized',
    },
  ]);
});

test('mutation control: removing ZOMBIE_HEALTH_TRACK_ONLY_EXCLUSION_GUARD makes /health 503 on a legitimate Track Only submission', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await createTrackOnlyQualifiedPick(repositories);
  await releaseHealthTarget(repositories, 'best-bets');
  const runtime = createApiRuntimeDependencies({ repositories });

  // Baseline: healthy.
  assert.equal((await checkZombiePickHealth(runtime)).status, 'healthy');

  // Mutant: the same pick is counted as a zombie and /health reports down,
  // prescribing a requeue that TRACK_ONLY_REQUEUE_GUARD refuses.
  await withHealthGuardRemoved('ZOMBIE_HEALTH_TRACK_ONLY_EXCLUSION_GUARD', async (mutant) => {
    const check = mutant['checkZombiePickHealth'] as typeof checkZombiePickHealth;
    const mutated = await check(runtime);
    assert.equal(mutated.count, 1);
    assert.equal(mutated.status, 'down');
    assert.match(mutated.remediation ?? '', /requeue/iu);
  });
});

test('a Track Only pick does not occupy live board capacity', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await createTrackOnlyQualifiedPick(repositories);

  // The premise, asserted rather than assumed: the smart-form promotion path
  // force-qualifies this pick to best-bets and the Track Only guard leaves it
  // `validated`. That is precisely the shape the board query counts, so absent
  // the exclusion below every assertion in this test would read 1.
  assert.equal(created.pick.promotionStatus, 'qualified');
  assert.equal(created.pick.promotionTarget, 'best-bets');
  assert.equal(created.pick.lifecycleState, 'validated');

  const board = await repositories.picks.getPromotionBoardState({
    target: 'best-bets',
    sport: 'NBA',
    eventName: 'Suns vs Nuggets',
    market: 'NBA assists',
    selection: 'Track Only Over 8.5',
  });

  // Every counter, not just the total: a Track Only pick that inflated
  // sameSportCount or sameGameCount would suppress deliverable picks just as
  // effectively as one that inflated the board count.
  assert.equal(board.currentBoardCount, 0);
  assert.equal(board.sameSportCount, 0);
  assert.equal(board.sameGameCount, 0);
  assert.equal(board.duplicateCount, 0);

  // Control: an ordinary qualified pick still counts, so the exclusion is
  // specific to Track Only rather than a query that now counts nothing.
  await createQualifiedPick(repositories);
  const withDeliverable = await repositories.picks.getPromotionBoardState({
    target: 'best-bets',
    sport: 'NBA',
    eventName: 'Suns vs Nuggets',
    market: 'NBA assists',
    selection: 'Player Over 8.5',
  });
  assert.equal(withDeliverable.currentBoardCount, 1);
  assert.equal(withDeliverable.sameSportCount, 1);
});

// --- UTV2-1823: GET /api/picks/:id/trace is staff-only operational state ---
//
// The trace response is the full lifecycle aggregate for one pick — the
// PickRecord with its metadata, submission events, promotion history, outbox
// entries, distribution receipts, settlement records, audit log entries and
// lifecycle events. Before this change any anonymous caller who knew or
// guessed a pick UUID could read all of it over the public API hostname.
//
// These three tests are the lane's acceptance controls. They only mean
// anything with auth ENABLED: with no API keys configured the runtime falls
// back to BYPASS_CONTEXT (role operator), so an anonymous request would still
// be authorized and a 401 assertion would be vacuous. Each test therefore sets
// UNIT_TALK_API_KEY_OPERATOR and restores it afterwards.

test('UTV2-1823: anonymous GET /api/picks/:id/trace is refused with 401 and leaks no pick data', async () => {
  const previousOperatorKey = process.env.UNIT_TALK_API_KEY_OPERATOR;
  process.env.UNIT_TALK_API_KEY_OPERATOR = 'op-trace-auth-key';

  const repositories = createInMemoryRepositoryBundle();
  const created = await createQualifiedPick(repositories);

  const server = createApiServer({ repositories });
  server.listen(0);
  await once(server, 'listening');
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/trace`,
    );
    const raw = await response.text();

    assert.equal(response.status, 401);

    const body = JSON.parse(raw) as {
      ok: boolean;
      error: { code: string };
      data?: unknown;
    };
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'UNAUTHORIZED');
    assert.equal(body.data, undefined);

    // Zero pick data, asserted against the raw bytes rather than a parsed
    // field list: a future response-shape change cannot quietly reintroduce a
    // leak through a key this test does not happen to name.
    assert.ok(
      !raw.includes(created.pick.id),
      'the 401 body must not contain the pick id',
    );
    for (const leaked of [
      'submissionEvents',
      'promotionHistory',
      'outboxEntries',
      'distributionReceipts',
      'settlementRecords',
      'auditLogEntries',
      'lifecycleEvents',
      'distributionMode',
      'submittedBy',
    ]) {
      assert.ok(
        !raw.includes(leaked),
        `the 401 body must not contain "${leaked}"`,
      );
    }
  } finally {
    server.close();
    restoreEnv('UNIT_TALK_API_KEY_OPERATOR', previousOperatorKey);
  }
});

test('UTV2-1823: authenticated operator GET /api/picks/:id/trace still returns the unchanged 200 aggregate', async () => {
  const previousOperatorKey = process.env.UNIT_TALK_API_KEY_OPERATOR;
  process.env.UNIT_TALK_API_KEY_OPERATOR = 'op-trace-auth-key';

  const repositories = createInMemoryRepositoryBundle();
  const created = await createQualifiedPick(repositories);

  const server = createApiServer({ repositories });
  server.listen(0);
  await once(server, 'listening');
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/${created.pick.id}/trace`,
      { headers: { authorization: 'Bearer op-trace-auth-key' } },
    );
    const body = (await response.json()) as {
      ok: boolean;
      data?: Record<string, unknown>;
    };

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.ok(body.data, 'authenticated trace must return a data payload');

    // Shape is asserted key-by-key so that "authentication was added without
    // changing the response" is a measured claim, not an assumption.
    for (const key of [
      'pick',
      'submissionEvents',
      'promotionHistory',
      'outboxEntries',
      'distributionReceipts',
      'settlementRecords',
      'auditLogEntries',
      'lifecycleEvents',
    ]) {
      assert.ok(key in (body.data ?? {}), `trace payload must retain "${key}"`);
    }
    assert.equal(
      (body.data?.['pick'] as { id: string } | undefined)?.id,
      created.pick.id,
    );
  } finally {
    server.close();
    restoreEnv('UNIT_TALK_API_KEY_OPERATOR', previousOperatorKey);
  }
});

test('UTV2-1823: authenticated GET /api/picks/:id/trace for an unknown pick is 404, not 401', async () => {
  const previousOperatorKey = process.env.UNIT_TALK_API_KEY_OPERATOR;
  process.env.UNIT_TALK_API_KEY_OPERATOR = 'op-trace-auth-key';

  const server = createApiServer({
    repositories: createInMemoryRepositoryBundle(),
  });
  server.listen(0);
  await once(server, 'listening');
  const address = server.address() as AddressInfo;

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/picks/missing-pick/trace`,
      { headers: { authorization: 'Bearer op-trace-auth-key' } },
    );
    const body = (await response.json()) as {
      ok: boolean;
      error: { code: string };
    };

    // Authentication failure and not-found must stay distinguishable in both
    // directions: 404 is never used to mask a 401, and a 401 is never returned
    // for a credentialed caller asking about an id that does not exist.
    assert.equal(response.status, 404);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'PICK_NOT_FOUND');
  } finally {
    server.close();
    restoreEnv('UNIT_TALK_API_KEY_OPERATOR', previousOperatorKey);
  }
});

async function createQualifiedFixturePick(
  repositories: ReturnType<typeof createInMemoryRepositoryBundle>,
) {
  return processSubmission(
    {
      source: 'smart-form',
      market: 'NBA points',
      selection: 'UTV2 Proof Player af71fed8 Over 27.5',
      confidence: 0.9,
      metadata: {
        sport: 'NBA',
        eventName: 'UTV2 Proof Event af71fed8',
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
}

test('a stranded proof fixture is reported in fixtureCount, not counted as a zombie', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const created = await createQualifiedFixturePick(repositories);
  await releaseHealthTarget(repositories, 'best-bets');
  // Premise: the fixture really is stranded -- qualified, validated, no outbox.
  assert.equal(created.pick.promotionStatus, 'qualified');
  assert.equal(created.pick.lifecycleState, 'validated');
  const runtime = createApiRuntimeDependencies({ repositories });

  const health = await checkZombiePickHealth(runtime);
  assert.equal(health.count, 0);
  assert.equal(health.fixtureCount, 1);
  assert.equal(health.status, 'healthy');
  assert.equal(health.remediation, null);
});

test('a real zombie still fails /health when a stranded fixture sits beside it', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await createQualifiedFixturePick(repositories);
  await createQualifiedPick(repositories);
  await releaseHealthTarget(repositories, 'best-bets');
  const runtime = createApiRuntimeDependencies({ repositories });

  const health = await checkZombiePickHealth(runtime);
  assert.equal(health.count, 1);
  assert.equal(health.fixtureCount, 1);
  assert.equal(health.status, 'down');
  assert.match(health.remediation ?? '', /requeue/iu);
});

test('mutation control: removing ZOMBIE_HEALTH_FIXTURE_EXCLUSION_GUARD makes a proof fixture fail /health', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await createQualifiedFixturePick(repositories);
  await releaseHealthTarget(repositories, 'best-bets');
  const runtime = createApiRuntimeDependencies({ repositories });

  assert.equal((await checkZombiePickHealth(runtime)).status, 'healthy');

  await withHealthGuardRemoved('ZOMBIE_HEALTH_FIXTURE_EXCLUSION_GUARD', async (mutant) => {
    const check = mutant['checkZombiePickHealth'] as typeof checkZombiePickHealth;
    const mutated = await check(runtime);
    assert.equal(mutated.count, 1);
    assert.equal(mutated.fixtureCount, 0);
    assert.equal(mutated.status, 'down');
  });
});

test('zombie detection reads past the first 1,000 candidates when the repository only pages', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const runtime = createApiRuntimeDependencies({ repositories });
  await releaseHealthTarget(repositories, 'best-bets');

  // 2,345 validated picks: every one before the last page is not a candidate,
  // and the single stranded zombie sits at row 2,344. A read that stops at one
  // capped page -- the defect -- reports healthy.
  const rows = Array.from({ length: 2345 }, (_, index) => ({
    id: `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`,
    status: 'validated',
    promotion_status: index === 2344 ? 'qualified' : 'not_eligible',
    promotion_target: index === 2344 ? 'best-bets' : null,
    metadata: {},
    selection: 'Player Over 8.5',
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  }));
  const calls: Array<{ limit: number | undefined; offset: number | undefined }> = [];
  const pagingOnlyPicks = {
    ...repositories.picks,
    listPromotedByLifecycleStates: undefined,
    async listByLifecycleStates(_states: unknown, limit?: number, offset?: number) {
      calls.push({ limit, offset });
      // Serve at most POSTGREST_MAX_ROWS rows, whatever is asked, as PostgREST does.
      const start = offset ?? 0;
      const size = Math.min(limit ?? POSTGREST_MAX_ROWS, POSTGREST_MAX_ROWS);
      return rows.slice(start, start + size);
    },
  };
  (runtime.repositories as { picks: unknown }).picks = pagingOnlyPicks;

  const health = await checkZombiePickHealth(runtime);
  assert.equal(health.count, 1);
  assert.equal(health.status, 'down');
  assert.deepEqual(
    calls.map((call) => call.offset),
    [0, 1000, 2000],
  );
});

test('readAllOrderedPages returns every row across capped pages and stops on a short page', async () => {
  const rows = Array.from({ length: 2500 }, (_, index) => ({ index, id: String(index), created_at: "2026-01-01T00:00:00Z" }));
  const ranges: Array<[number, number]> = [];
  const read = await readAllOrderedPages<{ index: number; id: string; created_at: string }>(async (from, to) => {
    ranges.push([from, to]);
    return { data: rows.slice(from, Math.min(to + 1, from + POSTGREST_MAX_ROWS)), error: null };
  });
  assert.equal(read.length, 2500);
  assert.deepEqual(read.map((row) => row.index), rows.map((row) => row.index));
  assert.deepEqual(ranges, [[0, 999], [1000, 1999], [2000, 2999]]);

  // An exact multiple of the page size needs one empty page to prove the end.
  const exact = await readAllOrderedPages<{ index: number; id: string; created_at: string }>(async (from, to) => ({
    data: rows.slice(0, 2000).slice(from, to + 1),
    error: null,
  }));
  assert.equal(exact.length, 2000);
});

test('readAllOrderedPages refuses a page size above the server cap, and surfaces a page error', async () => {
  await assert.rejects(
    readAllOrderedPages(async () => ({ data: [], error: null }), POSTGREST_MAX_ROWS + 1),
    /pageSize must be an integer from 1 to 1000/u,
  );
  await assert.rejects(
    readAllOrderedPages(async (from) =>
      from === 0
        ? { data: Array.from({ length: POSTGREST_MAX_ROWS }, () => ({ id: "test", created_at: "2026-01-01T00:00:00Z" })), error: null }
        : { data: null, error: { message: 'boom on page 2' } },
    ),
    /boom on page 2/u,
  );
});

test('checkSchemaDrift probes canonical tables concurrently and keeps their order', async () => {
  const tables = Array.from({ length: 20 }, (_, index) => `table_${index}`);
  let inFlight = 0;
  let maxInFlight = 0;
  const result = await checkSchemaDrift({
    canonicalTableNames: tables,
    logger: { warn: () => undefined, error: () => undefined },
    probeTableCount: async (table) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return table === 'table_7'
        ? { count: null, error: { code: 'PGRST205', message: 'missing' } }
        : { count: 1, error: null };
    },
  });
  assert.ok(maxInFlight > 1, `expected concurrent probes, saw ${maxInFlight} in flight`);
  assert.ok(maxInFlight <= 8, `expected at most 8 probes in flight, saw ${maxInFlight}`);
  assert.deepEqual(result.tables.map((entry) => entry.table), tables);
  assert.equal(result.status, 'drift');
  assert.deepEqual(result.unreachableTableNames, ['table_7']);
});

// ---- /health schema drift: call volume and fault detection ----

test('the schema drift probe reads no rows and sees a missing table through the real client', async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (request.url?.startsWith('/rest/v1/missing_table')) {
      // Node drops the body on HEAD, as HTTP requires, so a HEAD probe sees a bare 404.
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ code: 'PGRST205', message: 'Could not find the table' }));
      return;
    }
    response.writeHead(206, { 'content-type': 'application/json', 'content-range': '*/42' });
    response.end('[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const client = createDatabaseClientFromConnection({
      url: `http://127.0.0.1:${port}`,
      key: 'test-key',
      role: 'service_role',
    });
    const result = await checkSchemaDrift({
      canonicalTableNames: ['picks', 'missing_table'],
      logger: { warn: () => undefined, error: () => undefined },
      client,
    });
    assert.equal(result.status, 'drift');
    assert.deepEqual(result.unreachableTableNames, ['missing_table']);
    assert.equal(result.tables[0]?.rowCount, 42);
    assert.equal(result.tables[1]?.errorCode, 'PGRST205');
    assert.equal(requests.length, 2);
    assert.ok(requests.every((line) => line.startsWith('GET ') && line.includes('limit=0')), requests.join('; '));
  } finally {
    server.close();
  }
});

function driftHarness() {
  const state = { now: 1_000_000, calls: 0, status: 'healthy' as 'healthy' | 'drift' };
  const runtime = {
    now: () => state.now,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  } as unknown as ApiRuntimeDependencies;
  const check = async () => {
    state.calls += 1;
    await new Promise((resolve) => setImmediate(resolve));
    return { status: state.status } as SchemaDriftCheckResult;
  };
  return { state, runtime, check };
}

test('four monitors calling together share one schema drift check', async () => {
  const { state, runtime, check } = driftHarness();
  const results = await Promise.all([1, 2, 3, 4].map(() => readSchemaDriftCached(runtime, check)));
  assert.equal(state.calls, 1);
  assert.ok(results.every((result) => result.status === 'healthy'));
});

test('a healthy schema drift result is reused for five minutes, then a new fault is seen', async () => {
  const { state, runtime, check } = driftHarness();
  await readSchemaDriftCached(runtime, check);
  state.status = 'drift';
  state.now += 5 * 60_000 - 1;
  assert.equal((await readSchemaDriftCached(runtime, check)).status, 'healthy');
  assert.equal(state.calls, 1);
  state.now += 1;
  assert.equal((await readSchemaDriftCached(runtime, check)).status, 'drift');
  assert.equal(state.calls, 2);
});

test('a drift result is rechecked after one minute so recovery is not held back', async () => {
  const { state, runtime, check } = driftHarness();
  state.status = 'drift';
  await readSchemaDriftCached(runtime, check);
  state.status = 'healthy';
  state.now += 60_000;
  assert.equal((await readSchemaDriftCached(runtime, check)).status, 'healthy');
});

test('a schema drift check that throws reaches every caller and is not cached', async () => {
  const { state, runtime, check } = driftHarness();
  const failing = async () => {
    state.calls += 1;
    throw new Error('no credentials');
  };
  const settled = await Promise.allSettled([1, 2].map(() => readSchemaDriftCached(runtime, failing)));
  assert.ok(settled.every((entry) => entry.status === 'rejected'));
  assert.equal(state.calls, 1);
  assert.equal((await readSchemaDriftCached(runtime, check)).status, 'healthy');
  assert.equal(state.calls, 2);
});

test('a hung schema drift check is not joined after 30 seconds and cannot overwrite a newer result', async () => {
  const { state, runtime, check } = driftHarness();
  let release: (result: SchemaDriftCheckResult) => void = () => undefined;
  const hung = readSchemaDriftCached(
    runtime,
    () => new Promise<SchemaDriftCheckResult>((resolve) => (release = resolve)),
  );
  state.now += 30_000;
  assert.equal((await readSchemaDriftCached(runtime, check)).status, 'healthy');
  release({ status: 'drift' } as SchemaDriftCheckResult);
  await hung;
  assert.equal((await readSchemaDriftCached(runtime, check)).status, 'healthy');
  assert.equal(state.calls, 1);
});
