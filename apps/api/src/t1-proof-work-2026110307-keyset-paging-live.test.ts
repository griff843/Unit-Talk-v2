/** Staging-ci only: full population reads and run-owned microsecond fixtures. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { loadEnvironment } from '@unit-talk/config';
import {
  applyOrderedPageCursor,
  createDatabaseClientFromConnection,
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  isApprovedLiveProofTarget,
  readAllOrderedPages,
} from '@unit-talk/db';
import { processSubmission } from './submission-service.js';
import {
  PersistentPopulationDriftError,
  isPagingDriftError,
  observeStablePopulation,
} from './stable-population-observation.js';

const fixtureRun = process.env['CI_FIXTURE_RUN_ID'];
const skip = !fixtureRun ? 'requires staging-ci CI_SUPABASE_* credentials and CI_FIXTURE_RUN_ID; writable proof deferred locally' : false;

test('WORK0307 staging: complete readers and duplicate timestamp boundary mutations', { skip, timeout: 900_000 }, async t => {
  const environment = loadEnvironment();
  const url = environment.SUPABASE_URL ?? '';
  const key = environment.SUPABASE_SERVICE_ROLE_KEY ?? '';
  assert.equal(process.env['CI'], 'true');
  assert.ok(isApprovedLiveProofTarget(url, process.env), 'refusing any target other than approved staging or an opted-in disposable database');
  assert.ok(key);
  const client = createDatabaseClientFromConnection(createServiceRoleDatabaseConnectionConfig(environment));
  const repositories = createDatabaseRepositoryBundle(createServiceRoleDatabaseConnectionConfig(environment));
  const namespace = `work0307-${fixtureRun}-${randomUUID()}`;

  for (const [label, states, trackOnly] of [
    ['settled-voided', ['settled', 'voided'], false],
    ['track-only-validated', ['validated'], true],
    ['validated', ['validated'], false],
  ] as const) {
    const countPopulation = async () => {
      let countQuery = client.from('picks').select('id', { count: 'exact', head: true }).in('status', [...states]);
      if (trackOnly) countQuery = countQuery.eq('metadata->>distributionMode', 'track-only');
      const counted = await countQuery;
      assert.equal(counted.error, null);
      assert.ok(typeof counted.count === 'number', `${label}: exact count must be present`);
      return counted.count;
    };
    // A statement timeout on any constituent query is an error and fails here.
    assert.equal(typeof repositories.picks.listTrackOnlyByLifecycleState, 'function');
    let elapsedMs = 0;
    // WORK-2026120501: shared staging has writers outside this run. Only an
    // observed count drift (or the reader's own fail-closed paging drift) is
    // re-observed; completeness is asserted on the stable window, so a reader
    // regression still fails on the first stable attempt.
    const observation = await observeStablePopulation({
      label,
      count: countPopulation,
      read: async () => {
        const started = performance.now();
        const rows = trackOnly
          ? await repositories.picks.listTrackOnlyByLifecycleState!('validated')
          : await repositories.picks.listByLifecycleStates([...states]);
        elapsedMs = performance.now() - started;
        return rows;
      },
      isReaderDrift: isPagingDriftError,
    });
    const result = observation.result;
    assert.equal(result.length, observation.count, `${label}: reader must return the complete population`);
    assert.equal(new Set(result.map(row => row.id)).size, result.length);
    t.diagnostic(JSON.stringify({ label, exactCount: observation.count, rows: result.length, elapsedMs, statementTimeoutMs: 8000,
      attempts: observation.attempts, discardedDrift: observation.discarded }));
  }

  // Submit through the canonical pipeline; only the run-owned fixture timestamps
  // are adjusted, never lifecycle state, audit history, or existing populations.
  const ids: string[] = [];
  for (let index = 0; index < 5; index++) {
    const result = await processSubmission({
      source: 'api', market: 'moneyline', selection: `${namespace}-${index}`,
      eventName: `${namespace} fixture`, odds: -110, stakeUnits: 1,
      metadata: { distributionMode: 'track-only', proof_issue: 'WORK-2026110307', proof_run: namespace },
    }, repositories);
    assert.notEqual(result.duplicate, true);
    ids.push(result.pick.id);
  }
  const timestamp = '2026-11-03T12:34:56.123456+00:00';
  const updated = await client.from('picks').update({ created_at: timestamp }).in('id', ids).select('id');
  assert.equal(updated.error, null);
  assert.equal(updated.data?.length, ids.length);
  const oracle = await client.from('picks').select('id,created_at').in('id', ids)
    .order('created_at', { ascending: true }).order('id', { ascending: true });
  assert.equal(oracle.error, null);
  assert.equal(oracle.data?.length, 5);
  assert.ok(oracle.data!.every((row: { created_at: string }) => row.created_at.includes('.123456')));

  async function boundary(mutation?: 'date' | 'no-id') {
    let calls = 0;
    const result = await readAllOrderedPages<{ id: string; created_at: string }>(async (_from, _to, cursor) => {
      assert.ok(++calls <= 4, 'non-progressing cursor (precision mutation)');
      let query = client.from('picks').select('id,created_at').in('id', ids)
        .order('created_at', { ascending: true }).order('id', { ascending: true }).limit(2);
      if (cursor) {
        // Mutations intercept the shared production helper, preserving its bound.
        const controlled = mutation === 'no-id'
          ? new Proxy(query, { get(target, property, receiver) {
            if (property === 'or') return () => target.or(`created_at.gt.${cursor.created_at}`);
            return Reflect.get(target, property, receiver);
          } }) : query;
        query = applyOrderedPageCursor(controlled, mutation === 'date'
          ? { ...cursor, created_at: new Date(cursor.created_at).toISOString() } : cursor);
      }
      return query;
    }, 2);
    assert.deepEqual(result, oracle.data);
  }
  await boundary();
  await assert.rejects(boundary('no-id'), /Expected values/);
  await assert.rejects(boundary('date'), /non-progressing cursor/);
  t.diagnostic(JSON.stringify({ namespace, fixtureIds: ids, boundaryRows: 5, pageSize: 2, timestamp,
    mutations: { noId: 'rejected', dateReserialization: 'rejected' } }));
});

// ---------------------------------------------------------------------------
// WORK-2026120501: the stable-window helper used above, proven without a
// database. These run wherever this file runs (the staging DB proof job on
// every PR), and locally with no credentials:
//   - unrelated writes that move the population during a read do not fail the
//     proof; the observation is repeated until a stable window exists;
//   - a real reader regression (truncation, duplicates, any non-drift error)
//     still fails on the first stable attempt;
//   - drift that never settles fails closed instead of passing.
// ---------------------------------------------------------------------------

/** A shared population that an unrelated writer can mutate mid-read. */
function sharedPopulation(initial: number) {
  const ids = Array.from({ length: initial }, (_, index) => `row-${index}`);
  let foreign = 0;
  return {
    ids,
    count: async () => ids.length,
    foreignInsert() {
      ids.push(`foreign-${foreign++}`);
    },
    foreignSettle() {
      ids.shift();
    },
  };
}

const noSleep = async () => {};

/** The proof's own assertion, applied to the stable window. */
function assertComplete(observation: { count: number; result: string[] }) {
  assert.equal(
    observation.result.length,
    observation.count,
    'reader must return the complete population',
  );
  assert.equal(new Set(observation.result).size, observation.result.length);
}

test('an unrelated write during the read is discarded, and the proof passes on the next stable window', async () => {
  const population = sharedPopulation(1_500);
  let reads = 0;
  const observation = await observeStablePopulation({
    label: 'validated',
    count: population.count,
    read: async () => {
      const snapshot = [...population.ids];
      // First read: another lane settles two validated picks while we page,
      // exactly the 37,743 -> 37,741 drift seen in CI job 145693876011.
      if (++reads === 1) {
        population.foreignSettle();
        population.foreignSettle();
      }
      return snapshot;
    },
    sleep: noSleep,
  });
  assertComplete(observation);
  assert.equal(observation.attempts, 2);
  assert.deepEqual(observation.discarded, [
    { attempt: 1, before: 1_500, after: 1_498, readerDrift: null },
  ]);
});

test("the reader's own fail-closed paging drift is retried, not reported as a reader defect", async () => {
  const population = sharedPopulation(10);
  let reads = 0;
  const observation = await observeStablePopulation({
    label: 'validated',
    count: population.count,
    read: async () => {
      if (++reads === 1) {
        population.foreignInsert();
        throw new Error(
          'Failed to listByLifecycleStates: population membership changed while paging',
        );
      }
      return [...population.ids];
    },
    isReaderDrift: isPagingDriftError,
    sleep: noSleep,
  });
  assertComplete(observation);
  assert.equal(observation.attempts, 2);
  assert.equal(observation.discarded[0]?.after, null);
});

test('a truncating reader still fails on a stable population (regression is not retried away)', async () => {
  const population = sharedPopulation(1_500);
  let reads = 0;
  const observation = await observeStablePopulation({
    label: 'validated',
    count: population.count,
    // Regression: the PostgREST 1,000-row cap leaks through.
    read: async () => {
      reads++;
      return population.ids.slice(0, 1_000);
    },
    sleep: noSleep,
  });
  assert.equal(reads, 1, 'a stable observation is never repeated');
  assert.throws(() => assertComplete(observation), /complete population/);
});

test('a truncating reader still fails even when unrelated writes force a retry first', async () => {
  const population = sharedPopulation(1_500);
  let reads = 0;
  const observation = await observeStablePopulation({
    label: 'validated',
    count: population.count,
    read: async () => {
      if (++reads === 1) population.foreignInsert();
      return population.ids.slice(0, 1_000);
    },
    sleep: noSleep,
  });
  assert.equal(observation.attempts, 2);
  assert.throws(() => assertComplete(observation), /complete population/);
});

test('a reader that duplicates rows across pages still fails on a stable population', async () => {
  const population = sharedPopulation(5);
  const observation = await observeStablePopulation({
    label: 'validated',
    count: population.count,
    read: async () => [...population.ids.slice(0, 4), population.ids[0]!],
    sleep: noSleep,
  });
  assert.throws(() => assertComplete(observation));
});

test('a non-drift reader error propagates immediately (a statement timeout is not drift)', async () => {
  const population = sharedPopulation(5);
  let reads = 0;
  await assert.rejects(
    observeStablePopulation({
      label: 'validated',
      count: population.count,
      read: async () => {
        reads++;
        throw new Error(
          'Failed to listByLifecycleStates: canceling statement due to statement timeout',
        );
      },
      isReaderDrift: isPagingDriftError,
      sleep: noSleep,
    }),
    /statement timeout/,
  );
  assert.equal(reads, 1);
});

test('drift that never settles fails closed after maxAttempts, never passes', async () => {
  const population = sharedPopulation(5);
  const sleeps: number[] = [];
  await assert.rejects(
    observeStablePopulation({
      label: 'validated',
      count: population.count,
      read: async () => {
        const snapshot = [...population.ids];
        population.foreignInsert();
        return snapshot;
      },
      maxAttempts: 3,
      backoffMs: 100,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof PersistentPopulationDriftError);
      assert.equal(error.attemptsLog.length, 3);
      assert.match(error.message, /external population drift on all 3 attempts/);
      return true;
    },
  );
  assert.deepEqual(sleeps, [100, 200], 'backoff grows between attempts');
});

test('a reader that always reports paging drift fails closed rather than passing', async () => {
  const population = sharedPopulation(5);
  await assert.rejects(
    observeStablePopulation({
      label: 'validated',
      count: population.count,
      read: async () => {
        throw new Error('population count changed while paging');
      },
      isReaderDrift: isPagingDriftError,
      maxAttempts: 2,
      sleep: noSleep,
    }),
    PersistentPopulationDriftError,
  );
});

test('isPagingDriftError matches only the reader drift messages', () => {
  assert.equal(
    isPagingDriftError(new Error('Failed to listByLifecycleStates: population membership changed while paging')),
    true,
  );
  assert.equal(
    isPagingDriftError(new Error('Failed to listByLifecycleStates: population count changed while paging')),
    true,
  );
  assert.equal(isPagingDriftError(new Error('canceling statement due to statement timeout')), false);
  assert.equal(isPagingDriftError('population count changed while paging'), false);
});

test('maxAttempts must be a positive integer', async () => {
  await assert.rejects(
    observeStablePopulation({
      label: 'x',
      count: async () => 0,
      read: async () => [],
      maxAttempts: 0,
    }),
    /positive integer/,
  );
});
