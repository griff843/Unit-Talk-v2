/**
 * WORK-2026120501. Stable-window observation for staging proofs that read a
 * whole shared population (for example "every validated pick").
 *
 * Shared staging has writers this proof does not control: other CI jobs that
 * are not in the `staging-ci-db` group, operator laptops running lanes, and
 * the staging runtime. A population-wide completeness proof compares a reader
 * against an independent exact count. If the population moves during the read,
 * the oracle itself is unreliable, so neither a pass nor a fail would mean
 * anything about the reader.
 *
 * This helper therefore re-observes only when it has evidence that the
 * population moved: the exact count before and after the read differ, or the
 * reader itself failed closed with its own drift error. It never retries a
 * stable observation, and it never inspects the reader's result. The caller
 * asserts on the returned stable window, so a reader that drops, duplicates or
 * truncates rows still fails on the first stable attempt. If drift persists
 * on every attempt, the helper throws; it never falls back to a pass.
 */

export interface StablePopulationAttempt {
  readonly attempt: number;
  readonly before: number;
  readonly after: number | null;
  readonly readerDrift: string | null;
}

export interface StablePopulationObservation<T> {
  /** Exact population count, equal before and after the stable read. */
  readonly count: number;
  readonly result: T;
  /** 1-based attempt that produced the stable window. */
  readonly attempts: number;
  /** Drifted attempts that were discarded, for the proof diagnostic. */
  readonly discarded: readonly StablePopulationAttempt[];
}

export interface StablePopulationOptions<T> {
  readonly label: string;
  /** Independent exact count of the population the reader claims to return. */
  readonly count: () => Promise<number>;
  /** The reader (and any dependent reads) under proof. */
  readonly read: () => Promise<T>;
  /**
   * True only for the reader's own fail-closed signal that membership moved
   * while it paged. Any other error propagates immediately.
   */
  readonly isReaderDrift?: (error: unknown) => boolean;
  readonly maxAttempts?: number;
  readonly backoffMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export class PersistentPopulationDriftError extends Error {
  constructor(
    readonly label: string,
    readonly attemptsLog: readonly StablePopulationAttempt[],
  ) {
    super(
      `${label}: external population drift on all ${attemptsLog.length} attempts; ` +
        `no stable window to prove against (${JSON.stringify(attemptsLog)})`,
    );
    this.name = 'PersistentPopulationDriftError';
  }
}

/** Matches the drift errors `listByLifecycleStates` raises when it fails closed. */
export function isPagingDriftError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /population (count|membership) changed while paging/u.test(error.message)
  );
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function observeStablePopulation<T>(
  options: StablePopulationOptions<T>,
): Promise<StablePopulationObservation<T>> {
  const maxAttempts = options.maxAttempts ?? 4;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`${options.label}: maxAttempts must be a positive integer`);
  }
  const backoffMs = options.backoffMs ?? 5_000;
  const sleep = options.sleep ?? defaultSleep;
  const isReaderDrift = options.isReaderDrift ?? (() => false);
  const discarded: StablePopulationAttempt[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await sleep(backoffMs * (attempt - 1));
    const before = await options.count();
    let result: T;
    try {
      result = await options.read();
    } catch (error) {
      if (!isReaderDrift(error)) throw error;
      discarded.push({
        attempt,
        before,
        after: null,
        readerDrift: (error as Error).message,
      });
      continue;
    }
    const after = await options.count();
    if (after === before) {
      return { count: after, result, attempts: attempt, discarded };
    }
    discarded.push({ attempt, before, after, readerDrift: null });
  }
  throw new PersistentPopulationDriftError(options.label, discarded);
}
