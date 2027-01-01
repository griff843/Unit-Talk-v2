import { loadEnvironment, openPickCheckMs } from '@unit-talk/config';
import { createServiceRoleDatabaseConnectionConfig, DatabaseStoredPriceReader } from '@unit-talk/db';
import { createApiServer, createApiRuntimeDependencies } from './server.js';
import { startRecapScheduler } from './recap-scheduler.js';
import { startTrialExpiryScheduler } from './trial-expiry-service.js';
import { runPlayerEnrichmentPass } from './player-enrichment-service.js';
import { runTeamLogoEnrichmentPass } from './team-logo-enrichment-service.js';
import { runSystemPickScan, loadSystemPickScannerConfig } from './system-pick-scanner.js';
import { runMarketUniverseMaterializer } from './market-universe-materializer.js';
import { runPickAvailabilityUpdates } from './pick-availability-updates.js';
import { newMarketSteamMemory, runMarketSteamCount } from './market-steam.js';
import { newPickLineMemory, runPickLineUpdates } from './pick-line-updates.js';
import { runLineMovementDetection, DatabaseLineMovementRepository } from './line-movement-detector.js';
import { runBoardScan } from './board-scan-service.js';
import { runCandidateScoring } from './candidate-scoring-service.js';
import { runRankedSelection } from './ranked-selection-service.js';
import { runBoardConstruction } from './board-construction-service.js';
import { runModelHealthScan } from './model-health-scanner.js';
import { runClosingLineRecovery } from './closing-line-recovery-service.js';
import { runBoardPickWriter } from './board-pick-writer.js';
import { runCandidatePickScan } from './candidate-pick-scanner.js';
import { toRuntimeVersionLogFields } from './runtime-version.js';
import { createSchedulerRegistrationPolicy } from './scheduler-policy.js';

const SYSTEM_PICK_SCANNER_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const CANDIDATE_PICK_SCANNER_INTERVAL_MS = 60 * 1000; // 60 seconds
const MODEL_HEALTH_SCANNER_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
const CLOSING_LINE_RECOVERY_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes — runs before materializer
const MARKET_UNIVERSE_MATERIALIZER_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const LINE_MOVEMENT_DETECTOR_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const PICK_LINE_UPDATES_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes — the collector's own pace
/** With prices read every minute, the second reading must still be a later one, not the same move. */
const FAST_CONFIRM_AFTER_MS = 90 * 1000;
const MARKET_STEAM_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes — a full round takes about 8, so each is seen soon after it lands
const PICK_AVAILABILITY_UPDATES_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes — the collector's own pace
const BOARD_SCAN_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const CANDIDATE_SCORING_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const RANKED_SELECTION_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const BOARD_CONSTRUCTION_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const BOARD_PICK_WRITER_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes — after board-construction cycle

const defaultPort = 4000;
const port = normalizePort(process.env.PORT);
const environment = loadEnvironment();
const schedulerPolicy = createSchedulerRegistrationPolicy(environment.SYNDICATE_MACHINE_ENABLED);
const runtime = createApiRuntimeDependencies({ environment });
const server = createApiServer({ runtime });
let stopRecapScheduler: (() => void) | null = null;
let stopTrialExpiryScheduler: (() => void) | null = null;
let enrichmentTimer: ReturnType<typeof setInterval> | null = null;
let systemPickScannerTimer: ReturnType<typeof setInterval> | null = null;
let closingLineRecoveryTimer: ReturnType<typeof setInterval> | null = null;
let marketUniverseMaterializerTimer: ReturnType<typeof setInterval> | null = null;
let lineMovementDetectorTimer: ReturnType<typeof setInterval> | null = null;
let pickLineUpdatesTimer: ReturnType<typeof setInterval> | null = null;
let marketSteamTimer: ReturnType<typeof setInterval> | null = null;
let pickAvailabilityUpdatesTimer: ReturnType<typeof setInterval> | null = null;
let boardScanTimer: ReturnType<typeof setInterval> | null = null;
let candidateScoringTimer: ReturnType<typeof setInterval> | null = null;
let rankedSelectionTimer: ReturnType<typeof setInterval> | null = null;
let boardConstructionTimer: ReturnType<typeof setInterval> | null = null;
let boardPickWriterTimer: ReturnType<typeof setInterval> | null = null;
let candidatePickScannerTimer: ReturnType<typeof setInterval> | null = null;
let modelHealthScannerTimer: ReturnType<typeof setInterval> | null = null;
let shuttingDown = false;

server.listen(port, () => {
  schedulerPolicy.register('recap', () => {
    stopRecapScheduler = startRecapScheduler(runtime.repositories);
    return { started: true };
  });

  schedulerPolicy.register('trial-expiry', () => {
    stopTrialExpiryScheduler = startTrialExpiryScheduler(
      runtime.repositories.tiers,
      runtime.repositories.audit,
    );
    return { started: true };
  });

  schedulerPolicy.register('participant-enrichment', () => {
    // Player enrichment: run once on startup, then every 6 hours
    const enrichmentDeps = {
      participants: runtime.repositories.participants,
      runs: runtime.repositories.runs,
    };
    runPlayerEnrichmentPass(enrichmentDeps).catch(() => {});
    runTeamLogoEnrichmentPass(enrichmentDeps).catch(() => {});
    enrichmentTimer = setInterval(() => {
      runPlayerEnrichmentPass(enrichmentDeps).catch(() => {});
      runTeamLogoEnrichmentPass(enrichmentDeps).catch(() => {});
    }, 6 * 60 * 60 * 1000);
    return { started: true };
  });

  schedulerPolicy.register('system-pick-scanner', () => {
    // System pick scanner: materialize opening player prop lines into market_universe
    // Phase 7B UTV2-495 — retired direct /api/submissions path; now writes to governed upstream
    const scannerConfig = loadSystemPickScannerConfig(environment);
    if (!scannerConfig.enabled) {
      return { started: false, reason: 'SYSTEM_PICK_SCANNER_ENABLED=false' };
    }

    const scannerDeps = {
      providerOffers: runtime.repositories.providerOffers,
      participants: runtime.repositories.participants,
      events: runtime.repositories.events,
      marketUniverse: runtime.repositories.marketUniverse,
    };
    runSystemPickScan(scannerDeps, { ...scannerConfig, logger: console }).catch(() => {});
    systemPickScannerTimer = setInterval(() => {
      runSystemPickScan(scannerDeps, { ...scannerConfig, logger: console }).catch(() => {});
    }, SYSTEM_PICK_SCANNER_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('closing-line-recovery', () => {
    // Closing-line recovery: the only writer of closing marks and market_universe closing values
    // (WORK-2026121554). It runs in every mode; the collector no longer marks closes.
    const closingPrices = runtime.repositories.closingPrices;
    if (!closingPrices) {
      return { started: false, reason: 'closing price repository unavailable' };
    }
    const closingLineRecoveryDeps = { closingPrices };
    // One run at a time in this process. Two processes at once (a deploy) are safe by design.
    let recoveryRunning = false;
    const runRecovery = () => {
      if (recoveryRunning) return;
      recoveryRunning = true;
      runClosingLineRecovery(closingLineRecoveryDeps, { logger: console })
        .catch(() => {})
        .finally(() => {
          recoveryRunning = false;
        });
    };
    runRecovery();
    closingLineRecoveryTimer = setInterval(runRecovery, CLOSING_LINE_RECOVERY_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('market-universe-materializer', () => {
    // Market universe materializer: keep market_universe current from provider_offers
    // Phase 2 UTV2-461 — continues in parked mode without producing candidates or picks
    const materializerDeps = {
      providerOffers: runtime.repositories.providerOffers,
      marketUniverse: runtime.repositories.marketUniverse,
      events: runtime.repositories.events,
      participants: runtime.repositories.participants,
    };
    runMarketUniverseMaterializer(materializerDeps, { logger: console }).catch(() => {});
    marketUniverseMaterializerTimer = setInterval(() => {
      runMarketUniverseMaterializer(materializerDeps, { logger: console }).catch(() => {});
    }, MARKET_UNIVERSE_MATERIALIZER_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('line-movement-detector', () => {
    // Line movement detector: runs after materializer on same 5-minute schedule
    // Phase 2 UTV2-462 — in-memory only, no DB writes
    const lineMovementRepo = new DatabaseLineMovementRepository(runtime.repositories.marketUniverse);
    runLineMovementDetection(lineMovementRepo, { logger: console }).catch(() => {});
    lineMovementDetectorTimer = setInterval(() => {
      runLineMovementDetection(lineMovementRepo, { logger: console }).catch(() => {});
    }, LINE_MOVEMENT_DETECTOR_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('pick-line-updates', () => {
    // WORK-2026122996: saves line updates for published picks. The worker sends them, behind its own switches.
    if (environment.UNIT_TALK_PICK_LINE_UPDATES_ENABLED !== 'true') {
      return { started: false, reason: 'pick line updates are off' };
    }
    if (!runtime.repositories.pickNotices) {
      return { started: false, reason: 'pick notice repository unavailable' };
    }
    let running = false;
    const memory = newPickLineMemory();
    const fastMs = openPickCheckMs(environment);
    pickLineUpdatesTimer = setInterval(() => {
      if (running) return;
      running = true;
      runPickLineUpdates(runtime.repositories, {
        logger: console,
        memory,
        ...(fastMs ? { confirmAfterMs: FAST_CONFIRM_AFTER_MS } : {}),
        hedges: environment.UNIT_TALK_PICK_HEDGE_UPDATES_ENABLED === 'true',
        steam: environment.UNIT_TALK_PICK_STEAM_UPDATES_ENABLED === 'true',
      })
        .catch((error: unknown) => {
          console.error(JSON.stringify({
            service: 'pick-line-updates', event: 'pass.failed',
            error: error instanceof Error ? error.message : String(error),
          }));
        })
        .finally(() => { running = false; });
    }, fastMs ?? PICK_LINE_UPDATES_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('market-steam-count', () => {
    // Saves steam on any bet so it can be counted. Nothing reads it to post.
    if (environment.UNIT_TALK_MARKET_STEAM_COUNT_ENABLED !== 'true') {
      return { started: false, reason: 'the market steam count is off' };
    }
    let running = false;
    const memory = newMarketSteamMemory();
    marketSteamTimer = setInterval(() => {
      if (running) return;
      running = true;
      runMarketSteamCount(runtime.repositories, { logger: console, memory })
        .catch((error: unknown) => {
          console.error(JSON.stringify({
            service: 'market-steam', event: 'pass.failed',
            error: error instanceof Error ? error.message : String(error),
          }));
        })
        .finally(() => { running = false; });
    }, MARKET_STEAM_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('pick-availability-updates', () => {
    // Saves player status updates for published picks. The worker sends them, behind its own switches.
    if (environment.UNIT_TALK_PICK_AVAILABILITY_UPDATES_ENABLED !== 'true') {
      return { started: false, reason: 'pick availability updates are off' };
    }
    if (!runtime.repositories.pickNotices) {
      return { started: false, reason: 'pick notice repository unavailable' };
    }
    const storedPrices = DatabaseStoredPriceReader.fromConnection(createServiceRoleDatabaseConnectionConfig(environment));
    let running = false;
    pickAvailabilityUpdatesTimer = setInterval(() => {
      if (running) return;
      running = true;
      runPickAvailabilityUpdates(runtime.repositories, { storedPrices, logger: console })
        .catch((error: unknown) => {
          console.error(JSON.stringify({
            service: 'pick-availability-updates', event: 'pass.failed',
            error: error instanceof Error ? error.message : String(error),
          }));
        })
        .finally(() => { running = false; });
    }, PICK_AVAILABILITY_UPDATES_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('board-scan', () => {
    // Board scan: reads market_universe, writes pick_candidates
    // Phase 2 UTV2-463 — active mode only.
    // Hard boundaries: writes ONLY to pick_candidates; pick_id stays NULL;
    // shadow_mode stays true; model fields stay NULL; does NOT create picks.
    const boardScanDeps = {
      marketUniverse: runtime.repositories.marketUniverse,
      pickCandidates: runtime.repositories.pickCandidates,
    };
    runBoardScan(boardScanDeps, { logger: console, enabled: true }).catch(() => {});
    boardScanTimer = setInterval(() => {
      runBoardScan(boardScanDeps, { logger: console, enabled: true }).catch(() => {});
    }, BOARD_SCAN_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('candidate-scoring', () => {
    // Candidate scoring: reads pick_candidates with model_score=NULL, computes and writes scores
    // Phase 3 UTV2-470 — active mode only, after board scan populates candidates
    // Hard invariants: never sets pick_id, never sets shadow_mode=false, never writes to picks
    // Phase 7D: scoring reads champion model from registry, trust data, and records shadow comparisons
    const scoringDeps = {
      pickCandidates: runtime.repositories.pickCandidates,
      marketUniverse: runtime.repositories.marketUniverse,
      marketFamilyTrust: runtime.repositories.marketFamilyTrust,
      runs: runtime.repositories.runs,
      ...(runtime.repositories.modelRegistry ? { modelRegistry: runtime.repositories.modelRegistry } : {}),
      ...(runtime.repositories.experimentLedger ? { experimentLedger: runtime.repositories.experimentLedger } : {}),
    };
    // UTV2-725 Gap 3: score both qualified and rejected candidates in shadow mode so
    // the full candidate pool receives model scores. Rejected candidates are never promoted;
    // scoring them is informational-only and does not change their rejection status.
    const shadowScoringOptions = { logger: console, statuses: ['qualified', 'rejected'] };
    runCandidateScoring(scoringDeps, shadowScoringOptions).catch(() => {});
    candidateScoringTimer = setInterval(() => {
      runCandidateScoring(scoringDeps, shadowScoringOptions).catch(() => {});
    }, CANDIDATE_SCORING_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('ranked-selection', () => {
    // Ranked selection: deterministically ranks qualified+scored candidates by model_score + tier
    // Phase 4 UTV2-473 — active mode only, after candidate scoring
    // Hard invariants: never sets pick_id, never sets shadow_mode=false, no scarcity logic
    const rankingDeps = {
      pickCandidates: runtime.repositories.pickCandidates,
      marketUniverse: runtime.repositories.marketUniverse,
    };
    runRankedSelection(rankingDeps, { logger: console }).catch(() => {});
    rankedSelectionTimer = setInterval(() => {
      runRankedSelection(rankingDeps, { logger: console }).catch(() => {});
    }, RANKED_SELECTION_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('board-construction', () => {
    // Board construction: applies scarcity rules to ranked pool, writes to syndicate_board
    // Phase 4 UTV2-474 — active mode only, after ranked selection
    const boardConstructionDeps = {
      pickCandidates: runtime.repositories.pickCandidates,
      marketUniverse: runtime.repositories.marketUniverse,
      syndicateBoard: runtime.repositories.syndicateBoard,
    };
    runBoardConstruction(boardConstructionDeps, { logger: console }).catch(() => {});
    boardConstructionTimer = setInterval(() => {
      runBoardConstruction(boardConstructionDeps, { logger: console }).catch(() => {});
    }, BOARD_CONSTRUCTION_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('board-pick-writer', () => {
    // Board pick writer: promotes syndicate_board entries to picks (10-min cadence).
    // UTV2-1604 — the writer never registers while the syndicate machine is parked.
    const boardPickWriterDeps = {
      syndicateBoard: runtime.repositories.syndicateBoard,
      pickCandidates: runtime.repositories.pickCandidates,
      marketUniverse: runtime.repositories.marketUniverse,
      participants: runtime.repositories.participants,
      events: runtime.repositories.events,
      submissions: runtime.repositories.submissions,
      picks: runtime.repositories.picks,
      audit: runtime.repositories.audit,
      providerOffers: runtime.repositories.providerOffers,
      settlements: runtime.repositories.settlements,
    };
    const boardPickWriterOpts = { logger: console, actor: 'scheduler:board-pick-writer' };
    console.log(
      JSON.stringify({
        service: 'api',
        event: 'board_pick_writer.scheduler_registered',
        cadenceMs: BOARD_PICK_WRITER_INTERVAL_MS,
        actor: boardPickWriterOpts.actor,
        syndicateMachineMode: schedulerPolicy.mode,
        configuredBoardPickWriterOverride: environment.BOARD_PICK_WRITER_ENABLED === 'true',
      }),
    );
    runBoardPickWriter(boardPickWriterDeps, boardPickWriterOpts).catch(() => {});
    boardPickWriterTimer = setInterval(() => {
      runBoardPickWriter(boardPickWriterDeps, boardPickWriterOpts).catch(() => {});
    }, BOARD_PICK_WRITER_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('candidate-pick-scanner', () => {
    // Candidate pick scanner: converts qualified+scored pick_candidates into awaiting_approval picks
    // UTV2-757 — active mode only (board pipeline must be producing candidates)
    // Governance brake: source='system-pick-scanner' is in GOVERNANCE_BRAKE_SOURCES.
    const candidatePickScanDeps = {
      pickCandidates: runtime.repositories.pickCandidates,
      marketUniverse: runtime.repositories.marketUniverse,
      picks: runtime.repositories.picks,
      submissions: runtime.repositories.submissions,
      audit: runtime.repositories.audit,
      participants: runtime.repositories.participants,
      events: runtime.repositories.events,
      providerOffers: runtime.repositories.providerOffers,
    };
    runCandidatePickScan(candidatePickScanDeps, { logger: console }).catch(() => {});
    candidatePickScannerTimer = setInterval(() => {
      runCandidatePickScan(candidatePickScanDeps, { logger: console }).catch(() => {});
    }, CANDIDATE_PICK_SCANNER_INTERVAL_MS);
    return { started: true };
  });

  schedulerPolicy.register('model-health-scanner', () => {
    // Model health scanner: evaluate champion model health every 4 hours
    // UTV2-627 — writes snapshots to model_health_snapshots, alerts on warning/critical transitions
    if (!runtime.repositories.modelRegistry || !runtime.repositories.modelHealthSnapshots) {
      return { started: false, reason: 'model health repositories unavailable' };
    }

    const healthScannerDeps = {
      modelRegistry: runtime.repositories.modelRegistry,
      modelHealthSnapshots: runtime.repositories.modelHealthSnapshots,
    };
    runModelHealthScan(healthScannerDeps, { logger: console }).catch(() => {});
    modelHealthScannerTimer = setInterval(() => {
      runModelHealthScan(healthScannerDeps, { logger: console }).catch(() => {});
    }, MODEL_HEALTH_SCANNER_INTERVAL_MS);
    return { started: true };
  });

  console.log(
    JSON.stringify({
      service: 'api',
      event: 'scheduler_policy.resolved',
      requestedValue: schedulerPolicy.requestedValue,
      syndicateMachineMode: schedulerPolicy.mode,
      eligibilityDecisions: schedulerPolicy.decisions,
      registrationOutcomes: schedulerPolicy.outcomes,
    }),
  );

  console.log(
    JSON.stringify(
      {
        service: 'api',
        authority: 'api',
        status: 'listening',
        port,
        routes: [
          'GET /health',
          'GET /api/health/runtime',
          'GET /api/alerts/recent',
          'GET /api/alerts/status',
          'GET /api/shadow-models/summary',
          'POST /api/submissions',
          'POST /api/grading/run',
          'POST /api/recap/post',
        ],
        persistenceMode: runtime.persistenceMode,
        runtimeMode: runtime.runtimeMode,
        syndicateMachineMode: schedulerPolicy.mode,
        dryRun: false,
        workerTargets: [],
        appVersion:
          runtime.versionInfo.deploymentIdentifier ??
          runtime.versionInfo.gitShaShort ??
          runtime.versionInfo.scorerRuntimeVersion,
        version: toRuntimeVersionLogFields(runtime.versionInfo),
      },
      null,
      2,
    ),
  );
});

process.once('SIGINT', () => {
  shutdown('SIGINT');
});

process.once('SIGTERM', () => {
  shutdown('SIGTERM');
});

function normalizePort(rawPort: string | undefined) {
  if (!rawPort) {
    return defaultPort;
  }

  const parsed = Number.parseInt(rawPort, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    return defaultPort;
  }

  return parsed;
}

function shutdown(signal: 'SIGINT' | 'SIGTERM') {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  stopRecapScheduler?.();
  stopRecapScheduler = null;
  stopTrialExpiryScheduler?.();
  stopTrialExpiryScheduler = null;
  if (enrichmentTimer) { clearInterval(enrichmentTimer); enrichmentTimer = null; }
  if (systemPickScannerTimer) { clearInterval(systemPickScannerTimer); systemPickScannerTimer = null; }
  if (closingLineRecoveryTimer) { clearInterval(closingLineRecoveryTimer); closingLineRecoveryTimer = null; }
  if (marketUniverseMaterializerTimer) { clearInterval(marketUniverseMaterializerTimer); marketUniverseMaterializerTimer = null; }
  if (lineMovementDetectorTimer) { clearInterval(lineMovementDetectorTimer); lineMovementDetectorTimer = null; }
  if (marketSteamTimer) { clearInterval(marketSteamTimer); marketSteamTimer = null; }
  if (pickLineUpdatesTimer) { clearInterval(pickLineUpdatesTimer); pickLineUpdatesTimer = null; }
  if (pickAvailabilityUpdatesTimer) { clearInterval(pickAvailabilityUpdatesTimer); pickAvailabilityUpdatesTimer = null; }
  if (boardScanTimer) { clearInterval(boardScanTimer); boardScanTimer = null; }
  if (candidateScoringTimer) { clearInterval(candidateScoringTimer); candidateScoringTimer = null; }
  if (rankedSelectionTimer) { clearInterval(rankedSelectionTimer); rankedSelectionTimer = null; }
  if (boardConstructionTimer) { clearInterval(boardConstructionTimer); boardConstructionTimer = null; }
  if (boardPickWriterTimer) { clearInterval(boardPickWriterTimer); boardPickWriterTimer = null; }
  if (candidatePickScannerTimer) { clearInterval(candidatePickScannerTimer); candidatePickScannerTimer = null; }
  if (modelHealthScannerTimer) { clearInterval(modelHealthScannerTimer); modelHealthScannerTimer = null; }

  server.close(() => {
    process.exit(0);
  });

  setTimeout(() => {
    console.error(`Forced shutdown after ${signal}`);
    process.exit(1);
  }, 5_000).unref();
}
