import { buildServicePresentation } from '@unit-talk/domain';
import {
  assertProductionRuntimeConfig,
  createRuntimeConfigFailureLogFields,
  loadEnvironment,
  openPickCheckMs,
  type AppEnv,
  type RuntimeMode,
  RuntimeConfigError,
} from '@unit-talk/config';
import {
  createDatabaseIngestorRepositoryBundle,
  createInMemoryIngestorRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
} from '@unit-talk/db';
import {
  buildRuntimeTruthReport,
  createConsoleLogWriter,
  createDualLogWriter,
  createErrorTracker,
  createLogger,
  createLokiLogWriter,
  type RuntimeTruthReport,
} from '@unit-talk/observability';
import {
  parseConfiguredLeagues,
  runIngestorCycles,
} from './ingestor-runner.js';
import { LineDropAlerter } from './line-drop-alerter.js';
import {
  resolveHeartbeatFile,
  resolveHeartbeatMaxAgeMs,
  shouldWatchdogForceExit,
  writeHeartbeat,
  type IngestorLoopProgress,
} from './heartbeat.js';
import { parseSchedulerConfig } from './scheduler.js';
import {
  collectConfiguredSgoApiKeyCandidates,
  resolveActiveSgoApiKey,
  buildSgoKeyResolutionDiagnostic,
} from './sgo-key-manager.js';
import {
  assertProviderOfferStagingModeAllowed,
  parseProviderOfferStagingMode,
} from './provider-offer-staging.js';
import { runStartupStepWithRetry } from './startup-resilience.js';
import {
  resolveProviderIngestionDbWritePolicy,
  resolveProviderPayloadArchivePolicy,
  resolveSgoUsagePolicy,
  resolveStorageLimits,
} from './provider-ingestion-policy.js';
import { createOpenPickReader } from './open-pick-prices.js';
import { createPickedPropReader } from './picked-prop-closes.js';
import { runHistoryRetentionStep } from './history-retention-step.js';
import { createDatabaseSgoBudgetStore, createDatabaseSizeReader } from './sgo-budget-store.js';
import { openSgoSession, SgoUsageBudget } from './sgo-usage-budget.js';

const lokiUrl = process.env.LOKI_URL?.trim();
const ingestorWriter = lokiUrl
  ? createDualLogWriter(createConsoleLogWriter(), createLokiLogWriter({ url: lokiUrl }))
  : undefined;
const logger = createLogger({
  service: 'ingestor',
  ...(ingestorWriter ? { writer: ingestorWriter } : {}),
});
const errorTracker = createErrorTracker({ service: 'ingestor', logger });

function createIngestorRuntimeDependencies(options: { environment?: AppEnv } = {}) {
  const env = options.environment ?? loadEnvironment();
  const leagues = parseConfiguredLeagues(env.UNIT_TALK_INGESTOR_LEAGUES);
  const pollIntervalMs = parsePositiveInt(env.UNIT_TALK_INGESTOR_POLL_MS, 300_000);
  const configuredMaxCycles = parsePositiveInt(env.UNIT_TALK_INGESTOR_MAX_CYCLES, 1);
  // UTV2-1288 follow-up: MAX_CYCLES=0 means "run forever" (resident daemon). The
  // runner coalesces an absent maxCycles to 1 (`options.maxCycles ?? 1`), so passing
  // `undefined` here silently collapsed the daemon to a single cycle → clean exit(0)
  // every cycle → `restart: unless-stopped` churn (~35s) that re-amplifies system_runs
  // bloat. Pass an explicit Infinity so the cycle loop is genuinely unbounded.
  const maxCycles = configuredMaxCycles === 0 ? Number.POSITIVE_INFINITY : configuredMaxCycles;
  const autorun = env.UNIT_TALK_INGESTOR_AUTORUN === 'true';
  const skipResults = env.UNIT_TALK_INGESTOR_SKIP_RESULTS === 'true';
  const resultsLookbackHours = parsePositiveInt(
    env.UNIT_TALK_INGESTOR_RESULTS_LOOKBACK_HOURS,
    48,
  );
  const resultsMaxFetchMs = parsePositiveInt(
    env.UNIT_TALK_INGESTOR_RESULTS_MAX_FETCH_MS,
    300_000,
  );
  const apiUrl = env.UNIT_TALK_API_URL;
  // AppEnv now declares the scheduling vars, so it satisfies SchedulerEnv structurally —
  // no unsafe cast. Vars set only in the container env are now surfaced via loadEnvironment().
  const schedulerConfig = parseSchedulerConfig(env);
  const pinnacleOnlyPeak = env.UNIT_TALK_INGESTOR_PINNACLE_ONLY_PEAK === 'true';
  const sgoApiKeys = collectConfiguredSgoApiKeyCandidates(env);

  const startupOptions = {
    service: 'ingestor',
    runtimeModeKey: 'UNIT_TALK_INGESTOR_RUNTIME_MODE',
    requiredKeys: [
      'SUPABASE_URL',
      'SUPABASE_ANON_KEY',
      'SUPABASE_SERVICE_ROLE_KEY',
      'UNIT_TALK_API_URL',
      'UNIT_TALK_INGESTOR_API_KEY',
    ],
    requiredKeyGroups: [
      { name: 'provider auth', keys: ['SGO_API_KEY', 'SGO_API_KEY_FALLBACK', 'ODDS_API_KEY'] },
    ],
    persistenceMode: hasDatabaseEnvironment(env) ? 'database' : 'in-memory',
    dryRun: false,
    autorun,
    maxCyclesPerRun: maxCycles ?? 0,
    maxCyclesKey: 'UNIT_TALK_INGESTOR_MAX_CYCLES',
    prohibitSingleCycleAutorunInProduction: true,
  } as const;
  let startupConfig;
  try {
    startupConfig = assertProductionRuntimeConfig(env, startupOptions);
  } catch (error) {
    if (error instanceof RuntimeConfigError) {
      console.error(
        '[ingestor] Startup config invalid:',
        JSON.stringify(
          createRuntimeConfigFailureLogFields(env, startupOptions, error),
        ),
      );
    }
    throw error;
  }
  const runtimeMode = startupConfig.runtimeMode;
  const providerOfferStagingMode = parseProviderOfferStagingMode(
    env.UNIT_TALK_PROVIDER_OFFER_STAGING_MODE,
  );
  assertProviderOfferStagingModeAllowed(providerOfferStagingMode);
  const providerDbWritePolicy = resolveProviderIngestionDbWritePolicy(env);
  const providerPayloadArchivePolicy = resolveProviderPayloadArchivePolicy(env);
  const sgoUsagePolicy = resolveSgoUsagePolicy(env);
  const storageLimits = resolveStorageLimits(env);
  const leaguesConfigured = Boolean(env.UNIT_TALK_INGESTOR_LEAGUES) && leagues.length > 0;
  const historyRetentionSetting = env.UNIT_TALK_INGESTOR_HISTORY_RETENTION_ENABLED;

  try {
    const connection = createServiceRoleDatabaseConnectionConfig(env);
    return withIngestorRuntimeTruth({
      persistenceMode: 'database' as const,
      runtimeMode,
      appVersion: startupConfig.appVersion,
      repositories: createDatabaseIngestorRepositoryBundle(connection),
      databaseConnection: connection,
      sgoUsagePolicy,
      storageLimits,
      leaguesConfigured,
      historyRetentionSetting,
      leagues,
      pollIntervalMs,
      openPickCheckMs: openPickCheckMs(env),
      maxCycles,
      autorun,
      skipResults,
      resultsLookbackHours,
      resultsMaxFetchMs,
      schedulerConfig,
      pinnacleOnlyPeak,
      providerOfferStagingMode,
      providerDbWritePolicy,
      providerPayloadArchivePolicy,
      sgoApiKeys,
      oddsApiKey: env.ODDS_API_KEY,
      ingestorApiKey: env.UNIT_TALK_INGESTOR_API_KEY,
      apiUrl,
    });
  } catch (error) {
    if (runtimeMode === 'fail_closed') {
      throw new Error(
        'Ingestor runtime mode is fail_closed and database configuration could not be loaded. ' +
          'Set UNIT_TALK_APP_ENV=local or UNIT_TALK_INGESTOR_RUNTIME_MODE=fail_open to allow in-memory fallback.',
        { cause: error },
      );
    }

    logger.warn('falling back to in-memory ingestor runtime', {
      persistenceMode: 'in-memory',
      reason: error instanceof Error ? error.message : String(error),
    });

    return withIngestorRuntimeTruth({
      persistenceMode: 'in-memory' as const,
      runtimeMode,
      appVersion: startupConfig.appVersion,
      repositories: createInMemoryIngestorRepositoryBundle(),
      sgoUsagePolicy,
      storageLimits,
      leaguesConfigured,
      historyRetentionSetting,
      leagues,
      pollIntervalMs,
      openPickCheckMs: openPickCheckMs(env),
      maxCycles,
      autorun,
      skipResults,
      resultsLookbackHours,
      resultsMaxFetchMs,
      schedulerConfig,
      pinnacleOnlyPeak,
      providerOfferStagingMode,
      providerDbWritePolicy,
      providerPayloadArchivePolicy,
      sgoApiKeys,
      oddsApiKey: env.ODDS_API_KEY,
      ingestorApiKey: env.UNIT_TALK_INGESTOR_API_KEY,
      apiUrl,
    });
  }
}

export function createIngestorRuntimeSummary() {
  const runtime = createIngestorRuntimeDependencies();
  return {
    service: 'ingestor',
    status: 'ready',
    persistenceMode: runtime.persistenceMode,
    runtimeMode: runtime.runtimeMode,
    dryRun: false,
    workerTargets: [],
    appVersion: runtime.appVersion,
    providers: {
      sgo: runtime.sgoApiKeys.length > 0 ? 'configured' : 'missing',
      oddsApi: runtime.oddsApiKey ? 'configured' : 'missing',
    },
    leagues: runtime.leagues,
    pollIntervalMs: runtime.pollIntervalMs,
    maxCyclesPerRun: runtime.maxCycles ?? 0,
    autorun: runtime.autorun,
    skipResults: runtime.skipResults,
    resultsLookbackHours: runtime.resultsLookbackHours,
    providerOfferStagingMode: runtime.providerOfferStagingMode,
    providerDbWritePolicy: runtime.providerDbWritePolicy,
    providerPayloadArchivePolicy: runtime.providerPayloadArchivePolicy,
    runtimeTruth: runtime.runtimeTruth,
    scheduler: {
      enabled: runtime.schedulerConfig.enabled,
      peakPollMs: runtime.schedulerConfig.peakPollMs,
      offPeakPollMs: runtime.schedulerConfig.offPeakPollMs,
      peakWindowEt: `${runtime.schedulerConfig.peakStartHourEt}:00-${runtime.schedulerConfig.peakEndHourEt}:00`,
    },
    sgoApiKeys: runtime.sgoApiKeys.map((candidate) => ({
      source: candidate.source,
      tag: candidate.tag,
    })),
    apiKeyConfigured: runtime.sgoApiKeys.length > 0,
    apiUrlConfigured: Boolean(runtime.apiUrl),
    nextStep: runtime.autorun
      ? 'ingestor cycles will execute with the configured provider settings'
      : 'set UNIT_TALK_INGESTOR_AUTORUN=true to execute ingestor cycles',
  };
}

function withIngestorRuntimeTruth<T extends {
  persistenceMode: 'database' | 'in-memory';
  runtimeMode: RuntimeMode;
  appVersion: string;
  leagues: string[];
  pollIntervalMs: number;
  maxCycles?: number | undefined;
  autorun: boolean;
  skipResults: boolean;
  providerOfferStagingMode: string;
  providerDbWritePolicy: unknown;
  providerPayloadArchivePolicy: unknown;
  schedulerConfig: { enabled: boolean };
  sgoApiKeys: Array<unknown>;
  oddsApiKey?: string | undefined;
  ingestorApiKey?: string | undefined;
  apiUrl?: string | undefined;
}>(runtime: T): T & { runtimeTruth: RuntimeTruthReport } {
  const doingRealWork =
    runtime.persistenceMode === 'database' &&
    runtime.autorun &&
    (runtime.sgoApiKeys.length > 0 || Boolean(runtime.oddsApiKey));

  return {
    ...runtime,
    runtimeTruth: buildRuntimeTruthReport({
      service: 'ingestor',
      observedAt: new Date().toISOString(),
      runtimeMode: runtime.runtimeMode,
      persistenceMode: runtime.persistenceMode,
      appVersion: runtime.appVersion,
      authEnabled: Boolean(runtime.ingestorApiKey),
      workerTargets: [],
      dryRun: false,
      doingRealWork,
      realWorkReason: buildIngestorRealWorkReason(runtime, doingRealWork),
      lastWorkAt: null,
      details: {
        leagues: runtime.leagues,
        pollIntervalMs: runtime.pollIntervalMs,
        maxCyclesPerRun: runtime.maxCycles ?? 0,
        autorun: runtime.autorun,
        skipResults: runtime.skipResults,
        providerOfferStagingMode: runtime.providerOfferStagingMode,
        providerDbWritePolicy: runtime.providerDbWritePolicy,
        providerPayloadArchivePolicy: runtime.providerPayloadArchivePolicy,
        schedulerEnabled: runtime.schedulerConfig.enabled,
        providers: {
          sgo: runtime.sgoApiKeys.length > 0 ? 'configured' : 'missing',
          oddsApi: runtime.oddsApiKey ? 'configured' : 'missing',
        },
        apiUrlConfigured: Boolean(runtime.apiUrl),
      },
    }),
  };
}

function buildIngestorRealWorkReason(
  runtime: {
    persistenceMode: 'database' | 'in-memory';
    autorun: boolean;
    sgoApiKeys: Array<unknown>;
    oddsApiKey?: string | undefined;
  },
  doingRealWork: boolean,
): string {
  if (doingRealWork) {
    return 'autorun ingestor is using database persistence with provider credentials configured';
  }
  if (runtime.persistenceMode !== 'database') {
    return 'in-memory persistence cannot write durable provider data';
  }
  if (!runtime.autorun) {
    return 'autorun is disabled';
  }
  if (runtime.sgoApiKeys.length === 0 && !runtime.oddsApiKey) {
    return 'provider credentials are missing';
  }
  return 'ingestor runtime is not configured for live provider work';
}

const runtime = createIngestorRuntimeDependencies();

const opsAlertWebhookUrl = process.env['UNIT_TALK_OPS_ALERT_WEBHOOK_URL']?.trim() || undefined;

function keysExceedMinuteLimit(
  keys: number,
  policy: typeof runtime.sgoUsagePolicy.policy,
): boolean {
  const limit = policy?.enforced.requestsPerMinute ?? null;
  return limit !== null && keys > limit;
}

/** Resolves true only when the webhook accepted the message. Never throws. */
async function postOpsAlert(webhookUrl: string, message: string): Promise<boolean> {
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ embeds: [buildServicePresentation('service-alert', { message })] }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      console.error(`[ops-alert] not delivered: the webhook answered ${response.status}`);
    }
    return response.ok;
  } catch (error) {
    // Best-effort. The URL is a secret, so only the error's name is logged.
    console.error(`[ops-alert] not delivered: ${error instanceof Error ? error.name : 'unknown error'}`);
    return false;
  }
}

// Fail-closed startup guard: a daemon that loops while ingesting nothing is a
// constitutional violation (invariant 10). Halt before the first cycle only
// when no configured provider mode exists. Odds API-only autorun remains valid
// unless PM explicitly ratifies "SGO required for all autorun."
if (runtime.autorun && runtime.sgoApiKeys.length === 0 && !runtime.oddsApiKey) {
  console.error(
    JSON.stringify(
      {
        ...createIngestorRuntimeSummary(),
        status: 'fatal',
        error:
          'ingestor.startup_provider_missing: no SGO_API_KEY (or SGO_API_KEY_FALLBACK / SGO_API_KEYS) ' +
          'and no ODDS_API_KEY configured. Daemon cannot ingest from any provider. ' +
          'Set SGO_API_KEY or ODDS_API_KEY in .env.production and restart.',
      },
      null,
      2,
    ),
  );
  process.exit(1);
}

// SGO autorun refuses to start without an explicit budget, explicit leagues and a
// durable place to keep the count. Checked before any SGO request. (WORK-2026121119)
if (runtime.autorun && runtime.sgoApiKeys.length > 0) {
  const problems = [
    ...runtime.sgoUsagePolicy.errors,
    ...runtime.storageLimits.errors,
    ...(runtime.leaguesConfigured
      ? []
      : ['UNIT_TALK_INGESTOR_LEAGUES must be set explicitly; unset would mean every league']),
    ...('databaseConnection' in runtime
      ? []
      : ['the usage count needs database persistence, and only in-memory is available']),
    // A recorded stop waits for a person, so it must be able to reach one.
    ...(opsAlertWebhookUrl
      ? []
      : ['UNIT_TALK_OPS_ALERT_WEBHOOK_URL must be set, so that a recorded stop alerts a person']),
    // Startup probes every key within one minute. With more keys than that, one probe
    // is always refused and startup would wait forever instead of stopping.
    ...(keysExceedMinuteLimit(runtime.sgoApiKeys.length, runtime.sgoUsagePolicy.policy)
      ? [
          `${runtime.sgoApiKeys.length} SGO keys are configured, more than the enforced ${runtime.sgoUsagePolicy.policy?.enforced.requestsPerMinute} requests per minute`,
        ]
      : []),
  ];
  if (problems.length > 0) {
    console.error(
      JSON.stringify(
        {
          ...createIngestorRuntimeSummary(),
          status: 'fatal',
          error: `ingestor.startup_budget_missing: ${problems.join('; ')}.`,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }
}

if (runtime.autorun) {
  let hungSingletonReaped = false;

  // ── Loop progress + watchdog (UTV2-1284, refined UTV2-1286) ─────────────────
  // The daemon is a single runIngestorCycles call that loops forever. The old
  // container healthcheck was `pgrep -f node`, which proves a process exists but
  // NOT that the loop advances — so a wedged loop reported "healthy" for hours.
  //
  // UTV2-1284 stamped one heartbeat per CYCLE. But a single MLB cycle (4 leagues ×
  // the per-league bound + finalized-repolls) can exceed the 20-min watchdog
  // threshold, so the watchdog force-exited slow-but-alive cycles (false positive).
  // UTV2-1286: recordIngestorProgress is called at every PHASE boundary (poll start,
  // each league start/end, finalized-repoll start/end). The watchdog tracks the last
  // PROGRESS timestamp and force-exits only on a true no-progress wedge — never on a
  // cycle that is merely slow but still advancing through phases. On a real wedge it
  // exits so `restart: unless-stopped` recreates the container (the proven recovery
  // path: reaps singletons, resumes cycling).
  const heartbeatFile = resolveHeartbeatFile(process.env);
  const heartbeatMaxAgeMs = resolveHeartbeatMaxAgeMs(process.env);
  let lastProgressTs = Date.now();
  const recordIngestorProgress = (progress: IngestorLoopProgress) => {
    lastProgressTs = Date.now();
    writeHeartbeat(heartbeatFile, {
      ts: lastProgressTs,
      cycle: progress.cycle,
      pid: process.pid,
      phase: progress.phase,
      league: progress.league ?? null,
      lastProgressAt: lastProgressTs,
    });
  };
  recordIngestorProgress({ cycle: 0, phase: 'startup' });
  const watchdog = setInterval(() => {
    const now = Date.now();
    if (shouldWatchdogForceExit(lastProgressTs, heartbeatMaxAgeMs, now)) {
      logger.error('ingestor loop watchdog: no loop progress — forcing exit so the container restarts', {
        healthCode: 'STALE_CYCLE',
        ageMs: now - lastProgressTs,
        thresholdMs: heartbeatMaxAgeMs,
        heartbeatFile,
      });
      process.exit(1);
    }
  }, Math.min(heartbeatMaxAgeMs, 60_000));
  // Don't let the watchdog itself keep an otherwise-dead process alive.
  watchdog.unref();

  // ── Resilient startup chain (UTV2-1288) ────────────────────────────────────
  // Before UTV2-1288 the pre-loop chain (SGO-key resolution → reapStaleRuns →
  // runIngestorCycles) was a bare promise chain whose only failure handler set
  // process.exitCode=1. During a transient Supabase outage `reapStaleRuns` threw,
  // the process exited, and `restart: unless-stopped` recreated it instantly — a
  // tight crash-restart loop (RestartCount=109 in ~10h). UTV2-1288 extends
  // UTV2-1284's resilient-loop principle to startup: each pre-loop step logs +
  // marks telemetry + continues into the (already-resilient) cycle loop on a
  // transient failure, instead of fatal-exiting. Startup-phase heartbeats keep
  // loop progress advancing so a slow/retrying startup never looks wedged.
  void (async () => {
    // UTV2-1288 follow-up: the watchdog interval above is unref()'d, so nothing
    // else keeps the event loop alive. When the DB is fast and out-of-season
    // leagues are empty, a cycle's I/O can momentarily leave zero active handles
    // mid-cycle (observed in prod: clean exit(0) right after the 2nd league,
    // before the 3rd ever ran), draining the loop so the daemon exits and
    // `restart: unless-stopped` churns it (~35s) — MLB never runs, results never
    // settle. A ref'd keep-alive guarantees liveness for the daemon's lifetime;
    // it is cleared in `finally` so an intentional return (finite maxCycles) or a
    // fatal error can still exit cleanly.
    const daemonKeepAlive = setInterval(() => {}, 1 << 30);
    let leaseRenewal: ReturnType<typeof setInterval> | undefined;
    try {
      const databaseConnection =
        'databaseConnection' in runtime ? runtime.databaseConnection : undefined;
      let sgoBudget: SgoUsageBudget | undefined;
      if (
        runtime.sgoApiKeys.length > 0 &&
        runtime.sgoUsagePolicy.policy &&
        runtime.storageLimits.limits &&
        databaseConnection
      ) {
        sgoBudget = new SgoUsageBudget({
          policy: runtime.sgoUsagePolicy.policy,
          store: createDatabaseSgoBudgetStore(databaseConnection),
          storage: {
            limits: runtime.storageLimits.limits,
            readBytes: createDatabaseSizeReader(databaseConnection),
          },
          logger: console,
          ...(opsAlertWebhookUrl
            ? { alert: async (message: string) => void (await postOpsAlert(opsAlertWebhookUrl, message)) }
            : {}),
        });
        const budget = sgoBudget;
        leaseRenewal = setInterval(() => void budget.renew(), 60_000);
        leaseRenewal.unref();
      }
      // Startup phase: SGO key resolution. resolveActiveSgoApiKey already swallows
      // per-candidate probe failures and returns { active: null, probes }, but
      // guard defensively so an unexpected throw can never fatal-exit the daemon.
      recordIngestorProgress({ cycle: 0, phase: 'startup:sgo-key' });
      let sgoSelection: Awaited<ReturnType<typeof resolveActiveSgoApiKey>>;
      try {
        if (sgoBudget) {
          // Lease, recorded stop and budget are all checked before the first probe.
          const budget = sgoBudget;
          const session = await openSgoSession({
            budget,
            resolveKey: () => resolveActiveSgoApiKey(runtime.sgoApiKeys, { budget }),
            waitMs: Math.min(runtime.pollIntervalMs, 60_000),
            resident: !Number.isFinite(runtime.maxCycles),
            onWait: (reason) => {
              recordIngestorProgress({ cycle: 0, phase: 'startup:sgo-budget-wait' });
              logger.warn('SGO session not ready; waiting without any SGO request', { reason });
            },
          });
          if (session.status === 'refused') {
            logger.error('SGO session refused; exiting without ingesting', {
              reason: session.reason,
            });
            process.exitCode = 1;
            return;
          }
          sgoSelection = session.selection ?? { active: null, probes: [] };
        } else {
          sgoSelection = await resolveActiveSgoApiKey(runtime.sgoApiKeys);
        }
      } catch (error) {
        logger.warn(
          'SGO key resolution threw during startup; continuing into cycle loop without an active key (transient condition)',
          {
            healthCode: 'STARTUP_SGO_KEY_FAILED',
            reason: error instanceof Error ? error.message : String(error),
          },
        );
        sgoSelection = { active: null, probes: [] };
      }

      // UTV2-1272: when no active key resolved, emit a diagnostic that
      // distinguishes "no keys configured" from "keys configured but the live
      // probe failed this cycle" — the latter is transient and must not be
      // read as misconfiguration when leagues log "SGO_API_KEY missing".
      const sgoKeyDiagnostic = buildSgoKeyResolutionDiagnostic({
        candidateCount: runtime.sgoApiKeys.length,
        active: sgoSelection.active,
        probes: sgoSelection.probes,
      });
      if (sgoKeyDiagnostic) {
        logger.warn(sgoKeyDiagnostic.message, {
          healthCode: sgoKeyDiagnostic.healthCode,
          sgoKeyCandidateCount: sgoKeyDiagnostic.sgoKeyCandidateCount,
          probes: sgoKeyDiagnostic.probes,
        });
      }

      // Startup phase: reap stale runs. This is the DB call that crash-looped the
      // daemon during the Supabase outage. Retry with bounded backoff; if it still
      // fails, log + telemetry and enter the cycle loop anyway — orphan reaping is
      // best-effort recovery, not a precondition (a later healthy cycle's own
      // singleton handling covers it). (UTV2-1288)
      recordIngestorProgress({ cycle: 0, phase: 'startup:reap-stale-runs' });
      const reapResult = await runStartupStepWithRetry(
        () =>
          runtime.repositories.runs.reapStaleRuns({
            runType: 'ingestor.cycle',
            staleAfterMs: 15 * 60 * 1000,
          }),
        {
          label: 'reapStaleRuns',
          onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
            // Keep loop progress advancing across backoff so the watchdog never
            // reads a retrying startup as a no-progress wedge.
            recordIngestorProgress({ cycle: 0, phase: 'startup:reap-stale-runs:retry' });
            logger.warn('reapStaleRuns startup attempt failed; retrying with backoff', {
              healthCode: 'STARTUP_REAP_RETRY',
              attempt,
              maxAttempts,
              delayMs,
              reason: error instanceof Error ? error.message : String(error),
            });
          },
        },
      );
      if (reapResult.ok && (reapResult.value ?? 0) > 0) {
        hungSingletonReaped = true;
        logger.warn('reaped stale ingestor runs — HUNG_SINGLETON recovery', {
          count: reapResult.value ?? 0,
          healthCode: 'HUNG_SINGLETON',
          action: 'marked_failed',
        });
      } else if (!reapResult.ok) {
        logger.warn(
          'reapStaleRuns failed after retries during startup; entering cycle loop without orphan reaping (transient DB condition)',
          {
            healthCode: 'STARTUP_REAP_FAILED',
            attempts: reapResult.attempts,
            reason: reapResult.error ?? 'unknown',
          },
        );
      }

      // Startup phase complete: enter the resilient cycle loop.
      await runHistoryRetentionStep({
        setting: runtime.historyRetentionSetting,
        stopped: Boolean(sgoBudget?.stopped),
        connection: databaseConnection,
        logger: console,
      });
      recordIngestorProgress({ cycle: 0, phase: 'startup:complete' });
      const cycles = await runIngestorCycles({
        repositories: runtime.repositories,
        leagues: runtime.leagues,
        ...(databaseConnection
          ? {
              readPickedProps: createPickedPropReader(databaseConnection, (key, provider) =>
                runtime.repositories.providerOffers.resolveProviderMarketKey(key, provider),
              ),
            }
          : {}),
        ...(databaseConnection && runtime.openPickCheckMs
          ? {
              openPickChecks: {
                intervalMs: runtime.openPickCheckMs,
                readOpenPicks: createOpenPickReader(databaseConnection, (key, provider) =>
                  runtime.repositories.providerOffers.resolveProviderMarketKey(key, provider),
                ),
              },
            }
          : {}),
        ...(sgoSelection.active ? { apiKey: sgoSelection.active.apiKey } : {}),
        ...(runtime.oddsApiKey ? { oddsApiKey: runtime.oddsApiKey } : {}),
        ...(runtime.apiUrl ? { apiUrl: runtime.apiUrl } : {}),
        ...(runtime.ingestorApiKey ? { ingestorApiKey: runtime.ingestorApiKey } : {}),
        maxCycles: runtime.maxCycles ?? Number.POSITIVE_INFINITY,
        skipResults: runtime.skipResults,
        resultsLookbackHours: runtime.resultsLookbackHours,
        resultsMaxFetchMs: runtime.resultsMaxFetchMs,
        pollIntervalMs: runtime.pollIntervalMs,
        // Hard per-league wall-clock bound so a single league (e.g. MLB full slate)
        // can never hang the whole cycle. <=0 disables. (UTV2-1280)
        leagueTimeoutMs: parsePositiveInt(
          process.env.UNIT_TALK_INGESTOR_LEAGUE_TIMEOUT_MS,
          240_000,
        ),
        // Per-phase loop-progress signal for the watchdog + healthcheck
        // (UTV2-1284, refined to per-phase granularity in UTV2-1286).
        recordHeartbeat: recordIngestorProgress,
        // How long a timed-out league may keep running before a person is alerted.
        // Unset uses the runner's 2 × league-timeout default. (WORK-2026121527)
        ...(process.env.UNIT_TALK_INGESTOR_LEAGUE_STUCK_ALERT_MS
          ? {
              leagueStuckAlertMs: parsePositiveInt(
                process.env.UNIT_TALK_INGESTOR_LEAGUE_STUCK_ALERT_MS,
                480_000,
              ),
            }
          : {}),
        schedulerConfig: runtime.schedulerConfig,
        ...('pinnacleOnlyPeak' in runtime && runtime.pinnacleOnlyPeak ? { pinnacleOnlyPeak: true } : {}),
        providerDbWritePolicy: runtime.providerDbWritePolicy,
        providerPayloadArchivePolicy: runtime.providerPayloadArchivePolicy,
        logger: console,
        ...(sgoBudget ? { sgoBudget } : {}),
        ...(opsAlertWebhookUrl
          ? {
              onStalenessAlert: async (msg: string) => void (await postOpsAlert(opsAlertWebhookUrl, msg)),
              lineDropAlerter: new LineDropAlerter({
                runs: runtime.repositories.runs,
                send: (message) => postOpsAlert(opsAlertWebhookUrl, message),
                logger: console,
              }),
            }
          : {}),
      });

      console.log(
        JSON.stringify(
          {
            ...createIngestorRuntimeSummary(),
            activeSgoKey: sgoSelection.active
              ? {
                  source: sgoSelection.active.source,
                  tag: sgoSelection.active.tag,
                }
              : null,
            sgoKeyProbe: sgoSelection.probes,
            executedCycles: cycles.length,
            hungSingletonReaped,
            results: cycles,
          },
          null,
          2,
        ),
      );
    } catch (error: unknown) {
      // Last-resort guard. After UTV2-1288 the startup steps no longer throw, so
      // reaching here means runIngestorCycles itself rejected — a programming
      // error, not a transient outage. Preserve the original fail-closed behavior:
      // capture telemetry and set exitCode so the watchdog/restart path recreates
      // the container.
      void errorTracker.captureException({
        operation: 'ingestor.autorun',
        error,
        severity: 'critical',
        fields: {
          leagues: runtime.leagues,
          skipResults: runtime.skipResults,
          providers: {
            sgo: runtime.sgoApiKeys.length > 0 ? 'configured' : 'missing',
            oddsApi: runtime.oddsApiKey ? 'configured' : 'missing',
          },
        },
      });
      console.error(
        JSON.stringify(
          {
            ...createIngestorRuntimeSummary(),
            status: 'error',
            error: error instanceof Error ? error.message : 'unknown ingestor error',
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
    } finally {
      clearInterval(daemonKeepAlive);
      clearInterval(leaseRenewal);
    }
  })();
} else {
  console.log(JSON.stringify(createIngestorRuntimeSummary(), null, 2));
  // Switched off on purpose: stay up and idle (WORK-2026121551). Nothing else holds
  // this process open, and if it ends, `restart: unless-stopped` restarts it forever.
  // The heartbeat keeps the container healthcheck truthful: it goes stale if this
  // process hangs. No provider call and no database call is made here.
  const heartbeatFile = resolveHeartbeatFile(process.env);
  const beat = () =>
    writeHeartbeat(heartbeatFile, { ts: Date.now(), cycle: 0, pid: process.pid, phase: 'parked' });
  beat();
  logger.info('ingestor is switched off; staying up idle', { event: 'ingestor.parked' });
  setInterval(beat, Math.min(15_000, Math.ceil(resolveHeartbeatMaxAgeMs(process.env) / 3)));
}

type _IngestorRuntimeMode = RuntimeMode;

function hasDatabaseEnvironment(environment: AppEnv) {
  return Boolean(
    environment.SUPABASE_URL &&
      environment.SUPABASE_ANON_KEY &&
      environment.SUPABASE_SERVICE_ROLE_KEY,
  );
}

function parsePositiveInt(value: string | undefined, fallback: number) {
  if (!value) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }

  return parsed;
}
