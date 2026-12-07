import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

type Job = { environment?: unknown; concurrency?: unknown; needs?: unknown; steps?: Array<{ run?: string; with?: Record<string, unknown> }> };
const SOURCE = readFileSync('.github/workflows/ephemeral-db-proof.yml', 'utf8');
const doc = parse(SOURCE) as { jobs: Record<string, Job> };
const CI = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as { jobs: Record<string, Job> };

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

test('the required verify depends on the throwaway-DB producer, not on staging', () => {
  const verify = CI.jobs['verify'];
  assert.equal(verify?.needs, 'ephemeral-db-proof');
  const runs = JSON.stringify(verify?.steps ?? []);
  assert.match(runs, /needs\.ephemeral-db-proof\.result/, 'verify asserts the producer result itself (if: always())');
  assert.match(runs, /ephemeral-proof\.ts verify-receipt/);
  assert.match(runs, /ephemeral-db-proof-receipt-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
});

test('the required throwaway-DB producer holds no credential and enforces the gap list', () => {
  const producer = CI.jobs['ephemeral-db-proof'];
  assert.ok(producer);
  assert.equal(producer.environment, undefined);
  const runs = (producer.steps ?? []).map((s) => s.run ?? '').join('\n');
  assert.doesNotMatch(JSON.stringify(producer), /secrets\./u);
  assert.match(runs, /suites[\s\\]+--label required[\s\S]*--strict[\s\S]*--gaps scripts\/ci\/ephemeral-db\/coverage-gaps\.json/);
  assert.ok(runs.indexOf('ephemeral-proof.ts assert') < runs.indexOf('ephemeral-proof.ts seed'));
});

test('the staging proof is advisory: no required job depends on it', () => {
  for (const [id, job] of Object.entries(CI.jobs)) {
    const needs = Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
    assert.ok(!needs.includes('staging-db-proof'), `${id} must not depend on the advisory staging proof`);
  }
});

test('every Supabase CLI install is pinned (an unpinned "latest" lookup hits the GitHub API rate limit)', () => {
  const CI_SOURCE = readFileSync('.github/workflows/ci.yml', 'utf8');
  for (const [name, text] of [['ephemeral-db-proof.yml', SOURCE], ['ci.yml', CI_SOURCE]] as const) {
    const uses = text.match(/supabase\/setup-cli@\S+\s+with:\s+version:\s*(\S+)/gu) ?? [];
    assert.ok(uses.length > 0, `${name} must install the Supabase CLI`);
    assert.equal(uses.length, (text.match(/supabase\/setup-cli@/gu) ?? []).length, `${name}: every setup-cli step sets a version`);
    for (const u of uses) assert.match(u, /version:\s*\d+\.\d+\.\d+$/u, `${name}: ${u} must pin an exact version`);
  }
});
