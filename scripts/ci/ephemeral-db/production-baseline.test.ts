import test from 'node:test';
import assert from 'node:assert/strict';
import { selectProductionBaseline, type DeployRun, type PromoteJob } from './production-baseline.js';

const sha = (c: string) => c.repeat(40);
const run = (id: number, c: string, at: string, conclusion: string | null = 'success'): DeployRun =>
  ({ id, head_sha: sha(c), created_at: at, conclusion, html_url: `https://example.test/runs/${id}` });
const ok = (completed_at: string): PromoteJob => ({ conclusion: 'success', completed_at });

test('picks the run whose Promote production job completed most recently', () => {
  const runs = [run(1, 'a', '2026-11-21T00:00:00Z'), run(2, 'b', '2026-12-05T00:00:00Z'), run(3, 'c', '2026-12-06T00:00:00Z')];
  const promote = new Map<number, PromoteJob>([[1, ok('2026-11-21T00:10:00Z')], [2, ok('2026-12-05T00:10:00Z')], [3, { conclusion: 'skipped', completed_at: '2026-12-06T00:10:00Z' }]]);
  const b = selectProductionBaseline(runs, (id) => promote.get(id) ?? null);
  assert.equal(b?.sha, sha('b'));
  assert.equal(b?.run_id, 2);
  assert.equal(b?.promoted_at, '2026-12-05T00:10:00Z');
});

test('an older run re-run after a newer promotion wins: ordering is by promotion time, not run creation (Codex 4833953228)', () => {
  const runs = [run(2, 'b', '2026-12-05T00:00:00Z'), run(1, 'a', '2026-11-21T00:00:00Z')];
  const promote = new Map<number, PromoteJob>([[2, ok('2026-12-05T00:10:00Z')], [1, ok('2026-12-07T09:00:00Z')]]);
  const b = selectProductionBaseline(runs, (id) => promote.get(id) ?? null);
  assert.equal(b?.sha, sha('a'));
  assert.equal(b?.run_id, 1);
  assert.equal(b?.run_created_at, '2026-11-21T00:00:00Z');
  assert.equal(b?.promoted_at, '2026-12-07T09:00:00Z');
});

test('a run whose promotion succeeded but whose run failed is not trusted', () => {
  const runs = [run(1, 'a', '2026-11-21T00:00:00Z'), run(2, 'b', '2026-12-05T00:00:00Z', 'failure')];
  const promote = new Map<number, PromoteJob>([[1, ok('2026-11-21T00:10:00Z')], [2, ok('2026-12-05T00:10:00Z')]]);
  assert.equal(selectProductionBaseline(runs, (id) => promote.get(id) ?? null)?.sha, sha('a'));
});

test('a successful promotion with no completion time cannot be ordered and is skipped', () => {
  const runs = [run(1, 'a', '2026-11-21T00:00:00Z'), run(2, 'b', '2026-12-05T00:00:00Z')];
  const promote = new Map<number, PromoteJob>([[1, ok('2026-11-21T00:10:00Z')], [2, { conclusion: 'success', completed_at: null }]]);
  assert.equal(selectProductionBaseline(runs, (id) => promote.get(id) ?? null)?.sha, sha('a'));
});

test('no qualifying run yields null, which the CLI turns into a failure', () => {
  assert.equal(selectProductionBaseline([run(1, 'a', '2026-12-05T00:00:00Z')], () => ({ conclusion: 'skipped', completed_at: '2026-12-05T00:10:00Z' })), null);
  assert.equal(selectProductionBaseline([run(1, 'a', '2026-12-05T00:00:00Z')], () => null), null);
  assert.equal(selectProductionBaseline([], () => ok('2026-12-05T00:10:00Z')), null);
});
