import {
  createConsoleLogWriter,
  createDualLogWriter,
  createErrorTracker,
  createLogger,
  createLokiLogWriter,
} from '@unit-talk/observability';
import { isProductionLikeRuntime, loadEnvironment } from '@unit-talk/config';
import { createWorkerRuntimeDependencies } from './runtime.js';
import { createDeliveryAdapter, createSimulationDeliveryAdapter } from './delivery-adapters.js';
import { pickCardsEnabled, runWorkerCycles } from './runner.js';
import { readPersonalAlertSettings, startPersonalAlertLoop } from './personal-alerts.js';
import { pickNoticesEnabled, startPickNoticeLoop } from './pick-notices.js';
import { invalidateExpiredCertificationProofs } from './certification-runtime.js';
import {
  assertLoopWatchdogCoversCycle,
  createWorkerLivenessMonitor,
  exitAfterFlush,
  resolveLivenessFile,
  resolveLoopWatchdogMs,
  resolveWorkerTestInjection,
  type WorkerLivenessMonitor,
} from './worker-liveness.js';

/** Longest the worker waits for its final log flush before exiting anyway. */
const EXIT_FLUSH_DEADLINE_MS = 3000;

const lokiUrl = process.env.LOKI_URL?.trim();
const lokiWriter = lokiUrl ? createLokiLogWriter({ url: lokiUrl }) : undefined;
const workerWriter = lokiWriter
  ? createDualLogWriter(createConsoleLogWriter(), lokiWriter)
  : undefined;
const logger = createLogger({
  service: 'worker',
  ...(workerWriter ? { writer: workerWriter } : {}),
});
const errorTracker = createErrorTracker({ service: 'worker', logger });

export function createWorkerRuntimeSummary() {
  const runtime = createWorkerRuntimeDependencies();

  return {
    service: 'worker',
    status: 'ready',
    persistenceMode: runtime.persistenceMode,
    runtimeMode: runtime.runtimeMode,
    dryRun: runtime.dryRun,
    workerTargets: runtime.distributionTargets,
    appVersion: runtime.appVersion,
    workerId: runtime.workerId,
    distributionTargets: runtime.distributionTargets,
    adapterKind: runtime.adapterKind,
    pollIntervalMs: runtime.pollIntervalMs,
    maxCyclesPerRun: runtime.maxCyclesPerRun,
    staleClaimMs: runtime.staleClaimMs,
    heartbeatMs: runtime.heartbeatMs,
    watchdogMs: runtime.watchdogMs,
    autorun: runtime.autorun,
    simulationMode: runtime.simulationMode,
    certificationRuntime: runtime.certificationRuntime === null ? 'disabled' : 'enabled',
    autoRecoveryEnabled: process.env['AUTOMATED_RECOVERY_ENABLED'] === 'true',
    nextStep: runtime.autorun
      ? 'worker cycles will execute with the configured delivery adapter'
      : 'set UNIT_TALK_WORKER_AUTORUN=true to execute worker cycles',
  };
}

const runtime = createWorkerRuntimeDependencies();

if (process.env['AUTOMATED_RECOVERY_ENABLED'] === 'true') {
  console.log(
    JSON.stringify({
      event: 'worker.startup',
      warning: 'AUTOMATED_RECOVERY_ENABLED is true — worker will auto-reset eligible failed/dead_letter rows each cycle',
      severity: 'warn',
    }),
  );
}

/**
 * WORK-2026121113: when the cycle loop ends, for any reason, the process ends.
 * Before this, a rejected loop only set `process.exitCode`, and the Loki flush
 * timer kept the process alive: Docker saw a running container, the healthcheck
 * (`pgrep node`) passed, and `restart: unless-stopped` never fired.
 */
let shuttingDown = false;

function shutdown(code: number, liveness: WorkerLivenessMonitor | null): Promise<void> {
  shuttingDown = true;
  // Set first, so that however the process ends from here it ends with this code.
  process.exitCode = code;
  liveness?.stop();
  return exitAfterFlush(code, {
    flush: () => lokiWriter?.close(EXIT_FLUSH_DEADLINE_MS - 500) ?? Promise.resolve(),
    deadlineMs: EXIT_FLUSH_DEADLINE_MS,
    exit: (exitCode) => process.exit(exitCode),
  });
}

if (runtime.autorun) {
  // WORK-2026121553: cards only ever follow a real Discord post.
  const pickCards =
    pickCardsEnabled(loadEnvironment()) &&
    runtime.adapterKind === 'discord' &&
    !runtime.dryRun &&
    !runtime.simulationMode
      ? await import('./pick-card.js')
      : null;
  // Refuses to start on an invalid watchdog setting or a test injection in production.
  const loopWatchdogMs = resolveLoopWatchdogMs(process.env, {
    pollIntervalMs: runtime.pollIntervalMs,
    staleClaimMs: runtime.staleClaimMs,
  });
  assertLoopWatchdogCoversCycle(process.env, loopWatchdogMs, {
    // One card per cycle at most, so its time is added once.
    pollIntervalMs: runtime.pollIntervalMs + (pickCards?.PICK_CARD_CYCLE_MS ?? 0),
    targetCount: runtime.distributionTargets.length,
    deliveryWatchdogMs: runtime.watchdogMs,
  });
  const testInjection = resolveWorkerTestInjection(process.env, {
    productionLike: isProductionLikeRuntime(loadEnvironment()),
  });
  const livenessFile = resolveLivenessFile(process.env);
  const liveness: WorkerLivenessMonitor = createWorkerLivenessMonitor({
    filePath: livenessFile,
    loopWatchdogMs,
    onStall: () => {
      void shutdown(1, liveness);
    },
  });
  // An await that never settles and holds no handle empties the event loop, and
  // Node would then exit 0 with the unref-ed watchdog never firing. Treat it as
  // the loop dying.
  process.once('beforeExit', () => {
    if (shuttingDown) return;
    console.log(JSON.stringify({ event: 'worker.loop-ended-unexpectedly', workerId: runtime.workerId, reason: 'event loop emptied' }));
    void shutdown(1, liveness);
  });
  console.log(
    JSON.stringify({
      event: 'worker.liveness-configured',
      workerId: runtime.workerId,
      livenessFile,
      loopWatchdogMs,
      ...(testInjection === null ? {} : { testInjection }),
    }),
  );

  const deliveryAdapter = runtime.simulationMode
    ? createSimulationDeliveryAdapter()
    : createDeliveryAdapter({
        kind: runtime.adapterKind,
        dryRun: runtime.dryRun,
      });

  const botToken = pickCards
    ? (loadEnvironment().DISCORD_BOT_TOKEN ?? process.env['DISCORD_BOT_TOKEN'])
    : undefined;
  const afterSent = pickCards && botToken
    ? pickCards.createPickCardStep({ repositories: runtime.repositories, botToken })
    : undefined;
  if (afterSent) console.log(JSON.stringify({ event: 'worker.pick-cards-on', workerId: runtime.workerId }));

  // WORK-2026122995: results and updates on published picks. Every notice also waits on its switches.
  const noticeToken = loadEnvironment().DISCORD_BOT_TOKEN ?? process.env['DISCORD_BOT_TOKEN'];
  if (pickNoticesEnabled(loadEnvironment(), runtime) && noticeToken && runtime.repositories.pickNotices) {
    startPickNoticeLoop({
      notices: runtime.repositories.pickNotices,
      workerId: runtime.workerId,
      botToken: noticeToken,
      pollIntervalMs: runtime.pollIntervalMs,
      log: (line) => console.log(JSON.stringify(line)),
    });
    console.log(JSON.stringify({ event: 'worker.pick-notices-on', workerId: runtime.workerId }));
  }
  const personalAlerts = readPersonalAlertSettings(loadEnvironment() as unknown as Record<string, unknown>, runtime);
  if (personalAlerts && noticeToken && runtime.repositories.personalAlerts) {
    startPersonalAlertLoop({
      ...personalAlerts,
      alerts: runtime.repositories.personalAlerts,
      workerId: runtime.workerId,
      botToken: noticeToken,
      pollIntervalMs: runtime.pollIntervalMs,
      log: (line) => console.log(JSON.stringify(line)),
    });
    console.log(JSON.stringify({ event: 'worker.personal-alerts-on', workerId: runtime.workerId }));
  }

  const certificationStartup = runtime.certificationRuntime === null
    ? Promise.resolve([] as string[])
    : invalidateExpiredCertificationProofs(runtime.certificationRuntime);

  certificationStartup
    .then((invalidatedCertificationDomains) => {
      if (invalidatedCertificationDomains.length > 0) {
        console.log(
          JSON.stringify({
            event: 'worker.certification-stale-proof-invalidated',
            workerId: runtime.workerId,
            domains: invalidatedCertificationDomains,
          }),
        );
      }
      if (testInjection === 'reject') {
        // Runtime proof only: the loop dies the way it did on 2026-12-07.
        throw new Error('UNIT_TALK_WORKER_TEST_INJECT=reject: injected cycle-loop failure');
      }
      if (testInjection === 'hang') {
        // Runtime proof only: the loop wedges while something (here, a ref'd
        // timer standing in for a hung socket) keeps the process alive.
        liveness.cycleStarted(1);
        setInterval(() => {}, 60_000);
        return new Promise<never>(() => {});
      }
      if (testInjection === 'empty') {
        // Runtime proof only: an await that never settles and holds no handle.
        liveness.cycleStarted(1);
        return new Promise<never>(() => {});
      }
      if (testInjection === 'block') {
        // Runtime proof only: the event loop itself is blocked by synchronous
        // code, so nothing in this process (the watchdog included) can run.
        // Only the out-of-process healthcheck can end it.
        liveness.cycleStarted(1);
        for (;;) {
          // busy
        }
      }
      return runWorkerCycles({
    liveness,
    repositories: runtime.repositories,
    workerId: runtime.workerId,
    targets: runtime.distributionTargets,
    deliver: deliveryAdapter,
    maxCycles: runtime.maxCyclesPerRun,
    pollIntervalMs: runtime.pollIntervalMs,
    staleClaimMs: runtime.staleClaimMs,
    heartbeatMs: runtime.heartbeatMs,
    watchdogMs: runtime.watchdogMs,
    workerHeartbeatIntervalMs: runtime.workerHeartbeatIntervalMs,
    persistenceMode: runtime.persistenceMode,
    afterSent,
      });
    })
    .then((cycles) => {
      console.log(
        JSON.stringify(
          {
            ...createWorkerRuntimeSummary(),
            executedCycles: cycles.length,
            results: cycles,
          },
          null,
          2,
        ),
      );
      if (runtime.maxCyclesPerRun === 0) {
        // Configured to run indefinitely, yet the loop returned: that is a
        // failure, and it must exit non-zero like any other loop death.
        console.error(
          JSON.stringify({
            event: 'worker.loop-ended-unexpectedly',
            workerId: runtime.workerId,
            executedCycles: cycles.length,
          }),
        );
        return shutdown(1, liveness);
      }
      // The run reached its configured cycle limit: end the process cleanly.
      return shutdown(0, liveness);
    })
    .catch(async (error: unknown) => {
      void errorTracker.captureException({
        operation: 'worker.autorun',
        error,
        severity: 'critical',
        fields: {
          workerId: runtime.workerId,
          adapterKind: runtime.adapterKind,
          targets: runtime.distributionTargets,
        },
      });
      console.error(
        JSON.stringify(
          {
            ...createWorkerRuntimeSummary(),
            status: 'error',
            error: error instanceof Error ? error.message : 'unknown worker error',
          },
          null,
          2,
        ),
      );
      await shutdown(1, liveness);
    });
} else {
  console.log(JSON.stringify(createWorkerRuntimeSummary(), null, 2));
  // Switched off on purpose: stay up and idle (WORK-2026121551). Nothing else holds
  // this process open, and if it ends, `restart: unless-stopped` restarts it forever.
  // The liveness file is the one the healthcheck already reads, with the identity
  // fields its stale-worker kill needs. No outbox read, delivery or heartbeat row.
  const parked = createWorkerLivenessMonitor({
    filePath: resolveLivenessFile(process.env),
    loopWatchdogMs: 0,
    onStall: () => {},
  });
  logger.info('worker is switched off; staying up idle', { event: 'worker.parked' });
  // The probe's window can be set as low as 60 seconds, and it kills on a stale file.
  setInterval(() => parked.cycleStarted(0), 15_000);
}
