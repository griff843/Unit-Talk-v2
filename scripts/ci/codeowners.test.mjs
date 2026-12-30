import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import YAML from 'yaml';
import { owned } from '../../.github/scripts/independent-review.mjs';

const CODEOWNERS = readFileSync('.github/CODEOWNERS', 'utf8');
const WORKFLOWS = '.github/workflows';
const needsOwner = (path) => owned(CODEOWNERS, [path]).length === 1;

/** Why a workflow must have an owner, or nothing when it only tests a proposed change. */
function reasons(text) {
  const workflow = YAML.parse(text);
  const jobs = Object.values(workflow.jobs ?? {});
  const on = workflow.on;
  const triggers = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
  const readOnly = (permissions) =>
    !!permissions && typeof permissions === 'object' && Object.values(permissions).every((value) => value !== 'write');
  return [
    ...triggers.filter((name) => name !== 'pull_request' && name !== 'push').map((name) => `starts on ${name}`),
    ...(/\bsecrets\b/.test(JSON.stringify(workflow)) ? ['uses a secret'] : []),
    ...(jobs.some((job) => 'environment' in job) ? ['uses an environment'] : []),
    ...(jobs.some((job) => 'uses' in job) ? ['calls another workflow'] : []),
    ...(readOnly(workflow.permissions) && jobs.every((job) => !('permissions' in job) || readOnly(job.permissions))
      ? []
      : ['may write, or does not say it only reads']),
  ];
}

test('a workflow without an owner has no key, environment, write access or schedule', () => {
  const free = readdirSync(WORKFLOWS).filter((file) => !needsOwner(`${WORKFLOWS}/${file}`));
  assert.ok(free.includes('qa-fast.yml'));
  for (const file of free) assert.deepEqual(reasons(readFileSync(`${WORKFLOWS}/${file}`, 'utf8')), [], file);
});

test('each of those would be noticed', () => {
  const safe = readFileSync(`${WORKFLOWS}/qa-fast.yml`, 'utf8');
  const change = (from, to) => {
    assert.ok(safe.includes(from));
    return reasons(safe.replace(from, to));
  };
  assert.deepEqual(change('  pull_request:\n', '  schedule: []\n  pull_request:\n'), ['starts on schedule']);
  assert.deepEqual(change('  pull_request:\n', '  pull_request_target:\n'), ['starts on pull_request_target']);
  assert.deepEqual(change('contents: read', 'contents: write'), ['may write, or does not say it only reads']);
  assert.deepEqual(change('permissions:\n  contents: read\n', ''), ['may write, or does not say it only reads']);
  assert.deepEqual(change('    runs-on:', '    environment: production-monitoring\n    runs-on:'), ['uses an environment']);
  assert.deepEqual(change('    runs-on:', '    permissions: write-all\n    runs-on:'), ['may write, or does not say it only reads']);
  assert.deepEqual(change('    runs-on:', '    env:\n      KEY: ${{ secrets.ANY }}\n    runs-on:'), ['uses a secret']);
});

test('what takes effect without a deployment, and what the owner decides, needs the owner', () => {
  for (const path of [
    '.github/CODEOWNERS',
    '.github/scripts/independent-review.mjs',
    '.github/workflows/a-new-one.yml',
    '.github/workflows/ci.yml',
    '.github/workflows/ephemeral-db-proof.yml',
    '.github/workflows/deploy.yml',
    'deploy/monitoring/disk-alert.sh',
    'deploy/rollback-drill.sh',
    'scripts/warehouse/retention.ts',
    'apps/api/src/routes/kill-switch.ts',
    'apps/web/src/app/pricing/page.tsx',
    'apps/web/.env.production',
    'local.env',
    '.claude/settings.json',
    'docs/mission/intent.md',
  ]) assert.ok(needsOwner(path), path);
});

test('a script that a job runs on the server or on production data without a deployment needs the owner', () => {
  // The canary and production jobs in deploy.yml wait for the owner. Staging holds no members.
  for (const file of readdirSync(WORKFLOWS).filter((name) => !['deploy.yml', 'staging-deploy.yml'].includes(name)))
    for (const [, path] of readFileSync(`${WORKFLOWS}/${file}`, 'utf8').matchAll(/\bscp (?:-\S+ )*(deploy\/\S+)/g))
      assert.ok(needsOwner(path), `${file} copies ${path}`);
  const backup = readFileSync(`${WORKFLOWS}/business-backup.yml`, 'utf8').matchAll(/scripts\/backup\/[\w-]+\.\w+/g);
  for (const path of ['scripts/backup/business-backup.sh', 'scripts/backup/business-facts.sql', ...[...backup].map(([found]) => found)])
    assert.ok(needsOwner(path), path);
});

test('what waits for the owner at deployment, or before it runs in production, does not', () => {
  for (const path of [
    'supabase/migrations/20270101000000_new.sql',
    'apps/api/src/human-capper-recap-gate.ts',
    'apps/api/src/routes/member-tiers.ts',
    'deploy/production/docker-compose.yml',
    'db/migrations-rollback/20270101000000_new.down.sql',
    'scripts/pipeline-health.ts',
    'apps/api/src/grading-service.ts',
    'packages/contracts/src/promotion.ts',
    'scripts/warehouse/retention.test.ts',
    '.env.example',
  ]) assert.ok(!needsOwner(path), path);
});
