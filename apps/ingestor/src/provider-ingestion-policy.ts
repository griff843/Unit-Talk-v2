export interface ProviderIngestionDbWritePolicy {
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  maxBatchSize: number;
  mergeChunkSize: number;
  retryMaxAttempts: number;
  retryBackoffMs: number;
}

export type ProviderPayloadArchiveMode = 'fail_open' | 'fail_closed';

export interface ProviderPayloadArchivePolicy {
  mode: ProviderPayloadArchiveMode;
  spoolDir: string;
}

export interface ProviderIngestionPolicyEnv {
  UNIT_TALK_INGESTOR_DB_STATEMENT_TIMEOUT_MS?: string | undefined;
  UNIT_TALK_INGESTOR_DB_LOCK_TIMEOUT_MS?: string | undefined;
  UNIT_TALK_INGESTOR_DB_MAX_BATCH_SIZE?: string | undefined;
  UNIT_TALK_INGESTOR_DB_MERGE_CHUNK_SIZE?: string | undefined;
  UNIT_TALK_INGESTOR_DB_RETRY_MAX_ATTEMPTS?: string | undefined;
  UNIT_TALK_INGESTOR_DB_RETRY_BACKOFF_MS?: string | undefined;
  UNIT_TALK_PROVIDER_PAYLOAD_ARCHIVE_MODE?: string | undefined;
  UNIT_TALK_PROVIDER_PAYLOAD_ARCHIVE_DIR?: string | undefined;
}

function parsePositiveInt(value: string | undefined, fallback: number) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveProviderIngestionDbWritePolicy(
  env: ProviderIngestionPolicyEnv,
): ProviderIngestionDbWritePolicy {
  return {
    statementTimeoutMs: parsePositiveInt(
      env.UNIT_TALK_INGESTOR_DB_STATEMENT_TIMEOUT_MS,
      15_000,
    ),
    lockTimeoutMs: parsePositiveInt(
      env.UNIT_TALK_INGESTOR_DB_LOCK_TIMEOUT_MS,
      5_000,
    ),
    maxBatchSize: parsePositiveInt(
      env.UNIT_TALK_INGESTOR_DB_MAX_BATCH_SIZE,
      500,
    ),
    mergeChunkSize: parsePositiveInt(
      env.UNIT_TALK_INGESTOR_DB_MERGE_CHUNK_SIZE,
      250,
    ),
    retryMaxAttempts: parsePositiveInt(
      env.UNIT_TALK_INGESTOR_DB_RETRY_MAX_ATTEMPTS,
      2,
    ),
    retryBackoffMs: parsePositiveInt(
      env.UNIT_TALK_INGESTOR_DB_RETRY_BACKOFF_MS,
      1_000,
    ),
  };
}

export function resolveProviderPayloadArchivePolicy(
  env: ProviderIngestionPolicyEnv,
): ProviderPayloadArchivePolicy {
  return {
    mode:
      env.UNIT_TALK_PROVIDER_PAYLOAD_ARCHIVE_MODE?.trim().toLowerCase() ===
      'fail_open'
        ? 'fail_open'
        : 'fail_closed',
    spoolDir:
      env.UNIT_TALK_PROVIDER_PAYLOAD_ARCHIVE_DIR?.trim() ||
      'out/provider-payload-archive',
  };
}

// ── Storage limits (WORK-2026121518) ─────────────────────────────────────────

export interface StorageLimits {
  totalBytes: number;
  dailyGrowthBytes: number;
}

export interface StorageLimitsEnv {
  UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES?: string | undefined;
  UNIT_TALK_INGESTOR_MAX_DAILY_GROWTH_BYTES?: string | undefined;
}

/** A setting may lower this and never raise it. */
export const MAX_DATABASE_BYTES = 45_000_000_000;
export const DEFAULT_DAILY_GROWTH_BYTES = 4_000_000_000;
/** The most the daily setting may be raised to. (PM, 2026-12-15) */
export const MAX_DAILY_GROWTH_BYTES = 6_000_000_000;

export function resolveStorageLimits(
  env: StorageLimitsEnv,
): { limits: StorageLimits; errors: [] } | { limits: null; errors: string[] } {
  const errors: string[] = [];
  const bytes = (name: keyof StorageLimitsEnv, fallback: number, ceiling: number) => {
    const raw = env[name]?.trim();
    if (!raw) {
      return fallback;
    }
    const parsed = Number(raw);
    if (!/^[1-9]\d*$/.test(raw) || parsed > ceiling) {
      errors.push(`${name} must be a positive whole number, at most ${ceiling}`);
    }
    return parsed;
  };
  const limits = {
    totalBytes: bytes(
      'UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES',
      MAX_DATABASE_BYTES,
      MAX_DATABASE_BYTES,
    ),
    dailyGrowthBytes: bytes(
      'UNIT_TALK_INGESTOR_MAX_DAILY_GROWTH_BYTES',
      DEFAULT_DAILY_GROWTH_BYTES,
      MAX_DAILY_GROWTH_BYTES,
    ),
  };
  return errors.length > 0 ? { limits: null, errors } : { limits, errors: [] };
}

// ── SGO usage budget (WORK-2026121119) ───────────────────────────────────────

export interface SgoUsageLimits {
  /** null means the plan has no per-minute limit. */
  requestsPerMinute: number | null;
  requestsPerHour: number;
  requestsPerDay: number;
  objectsPerHour: number;
  objectsPerDay: number;
  /** null means the account has no monthly limit. */
  objectsPerMonth: number | null;
}

export interface SgoUsagePolicy {
  /** The account's real limits, as configured. */
  account: SgoUsageLimits;
  /** The account limits multiplied by the headroom. These are what we enforce. */
  enforced: SgoUsageLimits;
  stopFraction: number;
  stopClearId: string | null;
}

export interface SgoUsagePolicyEnv {
  UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE?: string | undefined;
  UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR?: string | undefined;
  UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY?: string | undefined;
  UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR?: string | undefined;
  UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY?: string | undefined;
  UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH?: string | undefined;
  UNIT_TALK_SGO_BUDGET_HEADROOM?: string | undefined;
  UNIT_TALK_SGO_STOP_FRACTION?: string | undefined;
  UNIT_TALK_SGO_STOP_CLEAR_ID?: string | undefined;
}

const MAX_SGO_SHARE = 0.8;
const DEFAULT_SGO_HEADROOM = '0.7';
const DEFAULT_SGO_STOP_FRACTION = '0.8';
/** One full events page. A smaller budget could never send a request. */
const MIN_ENFORCED_SGO_OBJECTS = 100;

/**
 * The account limits have no defaults. Anything missing or invalid is an error the
 * caller must refuse on. Only the two shares have defaults.
 */
export function resolveSgoUsagePolicy(
  env: SgoUsagePolicyEnv,
): { policy: SgoUsagePolicy; errors: [] } | { policy: null; errors: string[] } {
  const errors: string[] = [];
  const count = (name: keyof SgoUsagePolicyEnv) => {
    const raw = env[name]?.trim() ?? '';
    const parsed = Number(raw);
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(parsed)) {
      errors.push(`${name} must be a positive whole number`);
      return 0;
    }
    return parsed;
  };
  const share = (name: keyof SgoUsagePolicyEnv, fallback: string) => {
    const raw = env[name]?.trim() || fallback;
    const parsed = Number(raw);
    if (!/^\d*\.?\d+$/.test(raw) || !(parsed > 0 && parsed <= MAX_SGO_SHARE)) {
      errors.push(`${name} must be above 0 and at most ${MAX_SGO_SHARE}`);
      return 0;
    }
    return parsed;
  };

  const countOrUnlimited = (name: keyof SgoUsagePolicyEnv) =>
    env[name]?.trim() === 'unlimited' ? null : count(name);

  const account: SgoUsageLimits = {
    requestsPerMinute: countOrUnlimited('UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE'),
    requestsPerHour: count('UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR'),
    requestsPerDay: count('UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY'),
    objectsPerHour: count('UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR'),
    objectsPerDay: count('UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY'),
    objectsPerMonth: countOrUnlimited('UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH'),
  };
  const headroom = share('UNIT_TALK_SGO_BUDGET_HEADROOM', DEFAULT_SGO_HEADROOM);
  const stopFraction = share('UNIT_TALK_SGO_STOP_FRACTION', DEFAULT_SGO_STOP_FRACTION);
  if (errors.length > 0) {
    return { policy: null, errors };
  }

  // Otherwise our own normal use could reach the stop, which needs a person to clear.
  if (headroom >= stopFraction) {
    errors.push(
      `UNIT_TALK_SGO_BUDGET_HEADROOM (${headroom}) must be below UNIT_TALK_SGO_STOP_FRACTION (${stopFraction})`,
    );
  }
  if (account.requestsPerMinute !== null && account.requestsPerMinute > account.requestsPerHour) {
    errors.push('UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE must not exceed the hourly value');
  }
  if (account.requestsPerHour > account.requestsPerDay) {
    errors.push('UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR must not exceed the daily value');
  }
  if (account.objectsPerHour > account.objectsPerDay) {
    errors.push('UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR must not exceed the daily value');
  }
  // No daily-against-monthly check: small plans really have a monthly object limit
  // below the 3M daily ceiling. Every window is enforced on its own.
  const reduce = (limit: number) => Math.floor(limit * headroom);
  const enforced: SgoUsageLimits = {
    requestsPerMinute:
      account.requestsPerMinute === null ? null : reduce(account.requestsPerMinute),
    requestsPerHour: reduce(account.requestsPerHour),
    requestsPerDay: reduce(account.requestsPerDay),
    objectsPerHour: reduce(account.objectsPerHour),
    objectsPerDay: reduce(account.objectsPerDay),
    objectsPerMonth:
      account.objectsPerMonth === null ? null : reduce(account.objectsPerMonth),
  };
  // One usage read and one page. A smaller minute could never finish a cycle start.
  if (enforced.requestsPerHour < 2 || (enforced.requestsPerMinute ?? 2) < 2) {
    errors.push('each request limit times the headroom must be at least 2');
  }
  for (const [name, limit] of [
    ['hourly', enforced.objectsPerHour],
    ['daily', enforced.objectsPerDay],
    ['monthly', enforced.objectsPerMonth],
  ] as const) {
    if (limit !== null && limit < MIN_ENFORCED_SGO_OBJECTS) {
      errors.push(
        `the ${name} object limit times the headroom must be at least ${MIN_ENFORCED_SGO_OBJECTS}`,
      );
    }
  }
  if (errors.length > 0) {
    return { policy: null, errors };
  }
  return {
    policy: {
      account,
      enforced,
      stopFraction,
      stopClearId: env.UNIT_TALK_SGO_STOP_CLEAR_ID?.trim() || null,
    },
    errors: [],
  };
}

/** Used when a caller sets none. Production always does. */
export const DEFAULT_DB_WRITE_POLICY: ProviderIngestionDbWritePolicy = {
  statementTimeoutMs: 15_000,
  lockTimeoutMs: 5_000,
  maxBatchSize: 500,
  mergeChunkSize: 250,
  retryMaxAttempts: 2,
  retryBackoffMs: 1_000,
};
