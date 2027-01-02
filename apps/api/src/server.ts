import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import {
  assertProductionRuntimeConfig,
  createRuntimeConfigFailureLogFields,
  isProductionLikeRuntime,
  loadEnvironment,
  type AppEnv,
  type RuntimeMode,
  RuntimeConfigError,
} from '@unit-talk/config';
import {
  createDatabaseClientFromConnection,
  createDatabaseRepositoryBundle,
  createInMemoryRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  type DatabaseConnectionConfig,
  type RepositoryBundle,
  type UnitTalkSupabaseClient,
} from '@unit-talk/db';
import {
  buildRuntimeTruthReport,
  createConsoleLogWriter,
  createDualLogWriter,
  createErrorTracker,
  createLogger,
  createLokiLogWriter,
  createMetricsCollector,
  createRequestLogFields,
  getOrCreateCorrelationId,
  runtimeTruthLogFields,
  type ErrorTracker,
  type Logger,
  type MetricsCollector,
  type QueueHealthEvaluation,
  type RuntimeTruthReport,
} from '@unit-talk/observability';
import { setCorsHeaders, writeJson } from './http-utils.js';
import {
  authenticateRequest,
  authorizeRoute,
  loadAuthConfig,
  type AuthConfig,
  type AuthContext,
} from './auth.js';
import {
  handleHealth,
  handleRuntimeVersion,
  handleAlertsRecent,
  handleAlertSignalQuality,
  handleAlertsStatus,
  handleSubmissions,
  handleSettlePickRoute,
  handleReviewPickRoute,
  handleRetryDeliveryRoute,
  handleRerunPromotionRoute,
  handleOverridePromotionRoute,
  handleRoutingPreviewRoute,
  handlePromotionPreviewRoute,
  handleRequeuePick,
  handleReferenceDataCatalog,
  handleReferenceDataAvailability,
  handleReferenceDataLeagues,
  handleReferenceDataMatchups,
  handleReferenceDataEventBrowse,
  handleReferenceDataSearchBrowse,
  handleReferenceDataSearchTeams,
  handleReferenceDataSearchPlayers,
  handleReferenceDataEvents,
  handleGradingRun,
  handleRecapPost,
  handleMemberTiers,
  handlePicksQuery,
  handleMemberPicksQuery,
  canReadMemberPicks,
  handleSettlementsRecent,
  handleShadowModelSummaries,
  handleShadowComparison,
  handleHealthConfig,
  handleBoardWritePicks,
  handleBoardRunTuning,
  handlePromotionScores,
  handleBuildCandidates,
  handleModelPerformance,
  handleQaSeedPick,
  handleQaPickStatus,
  handleKillSwitchSet,
  handleKillSwitchList,
} from './routes/index.js';
import { canSyncMemberTiers } from './routes/member-tiers.js';
import {
  canReadMemberPerformance,
  handleCapperRecap,
  handleMemberPerformance,
} from './routes/member-performance.js';
import { handlePublicResults, publicResultsEnabled } from './routes/public-results.js';
import { handleTracePickRoute } from './routes/picks.js';
import { handleScoreDisputes } from './routes/score-disputes.js';
import { handleParticipantMediaRoute } from './routes/participant-media.js';
import {
  handleModelHealthAlerts,
  handleModelHealthDecision,
} from './routes/model-health.js';
import { routeLabel } from './routes/route-label.js';
import { canReadStaffRoute, isStaffRead } from './routes/staff-reads.js';
import {
  readRuntimeVersionInfo,
  type RuntimeVersionInfo,
  toRuntimeVersionLogFields,
} from './runtime-version.js';

export interface ApiServerOptions {
  repositories?: RepositoryBundle;
  runtime?: ApiRuntimeDependencies;
  environment?: AppEnv;
  logger?: Logger;
  errorTracker?: ErrorTracker;
  now?: () => number;
  rateLimitStore?: ApiRateLimitStore;
}

export type ApiRuntimeMode = RuntimeMode;

export interface ApiSubmissionRateLimit {
  maxRequests: number;
  windowMs: number;
  keyStrategy: ApiRateLimitKeyStrategy;
  store: ApiRateLimitStoreKind;
}

export type ApiRateLimitStoreKind = 'memory' | 'supabase_rpc';
export type ApiRateLimitKeyStrategy =
  | 'authenticated_identity'
  | 'submitted_identity'
  | 'ip';

export interface ApiRuntimeDependencies {
  repositories: RepositoryBundle;
  persistenceMode: 'database' | 'in_memory';
  runtimeMode: ApiRuntimeMode;
  /** Loaded, validated runtime environment (UTV2-1427) — read this, not raw process.env, for any environment-dependent runtime decision (e.g. health-check production-like checks). Optional only because a small number of pre-existing test files construct a minimal runtime stub without it; always populated by createApiRuntimeDependencies. */
  environment?: AppEnv;
  authConfig: AuthConfig;
  bodyLimitBytes: number;
  submissionRateLimit: ApiSubmissionRateLimit;
  logger: Logger;
  errorTracker: ErrorTracker;
  now: () => number;
  rateLimitStore: ApiRateLimitStore;
  metricsCollector: MetricsCollector;
  versionInfo: RuntimeVersionInfo;
  queueHealth?: QueueHealthEvaluation | null | undefined;
}

export type ApiHealthStatus = 'healthy' | 'degraded' | 'down';

export interface ApiHealthResponse {
  status: ApiHealthStatus;
  service: 'api';
  persistenceMode: ApiRuntimeDependencies['persistenceMode'];
  runtimeMode: ApiRuntimeMode;
  dbReachable: boolean;
  version: {
    gitShaShort: string | null;
    deploymentIdentifier: string | null;
    scorerRuntimeVersion: string;
    metadataComplete: boolean;
  };
}

export interface ApiRateLimitResult {
  exceeded: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
}

export interface ApiRateLimitStore {
  readonly kind?: ApiRateLimitStoreKind | 'shared';
  consume(
    key: string,
    limit: ApiSubmissionRateLimit,
    now: number,
  ): ApiRateLimitResult | Promise<ApiRateLimitResult>;
}

const DEFAULT_BODY_LIMIT_BYTES = 64 * 1024;
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 10;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_STORE: ApiRateLimitStoreKind = 'memory';
const DEFAULT_RATE_LIMIT_KEY_STRATEGY: ApiRateLimitKeyStrategy =
  'submitted_identity';
const SUPABASE_REQUIRED_KEYS = [
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
] as const;
const API_AUTH_KEYS = [
  'UNIT_TALK_API_KEY_OPERATOR',
  'UNIT_TALK_API_KEY_SUBMITTER',
  'UNIT_TALK_API_KEY_SETTLER',
  'UNIT_TALK_API_KEY_POSTER',
  'UNIT_TALK_API_KEY_WORKER',
  'UNIT_TALK_CC_API_KEY',
  'UNIT_TALK_INGESTOR_API_KEY',
  'UNIT_TALK_BOT_API_KEY',
] as const;

export function createApiRuntimeDependencies(
  options: ApiServerOptions = {},
): ApiRuntimeDependencies {
  const environment = options.environment ?? loadEnvironment();
  const persistenceMode = options.repositories
    ? 'in_memory'
    : hasDatabaseEnvironment(environment)
      ? 'database'
      : 'in_memory';
  const startupOptions = {
    service: 'api',
    runtimeModeKey: 'UNIT_TALK_API_RUNTIME_MODE',
    requiredKeys: SUPABASE_REQUIRED_KEYS,
    requiredKeyGroups: [{ name: 'API auth', keys: API_AUTH_KEYS }],
    persistenceMode,
    dryRun: false,
  } as const;
  let startupConfig;
  try {
    startupConfig = assertProductionRuntimeConfig(environment, startupOptions);
  } catch (error) {
    if (error instanceof RuntimeConfigError) {
      console.error(
        '[api] Startup config invalid:',
        JSON.stringify(
          createRuntimeConfigFailureLogFields(
            environment,
            startupOptions,
            error,
          ),
        ),
      );
    }
    throw error;
  }
  const runtimeMode = startupConfig.runtimeMode;
  const authConfig = loadAuthConfig(createAuthConfigEnv(environment));
  const submissionRateLimit = readSubmissionRateLimit(environment);
  const metricsCollector = createMetricsCollector();
  const versionInfo = readRuntimeVersionInfo(environment);
  const lokiUrl = process.env.LOKI_URL?.trim();
  const writer = lokiUrl
    ? createDualLogWriter(
        createConsoleLogWriter(),
        createLokiLogWriter({ url: lokiUrl }),
      )
    : undefined;
  const logger =
    options.logger ??
    createLogger({
      service: 'api',
      fields: { runtimeMode, ...toRuntimeVersionLogFields(versionInfo) },
      ...(writer ? { writer } : {}),
    });
  const errorTracker =
    options.errorTracker ?? createErrorTracker({ service: 'api', logger });
  assertProductionRateLimitConfig({
    environment,
    rateLimit: submissionRateLimit,
    rateLimitStore: options.rateLimitStore,
  });

  if (options.repositories) {
    return withRuntimeTruthStartupLog({
      repositories: options.repositories,
      persistenceMode: 'in_memory',
      runtimeMode,
      environment,
      authConfig,
      bodyLimitBytes: readBodyLimitBytes(environment),
      submissionRateLimit,
      logger,
      errorTracker,
      now: options.now ?? Date.now,
      rateLimitStore: options.rateLimitStore ?? new InMemoryApiRateLimitStore(),
      metricsCollector,
      versionInfo,
    });
  }

  try {
    const connection = createServiceRoleDatabaseConnectionConfig(environment);

    return withRuntimeTruthStartupLog({
      repositories: createDatabaseRepositoryBundle(connection),
      persistenceMode: 'database',
      runtimeMode,
      environment,
      authConfig,
      bodyLimitBytes: readBodyLimitBytes(environment),
      submissionRateLimit,
      logger,
      errorTracker,
      now: options.now ?? Date.now,
      rateLimitStore:
        options.rateLimitStore ??
        createConfiguredRateLimitStore(submissionRateLimit, connection),
      metricsCollector,
      versionInfo,
    });
  } catch (error) {
    if (runtimeMode === 'fail_closed') {
      throw new Error(
        'API runtime mode is fail_closed and database configuration could not be loaded.',
        { cause: error },
      );
    }

    logger.warn('falling back to in-memory api runtime', {
      persistenceMode: 'in_memory',
      reason: error instanceof Error ? error.message : String(error),
    });

    return withRuntimeTruthStartupLog({
      repositories: createInMemoryRepositoryBundle(),
      persistenceMode: 'in_memory',
      runtimeMode,
      environment,
      authConfig,
      bodyLimitBytes: readBodyLimitBytes(environment),
      submissionRateLimit,
      logger,
      errorTracker,
      now: options.now ?? Date.now,
      rateLimitStore: options.rateLimitStore ?? new InMemoryApiRateLimitStore(),
      metricsCollector,
      versionInfo,
    });
  }
}

export function createApiServer(options: ApiServerOptions = {}) {
  const runtime = options.runtime ?? createApiRuntimeDependencies(options);

  return http.createServer((request, response) => {
    // Every request gets a response, also when the error handling itself fails.
    serveRequest(request, response, runtime).catch((error: unknown) => {
      try {
        runtime.logger.error('request handling failed', error);
        if (response.headersSent) {
          response.destroy();
        } else {
          const failure = toApiFailure(error);
          writeJson(response, failure.status, failure.body);
        }
      } catch {
        response.destroy();
      }
    });
  });
}

/** The parsed request target, or null when it is not a valid URL. */
function parseRequestUrl(request: IncomingMessage): URL | null {
  try {
    return new URL(request.url ?? '/', 'http://127.0.0.1');
  } catch {
    return null;
  }
}

async function serveRequest(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: ApiRuntimeDependencies,
): Promise<void> {
  const method = request.method ?? 'GET';
  const url = parseRequestUrl(request);
  if (!url) {
    return writeJson(response, 400, {
      ok: false,
      error: { code: 'BAD_REQUEST', message: 'Invalid request URL' },
    });
  }
  const route = routeLabel(url.pathname);
  const correlationId = getOrCreateCorrelationId(request.headers);
  const requestLogger = runtime.logger.child(
    createRequestLogFields({
      correlationId,
      method,
      path: url.pathname,
      ...(request.socket.remoteAddress
        ? { remoteAddress: request.socket.remoteAddress }
        : {}),
    }),
  );
  const startedAt = runtime.now();

  response.setHeader('X-Correlation-Id', correlationId);

  runtime.metricsCollector.increment('api_requests_total', {
    method,
    path: route,
  });

  try {
    await routeRequest(
      request,
      response,
      runtime,
      requestLogger,
      correlationId,
    );
    const durationMs = Math.max(runtime.now() - startedAt, 0);
    runtime.metricsCollector.histogram(
      'api_request_duration_ms',
      durationMs,
      { method, path: route },
    );
    if (response.statusCode >= 400) {
      runtime.metricsCollector.increment('api_errors_total', {
        method,
        path: route,
        status: String(response.statusCode),
      });
    }
    requestLogger.info('request completed', {
      statusCode: response.statusCode,
      durationMs,
    });
  } catch (error) {
    const failure = toApiFailure(error);
    const durationMs = Math.max(runtime.now() - startedAt, 0);
    runtime.metricsCollector.histogram(
      'api_request_duration_ms',
      durationMs,
      { method, path: route },
    );
    runtime.metricsCollector.increment('api_errors_total', {
      method,
      path: route,
      status: String(failure.status),
    });
    if (failure.status >= 500) {
      await runtime.errorTracker.captureException({
        operation: `${method} ${url.pathname}`,
        error,
        severity: 'critical',
        correlationId,
        fields: {
          statusCode: failure.status,
          durationMs,
        },
      });
    }

    if (!response.headersSent) {
      writeJson(response, failure.status, failure.body);
    }

    requestLogger.error('request failed', error, {
      statusCode: failure.status,
      durationMs,
    });
  }
}

export async function routeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: ApiRuntimeDependencies,
  requestLogger: Logger = runtime.logger,
  requestId = getOrCreateCorrelationId(request.headers),
) {
  const method = request.method ?? 'GET';
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');

  if (method === 'OPTIONS') {
    setCorsHeaders(response);
    response.setHeader('Access-Control-Max-Age', '86400');
    response.statusCode = 204;
    response.end();
    return;
  }

  if (method === 'GET' && url.pathname === '/health') {
    return handleHealth(response, runtime);
  }

  if (isStaffRead(method, url.pathname)) {
    const auth = await authenticateRequest(request, runtime.authConfig);
    if (!auth || !canReadStaffRoute(auth, url.pathname)) {
      requestLogger.warn(auth ? 'api auth forbidden' : 'api auth denied', {
        authOutcome: auth ? 'role_denied' : 'missing_or_invalid',
        route: url.pathname,
        requestId,
      });
      return writeJson(response, auth ? 403 : 401, {
        ok: false,
        error: auth
          ? { code: 'FORBIDDEN', message: `Role '${auth.role}' is not authorized for ${url.pathname}` }
          : { code: 'UNAUTHORIZED', message: 'Missing or invalid Authorization header. Use: Authorization: Bearer <api-key>' },
      });
    }
  }

  if (method === 'GET' && url.pathname === '/metrics') {
    runtime.metricsCollector.gauge(
      'uptime_seconds',
      Math.floor(process.uptime()),
    );
    return writeJson(response, 200, runtime.metricsCollector.snapshot());
  }

  const participantMediaMatch = method === 'GET'
    ? /^\/api\/reference-data\/participants\/([^/]+)\/media$/.exec(url.pathname)
    : null;
  if (participantMediaMatch?.[1]) {
    return handleParticipantMediaRoute(response, runtime, participantMediaMatch[1]);
  }

  if (method === 'GET' && url.pathname === '/api/reference-data/catalog') {
    return handleReferenceDataCatalog(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/reference-data/availability') {
    return handleReferenceDataAvailability(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/reference-data/leagues') {
    return handleReferenceDataLeagues(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/reference-data/matchups') {
    return handleReferenceDataMatchups(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/reference-data/search/teams') {
    return handleReferenceDataSearchTeams(request, response, runtime);
  }

  if (
    method === 'GET' &&
    url.pathname === '/api/reference-data/search/players'
  ) {
    return handleReferenceDataSearchPlayers(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/reference-data/search') {
    return handleReferenceDataSearchBrowse(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/reference-data/events') {
    return handleReferenceDataEvents(request, response, runtime);
  }

  const referenceDataEventBrowseMatch =
    method === 'GET'
      ? /^\/api\/reference-data\/events\/([^/]+)\/browse$/.exec(url.pathname)
      : null;

  if (referenceDataEventBrowseMatch) {
    return handleReferenceDataEventBrowse(
      request,
      response,
      runtime,
      referenceDataEventBrowseMatch[1] ?? '',
    );
  }

  if (method === 'GET' && url.pathname === '/api/alerts/recent') {
    return handleAlertsRecent(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/alerts/status') {
    return handleAlertsStatus(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/alerts/signal-quality') {
    return handleAlertSignalQuality(request, response, runtime);
  }

  const routingPreviewMatch =
    method === 'GET'
      ? /^\/api\/picks\/([^/]+)\/routing-preview$/.exec(url.pathname)
      : null;

  if (routingPreviewMatch) {
    return handleRoutingPreviewRoute(
      request,
      response,
      runtime,
      routingPreviewMatch[1] ?? '',
    );
  }

  const promotionPreviewMatch =
    method === 'GET'
      ? /^\/api\/picks\/([^/]+)\/promotion-preview$/.exec(url.pathname)
      : null;

  if (promotionPreviewMatch) {
    return handlePromotionPreviewRoute(
      request,
      response,
      runtime,
      promotionPreviewMatch[1] ?? '',
    );
  }

  if (method === 'GET' && url.pathname === '/api/public/results' && publicResultsEnabled()) {
    return handlePublicResults(response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/shadow-models/summary') {
    return handleShadowModelSummaries(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/model-health/alerts') {
    return handleModelHealthAlerts(request, response, runtime);
  }

  // Phase 7D UTV2-506: governed shadow comparison read surface
  if (method === 'GET' && url.pathname === '/api/shadow-models/comparison') {
    return handleShadowComparison(request, response, runtime);
  }

  // Phase 7 UTV2-537: typed promotion score components read surface
  if (method === 'GET' && url.pathname === '/api/operator/promotion-scores') {
    return handlePromotionScores(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/health/config') {
    return handleHealthConfig(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/health/runtime') {
    return handleRuntimeVersion(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/runtime/truth') {
    return handleRuntimeTruth(request, response, runtime);
  }

  // UTV2-798: model performance calibration analytics
  if (method === 'GET' && url.pathname === '/api/model-performance') {
    return handleModelPerformance(request, response, runtime);
  }

  const qaPickStatusMatch =
    method === 'GET'
      ? /^\/api\/qa\/pick-status\/([^/]+)$/.exec(url.pathname)
      : null;

  if (qaPickStatusMatch) {
    return handleQaPickStatus(
      request,
      response,
      runtime,
      qaPickStatusMatch[1] ?? '',
    );
  }

  // --- Auth gate: all POST routes require authentication. UTV2-1427: the
  // kill-switch GET is also gated — its response reveals staff-only
  // operational state (who killed a target and why), not public delivery
  // truth like the other unauthenticated GET routes. ---
  //
  // UTV2-1823 extends that same standard to the pick trace GET. Its response
  // is the full lifecycle aggregate for one pick: the PickRecord including
  // metadata (distributionMode, submittedBy, eventId, promotion scores),
  // submission events, promotion history, outbox entries and distribution
  // receipts (delivery targets and external ids), settlement records, audit
  // log entries and lifecycle events. That is staff-only operational state by
  // exactly the standard UTV2-1427 set, and it was readable by any anonymous
  // caller who knew or guessed a pick UUID.
  //
  // The route match is declared here rather than above the gate, and the
  // handler moved below it, because every route dispatched before this block
  // returns before the gate ever runs — the same reason the kill-switch GET
  // handler lives below it.
  const traceMatch =
    method === 'GET'
      ? /^\/api\/picks\/([^/]+)\/trace$/.exec(url.pathname)
      : null;

  // WORK-2026092901: the member pick list is member-facing content, so it is
  // not public. Its handler is dispatched below this gate for the same reason
  // the trace GET is, and its role policy is stated here for the same reason:
  // auth.ts is outside this lane. Only an operator or the Discord bot's own
  // service key may read it (`canReadMemberPicks`).
  // WORK-2026122715: the pick list and the recent results follow the same policy.
  // Their only production caller is the bot's `/results`.
  const memberPicksRoute =
    method === 'GET' &&
    (url.pathname === '/api/member/picks' ||
      url.pathname === '/api/picks' ||
      url.pathname === '/api/settlements/recent');
  const memberPerformanceRoute =
    method === 'GET' &&
    (url.pathname === '/api/operator/stats' ||
      url.pathname === '/api/operator/leaderboard' ||
      url.pathname === '/api/operator/capper-recap');

  // WORK-2026122611: picks a corrected score has put in doubt. Staff-only operational
  // state, so it takes the trace GET's policy: operator only.
  const scoreDisputesRoute =
    method === 'GET' && url.pathname === '/api/operator/score-disputes';

  // WORK-2026101104: the Discord bot syncs tier roles through
  // `POST /api/member-tiers`, but ROUTE_ROLES (auth.ts, Tier C) admits only an
  // operator, and the bot key is a `submitter`, so every sync was a 403. The
  // route's role policy is stated here, by identity, exactly like the member
  // pick list: an operator, or the bot's own service identity
  // (`canSyncMemberTiers`). `ROUTE_ROLES` is unchanged, so a generic submitter
  // key still gets 403.
  const memberTiersRoute =
    method === 'POST' && url.pathname === '/api/member-tiers';

  if (
    method === 'POST' ||
    url.pathname === '/api/discord/kill-switch' ||
    traceMatch ||
    scoreDisputesRoute ||
    memberPicksRoute ||
    memberPerformanceRoute
  ) {
    const auth = await authenticateRequest(request, runtime.authConfig);
    if (
      !auth ||
      (memberPerformanceRoute && auth.identity === 'anonymous:auth-bypass')
    ) {
      requestLogger.warn('api auth denied', {
        authOutcome: 'missing_or_invalid',
        route: url.pathname,
        requestId,
      });
      return writeJson(response, 401, {
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message:
            'Missing or invalid Authorization header. Use: Authorization: Bearer <api-key>',
        },
      });
    }
    // `authorizeRoute` resolves its policy from ROUTE_ROLES in
    // apps/api/src/auth.ts and denies by default when no pattern matches. No
    // pattern covers the trace route, so routing it through authorizeRoute
    // would answer every authenticated operator with 403. auth.ts is a Tier C
    // exact path this lane is not authorized to edit, so the trace route's
    // role policy is stated here instead: operator only, the same role the
    // kill-switch GET requires for the same class of operational state. It
    // belongs in ROUTE_ROLES and should move there when a lane is authorized
    // to touch auth.ts.
    const routeAuthorized = traceMatch || scoreDisputesRoute
      ? auth.role === 'operator'
      : memberPerformanceRoute
        ? canReadMemberPerformance(auth)
        : memberPicksRoute
          ? canReadMemberPicks(auth)
          : memberTiersRoute
            ? canSyncMemberTiers(auth)
            : authorizeRoute(auth, url.pathname);
    if (!routeAuthorized) {
      requestLogger.warn('api auth forbidden', {
        authOutcome: 'role_denied',
        actor: auth.identity,
        role: auth.role,
        route: url.pathname,
        requestId,
      });
      return writeJson(response, 403, {
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: `Role '${auth.role}' is not authorized for ${url.pathname}`,
        },
      });
    }
    if (runtime.authConfig.enabled) {
      requestLogger.info('api privileged action authorized', {
        actor: auth.identity,
        role: auth.role,
        route: url.pathname,
        requestId,
      });
    }
    // Attach auth context to request for downstream use
    (request as IncomingMessage & { auth?: AuthContext }).auth = auth;
  }

  if (memberPerformanceRoute && url.pathname === '/api/operator/capper-recap') {
    return handleCapperRecap(request, response, runtime);
  }

  if (memberPerformanceRoute) {
    return handleMemberPerformance(request, response, runtime);
  }

  if (memberPicksRoute && url.pathname === '/api/picks') {
    return handlePicksQuery(request, response, runtime);
  }

  if (memberPicksRoute && url.pathname === '/api/settlements/recent') {
    return handleSettlementsRecent(request, response, runtime);
  }

  if (memberPicksRoute) {
    return handleMemberPicksQuery(request, response, runtime);
  }

  if (method === 'POST' && url.pathname === '/api/qa/seed-pick') {
    return handleQaSeedPick(request, response, runtime);
  }

  if (method === 'POST' && url.pathname === '/api/discord/kill-switch') {
    return handleKillSwitchSet(request, response, runtime);
  }

  if (method === 'GET' && url.pathname === '/api/discord/kill-switch') {
    return handleKillSwitchList(request, response, runtime);
  }

  if (scoreDisputesRoute) {
    return handleScoreDisputes(request, response, runtime);
  }

  if (traceMatch) {
    return handleTracePickRoute(
      request,
      response,
      runtime,
      traceMatch[1] ?? '',
    );
  }

  if (method === 'POST' && url.pathname === '/api/submissions') {
    const auth =
      (request as IncomingMessage & { auth?: AuthContext }).auth ?? null;
    return handleSubmissions(
      request,
      response,
      runtime,
      requestLogger,
      auth,
    );
  }

  const settleMatch =
    method === 'POST'
      ? /^\/api\/picks\/([^/]+)\/settle$/.exec(url.pathname)
      : null;

  if (settleMatch) {
    return handleSettlePickRoute(
      request,
      response,
      runtime,
      settleMatch[1] ?? '',
    );
  }

  const reviewMatch =
    method === 'POST'
      ? /^\/api\/picks\/([^/]+)\/review$/.exec(url.pathname)
      : null;

  if (reviewMatch) {
    return handleReviewPickRoute(
      request,
      response,
      runtime,
      reviewMatch[1] ?? '',
    );
  }

  const retryDeliveryMatch =
    method === 'POST'
      ? /^\/api\/picks\/([^/]+)\/retry-delivery$/.exec(url.pathname)
      : null;

  if (retryDeliveryMatch) {
    return handleRetryDeliveryRoute(
      request,
      response,
      runtime,
      retryDeliveryMatch[1] ?? '',
    );
  }

  const rerunPromotionMatch =
    method === 'POST'
      ? /^\/api\/picks\/([^/]+)\/rerun-promotion$/.exec(url.pathname)
      : null;

  if (rerunPromotionMatch) {
    return handleRerunPromotionRoute(
      request,
      response,
      runtime,
      rerunPromotionMatch[1] ?? '',
    );
  }

  const overridePromotionMatch =
    method === 'POST'
      ? /^\/api\/picks\/([^/]+)\/override-promotion$/.exec(url.pathname)
      : null;

  if (overridePromotionMatch) {
    return handleOverridePromotionRoute(
      request,
      response,
      runtime,
      overridePromotionMatch[1] ?? '',
    );
  }

  const requeueMatch =
    method === 'POST'
      ? /^\/api\/picks\/([^/]+)\/requeue$/.exec(url.pathname)
      : null;

  if (requeueMatch) {
    return handleRequeuePick(request, response, runtime, requeueMatch[1] ?? '');
  }

  if (method === 'POST' && url.pathname === '/api/grading/run') {
    return handleGradingRun(request, response, runtime);
  }

  if (method === 'POST' && url.pathname === '/api/model-health/decision') {
    return handleModelHealthDecision(request, response, runtime);
  }

  if (method === 'POST' && url.pathname === '/api/recap/post') {
    return handleRecapPost(request, response, runtime);
  }

  if (method === 'POST' && url.pathname === '/api/member-tiers') {
    return handleMemberTiers(request, response, runtime);
  }

  if (method === 'POST' && url.pathname === '/api/board/write-picks') {
    return handleBoardWritePicks(request, response, runtime);
  }

  if (method === 'POST' && url.pathname === '/api/board/run-tuning') {
    return handleBoardRunTuning(request, response, runtime);
  }

  if (method === 'POST' && url.pathname === '/api/candidates/build') {
    return handleBuildCandidates(request, response, runtime);
  }

  return writeJson(response, 404, {
    ok: false,
    error: {
      code: 'NOT_FOUND',
      message: `Route not found: ${method} ${url.pathname}`,
    },
  });
}

export function buildApiRuntimeTruth(
  runtime: ApiRuntimeDependencies,
  observedAt = new Date().toISOString(),
): RuntimeTruthReport {
  const queueHealth = runtime.queueHealth ?? null;
  const doingRealWork = runtime.persistenceMode === 'database';

  return buildRuntimeTruthReport({
    service: 'api',
    observedAt,
    runtimeMode: runtime.runtimeMode,
    persistenceMode: runtime.persistenceMode,
    appVersion: runtime.versionInfo.scorerRuntimeVersion,
    authEnabled: runtime.authConfig.enabled,
    workerTargets: queueHealth?.workerTargets ?? [],
    dryRun: false,
    doingRealWork,
    realWorkReason: doingRealWork
      ? 'database persistence is active for API writes'
      : 'in-memory persistence cannot represent production writes',
    lastWorkAt: queueHealth?.lastSuccessfulDeliveryAt ?? null,
    details: {
      build: {
        gitShaShort: runtime.versionInfo.gitShaShort,
        deploymentIdentifier: runtime.versionInfo.deploymentIdentifier,
        metadataComplete: runtime.versionInfo.metadataComplete,
        missingFields: runtime.versionInfo.missingFields,
      },
      auth: {
        failClosed: Boolean(runtime.authConfig.failClosed),
        configuredKeyCount: runtime.authConfig.keys.size,
      },
      queueHealth: queueHealth
        ? {
            status: queueHealth.status,
            pendingCount: queueHealth.pendingCount,
            failedCount: queueHealth.failedCount,
            deadLetterCount: queueHealth.deadLetterCount,
            lastSuccessfulDeliveryAt: queueHealth.lastSuccessfulDeliveryAt,
            alertCodes: queueHealth.alerts.map((alert) => alert.code),
          }
        : null,
    },
  });
}

async function handleRuntimeTruth(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: ApiRuntimeDependencies,
): Promise<void> {
  const auth = await authenticateRequest(request, runtime.authConfig);
  if (!auth || auth.role !== 'operator') {
    writeJson(response, 401, {
      ok: false,
      error: { code: 'UNAUTHORIZED', message: 'operator role required' },
    });
    return;
  }

  writeJson(response, 200, buildApiRuntimeTruth(runtime));
}

function withRuntimeTruthStartupLog(
  runtime: ApiRuntimeDependencies,
): ApiRuntimeDependencies {
  runtime.logger.info(
    'runtime truth',
    runtimeTruthLogFields(buildApiRuntimeTruth(runtime)),
  );
  return runtime;
}

export async function readJsonBody(
  request: IncomingMessage,
  bodyLimitBytes = DEFAULT_BODY_LIMIT_BYTES,
) {
  const declaredContentLength = Number.parseInt(
    request.headers['content-length'] ?? '',
    10,
  );
  if (
    Number.isFinite(declaredContentLength) &&
    declaredContentLength > bodyLimitBytes
  ) {
    throw new ApiRequestError(
      413,
      'REQUEST_BODY_TOO_LARGE',
      `Request body exceeds ${bodyLimitBytes} bytes.`,
    );
  }

  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buffer.byteLength;

    if (size > bodyLimitBytes) {
      throw new ApiRequestError(
        413,
        'REQUEST_BODY_TOO_LARGE',
        `Request body exceeds ${bodyLimitBytes} bytes.`,
      );
    }

    chunks.push(buffer);
  }

  if (chunks.length === 0) {
    return {};
  }

  const rawBody = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    throw new ApiRequestError(
      400,
      'INVALID_JSON_BODY',
      'Request body must be valid JSON.',
    );
  }
}

function hasDatabaseEnvironment(environment: AppEnv) {
  return Boolean(
    environment.SUPABASE_URL &&
      environment.SUPABASE_ANON_KEY &&
      environment.SUPABASE_SERVICE_ROLE_KEY,
  );
}

function createAuthConfigEnv(
  environment: AppEnv,
): Record<string, string | undefined> {
  return {
    ...process.env,
    NODE_ENV: environment.NODE_ENV,
    UNIT_TALK_APP_ENV: environment.UNIT_TALK_APP_ENV,
    UNIT_TALK_API_RUNTIME_MODE: environment.UNIT_TALK_API_RUNTIME_MODE,
    UNIT_TALK_API_KEY_SUBMITTER: environment.UNIT_TALK_API_KEY_SUBMITTER,
    UNIT_TALK_INGESTOR_API_KEY: environment.UNIT_TALK_INGESTOR_API_KEY,
    UNIT_TALK_BOT_API_KEY: environment.UNIT_TALK_BOT_API_KEY,
  };
}

function readBodyLimitBytes(environment: AppEnv) {
  // UNIT_TALK_API_MAX_BODY_BYTES is the canonical name; UNIT_TALK_API_BODY_LIMIT_BYTES is the legacy alias.
  const raw =
    environment.UNIT_TALK_API_MAX_BODY_BYTES ??
    environment.UNIT_TALK_API_BODY_LIMIT_BYTES ??
    '';
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_BODY_LIMIT_BYTES;
}

function readSubmissionRateLimit(environment: AppEnv): ApiSubmissionRateLimit {
  // UNIT_TALK_RATE_LIMIT_SUBMISSIONS_PER_MINUTE is the canonical name documented in .env.example.
  // UNIT_TALK_API_SUBMISSION_RATE_LIMIT_MAX is accepted as an alias (takes precedence when set).
  const perMinute = Number.parseInt(
    environment.UNIT_TALK_RATE_LIMIT_SUBMISSIONS_PER_MINUTE ?? '',
    10,
  );
  const maxRequestsOverride = Number.parseInt(
    environment.UNIT_TALK_API_SUBMISSION_RATE_LIMIT_MAX ?? '',
    10,
  );
  const windowMsOverride = Number.parseInt(
    environment.UNIT_TALK_API_SUBMISSION_RATE_LIMIT_WINDOW_MS ?? '',
    10,
  );

  const maxRequests =
    Number.isFinite(maxRequestsOverride) && maxRequestsOverride > 0
      ? maxRequestsOverride
      : Number.isFinite(perMinute) && perMinute > 0
        ? perMinute
        : DEFAULT_RATE_LIMIT_MAX_REQUESTS;

  const windowMs =
    Number.isFinite(windowMsOverride) && windowMsOverride > 0
      ? windowMsOverride
      : DEFAULT_RATE_LIMIT_WINDOW_MS;

  return {
    maxRequests,
    windowMs,
    keyStrategy: readRateLimitKeyStrategy(environment),
    store: readRateLimitStore(environment),
  };
}

function readRateLimitStore(environment: AppEnv): ApiRateLimitStoreKind {
  const configured =
    environment.UNIT_TALK_API_RATE_LIMIT_STORE?.trim().toLowerCase() ??
    DEFAULT_RATE_LIMIT_STORE;

  if (configured === 'memory' || configured === 'supabase_rpc') {
    return configured;
  }

  throw new Error('UNIT_TALK_API_RATE_LIMIT_STORE must be memory or supabase_rpc.');
}

function readRateLimitKeyStrategy(environment: AppEnv): ApiRateLimitKeyStrategy {
  const configured =
    environment.UNIT_TALK_API_RATE_LIMIT_KEY_STRATEGY?.trim().toLowerCase() ??
    DEFAULT_RATE_LIMIT_KEY_STRATEGY;

  if (
    configured === 'authenticated_identity' ||
    configured === 'submitted_identity' ||
    configured === 'ip'
  ) {
    return configured;
  }

  throw new Error(
    'UNIT_TALK_API_RATE_LIMIT_KEY_STRATEGY must be authenticated_identity, submitted_identity, or ip.',
  );
}

function assertProductionRateLimitConfig(input: {
  environment: AppEnv;
  rateLimit: ApiSubmissionRateLimit;
  rateLimitStore?: ApiRateLimitStore | undefined;
}) {
  if (!isProductionLikeRuntime(input.environment)) {
    return;
  }

  const storeKind = input.rateLimitStore?.kind ?? input.rateLimit.store;
  if (storeKind === 'memory') {
    throw new Error(
      'API production runtime requires shared rate limiting. Set UNIT_TALK_API_RATE_LIMIT_STORE=supabase_rpc.',
    );
  }

  if (input.rateLimit.keyStrategy === 'submitted_identity') {
    throw new Error(
      'API production runtime cannot key rate limits from submitted request body identity. Set UNIT_TALK_API_RATE_LIMIT_KEY_STRATEGY=authenticated_identity or ip.',
    );
  }
}

function createConfiguredRateLimitStore(
  rateLimit: ApiSubmissionRateLimit,
  connection: DatabaseConnectionConfig,
): ApiRateLimitStore {
  if (rateLimit.store === 'supabase_rpc') {
    return new SupabaseRpcApiRateLimitStore(
      createDatabaseClientFromConnection(connection),
    );
  }

  return new InMemoryApiRateLimitStore();
}

function toApiFailure(error: unknown) {
  if (error instanceof ApiRequestError) {
    return {
      status: error.status,
      body: {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
        },
      },
    };
  }

  return {
    status: 500,
    body: {
      ok: false,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred.',
      },
    },
  };
}

class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

export class InMemoryApiRateLimitStore implements ApiRateLimitStore {
  readonly kind = 'memory' as const;
  #buckets = new Map<string, { count: number; resetAt: number }>();

  consume(
    key: string,
    limit: ApiSubmissionRateLimit,
    now: number,
  ): ApiRateLimitResult {
    const existing = this.#buckets.get(key);
    const bucket =
      existing && existing.resetAt > now
        ? existing
        : { count: 0, resetAt: now + limit.windowMs };

    bucket.count += 1;
    this.#buckets.set(key, bucket);

    if (bucket.resetAt <= now) {
      bucket.resetAt = now + limit.windowMs;
    }

    const exceeded = bucket.count > limit.maxRequests;

    return {
      exceeded,
      limit: limit.maxRequests,
      remaining: Math.max(limit.maxRequests - bucket.count, 0),
      resetAt: bucket.resetAt,
    };
  }
}

interface RateLimitRpcRow {
  exceeded: boolean;
  limit: number;
  remaining: number;
  reset_at: string;
}

export class SupabaseRpcApiRateLimitStore implements ApiRateLimitStore {
  readonly kind = 'supabase_rpc' as const;

  constructor(private readonly client: UnitTalkSupabaseClient) {}

  async consume(
    key: string,
    limit: ApiSubmissionRateLimit,
    now: number,
  ): Promise<ApiRateLimitResult> {
    const windowStartMs = Math.floor(now / limit.windowMs) * limit.windowMs;

    /*
     * Requires PM-approved migration before production enablement:
     * create table rate_limit_buckets (key text not null, window_start timestamptz not null,
     *   count integer not null default 0, expires_at timestamptz not null,
     *   primary key (key, window_start));
     * create function consume_rate_limit_bucket(...) atomically upserts count and returns
     * exceeded, limit, remaining, reset_at.
     */
    const { data, error } = await this.client.rpc('consume_rate_limit_bucket', {
      p_key: key,
      p_window_start: new Date(windowStartMs).toISOString(),
      p_window_expires_at: new Date(windowStartMs + limit.windowMs).toISOString(),
      p_limit: limit.maxRequests,
    });

    if (error) {
      throw new Error(`Shared rate limit store unavailable: ${error.message}`);
    }

    const row = normalizeRateLimitRpcRow(data);
    if (!row) {
      throw new Error('Shared rate limit store returned no result.');
    }

    return {
      exceeded: row.exceeded,
      limit: row.limit,
      remaining: row.remaining,
      resetAt: Date.parse(row.reset_at),
    };
  }
}

function normalizeRateLimitRpcRow(data: unknown): RateLimitRpcRow | null {
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== 'object') {
    return null;
  }

  const value = row as Partial<RateLimitRpcRow>;
  if (
    typeof value.exceeded !== 'boolean' ||
    typeof value.limit !== 'number' ||
    typeof value.remaining !== 'number' ||
    typeof value.reset_at !== 'string'
  ) {
    return null;
  }

  return {
    exceeded: value.exceeded,
    limit: value.limit,
    remaining: value.remaining,
    reset_at: value.reset_at,
  };
}
