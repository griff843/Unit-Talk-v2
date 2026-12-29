import {
  createDatabaseClientFromConnection,
  type DatabaseConnectionConfig,
} from '@unit-talk/db';
import type {
  SgoBudgetState,
  SgoBudgetStop,
  SgoBudgetStore,
} from './sgo-usage-budget.js';

export const SGO_BUDGET_ROW_KEY = 'ingestor.sgo_budget:v1';
export const SGO_BUDGET_RUN_TYPE = 'ingestor.sgo_budget';
export const SGO_BUDGET_STOP_RUN_TYPE = 'ingestor.budget_stop';

const UNIQUE_VIOLATION = '23505';

/** Longest wait for one budget-row call. Past it the request is cancelled and the cycle is skipped. */
export const SGO_BUDGET_STORE_TIMEOUT_MS = 10_000;

/**
 * Keeps the SGO budget in one `system_runs` row. No schema change: the unique
 * index on `idempotency_key` makes `create` exclusive, and filtering the update
 * on the stored revision makes `compareAndSwap` atomic.
 *
 * `started_at` is refreshed on every write because warehouse retention deletes
 * `system_runs` rows by that column.
 *
 * Every call has a deadline. A write cut off by it may still have been stored, so it
 * throws, and the budget reloads the row before it trusts any figure.
 */
export function createDatabaseSgoBudgetStore(
  connection: DatabaseConnectionConfig,
  timeoutMs: number = SGO_BUDGET_STORE_TIMEOUT_MS,
): SgoBudgetStore {
  const client = createDatabaseClientFromConnection(connection);
  const deadline = () => AbortSignal.timeout(timeoutMs);

  const row = (state: SgoBudgetState) => {
    const at = new Date().toISOString();
    return {
      run_type: SGO_BUDGET_RUN_TYPE,
      // Not 'running': health checks read old running rows as stuck.
      status: 'succeeded',
      actor: 'ingestor',
      started_at: at,
      finished_at: at,
      details: JSON.parse(JSON.stringify(state)),
    };
  };

  return {
    async load() {
      const { data, error } = await client
        .from('system_runs')
        .select('details')
        .eq('idempotency_key', SGO_BUDGET_ROW_KEY)
        .abortSignal(deadline())
        .maybeSingle();
      if (error) {
        throw new Error(`SGO budget row could not be read: ${error.message}`);
      }
      return data ? parseState(data.details) : null;
    },

    async create(state) {
      const { error } = await client
        .from('system_runs')
        .insert({ ...row(state), idempotency_key: SGO_BUDGET_ROW_KEY })
        .abortSignal(deadline());
      if (error && error.code === UNIQUE_VIOLATION) {
        return false;
      }
      if (error) {
        throw new Error(`SGO budget row could not be created: ${error.message}`);
      }
      return true;
    },

    async compareAndSwap(expectedRevision, next) {
      const { data, error } = await client
        .from('system_runs')
        .update(row(next))
        .eq('idempotency_key', SGO_BUDGET_ROW_KEY)
        .eq('details->>revision', String(expectedRevision))
        .select('id')
        .abortSignal(deadline());
      if (error) {
        throw new Error(`SGO budget row could not be written: ${error.message}`);
      }
      return (data ?? []).length === 1;
    },

    async recordStop(stop: SgoBudgetStop) {
      const { error } = await client.from('system_runs').insert({
        run_type: SGO_BUDGET_STOP_RUN_TYPE,
        status: 'failed',
        actor: 'ingestor',
        finished_at: stop.at,
        details: { ...stop },
        idempotency_key: `${SGO_BUDGET_STOP_RUN_TYPE}:${stop.id}`,
      }).abortSignal(deadline());
      if (error) {
        throw new Error(`SGO budget stop could not be recorded: ${error.message}`);
      }
    },
  };
}

/**
 * Reads the database size through `public.ingest_database_bytes()`. Until the migration
 * that adds the function is applied, every read fails and the storage stop holds.
 * A read that passes its deadline is cancelled, like the budget-row calls.
 */
export function createDatabaseSizeReader(
  connection: DatabaseConnectionConfig,
  timeoutMs: number = SGO_BUDGET_STORE_TIMEOUT_MS,
): () => Promise<unknown> {
  // The generated types gain the function with its migration.
  const client = createDatabaseClientFromConnection(connection) as unknown as {
    rpc(name: string): {
      abortSignal(
        signal: AbortSignal,
      ): PromiseLike<{ data: unknown; error: { message: string } | null }>;
    };
  };
  return async () => {
    const { data, error } = await client
      .rpc('ingest_database_bytes')
      .abortSignal(AbortSignal.timeout(timeoutMs));
    if (error) {
      throw new Error(error.message);
    }
    return data;
  };
}

/** A row we cannot understand is an error, never an empty budget. */
export function parseState(value: unknown): SgoBudgetState {
  const state = value as Partial<SgoBudgetState> | null;
  const usage = state?.usage;
  const bucketsOk = (buckets: unknown) =>
    Array.isArray(buckets) &&
    buckets.every(
      (bucket) =>
        Array.isArray(bucket) &&
        bucket.length === 3 &&
        bucket.every((entry) => typeof entry === 'number' && Number.isFinite(entry)),
    );
  const isCount = (entry: unknown) => Number.isSafeInteger(entry) && (entry as number) >= 0;
  // Absent in rows written before WORK-2026121518. Present but wrong is still an error.
  const addedFieldsOk = () => {
    const storage = state?.storage;
    return (
      [undefined, 'throttled', 'refused', 'outage'].includes(state?.blockedBy) &&
      (state?.refusalCount === undefined || isCount(state.refusalCount)) &&
      (state?.outageCount === undefined || isCount(state.outageCount)) &&
      (storage === undefined ||
        (storage !== null &&
          isCount(storage.unreadableCount) &&
          Array.isArray(storage.readings) &&
          storage.readings.every(
            (reading) => Array.isArray(reading) && reading.length === 2 && reading.every(isCount),
          )))
    );
  };
  if (
    !state ||
    !addedFieldsOk() ||
    state.version !== 1 ||
    !Number.isSafeInteger(state.revision) ||
    typeof state.owner !== 'string' ||
    typeof state.leaseExpiresAt !== 'number' ||
    typeof state.unreadableUsageCount !== 'number' ||
    typeof state.blockedUntil !== 'number' ||
    state.stop === undefined ||
    !usage ||
    !bucketsOk(usage.tenSecond) ||
    !bucketsOk(usage.fiveMinute) ||
    !bucketsOk(usage.hour) ||
    !bucketsOk(usage.day)
  ) {
    throw new Error('SGO budget row is malformed');
  }
  return state as SgoBudgetState;
}
