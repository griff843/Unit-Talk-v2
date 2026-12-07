import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const SOURCE = readFileSync('.github/workflows/ephemeral-db-proof.yml', 'utf8');
const doc = parse(SOURCE) as { jobs: Record<string, { environment?: unknown; concurrency?: unknown; steps?: Array<{ run?: string }> }> };

test('ephemeral workflow holds no credential and binds no environment', () => {
  assert.doesNotMatch(SOURCE, /secrets\./u, 'no secret of any kind may be referenced');
  for (const [id, job] of Object.entries(doc.jobs)) {
    assert.equal(job.environment, undefined, `${id} must not bind an environment`);
  }
});

test('ephemeral workflow never joins the shared staging mutex', () => {
  assert.doesNotMatch(SOURCE, /staging-ci-db/u);
});

test('every job that touches a database asserts the loopback target before seeding or running suites', () => {
  for (const [id, job] of Object.entries(doc.jobs)) {
    const runs = (job.steps ?? []).map((s) => s.run ?? '').join('\n');
    if (!/ephemeral-proof\.ts (seed|suites|cancel-drill)/u.test(runs)) continue;
    const assertAt = runs.indexOf('ephemeral-proof.ts assert');
    assert.ok(assertAt >= 0, `${id} must run the loopback assert`);
    for (const cmd of ['seed', 'suites', 'cancel-drill']) {
      const at = runs.indexOf(`ephemeral-proof.ts ${cmd}`);
      if (at >= 0) assert.ok(assertAt < at, `${id}: assert must precede ${cmd}`);
    }
  }
});
