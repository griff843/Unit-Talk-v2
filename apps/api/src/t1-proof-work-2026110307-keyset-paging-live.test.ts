/** Staging-ci only: full population reads and run-owned microsecond fixtures. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseRepositoryBundle,
  createDatabaseClientFromConnection,
  createServiceRoleDatabaseConnectionConfig,
  applyOrderedPageCursor,
  readAllOrderedPages,
} from '@unit-talk/db';
import { processSubmission } from './submission-service.js';
import { isPagingDriftError, observeStablePopulation } from './stable-population-observation.js';
// WORK-2026120501: the helper's drift/regression tests run wherever this proof
// runs (the staging DB proof job, on every PR), without a package.json change.
import './stable-population-observation.test.js';

const fixtureRun = process.env['CI_FIXTURE_RUN_ID'];
const skip = !fixtureRun ? 'requires staging-ci CI_SUPABASE_* credentials and CI_FIXTURE_RUN_ID; writable proof deferred locally' : false;

test('WORK0307 staging: complete readers and duplicate timestamp boundary mutations', { skip, timeout: 900_000 }, async t => {
  const environment = loadEnvironment();
  const url = environment.SUPABASE_URL ?? '';
  const key = environment.SUPABASE_SERVICE_ROLE_KEY ?? '';
  assert.equal(process.env['CI'], 'true');
  assert.equal(new URL(url).protocol, 'https:');
  assert.equal(new URL(url).hostname, 'xskgrzbteyqdufktjrjx.supabase.co');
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
