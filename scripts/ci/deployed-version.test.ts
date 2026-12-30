import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

const WORKFLOWS = path.join(process.cwd(), '.github', 'workflows');
const FIND = path.join(process.cwd(), '.github', 'actions', 'deployed-version', 'find.sh');
const LOOKUP = './.deployed-version/.github/actions/deployed-version';
const PRODUCTION_KEY = /secrets\.(SUPABASE_SERVICE_ROLE_KEY|SUPABASE_DB_URL|SUPABASE_DB_POOLER_URL)\b/;

/** Compares the repository's own migrations with the database, so it needs the newest files. */
const RUNS_FROM_MAIN = new Set(['live-schema-parity.yml']);

interface Step {
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job {
  environment?: unknown;
  permissions?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  on?: Record<string, unknown>;
  env?: unknown;
  permissions?: Record<string, string>;
  jobs?: Record<string, Job>;
}

function scheduledProductionJobs(): Array<{ label: string; workflow: Workflow; job: Job }> {
  const found: Array<{ label: string; workflow: Workflow; job: Job }> = [];
  for (const file of readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name))) {
    if (RUNS_FROM_MAIN.has(file)) continue;
    const workflow = YAML.parse(readFileSync(path.join(WORKFLOWS, file), 'utf8')) as Workflow;
    if (!workflow.on || typeof workflow.on !== 'object' || !('schedule' in workflow.on)) continue;
    const sharedKey = PRODUCTION_KEY.test(JSON.stringify(workflow.env ?? null));
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      if (job.environment) continue;
      if (sharedKey || PRODUCTION_KEY.test(JSON.stringify(job))) found.push({ label: `${file}/${name}`, workflow, job });
    }
  }
  return found;
}

test('every scheduled job with a production database key runs the deployed version', () => {
  const jobs = scheduledProductionJobs();
  assert.ok(jobs.length >= 9, `expected the known scheduled jobs, found ${jobs.length}`);
  for (const { label, workflow, job } of jobs) {
    const steps = job.steps ?? [];
    const lookup = steps.findIndex((step) => step.uses === LOOKUP);
    assert.ok(lookup > 0, `${label} must look up the deployed version`);
    assert.equal(steps[lookup]?.id, 'deployed', `${label} lookup id`);

    const checkouts = steps.flatMap((step, index) => (step.uses?.startsWith('actions/checkout@') ? [{ step, index }] : []));
    assert.equal(checkouts.length, 2, `${label} checks out the lookup and the deployed version, nothing else`);
    const [source, deployed] = checkouts;
    assert.equal(source?.index, lookup - 1, `${label} fetches the lookup right before it runs`);
    assert.equal(source?.step.with?.['path'], '.deployed-version', `${label} lookup path`);
    assert.equal(deployed?.index, lookup + 1, `${label} checks out the deployed version right after`);
    assert.equal(deployed?.step.with?.['ref'], '${{ steps.deployed.outputs.sha }}', `${label} ref`);

    const permissions = job.permissions ?? workflow.permissions;
    assert.equal(permissions?.['actions'], 'read', `${label} needs actions: read`);
    assert.ok(['read', 'write'].includes(permissions?.['contents'] ?? ''), `${label} needs contents`);
  }
});

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const at = (day: number) => `2026-01-0${day}T00:00:00Z`;
const promotedOn = (...days: number[]) => ({
  jobs: days.map((day) => ({ name: 'Promote production', conclusion: 'success', completed_at: at(day) })),
});
const approved = [{ state: 'approved', environments: [{ name: 'production' }] }];
const run = (id: number, sha: string, updated: number) => ({ id, head_sha: sha, updated_at: at(updated) });

/** Runs the real script against a `gh` that answers from `replies`; a missing reply is an API failure. */
function find(replies: Record<string, unknown>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'deployed-version-'));
  try {
    const output = path.join(dir, 'output');
    writeFileSync(output, '');
    writeFileSync(path.join(dir, 'replies.json'), JSON.stringify(replies));
    writeFileSync(
      path.join(dir, 'gh'),
      `#!/usr/bin/env bash
key=$(sed -E 's#^repos/o/r/actions/##; s#\\?.*##' <<<"$2")
jq -e --arg k "$key" '.[$k] // empty' "${dir}/replies.json"
`,
    );
    chmodSync(path.join(dir, 'gh'), 0o755);
    const result = spawnSync('bash', [FIND], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env['PATH'] ?? ''}`,
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_OUTPUT: output,
        DEPLOYED_VERSION_RETRY_SECONDS: '0',
      },
    });
    return { status: result.status, stderr: result.stderr, output: readFileSync(output, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const posix = { skip: process.platform === 'win32' ? 'runs on a Linux runner only' : false };

test('the newest approved promotion wins, whatever order GitHub lists the runs in', posix, () => {
  const result = find({
    'workflows/deploy.yml/runs': { workflow_runs: [run(1, A, 1), run(2, B, 2)] },
    'runs/1/jobs': promotedOn(1),
    'runs/1/approvals': approved,
    'runs/2/jobs': promotedOn(2),
    'runs/2/approvals': approved,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `sha=${B}\n`);
});

test('a rerun of an older run counts from when it promoted again', posix, () => {
  const result = find({
    'workflows/deploy.yml/runs': { workflow_runs: [run(2, B, 2), run(1, A, 4)] },
    'runs/1/jobs': promotedOn(1, 4),
    'runs/1/approvals': approved,
    'runs/2/jobs': promotedOn(2),
    'runs/2/approvals': approved,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `sha=${A}\n`);
});

test('a later update to an old run does not make its promotion newer', posix, () => {
  const result = find({
    'workflows/deploy.yml/runs': { workflow_runs: [run(2, B, 3), run(1, A, 5)] },
    'runs/1/jobs': promotedOn(1),
    'runs/1/approvals': approved,
    'runs/2/jobs': promotedOn(2),
    'runs/2/approvals': approved,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `sha=${B}\n`);
});

test('a promotion counts even when the smoke test after it failed', posix, () => {
  const result = find({
    'workflows/deploy.yml/runs': { workflow_runs: [{ ...run(2, B, 2), conclusion: 'failure' }, run(1, A, 1)] },
    'runs/2/jobs': { jobs: [...promotedOn(2).jobs, { name: 'Post-deploy functional smoke', conclusion: 'failure' }] },
    'runs/2/approvals': approved,
    'runs/1/jobs': promotedOn(1),
    'runs/1/approvals': approved,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `sha=${B}\n`);
});

test('a run that never promoted, or was not approved for production, is passed over', posix, () => {
  const result = find({
    'workflows/deploy.yml/runs': { workflow_runs: [run(3, 'c'.repeat(40), 3), run(2, B, 2), run(1, A, 1)] },
    'runs/3/jobs': { jobs: [{ name: 'Promote production', conclusion: 'skipped', completed_at: at(3) }] },
    'runs/2/jobs': promotedOn(2),
    'runs/2/approvals': [{ state: 'approved', environments: [{ name: 'canary' }] }],
    'runs/1/jobs': promotedOn(1),
    'runs/1/approvals': approved,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `sha=${A}\n`);
});

for (const [name, replies] of Object.entries({
  'there is no deployment': { 'workflows/deploy.yml/runs': { workflow_runs: [] } },
  'GitHub does not answer': {},
  'the newest deployment cannot be checked': {
    'workflows/deploy.yml/runs': { workflow_runs: [run(2, B, 2), run(1, A, 1)] },
    'runs/2/jobs': promotedOn(2),
    'runs/1/jobs': promotedOn(1),
    'runs/1/approvals': approved,
  },
  'the commit id is malformed': {
    'workflows/deploy.yml/runs': { workflow_runs: [run(1, 'main', 1)] },
    'runs/1/jobs': promotedOn(1),
    'runs/1/approvals': approved,
  },
})) {
  test(`the job stops with an error and names no version when ${name}`, posix, () => {
    const result = find(replies);
    assert.equal(result.status, 1);
    assert.equal(result.output, '');
    assert.match(result.stderr, /::error title=Deployed version unknown::/);
  });
}
