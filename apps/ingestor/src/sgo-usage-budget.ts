import { randomUUID } from 'node:crypto';
import type { SgoUsagePolicy } from './provider-ingestion-policy.js';

/**
 * Hard SGO usage budget (WORK-2026121119).
 *
 * Every SGO request is reserved here BEFORE it is sent. The lease, the rolling
 * counts and any recorded stop live in one durable row, and every write is
 * conditional on that row's revision, so:
 *   - a restart cannot reset the count;
 *   - two processes cannot both spend: the loser's write matches nothing;
 *   - when the row cannot be read or written, nothing is sent.
 */

/** Objects reserved for an events page: the page size the request asks for. */
export const SGO_EVENTS_PAGE_OBJECTS = 100;
export const SGO_LEASE_TTL_MS = 5 * 60_000;
/** Shortest wait after a 429, and the wait when the reply gives no usable Retry-After. */
export const SGO_MIN_BACKOFF_MS = 60_000;
/** Time after which nothing sent earlier can still fill the rolling minute. */
export const SGO_MINUTE_CLEAR_MS = 70_000;
/** Above this share of the hourly budget, whole cycles are deferred. */
export const SGO_DEFER_SHARE = 0.8;
/** Consecutive unreadable account-usage checks that become a recorded stop. */
export const SGO_UNREADABLE_USAGE_STOP_COUNT = 2;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** [bucket start (epoch ms), requests, objects] */
export type SgoUsageBucket = [number, number, number];

/**
 * A bucket counts until its END has left the window, so rolling totals are
 * never below the true figure.
 */
const SERIES = {
  tenSecond: { size: 10_000, window: MINUTE },
  fiveMinute: { size: 5 * MINUTE, window: HOUR },
  hour: { size: HOUR, window: DAY },
  day: { size: DAY, window: 31 * DAY },
} as const;
type SeriesName = keyof typeof SERIES;
const SERIES_NAMES = Object.keys(SERIES) as SeriesName[];

export type SgoBudgetStopReason =
  | 'usage_fraction'
  | 'limit_mismatch'
  | 'usage_unreadable';

export interface SgoBudgetStop {
  id: string;
  reason: SgoBudgetStopReason;
  at: string;
  detail: string;
}

export interface SgoBudgetState {
  version: 1;
  revision: number;
  owner: string;
  leaseExpiresAt: number;
  usage: Record<SeriesName, SgoUsageBucket[]>;
  unreadableUsageCount: number;
  /** After a 429, no request of any kind before this time (epoch ms). */
  blockedUntil: number;
  stop: SgoBudgetStop | null;
}

export interface SgoBudgetStore {
  load(): Promise<SgoBudgetState | null>;
  /** Returns false when the row already exists. */
  create(state: SgoBudgetState): Promise<boolean>;
  /** Writes only if the stored revision still equals `expectedRevision`. */
  compareAndSwap(expectedRevision: number, next: SgoBudgetState): Promise<boolean>;
  /** Appends the audit row for a stop. */
  recordStop(stop: SgoBudgetStop): Promise<void>;
}

export class SgoBudgetError extends Error {
  constructor(
    readonly code:
      | 'budget_missing'
      | 'budget_exhausted'
      | 'budget_stopped'
      | 'single_instance_refused'
      | 'ledger_unavailable'
      | 'provider_throttled',
    message: string,
  ) {
    super(`ingestor.${code}: ${message}`);
    this.name = 'SgoBudgetError';
  }
}

export interface SgoReservation {
  at: number;
  objects: number;
}

export type SgoBudgetGate =
  | { action: 'run' }
  | { action: 'defer' | 'stopped' | 'not-held' | 'pause'; reason: string };

export interface SgoUsageBudgetOptions {
  policy: SgoUsagePolicy;
  store: SgoBudgetStore;
  now?: () => number;
  /** Used only to wait out the per-minute limit. */
  sleep?: (ms: number) => Promise<void>;
  owner?: string;
  alert?: (message: string) => Promise<void>;
  logger?: Pick<Console, 'warn' | 'info'>;
}

export class SgoUsageBudget {
  private readonly policy: SgoUsagePolicy;
  private readonly store: SgoBudgetStore;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly owner: string;
  private readonly alert: ((message: string) => Promise<void>) | undefined;
  private readonly logger: Pick<Console, 'warn' | 'info'> | undefined;
  private state: SgoBudgetState | null = null;
  /** Set even when the stop could not be stored, so this process still halts. */
  private localStop: SgoBudgetStop | null = null;
  private localBlockedUntil = 0;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(options: SgoUsageBudgetOptions) {
    this.policy = options.policy;
    this.store = options.store;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)));
    this.owner = options.owner ?? randomUUID();
    this.alert = options.alert;
    this.logger = options.logger;
  }

  get stopped(): SgoBudgetStop | null {
    return this.localStop ?? this.state?.stop ?? null;
  }

  /** Take or renew the lease. False when another live instance holds it. */
  acquire(): Promise<boolean> {
    return this.serialize(() => this.acquireLocked());
  }

  /** A store fault is our own refusal, never a failed SGO call. */
  private async fromStore<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw new SgoBudgetError('ledger_unavailable', describe(error));
    }
  }

  /** Renew the lease if held. Failures are left for the next reservation to judge. */
  async renew(): Promise<void> {
    await this.serialize(async () => {
      if (this.state) {
        await this.commit({ ...this.state });
      }
    }).catch((error: unknown) => {
      this.logger?.warn?.(`[sgo-budget] lease renewal failed: ${describe(error)}`);
    });
  }

  /**
   * Durably charge one request and up to `objects` objects, or throw. With
   * `pace`, a full minute is waited out instead of refused, so a plan with a small
   * per-minute limit runs slower rather than failing.
   */
  async reserve(
    objects: number,
    pace?: { signal?: AbortSignal | undefined },
  ): Promise<SgoReservation> {
    for (;;) {
      pace?.signal?.throwIfAborted();
      const result = await this.tryReserve(objects, pace !== undefined);
      if (typeof result !== 'number') {
        return result;
      }
      await this.sleep(result);
    }
  }

  /** Stop all requests after a 429 until the server's wait has passed. */
  async backOff(retryAfterMs: number | null): Promise<void> {
    const wait = Math.min(Math.max(retryAfterMs ?? 0, SGO_MIN_BACKOFF_MS), SERIES.day.window);
    const until = this.now() + wait;
    this.localBlockedUntil = Math.max(this.localBlockedUntil, until);
    this.logger?.warn?.(`[sgo-budget] SGO returned 429; no request before ${new Date(until).toISOString()}`);
    await this.serialize(async () => {
      const state = this.requireState();
      await this.commit({ ...state, blockedUntil: Math.max(state.blockedUntil, until) });
    }).catch((error: unknown) => {
      this.logger?.warn?.(`[sgo-budget] back-off could not be stored: ${describe(error)}`);
    });
  }

  /** The reservation, or the milliseconds to wait for the minute to free. */
  private tryReserve(objects: number, pace: boolean): Promise<SgoReservation | number> {
    return this.serialize(async () => {
      if (!this.state && !(await this.acquireLocked())) {
        throw new SgoBudgetError(
          'single_instance_refused',
          'another ingestor instance holds the SGO lease',
        );
      }
      const state = this.requireState();
      const stop = this.stopped;
      if (stop) {
        throw new SgoBudgetError('budget_stopped', `${stop.reason} (stop id ${stop.id})`);
      }
      const at = this.now();
      const over = this.firstExceeded(state, 1, objects, at);
      if (over === null && this.minuteIsFull(state, at)) {
        if (!pace) {
          throw new SgoBudgetError('budget_exhausted', 'requests per minute: the minute is full');
        }
        const oldest = Math.min(
          ...state.usage.tenSecond
            .filter((bucket) => live(bucket, SERIES.tenSecond, at))
            .map((bucket) => bucket[0]),
        );
        return oldest + SERIES.tenSecond.size + SERIES.tenSecond.window - at;
      }
      if (over) {
        throw new SgoBudgetError('budget_exhausted', over);
      }
      await this.commit({ ...state, usage: addUsage(state.usage, at, 1, objects) });
      return { at, objects };
    });
  }

  /**
   * Correct a reservation to the objects actually returned. Memory only: the next
   * durable write carries it, and a crash before then keeps the larger figure.
   */
  settle(reservation: SgoReservation, actualObjects: number): void {
    if (this.state) {
      this.state = {
        ...this.state,
        usage: addUsage(
          this.state.usage,
          reservation.at,
          0,
          actualObjects - reservation.objects,
        ),
      };
    }
  }

  /** May a new cycle start? */
  async gate(): Promise<SgoBudgetGate> {
    try {
      if (!(await this.acquire())) {
        return {
          action: 'not-held',
          reason: 'ingestor.single_instance_refused: another ingestor instance holds the SGO lease',
        };
      }
    } catch (error) {
      return { action: 'not-held', reason: describe(error) };
    }
    const stop = this.stopped;
    if (stop) {
      if (this.state && !this.state.stop) {
        // The first attempt to store it failed. Keep trying so a restart sees it.
        await this.serialize(() => this.commit({ ...this.requireState(), stop })).catch(
          () => {/* still halted by localStop */},
        );
      }
      return {
        action: 'stopped',
        reason: `ingestor.budget_stop: ${stop.reason} (stop id ${stop.id}): ${stop.detail}`,
      };
    }
    const state = this.requireState();
    const at = this.now();
    const hour = total(state.usage.fiveMinute, SERIES.fiveMinute, at);
    const { enforced } = this.policy;
    if (
      hour.requests >= enforced.requestsPerHour * SGO_DEFER_SHARE ||
      hour.objects >= enforced.objectsPerHour * SGO_DEFER_SHARE
    ) {
      return {
        action: 'defer',
        reason: `hourly SGO usage is ${hour.requests} requests and ${hour.objects} objects, over ${SGO_DEFER_SHARE} of the budget`,
      };
    }
    const over =
      this.firstExceeded(state, 1, SGO_EVENTS_PAGE_OBJECTS, at) ??
      (this.minuteIsFull(state, at) ? 'requests per minute: the minute is full' : null);
    return over ? { action: 'defer', reason: over } : { action: 'run' };
  }

  /**
   * Judge an account-usage reading. Null, partial or malformed readings are
   * unreadable, never zero: the cycle does not run, and a second one in a row is
   * a recorded stop.
   */
  recordAccountUsage(raw: unknown): Promise<SgoBudgetGate> {
    return this.serialize(async () => {
      const verdict = evaluateSgoAccountUsage(raw, this.policy);
      const state = this.requireState();
      if (verdict.status === 'ok') {
        if (state.unreadableUsageCount !== 0) {
          await this.commit({ ...state, unreadableUsageCount: 0 });
        }
        return { action: 'run' };
      }
      if (verdict.status === 'unreadable') {
        const blockedUntil = this.blockedUntil(state);
        if (this.now() < blockedUntil) {
          // The read itself got a 429. Every request already waits, so a temporary
          // rate limit must not become a stop that needs an operator.
          return {
            action: 'defer',
            reason: `SGO returned 429: no request before ${new Date(blockedUntil).toISOString()}`,
          };
        }
        const count = state.unreadableUsageCount + 1;
        if (count < SGO_UNREADABLE_USAGE_STOP_COUNT) {
          await this.commit({ ...state, unreadableUsageCount: count });
          return { action: 'pause', reason: `SGO account usage unreadable: ${verdict.detail}` };
        }
        return this.latchStop('usage_unreadable', verdict.detail);
      }
      return this.latchStop(verdict.status, verdict.detail);
    });
  }

  private async latchStop(
    reason: SgoBudgetStopReason,
    detail: string,
  ): Promise<SgoBudgetGate> {
    const stop: SgoBudgetStop = {
      id: randomUUID(),
      reason,
      at: new Date(this.now()).toISOString(),
      detail,
    };
    this.localStop = stop;
    const message = `ingestor.budget_stop: SGO ingestion halted, ${reason}: ${detail}. Stop id ${stop.id}.`;
    try {
      await this.commit({ ...this.requireState(), stop });
      await this.store.recordStop(stop);
    } catch (error) {
      this.logger?.warn?.(`[sgo-budget] stop could not be fully recorded: ${describe(error)}`);
    }
    this.logger?.warn?.(message);
    // Not awaited: this holds the budget lock, and a slow alert must not block it.
    void this.alert?.(message).catch(() => {/* best-effort */});
    return { action: 'stopped', reason: message };
  }

  private async acquireLocked(): Promise<boolean> {
    const now = this.now();
    if (this.state) {
      if (this.state.leaseExpiresAt - now > SGO_LEASE_TTL_MS / 2) {
        return true;
      }
      await this.commit({ ...this.state });
      return true;
    }
    const stored = await this.fromStore(() => this.store.load());
    if (!stored) {
      const fresh: SgoBudgetState = {
        version: 1,
        revision: 1,
        owner: this.owner,
        leaseExpiresAt: now + SGO_LEASE_TTL_MS,
        usage: { tenSecond: [], fiveMinute: [], hour: [], day: [] },
        unreadableUsageCount: 0,
        blockedUntil: 0,
        stop: null,
      };
      if (!(await this.fromStore(() => this.store.create(fresh)))) {
        return false;
      }
      this.state = fresh;
      return true;
    }
    if (stored.owner !== this.owner && stored.leaseExpiresAt > now) {
      return false;
    }
    const cleared = stored.stop !== null && stored.stop.id === this.policy.stopClearId;
    if (cleared) {
      this.logger?.warn?.(`[sgo-budget] operator cleared stop ${stored.stop?.id}`);
    }
    const next = this.stamp({
      ...stored,
      ...(cleared ? { stop: null, unreadableUsageCount: 0 } : {}),
    });
    if (!(await this.fromStore(() => this.store.compareAndSwap(stored.revision, next)))) {
      return false;
    }
    this.state = next;
    return true;
  }

  private stamp(state: SgoBudgetState): SgoBudgetState {
    const now = this.now();
    return {
      ...state,
      revision: state.revision + 1,
      owner: this.owner,
      leaseExpiresAt: now + SGO_LEASE_TTL_MS,
      usage: pruneUsage(state.usage, now),
    };
  }

  private async commit(state: SgoBudgetState): Promise<void> {
    const previous = this.requireState();
    const next = this.stamp(state);
    let failure = 'the stored row changed';
    try {
      if (await this.store.compareAndSwap(previous.revision, next)) {
        // Keep settlements that landed while the write was in flight.
        this.state =
          this.state === previous
            ? next
            : { ...next, usage: mergeSettlements(next.usage, previous.usage, this.requireState().usage) };
        return;
      }
    } catch (error) {
      failure = describe(error);
    }
    // The write may or may not have landed. Adopt whatever is stored if it is
    // still ours; either way this request is not sent.
    const stored = await this.store.load().catch(() => undefined);
    if (stored && stored.owner === this.owner) {
      this.state = stored;
    } else if (stored !== undefined) {
      this.state = null;
      throw new SgoBudgetError('single_instance_refused', 'the SGO lease was lost');
    }
    throw new SgoBudgetError('ledger_unavailable', failure);
  }

  private firstExceeded(
    state: SgoBudgetState,
    requests: number,
    objects: number,
    at: number,
  ): string | null {
    const blockedUntil = this.blockedUntil(state);
    if (at < blockedUntil) {
      return `SGO returned 429: no request before ${new Date(blockedUntil).toISOString()}`;
    }
    const { enforced } = this.policy;
    const hour = total(state.usage.fiveMinute, SERIES.fiveMinute, at);
    const day = total(state.usage.hour, SERIES.hour, at);
    const month = total(state.usage.day, SERIES.day, at);
    const checks: Array<[string, number, number | null]> = [
      ['requests per hour', hour.requests + requests, enforced.requestsPerHour],
      ['requests per day', day.requests + requests, enforced.requestsPerDay],
      ['objects per hour', hour.objects + objects, enforced.objectsPerHour],
      ['objects per day', day.objects + objects, enforced.objectsPerDay],
      ['objects per month', month.objects + objects, enforced.objectsPerMonth],
    ];
    for (const [name, wanted, limit] of checks) {
      if (limit !== null && wanted > limit) {
        return `${name}: the next request could reach ${wanted}, over the enforced ${limit}`;
      }
    }
    return null;
  }

  private blockedUntil(state: SgoBudgetState): number {
    return Math.max(state.blockedUntil, this.localBlockedUntil);
  }

  private minuteIsFull(state: SgoBudgetState, at: number): boolean {
    const limit = this.policy.enforced.requestsPerMinute;
    return limit !== null && total(state.usage.tenSecond, SERIES.tenSecond, at).requests >= limit;
  }

  private requireState(): SgoBudgetState {
    if (!this.state) {
      throw new SgoBudgetError('single_instance_refused', 'the SGO lease is not held');
    }
    return this.state;
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work);
    this.tail = run.catch(() => undefined);
    return run;
  }
}

/**
 * The only way to send an SGO request. Returns the settle callback; call it with
 * the real object count once known, and leave it uncalled when the outcome is
 * unknown. The real network without a budget is refused, so operator scripts
 * cannot spend outside the limit. An injected test or replay fetch is exempt.
 */
export async function authorizeSgoRequest(input: {
  budget: SgoUsageBudget | undefined;
  fetchImpl: typeof fetch;
  objects: number;
  /** Present for event pages, which may wait for the minute to free. */
  pace?: { signal?: AbortSignal | undefined };
}): Promise<(actualObjects: number) => void> {
  const { budget } = input;
  if (!budget) {
    if (input.fetchImpl === globalThis.fetch) {
      throw new SgoBudgetError(
        'budget_missing',
        'refusing a live SGO request without a usage budget',
      );
    }
    return () => undefined;
  }
  const reservation = await budget.reserve(input.objects, input.pace);
  return (actualObjects) => budget.settle(reservation, actualObjects);
}

/**
 * Wraps a fetch to record whether a request was really sent. If our own budget
 * refuses, fails or is slow, nothing reaches SGO, so the outcome says nothing about
 * SGO and must not count towards an `usage_unreadable` stop.
 */
export function trackSent(fetchImpl: typeof fetch): { fetchImpl: typeof fetch; sent: () => boolean } {
  let sent = false;
  return {
    fetchImpl: (input, init) => {
      sent = true;
      return fetchImpl(input, init);
    },
    sent: () => sent,
  };
}

export interface SgoSession<TSelection> {
  status: 'ready' | 'stopped' | 'refused';
  selection: TSelection | null;
  reason: string | null;
}

/**
 * Startup order: lease, then recorded stop, then budget, and only then a key
 * probe. A resident daemon waits; a finite run refuses instead.
 */
export async function openSgoSession<
  TSelection extends {
    active: unknown;
    probes?: ReadonlyArray<{ notSent?: boolean; reason?: string }>;
  },
>(input: {
  budget: SgoUsageBudget;
  resolveKey: () => Promise<TSelection>;
  waitMs: number;
  resident: boolean;
  sleep?: (ms: number) => Promise<void>;
  onWait?: (reason: string) => void;
}): Promise<SgoSession<TSelection>> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (;;) {
    let waitMs = input.waitMs;
    let gate = await input.budget.gate();
    if (gate.action === 'run') {
      const selection = await input.resolveKey();
      if (selection.active) {
        return { status: 'ready', selection, reason: null };
      }
      const notSent = selection.probes?.find((probe) => probe.notSent);
      if (notSent) {
        // At least one key was never tried, so "no working key" is not established.
        // Wait for an empty minute, or the first key keeps taking the last one's place.
        waitMs = Math.max(waitMs, SGO_MINUTE_CLEAR_MS);
        gate = {
          action: 'pause',
          reason: `an SGO key probe was not sent: ${notSent.reason ?? 'unknown'}`,
        };
      } else {
        try {
          gate = await input.budget.recordAccountUsage(null);
        } catch (error) {
          gate = { action: 'not-held', reason: describe(error) };
        }
      }
    }
    const reason = gate.action === 'run' ? 'SGO session not ready' : gate.reason;
    if (gate.action === 'stopped') {
      return { status: 'stopped', selection: null, reason };
    }
    if (!input.resident) {
      return { status: 'refused', selection: null, reason };
    }
    input.onWait?.(reason);
    await sleep(waitMs);
  }
}

// ── Account usage ────────────────────────────────────────────────────────────

type SgoAccountVerdict =
  | { status: 'ok' }
  | { status: 'unreadable' | 'limit_mismatch' | 'usage_fraction'; detail: string };

/**
 * SGO's docs show two spellings of the same reading: `maxRequestsPerInterval` on the
 * rate-limiting page and `max-requests` on the endpoint page. Which one the live API
 * sends is unconfirmed, so both are read. Anything else is unreadable.
 */
const REQUEST_FIELDS = {
  max: ['maxRequestsPerInterval', 'max-requests'],
  used: ['currentIntervalRequests', 'current-requests'],
};
const OBJECT_FIELDS = {
  max: ['maxEntitiesPerInterval', 'max-entities'],
  used: ['currentIntervalEntities', 'current-entities'],
};

export function evaluateSgoAccountUsage(
  raw: unknown,
  policy: SgoUsagePolicy,
): SgoAccountVerdict {
  const body = asRecord(raw);
  const limits = asRecord(body?.rateLimits) ?? asRecord(asRecord(body?.data)?.rateLimits);
  if (!limits) {
    return { status: 'unreadable', detail: 'no rateLimits object' };
  }
  const { account } = policy;
  const checks = [
    { window: 'per-minute', kind: 'requests', fields: REQUEST_FIELDS, configured: account.requestsPerMinute },
    { window: 'per-hour', kind: 'requests', fields: REQUEST_FIELDS, configured: account.requestsPerHour },
    { window: 'per-day', kind: 'requests', fields: REQUEST_FIELDS, configured: account.requestsPerDay },
    { window: 'per-hour', kind: 'objects', fields: OBJECT_FIELDS, configured: account.objectsPerHour },
    { window: 'per-day', kind: 'objects', fields: OBJECT_FIELDS, configured: account.objectsPerDay },
    { window: 'per-month', kind: 'objects', fields: OBJECT_FIELDS, configured: account.objectsPerMonth },
  ];
  let passed: string | null = null;
  let mismatch: string | null = null;
  for (const { window, kind, fields, configured } of checks) {
    const name = `${window} ${kind}`;
    const values = asRecord(limits[window]);
    const rawMax = pick(values, fields.max);
    if (rawMax === 'unlimited') {
      // Our own configured limit still applies. SGO shows no counter here.
      continue;
    }
    const max = readCount(rawMax);
    const used = readCount(pick(values, fields.used));
    if (max === null || used === null) {
      return { status: 'unreadable', detail: `${name}: limit or usage missing or not a count` };
    }
    if (configured === null || max < configured) {
      mismatch ??= `${name}: the account allows ${max}, the configured limit is ${configured ?? 'unlimited'}`;
    }
    // The minute resets by itself and is paced, so it never becomes a recorded stop.
    if (window !== 'per-minute' && used >= max * policy.stopFraction) {
      passed ??= `${name}: ${used} of ${max} used, stop fraction ${policy.stopFraction}`;
    }
  }
  if (mismatch) {
    return { status: 'limit_mismatch', detail: mismatch };
  }
  return passed ? { status: 'usage_fraction', detail: passed } : { status: 'ok' };
}

function pick(values: Record<string, unknown> | undefined, names: string[]): unknown {
  return names.map((name) => values?.[name]).find((value) => value !== undefined);
}

function readCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

// ── Rolling counts ───────────────────────────────────────────────────────────

type Usage = SgoBudgetState['usage'];

function mapUsage(
  fn: (name: SeriesName) => SgoUsageBucket[],
): Usage {
  return Object.fromEntries(SERIES_NAMES.map((name) => [name, fn(name)])) as Usage;
}

function addUsage(usage: Usage, at: number, requests: number, objects: number): Usage {
  return mapUsage((name) => {
    const start = Math.floor(at / SERIES[name].size) * SERIES[name].size;
    const buckets = usage[name];
    const found = buckets.find((bucket) => bucket[0] === start);
    if (!found) {
      // A correction for a bucket already pruned has nothing left to correct.
      return requests === 0 ? buckets : [...buckets, [start, requests, objects]];
    }
    return buckets.map((bucket) =>
      bucket === found
        ? [start, bucket[1] + requests, Math.max(0, bucket[2] + objects)]
        : bucket,
    );
  });
}

function mergeSettlements(committed: Usage, before: Usage, after: Usage): Usage {
  return mapUsage((name) =>
    committed[name].map((bucket) => {
      const was = before[name].find((entry) => entry[0] === bucket[0])?.[2] ?? 0;
      const is = after[name].find((entry) => entry[0] === bucket[0])?.[2] ?? was;
      return [bucket[0], bucket[1], Math.max(0, bucket[2] + is - was)];
    }),
  );
}

function live(bucket: SgoUsageBucket, series: { size: number; window: number }, at: number) {
  return bucket[0] + series.size > at - series.window;
}

function pruneUsage(usage: Usage, at: number): Usage {
  return mapUsage((name) => usage[name].filter((bucket) => live(bucket, SERIES[name], at)));
}

function total(
  buckets: SgoUsageBucket[],
  series: { size: number; window: number },
  at: number,
) {
  let requests = 0;
  let objects = 0;
  for (const bucket of buckets) {
    if (live(bucket, series, at)) {
      requests += bucket[1];
      objects += bucket[2];
    }
  }
  return { requests, objects };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
