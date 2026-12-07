import test from 'node:test';
import assert from 'node:assert/strict';
import { selectProductionBaseline, type DeployRun } from './production-baseline.js';

const sha = (c: string) => c.repeat(40);
const run = (id: number, c: string, at: string, conclusion: string | null = 'success'): DeployRun =>
  ({ id, head_sha: sha(c), created_at: at, conclusion, html_url: `https://example.test/runs/${id}` });

test('picks the newest run whose run and Promote production job both succeeded', () => {
  const runs = [run(1, 'a', '2026-11-21T00:00:00Z'), run(2, 'b', '2026-12-05T00:00:00Z'), run(3, 'c', '2026-12-06T00:00:00Z')];
  const promote = new Map([[1, 'success'], [2, 'success'], [3, 'skipped']]);
  const b = selectProductionBaseline(runs, (id) => promote.get(id) ?? null);
  assert.equal(b?.sha, sha('b'));
  assert.equal(b?.run_id, 2);
});

test('a run whose promotion succeeded but whose run failed is not trusted', () => {
  const runs = [run(1, 'a', '2026-11-21T00:00:00Z'), run(2, 'b', '2026-12-05T00:00:00Z', 'failure')];
  assert.equal(selectProductionBaseline(runs, () => 'success')?.sha, sha('a'));
});

test('no qualifying run yields null, which the CLI turns into a failure', () => {
  assert.equal(selectProductionBaseline([run(1, 'a', '2026-12-05T00:00:00Z')], () => 'skipped'), null);
  assert.equal(selectProductionBaseline([], () => 'success'), null);
});
