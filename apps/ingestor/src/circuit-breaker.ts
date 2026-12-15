/**
 * Generic circuit breaker for wrapping async functions.
 *
 * States:
 *   closed   — normal operation, calls pass through
 *   open     — circuit tripped after consecutive failures
 *   half-open — cooldown expired, next call is a probe; success closes, failure re-opens
 *
 * Default (fail-open): when the circuit is open, returns the configured fallback value.
 * Fail-closed (failClosed: true): when open, throws CircuitOpenError instead of degrading.
 */

import { SgoBudgetError } from './sgo-usage-budget.js';

export type CircuitBreakerState = 'closed' | 'open' | 'half-open';

export class CircuitOpenError extends Error {
  readonly providerKey: string | undefined;
  readonly openedAt: number | null;
  constructor(message: string, options: { providerKey?: string; openedAt: number | null } = { openedAt: null }) {
    super(message);
    this.name = 'CircuitOpenError';
    this.providerKey = options.providerKey;
    this.openedAt = options.openedAt;
  }
}

export interface CircuitBreakerOptions {
  /** Consecutive failures required to open the circuit (default: 3). */
  failureThreshold?: number;
  /** Milliseconds before an open circuit transitions to half-open (default: 60_000). */
  cooldownMs?: number;
  /**
   * When true, throw CircuitOpenError when the circuit is open instead of returning fallback.
   * Use for provider calls where silent degradation is unacceptable (Gap #19).
   */
  failClosed?: boolean;
  /** Optional clock override for testing. */
  now?: () => number;
}

export interface CircuitBreakerSnapshot {
  state: CircuitBreakerState;
  consecutiveFailures: number;
  openedAt: number | null;
  lastFailureAt: number | null;
  totalFailures: number;
  totalSuccesses: number;
  totalFallbacks: number;
}

export class CircuitBreaker<T> {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly failClosed: boolean;
  private readonly now: () => number;

  private consecutiveFailures = 0;
  private openedAt: number | null = null;
  private lastFailureAt: number | null = null;
  private totalFailures = 0;
  private totalSuccesses = 0;
  private totalFallbacks = 0;

  constructor(
    private readonly fn: () => Promise<T>,
    private readonly fallback: T,
    options: CircuitBreakerOptions = {},
  ) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 60_000;
    this.failClosed = options.failClosed ?? false;
    this.now = options.now ?? (() => Date.now());
  }

  get state(): CircuitBreakerState {
    if (this.openedAt === null) {
      return 'closed';
    }
    if (this.now() - this.openedAt >= this.cooldownMs) {
      return 'half-open';
    }
    return 'open';
  }

  snapshot(): CircuitBreakerSnapshot {
    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      openedAt: this.openedAt,
      lastFailureAt: this.lastFailureAt,
      totalFailures: this.totalFailures,
      totalSuccesses: this.totalSuccesses,
      totalFallbacks: this.totalFallbacks,
    };
  }

  async call(fnOverride?: () => Promise<T>): Promise<T> {
    const currentState = this.state;

    if (currentState === 'open') {
      if (this.failClosed) {
        throw new CircuitOpenError(
          `Circuit is open — provider call rejected (fail-closed)`,
          { openedAt: this.openedAt },
        );
      }
      this.totalFallbacks += 1;
      return this.fallback;
    }

    // closed or half-open — attempt the call
    try {
      const result = await (fnOverride ?? this.fn)();
      this.onSuccess();
      return result;
    } catch (error: unknown) {
      // Our own budget refused, or is waiting out a 429. The budget already holds the
      // requests back and frees itself; counting it here would quarantine SGO until a
      // restart. (WORK-2026121119)
      if (error instanceof SgoBudgetError) {
        throw error;
      }
      this.onFailure();
      // In half-open, the probe failed — circuit stays open
      if (currentState === 'half-open') {
        if (this.failClosed) {
          throw new CircuitOpenError(
            `Circuit re-opened on half-open probe failure (fail-closed)`,
            { openedAt: this.openedAt },
          );
        }
        this.totalFallbacks += 1;
        return this.fallback;
      }
      // In closed state, if we just opened the circuit:
      if (this.state === 'open') {
        if (this.failClosed) {
          throw new CircuitOpenError(
            `Circuit opened after consecutive failures (fail-closed)`,
            { openedAt: this.openedAt },
          );
        }
        this.totalFallbacks += 1;
        return this.fallback;
      }
      throw error;
    }
  }

  /** Manually reset to closed state. */
  reset(): void {
    this.consecutiveFailures = 0;
    this.openedAt = null;
  }

  private onSuccess(): void {
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.totalSuccesses += 1;
  }

  private onFailure(): void {
    const timestamp = this.now();
    this.consecutiveFailures += 1;
    this.lastFailureAt = timestamp;
    this.totalFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.openedAt = timestamp;
    }
  }
}
