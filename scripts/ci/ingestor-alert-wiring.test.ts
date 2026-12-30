import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

const WORKFLOW_PATH = path.join(
  process.cwd(),
  '.github',
  'workflows',
  'ingestor-staleness-alert.yml',
);

interface WorkflowStep {
  name?: string;
  env?: Record<string, string>;
  run?: string;
}

interface WorkflowJob {
  steps?: WorkflowStep[];
}

interface Workflow {
  jobs?: Record<string, WorkflowJob>;
}

function loadWorkflow(): Workflow {
  const workflow = YAML.parse(readFileSync(WORKFLOW_PATH, 'utf8')) as Workflow;
  assert.ok(workflow && typeof workflow === 'object', 'workflow must parse as a YAML object');
  return workflow;
}

function runtimeEnv(workflow: Workflow, jobName: string, stepName: string): Record<string, string> {
  const job = workflow.jobs?.[jobName];
  assert.ok(job, `workflow job ${jobName} must exist`);

  const step = (job.steps ?? []).find((candidate) => candidate.name === stepName);
  assert.ok(step, `${jobName} must contain the ${stepName} step`);
  assert.ok(step.env, `${jobName}/${stepName} must declare an env mapping`);
  return step.env;
}

test('scheduled alert workflow gives each runtime step its required configuration', () => {
  const workflow = loadWorkflow();
  const requiredByJob = [
    {
      jobName: 'alerting-pass',
      stepName: 'Run one alerting pass',
    },
    {
      jobName: 'monitor',
      stepName: 'Check ingestion and alert-system freshness',
    },
  ];

  const requiredBindings = {
    SUPABASE_URL: '${{ secrets.SUPABASE_URL }}',
    SUPABASE_ANON_KEY: '${{ secrets.SUPABASE_ANON_KEY }}',
    SUPABASE_SERVICE_ROLE_KEY: '${{ secrets.MONITORING_SUPABASE_SECRET_KEY }}',
    UNIT_TALK_OPS_ALERT_WEBHOOK_URL: '${{ secrets.UNIT_TALK_OPS_ALERT_WEBHOOK_URL }}',
  };

  for (const { jobName, stepName } of requiredByJob) {
    const env = runtimeEnv(workflow, jobName, stepName);
    for (const [variable, expression] of Object.entries(requiredBindings)) {
      assert.strictEqual(
        env[variable],
        expression,
        `${jobName}/${stepName} must bind ${variable} to ${expression}`,
      );
    }
  }
});

test('scheduled alert workflow remains parked and canary-only', () => {
  const workflow = loadWorkflow();
  const alertingEnv = runtimeEnv(workflow, 'alerting-pass', 'Run one alerting pass');

  assert.strictEqual(alertingEnv.ALERT_MEMBER_CHANNELS_ENABLED, 'false');
  assert.strictEqual(alertingEnv.SYSTEM_PICKS_ENABLED, 'false');
});

test('WORK-2026121520: line-movement posts are live only when the variable is exactly true', () => {
  const workflow = loadWorkflow();
  const env = runtimeEnv(workflow, 'alerting-pass', 'Run one alerting pass');
  assert.strictEqual(env.LINE_ALERTS_LIVE, '${{ vars.UNIT_TALK_LINE_ALERTS_LIVE }}');
  assert.strictEqual(env.ALERT_DRY_RUN, undefined, 'a fixed value would bypass the decision');
  const run = workflow.jobs?.['alerting-pass']?.steps?.find((step) => step.name === 'Run one alerting pass')?.run;
  assert.ok(run);

  const dir = mkdtempSync(path.join(tmpdir(), 'work-1520-alert-'));
  try {
    writeFileSync(path.join(dir, 'pnpm'), '#!/usr/bin/env bash\necho "ran $* dry=$ALERT_DRY_RUN"\n');
    chmodSync(path.join(dir, 'pnpm'), 0o755);
    for (const [value, dry] of [
      [undefined, 'true'], ['', 'true'], ['false', 'true'], ['TRUE', 'true'], ['True', 'true'],
      ['1', 'true'], [' true', 'true'], ['true', 'false'],
    ] as const) {
      const result: SpawnSyncReturns<string> = spawnSync('bash', ['-e', '-c', run], {
        env: {
          PATH: `${dir}${path.delimiter}${process.env['PATH']}`,
          ...(value === undefined ? {} : { LINE_ALERTS_LIVE: value }),
          DISCORD_BOT_TOKEN: 'made-up',
          UNIT_TALK_DISCORD_TARGET_MAP: '{}',
        },
        encoding: 'utf8',
      });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(
        result.stdout.includes(`ran ingestor:alert-check -- --run-alerting-pass dry=${dry}`),
        `${JSON.stringify(value)} must give ALERT_DRY_RUN=${dry}: ${result.stdout}`,
      );
    }
    const missing = spawnSync('bash', ['-e', '-c', run], {
      env: { PATH: `${dir}${path.delimiter}${process.env['PATH']}`, LINE_ALERTS_LIVE: 'true' },
      encoding: 'utf8',
    });
    assert.strictEqual(missing.status, 1, 'switched on without a token must stop, not post nothing');
    assert.ok(!missing.stdout.includes('ran '), missing.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // The freshness alarms are a separate job and must not depend on the switch.
  const monitor = runtimeEnv(workflow, 'monitor', 'Check ingestion and alert-system freshness');
  assert.ok(!JSON.stringify(monitor).includes('LINE_ALERTS'));
});
