import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export {
  evaluateSlo,
  sloReportLogFields,
  defaultSloThresholds,
  SLO_OBJECTIVES,
  type SloStatus,
  type DeployRisk,
  type SloObjectiveDefinition,
  type SloObjectiveEvaluation,
  type SloReport,
  type SloThresholds,
} from './slo.js';

export interface HealthSignal {
  component: string;
  status: 'healthy' | 'degraded' | 'down';
  observedAt: string;
}

export type QueueHealthStatus = 'healthy' | 'degraded' | 'down';

export interface QueueHealthThresholds {
  pendingWarnMs: number;
  pendingCriticalMs: number;
  processingStaleMs: number;
  deliveryStaleMs: number;
}

export interface QueueHealthOutboxRow {
  id: string;
  status: string;
  target: string;
  createdAt: string;
  updatedAt?: string | null | undefined;
  claimedAt?: string | null | undefined;
  attemptCount?: number | null | undefined;
}

export interface QueueHealthTargetMismatch {
  target: string;
  requiredWorkerTarget?: string | undefined;
  reason: 'missing-worker' | 'pending-outside-worker' | 'blocked-target';
}

export interface QueueHealthAlert {
  level: 'warning' | 'critical';
  code:
    | 'pending_stale'
    | 'processing_stale'
    | 'dead_letter'
    | 'failed_rows'
    | 'delivery_stale'
    | 'delivery_missing'
    | 'target_mismatch';
  message: string;
  target?: string | undefined;
  count?: number | undefined;
  ageMs?: number | undefined;
  status?: string | undefined;
  remediation?: string | undefined;
}

export interface QueueHealthEvaluation {
  status: QueueHealthStatus;
  observedAt: string;
  workerTargets: string[];
  queueDepth: number;
  pendingCount: number;
  pendingByTarget: Record<string, number>;
  failedCount: number;
  deadLetterCount: number;
  processingCount: number;
  oldestPendingAt: string | null;
  oldestPendingAgeMs: number | null;
  oldestPendingTarget: string | null;
  lastSuccessfulDeliveryAt: string | null;
  lastSuccessfulDeliveryAgeMs: number | null;
  targetMismatches: QueueHealthTargetMismatch[];
  silentStrandingRisk: boolean;
  alerts: QueueHealthAlert[];
  metrics: Record<string, number>;
}

export interface EvaluateQueueHealthInput {
  observedAt: string;
  workerTargets: readonly string[];
  outboxRows: readonly QueueHealthOutboxRow[];
  lastSuccessfulDeliveryAt?: string | null | undefined;
  targetMismatches?: readonly QueueHealthTargetMismatch[] | undefined;
  thresholds?: Partial<QueueHealthThresholds> | undefined;
}

export const defaultQueueHealthThresholds: QueueHealthThresholds = {
  pendingWarnMs: 30 * 60 * 1000,
  pendingCriticalMs: 120 * 60 * 1000,
  processingStaleMs: 5 * 60 * 1000,
  deliveryStaleMs: 60 * 60 * 1000,
};

export function evaluateQueueHealth(input: EvaluateQueueHealthInput): QueueHealthEvaluation {
  const thresholds = { ...defaultQueueHealthThresholds, ...input.thresholds };
  const observedAtMs = safeTime(input.observedAt);
  const workerTargets = uniqueStrings(input.workerTargets);
  const workerTargetSet = new Set(workerTargets);
  const pendingRows = input.outboxRows.filter((row) => row.status === 'pending');
  const processingRows = input.outboxRows.filter((row) => row.status === 'processing');
  const failedRows = input.outboxRows.filter((row) => row.status === 'failed');
  const deadLetterRows = input.outboxRows.filter((row) => row.status === 'dead_letter');
  const pendingByTarget = countByTarget(pendingRows);
  const oldestPending = oldestByTimestamp(pendingRows, (row) => row.createdAt);
  const oldestPendingAgeMs = oldestPending ? ageMs(observedAtMs, oldestPending.createdAt) : null;
  const inferredLastSuccessfulDeliveryAt =
    input.lastSuccessfulDeliveryAt ?? newestSentTimestamp(input.outboxRows);
  const lastSuccessfulDeliveryAgeMs = inferredLastSuccessfulDeliveryAt
    ? ageMs(observedAtMs, inferredLastSuccessfulDeliveryAt)
    : null;
  const targetMismatches = [
    ...(input.targetMismatches ?? []),
    ...pendingRows
      .filter((row) => workerTargets.length > 0 && !workerTargetSet.has(row.target))
      .map((row) => ({
        target: row.target,
        reason: 'pending-outside-worker' as const,
      })),
  ];
  const alerts: QueueHealthAlert[] = [];
  const silentStrandingAlerts: QueueHealthAlert[] = [];

  if (targetMismatches.length > 0) {
    alerts.push({
      level: 'critical',
      code: 'target_mismatch',
      count: targetMismatches.length,
      remediation: 'Align worker targets with enabled delivery targets so pending rows are claimable.',
      message: `${targetMismatches.length} target mismatch(es) can strand pending work`,
    });
  }

  if (deadLetterRows.length > 0) {
    alerts.push({
      level: 'critical',
      code: 'dead_letter',
      count: deadLetterRows.length,
      message: `${deadLetterRows.length} dead-letter row(s) require operator review`,
    });
  }

  if (failedRows.length > 0) {
    alerts.push({
      level: 'warning',
      code: 'failed_rows',
      count: failedRows.length,
      message: `${failedRows.length} failed row(s) are waiting for retry handling`,
    });
  }

  const staleProcessing = processingRows.filter((row) => {
    const reference = row.claimedAt ?? row.updatedAt ?? row.createdAt;
    const currentAgeMs = ageMs(observedAtMs, reference);
    return currentAgeMs !== null && currentAgeMs >= thresholds.processingStaleMs;
  });
  if (staleProcessing.length > 0) {
    alerts.push({
      level: 'critical',
      code: 'processing_stale',
      count: staleProcessing.length,
      remediation: 'Inspect worker claims, recover the stuck attempt, and requeue or dead-letter the affected row.',
      message: `${staleProcessing.length} processing row(s) exceeded the stale-claim threshold`,
    });
  }

  const stalePendingRows = pendingRows
    .map((row) => ({ row, currentAgeMs: ageMs(observedAtMs, row.createdAt) }))
    .filter(
      (entry): entry is { row: QueueHealthOutboxRow; currentAgeMs: number } =>
        entry.currentAgeMs !== null && entry.currentAgeMs >= thresholds.pendingCriticalMs,
    );
  for (const { row, currentAgeMs } of stalePendingRows) {
    silentStrandingAlerts.push({
      level: 'critical',
      code: 'pending_stale',
      target: row.target,
      status: row.status,
      ageMs: currentAgeMs,
      remediation:
        workerTargetSet.has(row.target) || workerTargets.length === 0
          ? 'Inspect worker liveness, then retry or dead-letter the stranded pending row.'
          : 'Add the target to worker configuration or reroute/remove the unsupported pending row.',
      message: `pending row for ${row.target} has remained pending for ${formatAgeMinutes(currentAgeMs)}`,
    });
  }
  if (silentStrandingAlerts.length > 0) {
    alerts.push({
      level: 'critical',
      code: 'pending_stale',
      target: oldestPending?.target,
      ageMs: oldestPendingAgeMs ?? undefined,
      remediation: 'Inspect worker liveness and clear stranded pending rows before treating runtime as healthy.',
      message: `${silentStrandingAlerts.length} pending row(s) exceeded the silent-stranding threshold`,
    });
    alerts.push(...silentStrandingAlerts);
  } else if (oldestPending && oldestPendingAgeMs !== null && oldestPendingAgeMs >= thresholds.pendingWarnMs) {
    alerts.push({
      level: 'warning',
      code: 'pending_stale',
      target: oldestPending.target,
      status: oldestPending.status,
      ageMs: oldestPendingAgeMs,
      remediation: 'Watch this queue age; if it crosses the critical threshold, investigate worker liveness.',
      message: `oldest pending row is ${formatAgeMinutes(oldestPendingAgeMs)} old`,
    });
  }

  const unsupportedPendingRows = pendingRows
    .filter((row) => workerTargets.length > 0 && !workerTargetSet.has(row.target))
    .map((row) => ({ row, currentAgeMs: ageMs(observedAtMs, row.createdAt) ?? 0 }));
  for (const { row, currentAgeMs } of unsupportedPendingRows) {
    alerts.push({
      level: 'critical',
      code: 'target_mismatch',
      target: row.target,
      status: row.status,
      ageMs: currentAgeMs,
      remediation:
        'Add this target to UNIT_TALK_DISTRIBUTION_TARGETS or reroute/remove the pending row so it cannot strand silently.',
      message: `pending row targets unsupported destination ${row.target}`,
    });
  }

  if (oldestPending && oldestPendingAgeMs !== null) {
    if (oldestPendingAgeMs >= thresholds.pendingCriticalMs) {
      // Detailed critical row alerts above carry the operator detail. Keep this branch empty.
    } else if (oldestPendingAgeMs >= thresholds.pendingWarnMs) {
      // Warning alert emitted above once no critical silent-stranding rows exist.
    }
  }

  if (pendingRows.length > 0) {
    if (!inferredLastSuccessfulDeliveryAt) {
      alerts.push({
        level: 'critical',
        code: 'delivery_missing',
        remediation: 'Confirm worker delivery is enabled and verify successful receipts are still being written.',
        message: 'pending work exists but no successful delivery timestamp is visible',
      });
    } else if (
      lastSuccessfulDeliveryAgeMs !== null &&
      lastSuccessfulDeliveryAgeMs >= thresholds.deliveryStaleMs
    ) {
      alerts.push({
        level: 'critical',
        code: 'delivery_stale',
        ageMs: lastSuccessfulDeliveryAgeMs,
        remediation: 'Confirm the worker is still delivering and that recent receipts are arriving for live targets.',
        message: `last successful delivery is ${formatAgeMinutes(lastSuccessfulDeliveryAgeMs)} old`,
      });
    }
  }

  const status: QueueHealthStatus = alerts.some((alert) => alert.level === 'critical')
    ? 'down'
    : alerts.length > 0
      ? 'degraded'
      : 'healthy';

  return {
    status,
    observedAt: input.observedAt,
    workerTargets,
    queueDepth: input.outboxRows.length,
    pendingCount: pendingRows.length,
    pendingByTarget,
    failedCount: failedRows.length,
    deadLetterCount: deadLetterRows.length,
    processingCount: processingRows.length,
    oldestPendingAt: oldestPending?.createdAt ?? null,
    oldestPendingAgeMs,
    oldestPendingTarget: oldestPending?.target ?? null,
    lastSuccessfulDeliveryAt: inferredLastSuccessfulDeliveryAt ?? null,
    lastSuccessfulDeliveryAgeMs,
    targetMismatches,
    silentStrandingRisk: silentStrandingAlerts.length > 0 || unsupportedPendingRows.length > 0,
    alerts,
    metrics: {
      queueDepth: input.outboxRows.length,
      pendingCount: pendingRows.length,
      failedCount: failedRows.length,
      deadLetterCount: deadLetterRows.length,
      processingCount: processingRows.length,
      oldestPendingAgeMs: oldestPendingAgeMs ?? 0,
      lastSuccessfulDeliveryAgeMs: lastSuccessfulDeliveryAgeMs ?? -1,
      targetMismatchCount: targetMismatches.length,
    },
  };
}

export function recordQueueHealthMetrics(
  collector: Pick<MetricsCollector, 'gauge'>,
  evaluation: QueueHealthEvaluation,
): void {
  collector.gauge('distribution_outbox_depth', evaluation.queueDepth);
  collector.gauge('distribution_outbox_pending_total', evaluation.pendingCount);
  collector.gauge('distribution_outbox_failed_total', evaluation.failedCount);
  collector.gauge('distribution_outbox_dead_letter_total', evaluation.deadLetterCount);
  collector.gauge('distribution_outbox_processing_total', evaluation.processingCount);
  collector.gauge('distribution_outbox_oldest_pending_age_ms', evaluation.oldestPendingAgeMs ?? 0);
  collector.gauge(
    'distribution_last_successful_delivery_age_ms',
    evaluation.lastSuccessfulDeliveryAgeMs ?? -1,
  );
  collector.gauge('distribution_target_mismatch_total', evaluation.targetMismatches.length);

  for (const [target, count] of Object.entries(evaluation.pendingByTarget)) {
    collector.gauge('distribution_outbox_pending_by_target', count, { target });
  }
}

export function queueHealthLogFields(evaluation: QueueHealthEvaluation): LogFields {
  return {
    status: evaluation.status,
    queueDepth: evaluation.queueDepth,
    pendingCount: evaluation.pendingCount,
    failedCount: evaluation.failedCount,
    deadLetterCount: evaluation.deadLetterCount,
    oldestPendingAgeMs: evaluation.oldestPendingAgeMs,
    oldestPendingTarget: evaluation.oldestPendingTarget,
    lastSuccessfulDeliveryAt: evaluation.lastSuccessfulDeliveryAt,
    lastSuccessfulDeliveryAgeMs: evaluation.lastSuccessfulDeliveryAgeMs,
    targetMismatchCount: evaluation.targetMismatches.length,
    alerts: evaluation.alerts.map((alert) => ({
      level: alert.level,
      code: alert.code,
      message: alert.message,
      target: alert.target ?? null,
      count: alert.count ?? null,
      ageMs: alert.ageMs ?? null,
      status: alert.status ?? null,
      remediation: alert.remediation ?? null,
    })),
    silentStrandingRisk: evaluation.silentStrandingRisk,
  };
}

export interface RuntimeTruthInput {
  service: string;
  observedAt: string;
  runtimeMode: string;
  persistenceMode: string;
  appVersion?: string | null | undefined;
  authEnabled?: boolean | null | undefined;
  workerTargets?: readonly string[] | undefined;
  dryRun: boolean;
  doingRealWork: boolean;
  realWorkReason: string;
  lastWorkAt?: string | null | undefined;
  details?: Record<string, unknown> | undefined;
}

export interface RuntimeTruthReport {
  service: string;
  observedAt: string;
  runtimeMode: string;
  persistenceMode: string;
  appVersion: string | null;
  auth: {
    enabled: boolean | null;
    mode: 'enabled' | 'disabled' | 'not_applicable';
  };
  work: {
    doingRealWork: boolean;
    dryRun: boolean;
    lastWorkAt: string | null;
    workerTargets: string[];
    reason: string;
  };
  details: Record<string, LogValue>;
  redaction: {
    secretsExposed: false;
    redactedKeys: string[];
  };
}

export function buildRuntimeTruthReport(input: RuntimeTruthInput): RuntimeTruthReport {
  const redactedKeys: string[] = [];
  const details = sanitizeRuntimeTruthDetails(
    input.details ?? {},
    [],
    redactedKeys,
  ) as Record<string, LogValue>;
  const authEnabled = input.authEnabled ?? null;

  return {
    service: input.service,
    observedAt: input.observedAt,
    runtimeMode: input.runtimeMode,
    persistenceMode: input.persistenceMode,
    appVersion: input.appVersion ?? null,
    auth: {
      enabled: authEnabled,
      mode: authEnabled === null ? 'not_applicable' : authEnabled ? 'enabled' : 'disabled',
    },
    work: {
      doingRealWork: input.doingRealWork,
      dryRun: input.dryRun,
      lastWorkAt: normalizeRuntimeTruthTimestamp(input.lastWorkAt),
      workerTargets: uniqueStrings(input.workerTargets ?? []),
      reason: input.realWorkReason,
    },
    details,
    redaction: {
      secretsExposed: false,
      redactedKeys,
    },
  };
}

export function runtimeTruthLogFields(report: RuntimeTruthReport): LogFields {
  return {
    service: report.service,
    runtimeMode: report.runtimeMode,
    persistenceMode: report.persistenceMode,
    appVersion: report.appVersion,
    authMode: report.auth.mode,
    doingRealWork: report.work.doingRealWork,
    dryRun: report.work.dryRun,
    lastWorkAt: report.work.lastWorkAt,
    workerTargets: report.work.workerTargets,
    realWorkReason: report.work.reason,
    redactedKeys: report.redaction.redactedKeys,
  };
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogValue =
  | boolean
  | number
  | string
  | null
  | LogValue[]
  | { [key: string]: LogValue };

export type LogFields = Record<string, LogValue>;

export interface StructuredLogEntry extends LogFields {
  timestamp: string;
  level: LogLevel;
  service: string;
  message: string;
}

export interface LogWriter {
  write(level: LogLevel, entry: StructuredLogEntry): void;
}

export interface Logger {
  child(fields: LogFields): Logger;
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, error?: unknown, fields?: LogFields): void;
}

export interface ObservabilityStackDecision {
  logs: 'loki';
  metrics: 'prometheus-json';
  errors: 'structured-error-events';
  dashboards: 'operator-web';
}

export const OBSERVABILITY_STACK_DECISION: ObservabilityStackDecision = {
  logs: 'loki',
  metrics: 'prometheus-json',
  errors: 'structured-error-events',
  dashboards: 'operator-web',
};

export interface CreateLoggerOptions {
  service: string;
  fields?: LogFields;
  writer?: LogWriter;
  now?: () => string;
}

const CORRELATION_ID_HEADER_NAMES = ['x-correlation-id', 'x-request-id'] as const;
const TRACEPARENT_HEADER_NAME = 'traceparent';

export function createLogger(options: CreateLoggerOptions): Logger {
  const baseFields = sanitizeFields(options.fields);
  const writer = options.writer ?? createConsoleLogWriter();
  const now = options.now ?? (() => new Date().toISOString());

  function emit(level: LogLevel, message: string, fields?: LogFields) {
    const entry: StructuredLogEntry = {
      timestamp: now(),
      level,
      service: options.service,
      message,
      ...baseFields,
      ...sanitizeFields(fields),
    };
    writer.write(level, entry);
  }

  return {
    child(fields: LogFields) {
      return createLogger({
        ...options,
        fields: {
          ...baseFields,
          ...sanitizeFields(fields),
        },
        writer,
        now,
      });
    },
    debug(message: string, fields?: LogFields) {
      emit('debug', message, fields);
    },
    info(message: string, fields?: LogFields) {
      emit('info', message, fields);
    },
    warn(message: string, fields?: LogFields) {
      emit('warn', message, fields);
    },
    error(message: string, error?: unknown, fields?: LogFields) {
      emit('error', message, {
        ...sanitizeFields(fields),
        ...(error === undefined ? {} : { error: serializeError(error) }),
      });
    },
  };
}

export interface LokiLogWriterOptions {
  url: string;
  batchSize?: number;
  flushIntervalMs?: number;
  tenantId?: string;
  fetchImpl?: typeof fetch;
}

export interface LokiLogWriter extends LogWriter {
  flush(): Promise<void>;
  /** Stop the flush timer and start one final flush without waiting for it. */
  stop(): void;
  /**
   * Stop the flush timer and flush once, resolving when the flush settles or
   * after `deadlineMs` (default 2000), whichever comes first. A log transport
   * that never answers cannot hold a shutting-down process open (WORK-2026121113).
   */
  close(deadlineMs?: number): Promise<void>;
}

export function createLokiLogWriter(options: LokiLogWriterOptions): LokiLogWriter {
  const batchSize = options.batchSize ?? 10;
  const flushIntervalMs = options.flushIntervalMs ?? 5000;
  const fetchImpl = options.fetchImpl ?? fetch;
  const buffer: Array<{ level: LogLevel; entry: StructuredLogEntry }> = [];
  let flushTimer: ReturnType<typeof setInterval> | null = null;

  async function pushToLoki(entries: Array<{ level: LogLevel; entry: StructuredLogEntry }>) {
    const streamMap = new Map<string, Array<[string, string]>>();

    for (const { entry } of entries) {
      const streamKey = `${entry.service}|${entry.level}`;
      if (!streamMap.has(streamKey)) {
        streamMap.set(streamKey, []);
      }
      const ts = String(BigInt(new Date(entry.timestamp).getTime()) * 1_000_000n);
      streamMap.get(streamKey)!.push([ts, JSON.stringify(entry)]);
    }

    const streams = Array.from(streamMap.entries()).map(([key, values]) => {
      const [service, level] = key.split('|');
      return {
        stream: { service: service ?? 'unknown', level: level ?? 'info' },
        values,
      };
    });

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.tenantId) {
      headers['X-Scope-OrgID'] = options.tenantId;
    }

    try {
      await fetchImpl(`${options.url}/loki/api/v1/push`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ streams }),
      });
    } catch (err) {
      console.error(`[loki-writer] push failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const inflight = new Set<Promise<void>>();

  async function flush() {
    if (buffer.length === 0) return;
    const batch = buffer.splice(0);
    const push = pushToLoki(batch);
    inflight.add(push);
    try {
      await push;
    } finally {
      inflight.delete(push);
    }
  }

  flushTimer = setInterval(() => {
    flush().catch(() => {});
  }, flushIntervalMs);
  // WORK-2026121113: a log flush timer must never keep a process alive on its own.
  // Without this, a worker whose loop had ended stayed up for days, reported
  // "healthy", and was never restarted.
  flushTimer.unref?.();

  function stopTimer() {
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
  }

  return {
    write(level: LogLevel, entry: StructuredLogEntry) {
      buffer.push({ level, entry });
      if (buffer.length >= batchSize) {
        flush().catch(() => {});
      }
    },
    async flush() {
      await flush();
    },
    stop() {
      stopTimer();
      flush().catch(() => {});
    },
    close(deadlineMs = 2000) {
      stopTimer();
      return new Promise<void>((resolve) => {
        const deadline = setTimeout(resolve, deadlineMs);
        deadline.unref?.();
        // Wait for this final flush and for any batch- or interval-triggered
        // push that is already in flight, so exiting cannot drop them.
        const final = flush();
        Promise.allSettled([final, ...inflight]).then(() => {
          clearTimeout(deadline);
          resolve();
        });
      });
    },
  };
}

export function createDualLogWriter(primary: LogWriter, secondary: LogWriter): LogWriter {
  return {
    write(level: LogLevel, entry: StructuredLogEntry) {
      primary.write(level, entry);
      try {
        secondary.write(level, entry);
      } catch {
        // Secondary failure must not block primary logging
      }
    },
  };
}

export function createConsoleLogWriter(): LogWriter {
  return {
    write(level: LogLevel, entry: StructuredLogEntry) {
      const line = JSON.stringify(entry);

      if (level === 'error') {
        console.error(line);
        return;
      }

      if (level === 'warn') {
        console.warn(line);
        return;
      }

      console.log(line);
    },
  };
}

export interface ErrorCaptureInput {
  error: unknown;
  service: string;
  operation: string;
  severity?: 'warning' | 'error' | 'critical';
  correlationId?: string;
  fields?: LogFields;
}

export interface ErrorCaptureEvent {
  timestamp: string;
  service: string;
  operation: string;
  severity: 'warning' | 'error' | 'critical';
  error: LogValue;
  correlationId?: string;
  fields: LogFields;
}

export interface ErrorTrackingSink {
  capture(event: ErrorCaptureEvent): void | Promise<void>;
}

export interface ErrorTracker {
  captureException(input: Omit<ErrorCaptureInput, 'service'>): Promise<ErrorCaptureEvent>;
}

export interface CreateErrorTrackerOptions {
  service: string;
  sink?: ErrorTrackingSink;
  logger?: Logger;
  now?: () => string;
}

export function createErrorTracker(options: CreateErrorTrackerOptions): ErrorTracker {
  const now = options.now ?? (() => new Date().toISOString());
  const sink = options.sink ?? createLoggerErrorTrackingSink(options.logger);

  return {
    async captureException(input) {
      const event = createErrorCaptureEvent(
        {
          ...input,
          service: options.service,
        },
        now,
      );
      await sink.capture(event);
      return event;
    },
  };
}

export function createLoggerErrorTrackingSink(logger?: Logger): ErrorTrackingSink {
  return {
    capture(event) {
      const message = `error-tracking: ${event.operation}`;
      const fields: LogFields = {
        errorTracking: true,
        operation: event.operation,
        severity: event.severity,
        ...(event.correlationId ? { correlationId: event.correlationId } : {}),
        ...event.fields,
      };

      if (logger) {
        logger.error(message, event.error, fields);
        return;
      }

      createConsoleLogWriter().write('error', {
        timestamp: event.timestamp,
        level: 'error',
        service: event.service,
        message,
        ...fields,
        error: event.error,
      });
    },
  };
}

export function createMemoryErrorTrackingSink() {
  const events: ErrorCaptureEvent[] = [];
  return {
    events,
    sink: {
      capture(event: ErrorCaptureEvent) {
        events.push(event);
      },
    } satisfies ErrorTrackingSink,
  };
}

export function createErrorCaptureEvent(
  input: ErrorCaptureInput,
  now: () => string = () => new Date().toISOString(),
): ErrorCaptureEvent {
  return {
    timestamp: now(),
    service: input.service,
    operation: input.operation,
    severity: input.severity ?? 'error',
    error: serializeError(input.error),
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
    fields: sanitizeFields(input.fields),
  };
}

export function createCorrelationId(seed?: string) {
  const normalized = normalizeCorrelationId(seed);
  return normalized ?? randomUUID();
}

export function normalizeCorrelationId(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 128) : undefined;
}

export function readCorrelationId(
  headers:
    | Headers
    | IncomingHttpHeaders
    | Record<string, string | string[] | undefined>,
) {
  for (const headerName of CORRELATION_ID_HEADER_NAMES) {
    const value = readHeaderValue(headers, headerName);
    const normalized = normalizeCorrelationId(value);
    if (normalized) {
      return normalized;
    }
  }

  return undefined;
}

export function getOrCreateCorrelationId(
  headers:
    | Headers
    | IncomingHttpHeaders
    | Record<string, string | string[] | undefined>,
) {
  return createCorrelationId(readCorrelationId(headers));
}

export function readTraceparent(
  headers:
    | Headers
    | IncomingHttpHeaders
    | Record<string, string | string[] | undefined>,
) {
  return normalizeTraceparent(readHeaderValue(headers, TRACEPARENT_HEADER_NAME));
}

export function normalizeTraceparent(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 256) : undefined;
}

export function createTraceContext(input: {
  correlationId: string;
  traceparent?: string | undefined;
}) {
  return {
    correlationId: createCorrelationId(input.correlationId),
    ...(input.traceparent ? { traceparent: normalizeTraceparent(input.traceparent) } : {}),
  };
}

export function attachTraceContextToMetadata(
  metadata: Record<string, unknown> | undefined,
  input: {
    correlationId: string;
    traceparent?: string | undefined;
  },
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    ...createTraceContext(input),
  };
}

export function readCorrelationIdFromMetadata(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return undefined;
  }

  return normalizeCorrelationId((metadata as Record<string, unknown>)['correlationId']);
}

export function readTraceparentFromMetadata(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return undefined;
  }

  return normalizeTraceparent((metadata as Record<string, unknown>)['traceparent']);
}

export function readTraceContextFromOutboxPayload(payload: unknown) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {};
  }

  const metadata = (payload as Record<string, unknown>)['metadata'];
  const correlationId = readCorrelationIdFromMetadata(metadata);
  const traceparent = readTraceparentFromMetadata(metadata);

  return {
    ...(correlationId ? { correlationId } : {}),
    ...(traceparent ? { traceparent } : {}),
  };
}

export function createTraceLogFields(input: {
  correlationId?: string | undefined;
  traceparent?: string | undefined;
  spanName?: string | undefined;
  lifecyclePoint?: string | undefined;
}) {
  return {
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
    ...(input.traceparent ? { traceparent: input.traceparent } : {}),
    ...(input.spanName ? { spanName: input.spanName } : {}),
    ...(input.lifecyclePoint ? { lifecyclePoint: input.lifecyclePoint } : {}),
  } satisfies LogFields;
}

export interface OpenTelemetryInitOptions {
  serviceName: string;
  otlpEndpoint?: string | undefined;
  logger?: Logger | undefined;
}

export interface OpenTelemetryInitResult {
  enabled: boolean;
  serviceName: string;
  reason?: string | undefined;
}

type DynamicImporter = (specifier: string) => Promise<unknown>;

const dynamicImport = new Function(
  'specifier',
  'return import(specifier)',
) as DynamicImporter;

export async function initializeOpenTelemetry(
  options: OpenTelemetryInitOptions,
): Promise<OpenTelemetryInitResult> {
  const endpoint = options.otlpEndpoint?.trim();
  if (!endpoint) {
    return {
      enabled: false,
      serviceName: options.serviceName,
      reason: 'OTEL_EXPORTER_OTLP_ENDPOINT unset',
    };
  }

  try {
    const sdkNodeModule = await dynamicImport('@opentelemetry/sdk-node');
    const NodeSDK = (sdkNodeModule as { NodeSDK?: new (input: Record<string, unknown>) => { start(): void } })
      .NodeSDK;
    if (!NodeSDK) {
      throw new Error('@opentelemetry/sdk-node did not expose NodeSDK');
    }

    const sdk = new NodeSDK({
      serviceName: options.serviceName,
    });
    sdk.start();
    options.logger?.info('opentelemetry initialized', {
      serviceName: options.serviceName,
      otlpEndpointConfigured: true,
    });
    return { enabled: true, serviceName: options.serviceName };
  } catch (error) {
    options.logger?.warn('opentelemetry initialization skipped', {
      serviceName: options.serviceName,
      reason: error instanceof Error ? error.message : String(error),
    });
    return {
      enabled: false,
      serviceName: options.serviceName,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function createRequestLogFields(input: {
  correlationId: string;
  method: string;
  path: string;
  remoteAddress?: string | null;
}) {
  return {
    correlationId: input.correlationId,
    method: input.method,
    path: input.path,
    ...(input.remoteAddress ? { remoteAddress: input.remoteAddress } : {}),
  } satisfies LogFields;
}

export function serializeError(error: unknown): LogValue {
  if (error instanceof Error) {
    const details: Record<string, LogValue> = {
      name: error.name,
      message: error.message,
    };

    if (typeof error.stack === 'string' && error.stack.length > 0) {
      details.stack = error.stack;
    }

    const cause = Reflect.get(error, 'cause');
    if (cause !== undefined) {
      details.cause = serializeError(cause);
    }

    return details;
  }

  if (typeof error === 'string') {
    return error;
  }

  if (
    typeof error === 'number' ||
    typeof error === 'boolean' ||
    error === null ||
    error === undefined
  ) {
    return error ?? null;
  }

  if (Array.isArray(error)) {
    return error.map((value) => coerceLogValue(value));
  }

  if (typeof error === 'object') {
    const serialized: Record<string, LogValue> = {};
    for (const [key, value] of Object.entries(error)) {
      serialized[key] = coerceLogValue(value);
    }
    return serialized;
  }

  return String(error);
}

function sanitizeFields(fields: LogFields | undefined) {
  if (!fields) {
    return {};
  }

  const sanitized: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    sanitized[key] = coerceLogValue(value);
  }

  return sanitized;
}

function coerceLogValue(value: unknown): LogValue {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null
  ) {
    return value;
  }

  if (value === undefined) {
    return null;
  }

  if (value instanceof Error) {
    return serializeError(value);
  }

  if (Array.isArray(value)) {
    return value.map((entry) => coerceLogValue(entry));
  }

  if (typeof value === 'object') {
    const objectValue: Record<string, LogValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      objectValue[key] = coerceLogValue(entry);
    }
    return objectValue;
  }

  return String(value);
}

// ---------------------------------------------------------------------------
// Metrics Collector
// ---------------------------------------------------------------------------

export type MetricLabels = Record<string, string>;

interface CounterEntry {
  value: number;
  labels: MetricLabels;
}

interface GaugeEntry {
  value: number;
  labels: MetricLabels;
}

interface HistogramEntry {
  count: number;
  sum: number;
  buckets: Map<number, number>;
  labels: MetricLabels;
}

export interface MetricsSnapshot {
  counters: Record<string, { value: number; labels: MetricLabels }[]>;
  gauges: Record<string, { value: number; labels: MetricLabels }[]>;
  histograms: Record<
    string,
    {
      count: number;
      sum: number;
      buckets: Record<string, number>;
      labels: MetricLabels;
    }[]
  >;
}

const DEFAULT_DURATION_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];

function labelsKey(labels: MetricLabels | undefined): string {
  if (!labels || Object.keys(labels).length === 0) return '';
  return Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
}

function metricKey(name: string, labels: MetricLabels | undefined): string {
  return `${name}|${labelsKey(labels)}`;
}

function metricName(key: string): string {
  return key.split('|')[0] ?? '';
}

/** Distinct label sets kept per metric type. Later new ones are dropped; known ones keep counting. */
const DEFAULT_MAX_SERIES = 5000;

export class MetricsCollector {
  readonly #counters = new Map<string, CounterEntry>();
  readonly #gauges = new Map<string, GaugeEntry>();
  readonly #histograms = new Map<string, HistogramEntry>();
  readonly #buckets: number[];

  readonly #maxSeries: number;

  constructor(
    buckets: number[] = DEFAULT_DURATION_BUCKETS,
    maxSeries: number = DEFAULT_MAX_SERIES,
  ) {
    this.#buckets = [...buckets].sort((a, b) => a - b);
    this.#maxSeries = maxSeries;
  }

  increment(metric: string, labels?: MetricLabels): void {
    const key = metricKey(metric, labels);
    const existing = this.#counters.get(key);
    if (existing) {
      existing.value += 1;
    } else if (this.#counters.size < this.#maxSeries) {
      this.#counters.set(key, { value: 1, labels: labels ?? {} });
    }
  }

  gauge(metric: string, value: number, labels?: MetricLabels): void {
    const key = metricKey(metric, labels);
    if (this.#gauges.has(key) || this.#gauges.size < this.#maxSeries) {
      this.#gauges.set(key, { value, labels: labels ?? {} });
    }
  }

  histogram(metric: string, value: number, labels?: MetricLabels): void {
    const key = metricKey(metric, labels);
    const existing = this.#histograms.get(key);
    if (existing) {
      existing.count += 1;
      existing.sum += value;
      for (const bound of this.#buckets) {
        if (value <= bound) {
          existing.buckets.set(bound, (existing.buckets.get(bound) ?? 0) + 1);
        }
      }
    } else if (this.#histograms.size < this.#maxSeries) {
      const bucketMap = new Map<number, number>();
      for (const bound of this.#buckets) {
        bucketMap.set(bound, value <= bound ? 1 : 0);
      }
      this.#histograms.set(key, {
        count: 1,
        sum: value,
        buckets: bucketMap,
        labels: labels ?? {},
      });
    }
  }

  snapshot(): MetricsSnapshot {
    const counters: MetricsSnapshot['counters'] = {};
    for (const [key, entry] of this.#counters) {
      const name = metricName(key);
      if (!counters[name]) counters[name] = [];
      counters[name].push({ value: entry.value, labels: { ...entry.labels } });
    }

    const gauges: MetricsSnapshot['gauges'] = {};
    for (const [key, entry] of this.#gauges) {
      const name = metricName(key);
      if (!gauges[name]) gauges[name] = [];
      gauges[name].push({ value: entry.value, labels: { ...entry.labels } });
    }

    const histograms: MetricsSnapshot['histograms'] = {};
    for (const [key, entry] of this.#histograms) {
      const name = metricName(key);
      if (!histograms[name]) histograms[name] = [];
      const bucketObj: Record<string, number> = {};
      for (const [bound, count] of entry.buckets) {
        bucketObj[String(bound)] = count;
      }
      histograms[name].push({
        count: entry.count,
        sum: entry.sum,
        buckets: bucketObj,
        labels: { ...entry.labels },
      });
    }

    return { counters, gauges, histograms };
  }
}

export function createMetricsCollector(buckets?: number[]): MetricsCollector {
  return new MetricsCollector(buckets);
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function countByTarget(rows: readonly QueueHealthOutboxRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    counts[row.target] = (counts[row.target] ?? 0) + 1;
  }
  return counts;
}

function oldestByTimestamp<T>(rows: readonly T[], readTimestamp: (row: T) => string): T | null {
  let oldest: T | null = null;
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    const ts = safeTime(readTimestamp(row));
    if (ts !== null && ts < oldestMs) {
      oldest = row;
      oldestMs = ts;
    }
  }
  return oldest;
}

function newestSentTimestamp(rows: readonly QueueHealthOutboxRow[]): string | null {
  let newest: string | null = null;
  let newestMs = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    if (row.status !== 'sent') {
      continue;
    }
    const timestamp = row.updatedAt ?? row.createdAt;
    const ts = safeTime(timestamp);
    if (ts !== null && ts > newestMs) {
      newest = timestamp;
      newestMs = ts;
    }
  }
  return newest;
}

function ageMs(observedAtMs: number | null, timestamp: string | null | undefined): number | null {
  const ts = safeTime(timestamp);
  if (observedAtMs === null || ts === null) {
    return null;
  }
  return Math.max(observedAtMs - ts, 0);
}

function safeTime(timestamp: string | null | undefined): number | null {
  if (!timestamp) {
    return null;
  }
  const ts = Date.parse(timestamp);
  return Number.isFinite(ts) ? ts : null;
}

function formatAgeMinutes(valueMs: number): string {
  return `${Math.round(valueMs / 60000)}m`;
}

function normalizeRuntimeTruthTimestamp(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  return trimmed;
}

function sanitizeRuntimeTruthDetails(
  value: unknown,
  pathParts: string[],
  redactedKeys: string[],
): LogValue {
  const key = pathParts[pathParts.length - 1] ?? '';
  if (isSensitiveRuntimeTruthKey(key)) {
    redactedKeys.push(pathParts.join('.'));
    return '[redacted]';
  }

  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null
  ) {
    return value;
  }

  if (value === undefined) {
    return null;
  }

  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      sanitizeRuntimeTruthDetails(entry, [...pathParts, String(index)], redactedKeys),
    );
  }

  if (typeof value === 'object') {
    const sanitized: Record<string, LogValue> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      sanitized[childKey] = sanitizeRuntimeTruthDetails(
        childValue,
        [...pathParts, childKey],
        redactedKeys,
      );
    }
    return sanitized;
  }

  return String(value);
}

function isSensitiveRuntimeTruthKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return (
    normalized.endsWith('apikey') ||
    normalized.endsWith('apikeys') ||
    normalized.endsWith('token') ||
    normalized.endsWith('tokens') ||
    normalized.endsWith('secret') ||
    normalized.endsWith('secrets') ||
    normalized.endsWith('password') ||
    normalized.endsWith('authorization') ||
    normalized.endsWith('servicerolekey') ||
    normalized.endsWith('webhookurl')
  );
}

function readHeaderValue(
  headers:
    | Headers
    | IncomingHttpHeaders
    | Record<string, string | string[] | undefined>,
  headerName: string,
) {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(headerName) ?? undefined;
  }

  const rawValue = (headers as Record<string, string | string[] | undefined>)[headerName];
  if (Array.isArray(rawValue)) {
    return rawValue[0];
  }

  return rawValue;
}
