import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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

test('both suite legs are regression-gated by the committed baseline', () => {
  for (const id of ['fresh', 'upgrade']) {
    const runs = (doc.jobs[id]?.steps ?? []).map((s) => s.run ?? '').join('\n');
    assert.match(runs, /ephemeral-proof\.ts suites[^\n]*--gate scripts\/ci\/ephemeral-db\/baseline\.json/u, `${id} must pass --gate`);
  }
});

test('the upgrade leg starts from the production deployment SHA, not a release tag or the PR base', () => {
  const runs = (doc.jobs['upgrade']?.steps ?? []).map((s) => s.run ?? '').join('\n');
  assert.match(runs, /production-baseline\.ts --out \.out\/ephemeral\/upgrade-baseline\.json/u);
  assert.doesNotMatch(runs, /release-\*/u);
  assert.match(runs, /already-released migrations were edited/u);
  assert.match(runs, /supabase migration up --local/u);
  const ifs = (doc.jobs['upgrade']?.steps ?? []).map((s) => (s as { if?: string }).if ?? '');
  assert.ok(!ifs.some((c) => c.includes('steps.diff.outputs.added')), 'the upgrade leg must run even when no migration changed');
});

test('the Supabase CLI is pinned, never resolved as "latest" through the rate-limited API', () => {
  assert.doesNotMatch(SOURCE, /version: latest/u);
});

test('the cancellation drill job proves a failing bounded cleanup turns it red', () => {
  const steps = doc.jobs['cancel-drill']?.steps ?? [];
  const mutation = steps.find((st) => /EPHEMERAL_RUN_CLEANUP_CMD/u.test(JSON.stringify(st)));
  assert.ok(mutation, 'cancel-drill must run the failing-cleanup negative control');
  assert.match(mutation?.run ?? '', /exited 0 although bounded cleanup failed/u);
});

test('the cancellation job runs the bounded provider-offer cleanup proof directly', () => {
  const steps = doc.jobs['cancel-drill']?.steps ?? [];
  const proof = steps.find((step) => /ephemeral-proof\.ts offer-cleanup-drill/u.test(step.run ?? ''));
  assert.ok(proof, 'the cleanup proof must run before advisory CI can pass');
  assert.equal((proof as { continueOnError?: unknown; 'continue-on-error'?: unknown })['continue-on-error'], undefined);
});

test('the upgrade leg asserts population fail-closed and a negative control proves it refuses an empty DB', () => {
  const up = (doc.jobs['upgrade']?.steps ?? []).map((s) => s.run ?? '').join('\n');
  assert.match(up, /population-assert/u);
  assert.doesNotMatch(up, /\|\| echo "populate:/u, 'population failures must be recorded, not swallowed');
  const mut = (doc.jobs['upgrade-mutation-check']?.steps ?? []).map((s) => s.run ?? '').join('\n');
  for (const label of ['unpopulated-db', 'missing-inventory', 'empty-inventory', 'no-inventory-flag']) {
    assert.match(mut, new RegExp(`refuse ${label} `, 'u'), `negative control ${label} must run`);
  }
  assert.match(up, /--production-suites \.out\/ephemeral\/production-suites\.txt/u);
});

test('population records a pass only when tests ran and none skipped, failed or were cancelled', () => {
  const up = (doc.jobs['upgrade']?.steps ?? []).map((s) => s.run ?? '').join('\n');
  assert.match(up, /"\$\{tests:-0\}" -gt 0/u, 'a population run with no tests must not count as pass');
  assert.match(up, /"\$\{skipped:-0\}" -eq 0/u, 'a population run with skipped tests must not count as pass');
  assert.match(up, /"\$\{passed:-0\}" -eq "\$\{tests:-0\}"/u, 'every population test must pass');
  assert.doesNotMatch(up, /tsx --test "\$f" >\/dev\/null 2>&1; then/u, 'the exit status alone must not decide a population pass');
});

test('a deployment stops first of all when its exact commit has no passing database proof', () => {
  const deploy = parse(readFileSync('.github/workflows/deploy.yml', 'utf8')) as {
    jobs: Record<string, { needs?: string | string[]; permissions?: Record<string, string>; steps: Array<{ name?: string; run?: string }> }>;
  };
  const verify = deploy.jobs['verify']!;
  const at = verify.steps.findIndex((step) => step.name === 'Require the database checks on this commit');
  assert.equal(at, 1, 'only the checkout comes before it');
  assert.deepEqual(verify.permissions, { contents: 'read', actions: 'read' });
  for (const [id, job] of Object.entries(deploy.jobs)) {
    if (id !== 'verify') assert.ok(job.needs, `${id} must wait for an earlier job`);
  }
  const bin = mkdtempSync(path.join(tmpdir(), 'deploy-gate-'));
  try {
    const run = (gh: string) => {
      writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\n${gh}\n`, { mode: 0o755 });
      return spawnSync('bash', ['-c', verify.steps[at]!.run!], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env['PATH']}`, GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'abc123' },
      });
    };
    const asked = 'case "$2" in repos/o/r/actions/workflows/ephemeral-db-proof.yml/runs\\?head_sha=abc123\\&status=success\\&*) echo 1;; *) echo 0;; esac';
    assert.equal(run(asked).status, 0);
    for (const gh of ['echo 0', 'echo null', 'exit 0', 'echo 1; exit 1']) assert.notEqual(run(gh).status, 0, gh);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
