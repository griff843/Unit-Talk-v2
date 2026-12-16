/**
 * Provider quarantine registry — Gap #49 (UTV2-1087).
 *
 * Tracks providers that have been automatically quarantined after circuit breaker
 * health breach. Quarantine is in-memory and per-process; it survives across
 * ingest cycles within a single process run but resets on restart.
 *
 * A quarantine ends by itself (WORK-2026121518): after a wait of 15, then 30, then 60
 * minutes, one attempt is allowed. Success releases the provider; failure starts the
 * next wait, and the last wait repeats.
 */

const MINUTE = 60_000;
/** Waits before each recovery attempt. The SGO budget uses the same ones for refusals. */
export const RECOVERY_WAITS_MS = [15 * MINUTE, 30 * MINUTE, 60 * MINUTE] as const;

export interface ProviderQuarantineRecord {
  providerKey: string;
  quarantinedAt: string;
  reason: string;
  failureCount: number;
  details: Record<string, unknown>;
  /** Waits started so far. */
  waits: number;
  /** No attempt before this time (epoch ms). */
  retryAt: number;
}

export interface ProviderQuarantineEvent {
  event: 'quarantine' | 'release';
  providerKey: string;
  at: string;
  reason: string;
  details: Record<string, unknown>;
}

export class ProviderQuarantinedError extends Error {
  readonly providerKey: string;
  readonly quarantinedAt: string;

  constructor(record: ProviderQuarantineRecord) {
    super(
      `Provider ${record.providerKey} is quarantined since ${record.quarantinedAt}: ${record.reason}`,
    );
    this.name = 'ProviderQuarantinedError';
    this.providerKey = record.providerKey;
    this.quarantinedAt = record.quarantinedAt;
  }
}

export class ProviderQuarantineRegistry {
  private readonly records = new Map<string, ProviderQuarantineRecord>();
  private readonly logger: Pick<Console, 'info' | 'warn'> | undefined;
  private readonly now: () => number;

  constructor(options: { logger?: Pick<Console, 'info' | 'warn'>; now?: () => number } = {}) {
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
  }

  quarantine(
    providerKey: string,
    reason: string,
    details: { failureCount?: number; [key: string]: unknown } = {},
  ): void {
    const { failureCount = 0, ...rest } = details;
    const existing = this.records.get(providerKey);
    const at = this.now();
    const record: ProviderQuarantineRecord =
      existing ??
      {
        providerKey,
        quarantinedAt: new Date(at).toISOString(),
        reason,
        failureCount,
        details: rest,
        waits: 0,
        retryAt: 0,
      };
    // A failure during a wait was already in flight, so it does not start another.
    if (at >= record.retryAt) {
      const wait = RECOVERY_WAITS_MS[Math.min(record.waits, RECOVERY_WAITS_MS.length - 1)] ?? 0;
      this.records.set(providerKey, { ...record, waits: record.waits + 1, retryAt: at + wait });
    }

    const event: ProviderQuarantineEvent = {
      event: 'quarantine',
      providerKey,
      at: new Date().toISOString(),
      reason,
      details: {
        failureCount,
        ...rest,
        active: !existing,
        retryAt: new Date(this.records.get(providerKey)?.retryAt ?? at).toISOString(),
        ...(existing ? { existingQuarantinedAt: existing.quarantinedAt } : {}),
      },
    };
    this.logger?.warn?.(JSON.stringify(event));
  }

  isQuarantined(providerKey: string): boolean {
    return this.records.has(providerKey);
  }

  getRecord(providerKey: string): ProviderQuarantineRecord | undefined {
    return this.records.get(providerKey);
  }

  /** True when the wait is over and the next call decides whether the provider is released. */
  isRecovering(providerKey: string): boolean {
    const record = this.records.get(providerKey);
    return record !== undefined && this.now() >= record.retryAt;
  }

  assertAvailable(providerKey: string): void {
    const record = this.records.get(providerKey);
    if (record && this.now() < record.retryAt) {
      throw new ProviderQuarantinedError(record);
    }
  }

  release(providerKey: string, reason = 'manual_release'): void {
    const existing = this.records.get(providerKey);
    if (existing) {
      this.records.delete(providerKey);
    }

    const event: ProviderQuarantineEvent = {
      event: 'release',
      providerKey,
      at: new Date().toISOString(),
      reason,
      details: {
        released: existing !== undefined,
        ...(existing ? { quarantinedAt: existing.quarantinedAt } : {}),
      },
    };
    this.logger?.info?.(JSON.stringify(event));
  }

  listQuarantined(): ProviderQuarantineRecord[] {
    return Array.from(this.records.values());
  }
}
