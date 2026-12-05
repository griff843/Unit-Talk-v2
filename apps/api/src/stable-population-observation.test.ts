/**
 * WORK-2026120501. Proves the stable-window helper used by the population-wide
 * staging proofs (WORK0307 keyset paging, WORK-2026101401 performance readers):
 *   - unrelated writes that move the population during a read do not fail the
 *     proof; the observation is repeated until a stable window exists;
 *   - a real reader regression (truncation, dropped rows, duplicates, any
 *     non-drift error) still fails on the first stable attempt;
 *   - drift that never settles fails closed instead of passing.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PersistentPopulationDriftError,
  isPagingDriftError,
  observeStablePopulation,
} from './stable-population-observation.js';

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
