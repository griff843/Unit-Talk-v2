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
const OLD_KEY = /secrets\.(SUPABASE_SERVICE_ROLE_KEY|SUPABASE_DB_URL|SUPABASE_DB_POOLER_URL|DISCORD_BOT_TOKEN)\b/;
const MONITORING_KEY = /secrets\.MONITORING_\w+/;
const MONITORING = 'production-monitoring';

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
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      if (MONITORING_KEY.test(JSON.stringify(job))) found.push({ label: `${file}/${name}`, workflow, job });
    }
  }
  return found;
}

test('scheduled jobs take their production keys from the monitoring environment', () => {
  let bound = 0;
  for (const file of readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name))) {
    const workflow = YAML.parse(readFileSync(path.join(WORKFLOWS, file), 'utf8')) as Workflow;
    // An environment key is empty here, because workflow-level `env` belongs to no environment.
    assert.doesNotMatch(JSON.stringify(workflow.env ?? null), MONITORING_KEY, `${file} shares a monitoring key with every job`);
    const events = Object.keys(workflow.on ?? {});
    const scheduled = events.includes('schedule');
    if (scheduled) assert.doesNotMatch(JSON.stringify(workflow.env ?? null), OLD_KEY, `${file} shares a production key with every job`);
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      const text = JSON.stringify(job);
      if (scheduled && (!job.environment || job.environment === MONITORING)) assert.doesNotMatch(text, OLD_KEY, `${file}/${name} must use the ${MONITORING} environment`);
      if (MONITORING_KEY.test(text)) assert.equal(job.environment, MONITORING, `${file}/${name} reads a monitoring key`);
      if (job.environment !== MONITORING) continue;
      bound += 1;
      assert.ok(!events.some((event) => event.startsWith('pull_request')), `${file}/${name} must not run on pull requests`);
    }
  }
  assert.ok(bound >= 12, `expected the known monitoring jobs, found ${bound}`);
});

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
const ACTIVATION = 'Promote all production containers';
const promotion = (day: number, activation: string | null = 'success', job = activation) => ({
  name: 'Promote production',
  conclusion: job,
  steps: [{ name: ACTIVATION, conclusion: activation, completed_at: at(day) }],
});
const promotedOn = (...days: number[]) => ({ jobs: days.map((day) => promotion(day)) });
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
# As --paginate does: an array of pages comes out as one document after another.
paged='.[$k] // empty | if type == "array" and (.[0] | has("workflow_runs") or has("jobs")) then .[] else . end'
[[ "$*" == *--paginate* ]] || paged='.[$k] // empty'
jq -e --arg k "$key" "$paged" "${dir}/replies.json"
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

test('a promotion counts even when a later step of the same job failed', posix, () => {
  const result = find({
    'workflows/deploy.yml/runs': { workflow_runs: [run(2, B, 2), run(1, A, 1)] },
    'runs/2/jobs': { jobs: [promotion(2, 'success', 'failure')] },
    'runs/2/approvals': approved,
    'runs/1/jobs': promotedOn(1),
    'runs/1/approvals': approved,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `sha=${B}\n`);
});

test('runs and jobs on later pages count', posix, () => {
  const result = find({
    'workflows/deploy.yml/runs': [{ workflow_runs: [run(1, A, 1)] }, { workflow_runs: [run(2, B, 2)] }],
    'runs/1/jobs': promotedOn(1),
    'runs/1/approvals': approved,
    'runs/2/jobs': [{ jobs: [] }, promotedOn(2)],
    'runs/2/approvals': approved,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `sha=${B}\n`);
});

test('the lookup relies on the deploy workflow as it is', () => {
  const deploy = YAML.parse(readFileSync(path.join(WORKFLOWS, 'deploy.yml'), 'utf8')) as {
    jobs: Record<string, { name?: string; environment?: unknown; steps: Array<Step & { name?: string }> }>;
  };
  const promote = Object.values(deploy.jobs).find((job) => job.name === 'Promote production');
  assert.equal(promote?.environment, 'production');
  const index = promote.steps.findIndex((step) => step.name === ACTIVATION);
  assert.ok(index >= 0, `deploy.yml must keep the step "${ACTIVATION}"`);
  assert.match(readFileSync(FIND, 'utf8'), new RegExp(`activation='${ACTIVATION}'`));
  // Every image is built from the commit the run started from, whatever it is tagged.
  for (const step of Object.values(deploy.jobs).flatMap((job) => job.steps)) {
    if (step.uses?.startsWith('actions/checkout@')) assert.equal(step.with?.['ref'], undefined);
    if (step.uses?.startsWith('docker/build-push-action@')) assert.equal(step.with?.['context'], '.');
  }
  for (const step of promote.steps.slice(index + 1)) {
    assert.doesNotMatch(step.run ?? '', /bash deploy\/rollback\.sh/, `${step.name} may change what is running after the promotion`);
  }
});

test('a run that never promoted, or was not approved for production, is passed over', posix, () => {
  const result = find({
    'workflows/deploy.yml/runs': { workflow_runs: [run(3, 'c'.repeat(40), 3), run(2, B, 2), run(1, A, 1)] },
    'runs/3/jobs': { jobs: [{ name: 'Promote production', conclusion: 'skipped', steps: [] }] },
    'runs/2/jobs': promotedOn(2),
    'runs/2/approvals': [{ state: 'approved', environments: [{ name: 'canary' }] }],
    'runs/1/jobs': promotedOn(1),
    'runs/1/approvals': approved,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `sha=${A}\n`);
});

test('a canary that waits for approval, or was refused, leaves the approved version in place', posix, () => {
  const canary = {
    name: 'Canary deploy',
    conclusion: 'success',
    steps: [{ name: 'Release API canary', conclusion: 'success', completed_at: at(2) }],
  };
  for (const promote of [
    { name: 'Promote production', conclusion: null, steps: [] },
    { name: 'Promote production', conclusion: 'failure', steps: [] },
    { name: 'Promote production', conclusion: null, steps: [{ name: ACTIVATION, status: 'pending', conclusion: null }] },
  ]) {
    const result = find({
      'workflows/deploy.yml/runs': { workflow_runs: [run(2, B, 2), run(1, A, 1)] },
      'runs/2/jobs': { jobs: [canary, promote] },
      'runs/2/approvals': [{ state: 'approved', environments: [{ name: 'canary' }] }],
      'runs/1/jobs': promotedOn(1),
      'runs/1/approvals': approved,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, `sha=${A}\n`);
  }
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
  'the last promotion failed while replacing the containers': {
    'workflows/deploy.yml/runs': { workflow_runs: [run(2, B, 2), run(1, A, 1)] },
    'runs/2/jobs': { jobs: [promotion(2, 'failure')] },
    'runs/2/approvals': approved,
    'runs/1/jobs': promotedOn(1),
    'runs/1/approvals': approved,
  },
  'a promotion is replacing the containers right now': {
    'workflows/deploy.yml/runs': { workflow_runs: [run(2, B, 2), run(1, A, 1)] },
    'runs/2/jobs': {
      jobs: [
        {
          name: 'Promote production',
          conclusion: null,
          steps: [{ name: ACTIVATION, status: 'in_progress', conclusion: null, started_at: at(2), completed_at: null }],
        },
      ],
    },
    'runs/2/approvals': approved,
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
