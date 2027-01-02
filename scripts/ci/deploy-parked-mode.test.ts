import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { isReadableSgoLeague } from '../../apps/ingestor/src/sgo-leagues.js';

const DEPLOY_WORKFLOW_PATH = resolve(process.cwd(), '.github/workflows/deploy.yml');
// A core.autocrlf=true checkout (Git for Windows default) stores the workflow as
// CRLF; GitHub runs the LF blob. Normalise so the audited text is the shipped text.
const deployWorkflowSource = readFileSync(DEPLOY_WORKFLOW_PATH, 'utf8').replace(/\r\n/g, '\n');

for (const jobId of ['canary', 'promote']) {
  test(`UTV2-1962 ${jobId} preserves the selected Trial role and omits an unconfigured role`, () => {
    const workflow = parseYaml(deployWorkflowSource) as WorkflowRecord;
    const step = workflowStep(workflowJob(workflow, jobId), 'Write .env.production to server');
    assert.equal(objectField(step, 'env')['DISCORD_TRIAL_ROLE_ID'], '${{ secrets.DISCORD_TRIAL_ROLE_ID }}');
    const line = runScript(step).split('\n').find((value) => value.includes('DISCORD_TRIAL_ROLE_ID='));
    assert.ok(line, 'Trial role must reach the generated production environment');
    const expression = line.trim().replace(/\s*\\$/u, '');
    for (const value of ['1419342804634828951', '']) {
      const result = spawnSync('bash', ['-eu', '-c', `printf '%s\\n' ${expression}`], {
        env: { ...process.env, DISCORD_TRIAL_ROLE_ID: value },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), value ? `DISCORD_TRIAL_ROLE_ID=${value}` : '');
    }
  });
}

type WorkflowRecord = Record<string, unknown>;
type WorkflowStep = Record<string, unknown>;

function objectField(input: WorkflowRecord, key: string): WorkflowRecord {
  const value = input[key];
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${key} must be an object`);
  return value as WorkflowRecord;
}

function workflowJob(workflow: WorkflowRecord, jobId: string): WorkflowRecord {
  return objectField(objectField(workflow, 'jobs'), jobId);
}

function workflowStep(job: WorkflowRecord, name: string): WorkflowStep {
  const steps = job['steps'];
  assert.ok(Array.isArray(steps), 'job steps must be an array');
  const step = steps.find(
    (candidate) =>
      candidate &&
      typeof candidate === 'object' &&
      (candidate as WorkflowStep)['name'] === name,
  );
  assert.ok(step, `workflow step "${name}" must exist`);
  return step as WorkflowStep;
}

function runScript(step: WorkflowStep): string {
  const source = step['run'];
  assert.equal(typeof source, 'string', 'workflow step must have a run script');
  return source;
}

function stepNames(job: WorkflowRecord): string[] {
  const steps = job['steps'];
  assert.ok(Array.isArray(steps), 'job steps must be an array');
  return steps
    .map((candidate) =>
      candidate && typeof candidate === 'object'
        ? (candidate as WorkflowStep)['name']
        : undefined,
    )
    .filter((name): name is string => typeof name === 'string');
}

function stepIndex(job: WorkflowRecord, name: string): number {
  const steps = job['steps'];
  assert.ok(Array.isArray(steps), 'job steps must be an array');
  return steps.findIndex(
    (candidate) =>
      candidate && typeof candidate === 'object' && (candidate as WorkflowStep)['name'] === name,
  );
}

function auditParkedModeDeployWorkflow(source: string): string[] {
  const parsed = parseYaml(source) as WorkflowRecord;
  const violations: string[] = [];
  const verify = workflowJob(parsed, 'verify');
  const canary = workflowJob(parsed, 'canary');
  const promote = workflowJob(parsed, 'promote');
  const verifyOutputs = objectField(verify, 'outputs');
  const canaryEnv = objectField(canary, 'env');
  const promoteEnv = objectField(promote, 'env');
  const canaryOutputs = objectField(canary, 'outputs');
  const secretValidation = runScript(workflowStep(verify, 'Validate production secret inventory'));
  const deployGateEnv = runScript(workflowStep(verify, 'Write deploy gate env'));
  const canaryWrite = runScript(workflowStep(canary, 'Write .env.production to server'));
  const productionWrite = runScript(workflowStep(promote, 'Write .env.production to server'));
  const canaryConfirm = runScript(
    workflowStep(canary, 'Confirm syndicate machine gate in canary container'),
  );
  const productionConfirm = runScript(
    workflowStep(promote, 'Confirm syndicate machine gate in production container'),
  );
  const canaryAuth = runScript(workflowStep(canary, 'Authenticate GHCR on remote'));
  const promoteAuth = runScript(workflowStep(promote, 'Authenticate GHCR on remote'));
  const canaryPermissions = objectField(canary, 'permissions');
  const promotePermissions = objectField(promote, 'permissions');
  const canarySteps = canary['steps'];
  const promoteSteps = promote['steps'];
  assert.ok(Array.isArray(canarySteps), 'canary steps must be an array');
  assert.ok(Array.isArray(promoteSteps), 'promote steps must be an array');

  if (
    verifyOutputs['syndicate_machine_mode'] !==
    '${{ steps.syndicate-mode.outputs.mode }}'
  ) {
    violations.push('verify must export the canonical validated syndicate-machine mode');
  }

  const canaryNeeds = canary['needs'];
  if (!Array.isArray(canaryNeeds) || !canaryNeeds.includes('verify')) {
    violations.push('canary must depend directly on verify');
  }
  if (
    canaryEnv['SYNDICATE_MACHINE_MODE'] !==
      '${{ needs.verify.outputs.syndicate_machine_mode }}' ||
    canaryOutputs['syndicate_machine_mode'] !==
      '${{ needs.verify.outputs.syndicate_machine_mode }}'
  ) {
    violations.push('canary must consume and export the canonical validated mode');
  }
  if (
    promote['needs'] !== 'canary' ||
    promoteEnv['SYNDICATE_MACHINE_MODE'] !==
      '${{ needs.canary.outputs.syndicate_machine_mode }}'
  ) {
    violations.push('production must consume the canonical mode exported by canary');
  }

  if (
    !/case "\$SECRET_SYNDICATE_MACHINE_ENABLED" in[\s\S]*true\) syndicate_machine_mode=active[\s\S]*false\) syndicate_machine_mode=parked/.test(
      secretValidation,
    )
  ) {
    violations.push('secret inventory must accept only exact true/false declarations');
  }
  if (!secretValidation.includes('mode=$syndicate_machine_mode')) {
    violations.push('secret inventory must emit the validated mode');
  }
  if (
    !deployGateEnv.includes(
      "SYNDICATE_MACHINE_ENABLED=${{ steps.syndicate-mode.outputs.mode == 'active' && 'true' || 'false' }}",
    )
  ) {
    violations.push('deploy-check env must derive its value from the validated mode');
  }

  for (const [stage, writeScript] of [
    ['canary', canaryWrite],
    ['production', productionWrite],
  ] as const) {
    if (
      !/case "\$SYNDICATE_MACHINE_MODE" in[\s\S]*active\)[\s\S]*?SYNDICATE_MACHINE_ENABLED=true[\s\S]*parked\)[\s\S]*?SYNDICATE_MACHINE_ENABLED=false/.test(
        writeScript,
      )
    ) {
      violations.push(`${stage} env writer must map the validated mode without drift`);
    }
    if (
      !writeScript.includes(
        '"SYNDICATE_MACHINE_ENABLED=$SYNDICATE_MACHINE_ENABLED"',
      )
    ) {
      violations.push(`${stage} env writer must preserve the validated requested value`);
    }

    // UTV2-1646: parked mode must also stop provider-derived producers (ingestor,
    // worker) and force public delivery targets to none -- SYNDICATE_MACHINE_ENABLED
    // alone only gates the API process's own schedulers.
    if (
      !/active\)[\s\S]*?_ingestor_autorun=true[\s\S]*?_ingestor_scheduling_enabled=true[\s\S]*?_worker_autorun=true[\s\S]*parked\)[\s\S]*?_ingestor_autorun=false[\s\S]*?_ingestor_scheduling_enabled=false[\s\S]*?_worker_autorun=false/.test(
        writeScript,
      )
    ) {
      violations.push(
        `${stage} env writer must derive ingestor/worker autorun+scheduling flags from validated mode`,
      );
    }
    if (!writeScript.includes('"UNIT_TALK_INGESTOR_AUTORUN=$_ingestor_autorun"')) {
      violations.push(`${stage} env writer must not hardcode UNIT_TALK_INGESTOR_AUTORUN`);
    }
    if (
      !writeScript.includes(
        '"UNIT_TALK_INGESTOR_SCHEDULING_ENABLED=$_ingestor_scheduling_enabled"',
      )
    ) {
      violations.push(`${stage} env writer must not hardcode UNIT_TALK_INGESTOR_SCHEDULING_ENABLED`);
    }
    if (!writeScript.includes('"UNIT_TALK_WORKER_AUTORUN=$_worker_autorun"')) {
      violations.push(`${stage} env writer must not hardcode UNIT_TALK_WORKER_AUTORUN`);
    }
    if (writeScript.includes('_enabled_targets:-best-bets}"')) {
      violations.push(
        `${stage} env writer must not use a bare fallback for UNIT_TALK_ENABLED_TARGETS -- parked mode must never resolve to best-bets`,
      );
    }
    if (
      !/SYNDICATE_MACHINE_MODE"\s*=\s*"parked"\s*\][\s\S]*?_enabled_targets="none"/.test(writeScript)
    ) {
      violations.push(`${stage} env writer must force UNIT_TALK_ENABLED_TARGETS to none in parked mode`);
    }
    if (!writeScript.includes('"UNIT_TALK_ENABLED_TARGETS=$_enabled_targets"')) {
      violations.push(`${stage} env writer must write the fully-resolved UNIT_TALK_ENABLED_TARGETS value`);
    }
  }

  for (const [stage, confirmScript] of [
    ['canary', canaryConfirm],
    ['production', productionConfirm],
  ] as const) {
    if (
      !/case "\$SYNDICATE_MACHINE_MODE" in[\s\S]*active\)[\s\S]*?REQUESTED_VALUE=true[\s\S]*parked\)[\s\S]*?REQUESTED_VALUE=false/.test(
        confirmScript,
      )
    ) {
      violations.push(`${stage} readiness must derive the requested value from validated mode`);
    }
    if (!confirmScript.includes('if [ "$VALUE" != "$REQUESTED_VALUE" ]; then')) {
      violations.push(`${stage} readiness must compare runtime and requested values`);
    }
    if (
      !confirmScript.includes(
        '"mode":"%s","requestedValue":"%s","runtimeValue":"%s"',
      )
    ) {
      violations.push(`${stage} receipt must report the truthful mode and values`);
    }

    // UTV2-1646: only production actually runs the ingestor/worker containers
    // (canary deploys the api service alone via --no-deps api), so the deployed-SHA-
    // bound container-truth proof for the parked contract's other three vars only
    // makes sense at the production stage.
    if (stage === 'production') {
      if (!confirmScript.includes('docker compose exec -T ingestor printenv UNIT_TALK_INGESTOR_AUTORUN')) {
        violations.push('production readiness must inspect the ingestor container for UNIT_TALK_INGESTOR_AUTORUN');
      }
      if (
        !confirmScript.includes(
          'docker compose exec -T ingestor printenv UNIT_TALK_INGESTOR_SCHEDULING_ENABLED',
        )
      ) {
        violations.push(
          'production readiness must inspect the ingestor container for UNIT_TALK_INGESTOR_SCHEDULING_ENABLED',
        );
      }
      if (!confirmScript.includes('docker compose exec -T worker printenv UNIT_TALK_WORKER_AUTORUN')) {
        violations.push('production readiness must inspect the worker container for UNIT_TALK_WORKER_AUTORUN');
      }
      if (!confirmScript.includes('docker compose exec -T worker printenv UNIT_TALK_ENABLED_TARGETS')) {
        violations.push('production readiness must inspect the worker container for UNIT_TALK_ENABLED_TARGETS');
      }
      if (
        !confirmScript.includes(
          '[ "$SYNDICATE_MACHINE_MODE" = "parked" ] && [ "$ENABLED_TARGETS_VALUE" != "none" ]',
        )
      ) {
        violations.push(
          'production readiness must fail closed if parked mode does not resolve UNIT_TALK_ENABLED_TARGETS to none',
        );
      }
    }

    // UTV2-1618: live incident (2026-08-01) -- the production compose file
    // requires UNIT_TALK_IMAGE_TAG for every service on every compose
    // evaluation, not just `up`. These checks lock in the fix so the exact
    // same bug class cannot silently return.
    if (!confirmScript.includes("UNIT_TALK_IMAGE_TAG='$IMAGE_TAG' docker compose exec")) {
      violations.push(`${stage} readiness must supply UNIT_TALK_IMAGE_TAG to every docker compose exec`);
    }
    if (/docker compose exec[^\n]*2>\/dev\/null\s*\|\|\s*true/.test(confirmScript)) {
      violations.push(
        `${stage} readiness must not suppress stderr or swallow exit status (2>/dev/null || true) on a compose exec -- that hides a real Compose evaluation failure as "variable missing"`,
      );
    }
    if (!confirmScript.includes(".unit-talk-release")) {
      violations.push(`${stage} readiness must cross-check the resolved tag against the host's own release record`);
    }
    if (!confirmScript.includes('docker ps -q --filter') || !confirmScript.includes('docker inspect')) {
      violations.push(`${stage} readiness must independently cross-check via docker inspect + compose labels, not compose-exec alone`);
    }
  }

  // UTV2-1618: production must also prove the public kill switches remain
  // engaged -- defense-in-depth containment that this deploy did not set but
  // must never silently observe as disengaged.
  if (
    !productionConfirm.includes('delivery_kill_switch') ||
    !productionConfirm.includes('best-bets') ||
    !productionConfirm.includes('trader-insights')
  ) {
    violations.push('production readiness must verify the best-bets/trader-insights kill switches remain engaged');
  }

  const directSecretConsumers =
    source.match(/SYNDICATE_MACHINE_ENABLED:\s*\$\{\{\s*secrets\.SYNDICATE_MACHINE_ENABLED\s*\}\}/g) ??
    [];
  if (directSecretConsumers.length !== 1) {
    violations.push('only the canonical validation step may consume the raw GitHub secret');
  }
  if (
    source.includes('"value":"true"') ||
    source.includes('SYNDICATE_MACHINE_ENABLED readiness RED in canary container: \'${VALUE') ||
    source.includes('SYNDICATE_MACHINE_ENABLED readiness RED in production container: \'${VALUE')
  ) {
    violations.push('deploy receipts and container checks must not hardcode active mode');
  }

  // UTV2-1648: the long-lived GHCR_PAT secret must never come back -- registry
  // auth on the remote host must use the ephemeral, repository-scoped
  // github.token the build job already uses to push these same images.
  if (/secrets\.GHCR_PAT\b/.test(source) || /GHCR_PAT\s*:/.test(source)) {
    violations.push('no job may reference the retired GHCR_PAT secret');
  }

  for (const [stage, job, authScript, permissions] of [
    ['canary', canary, canaryAuth, canaryPermissions],
    ['production', promote, promoteAuth, promotePermissions],
  ] as const) {
    if (!authScript.includes('${{ github.token }}') && !authScript.includes('$REGISTRY_TOKEN')) {
      violations.push(`${stage} GHCR auth must use github.token, not a standing secret`);
    }
    if (!/\$\{\{\s*github\.token\s*\}\}/.test(source)) {
      violations.push('github.token must appear literally in the workflow source');
    }
    if (!authScript.includes('${{ github.actor }}')) {
      violations.push(`${stage} GHCR auth must use github.actor as the registry username, not a hardcoded login`);
    }
    if (permissions['packages'] !== 'read') {
      violations.push(`${stage} job must be scoped to packages: read (pull-only), not the workflow-level write default`);
    }
    if (permissions['contents'] !== 'read') {
      violations.push(`${stage} job must declare contents: read explicitly`);
    }

    // UTV2-1795 added `web` and `smart-form`, so the step names its own count.
    // Match on the stable part of the name rather than the number, and assert the
    // service list separately -- otherwise adding a sixth image silently removes
    // the preflight from this audit's view instead of failing it.
    const preflightName = stepNames(job).find((name) =>
      name.startsWith('Preflight — verify registry auth and resolve all '),
    ) ?? 'Preflight — verify registry auth and resolve all 6 image tags';
    const authIdx = stepIndex(job, 'Authenticate GHCR on remote');
    const preflightIdx = stepIndex(job, preflightName);
    const mutationIdx = stepIndex(
      job,
      stage === 'canary' ? 'Release API canary' : 'Promote all production containers',
    );
    if (preflightIdx === -1) {
      violations.push(`${stage} must have a registry preflight step before any container mutation`);
    } else {
      if (!(authIdx < preflightIdx && preflightIdx < mutationIdx)) {
        violations.push(
          `${stage} registry preflight must run after auth and before the container-mutation step, in that order`,
        );
      }
      const preflightScript = runScript(workflowStep(job, preflightName));
      if (!/for svc in .*api.*worker.*ingestor.*discord-bot.*web.*smart-form/.test(preflightScript)) {
        violations.push(
          `${stage} registry preflight must check every deployed image (api, worker, ingestor, discord-bot, web, smart-form)`,
        );
      }
      if (!/exit 1/.test(preflightScript)) {
        violations.push(`${stage} registry preflight must fail closed (exit 1) if any image fails to resolve`);
      }
    }
  }

  return violations;
}

function executeSecretValidation(rawValue: string) {
  const workflow = parseYaml(deployWorkflowSource) as WorkflowRecord;
  const script = runScript(
    workflowStep(workflowJob(workflow, 'verify'), 'Validate production secret inventory'),
  );
  const tempDir = mkdtempSync(join(tmpdir(), 'utv2-1604-deploy-mode-'));
  const outputPath = join(tempDir, 'github-output.txt');
  const requiredSecretEnv = {
    SECRET_SUPABASE_URL: 'https://example.supabase.co',
    SECRET_SUPABASE_ANON_KEY: 'anon',
    SECRET_SUPABASE_SERVICE_ROLE_KEY: 'service-role',
    SECRET_DISCORD_BOT_TOKEN: 'discord-token',
    SECRET_DISCORD_CLIENT_ID: 'discord-client',
    SECRET_UNIT_TALK_BOT_API_KEY: 'bot-key',
    SECRET_UNIT_TALK_INGESTOR_API_KEY: 'ingestor-key',
    SECRET_SGO_API_KEY: 'sgo-key',
    SECRET_UNIT_TALK_DEPLOY_HOST: 'deploy.example.com',
    SECRET_UNIT_TALK_DEPLOY_SSH_KEY: 'ssh-key',
    SECRET_SYNDICATE_MACHINE_ENABLED: rawValue,
    // UTV2-1795: the shared Next.js deployment made these required, so the
    // validator now reports them missing unless the fixture supplies them.
    SECRET_CADDY_DOMAIN: 'api.example.test',
    SECRET_UNIT_TALK_WEB_DOMAIN: 'example.test',
    SECRET_UNIT_TALK_SMART_FORM_DOMAIN: 'form.example.test',
    SECRET_GOOGLE_CLIENT_ID: 'google-client-id',
    SECRET_GOOGLE_CLIENT_SECRET: 'google-client-secret',
    SECRET_NEXTAUTH_SECRET: 'nextauth-secret',
    SECRET_ALLOWED_CAPPER_EMAILS: 'capper@example.test',
    GITHUB_OUTPUT: outputPath,
  };

  try {
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
      cwd: process.cwd(),
      env: { ...process.env, ...requiredSecretEnv },
      encoding: 'utf8',
    });
    const output = result.status === 0 ? readFileSync(outputPath, 'utf8') : '';
    return { ...result, output };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

test('deploy workflow has one fail-closed parked-mode contract across every gate', () => {
  assert.deepEqual(auditParkedModeDeployWorkflow(deployWorkflowSource), []);
});

test('canonical deploy validator accepts parked and active modes with truthful output', () => {
  const parked = executeSecretValidation('false');
  assert.equal(parked.status, 0, parked.stderr);
  assert.match(parked.output, /^mode=parked$/m);
  assert.match(parked.stdout, /"mode":"parked"/);

  const active = executeSecretValidation('true');
  assert.equal(active.status, 0, active.stderr);
  assert.match(active.output, /^mode=active$/m);
  assert.match(active.stdout, /"mode":"active"/);
});

test('canonical deploy validator rejects missing, case-variant, padded, and unknown values', () => {
  for (const invalidValue of ['', 'TRUE', 'False', ' true ', '0', 'enabled']) {
    const result = executeSecretValidation(invalidValue);
    assert.notEqual(result.status, 0, `expected ${JSON.stringify(invalidValue)} to fail`);
  }
});

test('static deploy audit detects canary or production mode drift', () => {
  const canaryDrift = deployWorkflowSource.replace(
    '"SYNDICATE_MACHINE_ENABLED=$SYNDICATE_MACHINE_ENABLED"',
    '"SYNDICATE_MACHINE_ENABLED=true"',
  );
  assert.ok(
    auditParkedModeDeployWorkflow(canaryDrift).some((violation) =>
      violation.includes('canary env writer'),
    ),
  );

  const productionMarker = deployWorkflowSource.indexOf(
    'Confirm syndicate machine gate in production container',
  );
  assert.notEqual(productionMarker, -1);
  const productionDrift =
    deployWorkflowSource.slice(0, productionMarker) +
    deployWorkflowSource
      .slice(productionMarker)
      .replace(
        'if [ "$VALUE" != "$REQUESTED_VALUE" ]; then',
        'if [ "$VALUE" != "true" ]; then',
      );
  assert.ok(
    auditParkedModeDeployWorkflow(productionDrift).some((violation) =>
      violation.includes('production readiness'),
    ),
  );
});

test('static deploy audit detects a hardcoded active-mode receipt', () => {
  const mutatedSource = deployWorkflowSource.replace(
    '"mode":"%s","requestedValue":"%s","runtimeValue":"%s"',
    '"mode":"active","value":"true"',
  );

  assert.ok(
    auditParkedModeDeployWorkflow(mutatedSource).some((violation) =>
      violation.includes('receipt'),
    ),
  );
});

// ── UTV2-1646: parked mode must also stop ingestor/worker and never fall back
// to a real delivery target ─────────────────────────────────────────────────

test('static deploy audit detects a hardcoded UNIT_TALK_INGESTOR_AUTORUN', () => {
  const mutatedSource = deployWorkflowSource.replaceAll(
    '"UNIT_TALK_INGESTOR_AUTORUN=$_ingestor_autorun"',
    '"UNIT_TALK_INGESTOR_AUTORUN=true"',
  );
  assert.ok(
    auditParkedModeDeployWorkflow(mutatedSource).some((violation) =>
      violation.includes('UNIT_TALK_INGESTOR_AUTORUN'),
    ),
  );
});

test('static deploy audit detects a hardcoded UNIT_TALK_WORKER_AUTORUN', () => {
  const mutatedSource = deployWorkflowSource.replaceAll(
    '"UNIT_TALK_WORKER_AUTORUN=$_worker_autorun"',
    '"UNIT_TALK_WORKER_AUTORUN=true"',
  );
  assert.ok(
    auditParkedModeDeployWorkflow(mutatedSource).some((violation) =>
      violation.includes('UNIT_TALK_WORKER_AUTORUN'),
    ),
  );
});

test('static deploy audit detects UNIT_TALK_ENABLED_TARGETS falling back to best-bets instead of forcing none in parked mode', () => {
  const mutatedSource = deployWorkflowSource.replaceAll(
    '"UNIT_TALK_ENABLED_TARGETS=$_enabled_targets"',
    '"UNIT_TALK_ENABLED_TARGETS=${_enabled_targets:-best-bets}"',
  );
  assert.ok(
    auditParkedModeDeployWorkflow(mutatedSource).some((violation) =>
      violation.includes('UNIT_TALK_ENABLED_TARGETS') || violation.includes('best-bets'),
    ),
  );
});

test('static deploy audit detects a missing production ingestor/worker container confirmation', () => {
  const mutatedSource = deployWorkflowSource.replace(
    'docker compose exec -T ingestor printenv UNIT_TALK_INGESTOR_AUTORUN',
    'docker compose exec -T api printenv UNIT_TALK_INGESTOR_AUTORUN',
  );
  assert.ok(
    auditParkedModeDeployWorkflow(mutatedSource).some((violation) =>
      violation.includes('UNIT_TALK_INGESTOR_AUTORUN'),
    ),
  );
});

test('static deploy audit detects a missing parked-mode UNIT_TALK_ENABLED_TARGETS container assertion', () => {
  const mutatedSource = deployWorkflowSource.replace(
    '[ "$SYNDICATE_MACHINE_MODE" = "parked" ] && [ "$ENABLED_TARGETS_VALUE" != "none" ]',
    '[ "$SYNDICATE_MACHINE_MODE" = "parked" ] && false',
  );
  assert.ok(
    auditParkedModeDeployWorkflow(mutatedSource).some((violation) =>
      violation.includes('UNIT_TALK_ENABLED_TARGETS'),
    ),
  );
});

// ── UTV2-1648: no standing GHCR_PAT credential; ephemeral github.token only ──

test('static deploy audit detects a reintroduced GHCR_PAT secret', () => {
  const mutatedSource = deployWorkflowSource
    .replaceAll('${{ github.token }}', '${{ secrets.GHCR_PAT }}')
    .replaceAll('REGISTRY_TOKEN', 'GHCR_PAT');
  assert.ok(
    auditParkedModeDeployWorkflow(mutatedSource).some((violation) => violation.includes('GHCR_PAT')),
  );
});

test('static deploy audit detects a hardcoded registry username instead of github.actor', () => {
  const mutatedSource = deployWorkflowSource.replaceAll('${{ github.actor }}', 'griff843');
  assert.ok(
    auditParkedModeDeployWorkflow(mutatedSource).some((violation) => violation.includes('github.actor')),
  );
});

test('static deploy audit detects canary/production still granted packages: write', () => {
  const mutatedSource = deployWorkflowSource.replace(
    /(canary:\n(?:.*\n)*?\s+permissions:\n\s+contents: read\n\s+packages: )read/,
    '$1write',
  );
  assert.ok(
    auditParkedModeDeployWorkflow(mutatedSource).some((violation) => violation.includes('packages: read')),
  );
});

test('static deploy audit detects a missing registry preflight step', () => {
  const mutatedSource = deployWorkflowSource.replace(
    /\n\s+- name: Preflight — verify registry auth and resolve all \d+ image tags\n(?:.*\n)*?(?=\n\s+- name: Release API canary)/,
    '\n',
  );
  assert.ok(
    auditParkedModeDeployWorkflow(mutatedSource).some((violation) =>
      violation.includes('registry preflight'),
    ),
  );
});

test('static deploy audit detects a registry preflight that does not fail closed', () => {
  const mutatedSource = deployWorkflowSource.replaceAll(
    'echo "::error::Registry preflight failed for tag $IMAGE_TAG -- could not authenticate or resolve:$failed. Aborting before any container mutation."\n            exit 1',
    'echo "::warning::registry preflight found issues but continuing"',
  );
  assert.ok(
    auditParkedModeDeployWorkflow(mutatedSource).some((violation) =>
      violation.includes('fail closed'),
    ),
  );
});

// ── UTV2-1618: live production incident, 2026-08-01 -- the canary confirm
// step's `docker compose exec` never received UNIT_TALK_IMAGE_TAG, which the
// production compose file requires for EVERY service on EVERY compose
// evaluation. Compose failed closed before printenv ever ran, and
// `2>/dev/null || true` silently discarded that failure, misreporting a
// genuine Compose evaluation error as "SYNDICATE_MACHINE_ENABLED missing at
// runtime". The API container itself was correctly recreated and healthy
// throughout -- only this verification step's own evaluation was broken.
// Full promotion and the other production services were never touched.

test('static deploy audit detects a confirm step missing UNIT_TALK_IMAGE_TAG on compose exec', () => {
  const mutatedSource = deployWorkflowSource.replaceAll(
    "UNIT_TALK_IMAGE_TAG='$IMAGE_TAG' docker compose exec",
    'docker compose exec',
  );
  const violations = auditParkedModeDeployWorkflow(mutatedSource);
  assert.ok(violations.some((violation) => violation.includes('UNIT_TALK_IMAGE_TAG')));
});

test('static deploy audit detects reintroduced stderr suppression on a confirm-step compose exec', () => {
  const mutatedSource = deployWorkflowSource.replace(
    '"cd \'$DEPLOY_PATH\' && UNIT_TALK_IMAGE_TAG=\'$IMAGE_TAG\' docker compose exec -T api printenv SYNDICATE_MACHINE_ENABLED" 2>&1); then',
    '"cd \'$DEPLOY_PATH\' && UNIT_TALK_IMAGE_TAG=\'$IMAGE_TAG\' docker compose exec -T api printenv SYNDICATE_MACHINE_ENABLED" 2>/dev/null || true); then',
  );
  const violations = auditParkedModeDeployWorkflow(mutatedSource);
  assert.ok(
    violations.some((violation) => violation.includes('2>/dev/null || true')),
    `expected a stderr-suppression violation, got: ${JSON.stringify(violations)}`,
  );
});

test('static deploy audit detects a missing .unit-talk-release cross-check', () => {
  const mutatedSource = deployWorkflowSource.replaceAll('.unit-talk-release', '.unused-marker');
  const violations = auditParkedModeDeployWorkflow(mutatedSource);
  assert.ok(violations.some((violation) => violation.includes("release record")));
});

test('static deploy audit detects a missing docker-inspect independent cross-check', () => {
  const mutatedSource = deployWorkflowSource.replaceAll('docker inspect', 'docker unused-inspect');
  const violations = auditParkedModeDeployWorkflow(mutatedSource);
  assert.ok(violations.some((violation) => violation.includes('docker inspect')));
});

test('static deploy audit detects a missing public kill-switch verification in production readiness', () => {
  const productionMarker = deployWorkflowSource.indexOf(
    'Confirm syndicate machine gate in production container',
  );
  assert.notEqual(productionMarker, -1);
  const mutatedSource =
    deployWorkflowSource.slice(0, productionMarker) +
    deployWorkflowSource.slice(productionMarker).replaceAll('delivery_kill_switch', 'unused_table');
  const violations = auditParkedModeDeployWorkflow(mutatedSource);
  assert.ok(violations.some((violation) => violation.includes('kill switch')));
});

// ── UTV2-1618 PM review, Bounce 3: executable shell regressions ─────────────
//
// The static string-presence checks above cannot prove the classification
// logic is actually *reachable* under `bash -e` (GitHub Actions' real shell
// for these steps -- confirmed by the workflow logs, `shell: /usr/bin/bash -e
// {0}`), that UNIT_TALK_ENABLED_TARGETS is independently verified via
// docker-inspect rather than compose-exec alone, or that container lookups
// reject ambiguous matches. These tests execute the real production confirm
// script under `bash -e` against a fake `ssh`/`curl` on PATH, so they run the
// actual failure-handling code paths rather than grepping for text.

const productionConfirmScript = runScript(
  workflowStep(
    workflowJob(parseYaml(deployWorkflowSource) as WorkflowRecord, 'promote'),
    'Confirm syndicate machine gate in production container',
  ),
);

const BASE_ENV = {
  DEPLOY_USER: 'deployer',
  DEPLOY_HOST: 'host.example.com',
  DEPLOY_PATH: '/opt/unit-talk',
  IMAGE_NAMESPACE: 'ghcr.io/example/unit-talk-v2',
  IMAGE_TAG: 'sha-abc123',
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key',
};

// Each rule is [substring-to-match-against-the-remote-command, stdout, exitCode, stderr?].
// Rules are tried in order; the first substring match wins. An unmatched
// remote command is a hard test failure (exit 99 with the command echoed),
// not a silent success -- an untested code path must never look "fine" by
// accident.
// Single-quotes a string for safe use as a literal bash word, escaping any
// embedded single quotes via the standard '\'' trick. Match/stdout/stderr
// text here contains literal double quotes (docker --format strings), so
// double-quoting is not an option; this is what actually survives them.
function shQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function writeFakeSsh(dir: string, rules: Array<[string, string, number, string?]>, snapshots = 'exit 99', before = '') {
  const arms = rules
    .map(
      ([match, stdout, exitCode, stderr]) => `
  *${shQuote(match)}*)
    ${stderr ? `printf '%s\\n' ${shQuote(stderr)} >&2` : ':'}
    printf '%b\\n' ${shQuote(stdout)}
    exit ${exitCode}
    ;;`,
    )
    .join('');
  const script = `#!/usr/bin/env bash
cmd="$2"
${before}
case "$cmd" in
  *'docker compose ps -aq api ingestor worker'*)
    ${snapshots}
    ;;${arms}
  *)
    echo "UNMOCKED SSH CALL: $cmd" >&2
    exit 99
    ;;
esac
`;
  const path = join(dir, 'ssh');
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

function writeFakeCurl(dir: string, body: string) {
  const path = join(dir, 'curl');
  writeFileSync(path, `#!/usr/bin/env bash\nprintf '%s' '${body}'\nexit 0\n`);
  chmodSync(path, 0o755);
}

const KILL_SWITCH_BOTH_ENGAGED =
  '[{"target":"best-bets","killed":true},{"target":"trader-insights","killed":true}]';

// WORK-2026121551: the step first looks at the three containers. `timeline`
// gives Docker's view of the service under test for look 1, 2, 3...; the last
// entry repeats. Looks are 5 seconds apart on a made-up server clock, `start`
// is in the same seconds, and the fake sleep is instant.
const SNAPSHOT_COMMAND = 'docker compose ps -aq api ingestor worker';
const CLOCK_ZERO = 1_800_000_000;
type Look = { state?: string; restarts?: number; id?: string; start?: number; only?: string };
/** `down`: a command that fails, the way Docker words it, between that look and the next. */
type Restarts = { service: string; timeline: Look[]; down?: { afterLook: number; command: string } };

function downCheck(dir: string, down: Restarts['down']) {
  if (!down) return '';
  return `if [ "$(cat '${dir}/count')" = "${down.afterLook}" ] && [[ "$cmd" == *${shQuote(down.command)}* ]]; then
  echo 'service is not running' >&2
  exit 1
fi`;
}

function writeFakeSnapshots(dir: string, service: string, timeline: Look[]) {
  mkdirSync(join(dir, 'looks'));
  timeline.forEach((look, index) => {
    const lines = ['worker', 'api', 'ingestor'].map((svc) => {
      const { state = 'running', restarts = 0, id = `cid-${svc}`, start = -600 } = svc === service ? look : {};
      const started = new Date((CLOCK_ZERO + start) * 1000).toISOString().replace('Z', '123456Z');
      return `service=${svc} ${id} ${state} ${restarts} ${started}`;
    });
    writeFileSync(join(dir, 'looks', String(index + 1)), [look.only ?? lines.join('\n'), 'level=warning msg="a compose warning"', ''].join('\n'));
  });
  writeFileSync(join(dir, 'count'), '0');
  writeFileSync(join(dir, 'sleep'), '#!/usr/bin/env bash\nexit 0\n');
  chmodSync(join(dir, 'sleep'), 0o755);
  return `n=$(( $(cat '${dir}/count') + 1 )); echo "$n" > '${dir}/count'
    echo "now=$(( ${CLOCK_ZERO} + 5 * (n - 1) ))"
    [ "$n" -le ${timeline.length} ] || n=${timeline.length}
    cat '${dir}/looks/'"$n"; exit 0`;
}

function runScriptWithMocks(
  script: string,
  sshRules: Array<[string, string, number, string?]>,
  extraEnv: Record<string, string> = {},
  restarts: Restarts = { service: 'ingestor', timeline: [{}] },
) {
  const dir = mkdtempSync(join(tmpdir(), 'utv2-1618-fake-bin-'));
  try {
    writeFakeSsh(dir, sshRules, writeFakeSnapshots(dir, restarts.service, restarts.timeline), downCheck(dir, restarts.down));
    writeFakeCurl(dir, KILL_SWITCH_BOTH_ENGAGED);
    // Run the step from a file, as Actions does (`bash -e {0}`). Passing the
    // ~13 KB script as a `-c` argument is truncated at ~8 KB by the Windows /
    // MSYS command line, which bash then reports as a syntax error.
    const scriptPath = join(dir, 'step.sh');
    writeFileSync(scriptPath, script);
    const result = spawnSync('bash', ['-e', scriptPath], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        SYNDICATE_MACHINE_MODE: 'parked',
        ...BASE_ENV,
        ...extraEnv,
      },
      encoding: 'utf8',
    });
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Standard "everything matches the parked contract" mock table, reused as a
// base by tests that need to inject exactly one discrepancy.
const HAPPY_PATH_SSH_RULES: Array<[string, string, number, string?]> = [
  [".unit-talk-release", BASE_ENV.IMAGE_TAG, 0],
  ["docker compose exec -T api printenv SYNDICATE_MACHINE_ENABLED", "false", 0],
  ["docker compose exec -T ingestor printenv UNIT_TALK_INGESTOR_AUTORUN", "false", 0],
  ["docker compose exec -T ingestor printenv UNIT_TALK_INGESTOR_SCHEDULING_ENABLED", "false", 0],
  ["docker compose exec -T worker printenv UNIT_TALK_WORKER_AUTORUN", "false", 0],
  ["docker compose exec -T worker printenv UNIT_TALK_ENABLED_TARGETS", "none", 0],
  // WORK-2026121566: the worker's card and thread settings, all off.
  ["docker compose exec -T worker printenv UNIT_TALK_PICK_CARDS_ENABLED", "false", 0],
  ["docker compose exec -T worker printenv UNIT_TALK_GAME_THREADS_ENABLED", "false", 0],
  ["docker compose exec -T worker printenv UNIT_TALK_PICK_NOTICES_ENABLED", "false", 0],
  ["docker compose exec -T api printenv UNIT_TALK_PICK_LINE_UPDATES_ENABLED", "false", 0],
  ["docker compose exec -T api printenv UNIT_TALK_PICK_HEDGE_UPDATES_ENABLED", "false", 0],
  ["docker compose exec -T api printenv UNIT_TALK_PICK_AVAILABILITY_UPDATES_ENABLED", "false", 0],
  ["docker compose exec -T worker printenv UNIT_TALK_GAME_THREADS_CHANNEL_ID", "0", 0],
  ["docker ps -q --filter 'label=com.docker.compose.service=api' --filter 'status=running'", "cid-api", 0],
  ['docker inspect --format \'{{index .Config.Labels "com.docker.compose.project"}}\' \'cid-api\'', "unit-talk", 0],
  [
    "docker ps -q --filter 'label=com.docker.compose.service=api' --filter 'label=com.docker.compose.project=unit-talk' --filter 'status=running'",
    "cid-api",
    0,
  ],
  [
    "docker ps -q --filter 'label=com.docker.compose.service=ingestor' --filter 'label=com.docker.compose.project=unit-talk' --filter 'status=running'",
    "cid-ingestor",
    0,
  ],
  [
    "docker ps -q --filter 'label=com.docker.compose.service=worker' --filter 'label=com.docker.compose.project=unit-talk' --filter 'status=running'",
    "cid-worker",
    0,
  ],
  ["docker inspect --format '{{.Config.Image}}' 'cid-api'", `${BASE_ENV.IMAGE_NAMESPACE}/api:${BASE_ENV.IMAGE_TAG}`, 0],
  [
    "docker inspect --format '{{.Config.Image}}' 'cid-ingestor'",
    `${BASE_ENV.IMAGE_NAMESPACE}/ingestor:${BASE_ENV.IMAGE_TAG}`,
    0,
  ],
  [
    "docker inspect --format '{{.Config.Image}}' 'cid-worker'",
    `${BASE_ENV.IMAGE_NAMESPACE}/worker:${BASE_ENV.IMAGE_TAG}`,
    0,
  ],
  [
    "docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' 'cid-api'",
    "SYNDICATE_MACHINE_ENABLED=false\\nUNIT_TALK_PICK_LINE_UPDATES_ENABLED=false\\nUNIT_TALK_PICK_HEDGE_UPDATES_ENABLED=false\\nUNIT_TALK_PICK_AVAILABILITY_UPDATES_ENABLED=false",
    0,
  ],
  [
    "docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' 'cid-ingestor'",
    "UNIT_TALK_INGESTOR_AUTORUN=false\\nUNIT_TALK_INGESTOR_SCHEDULING_ENABLED=false",
    0,
  ],
  [
    "docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' 'cid-worker'",
    "UNIT_TALK_WORKER_AUTORUN=false\\nUNIT_TALK_ENABLED_TARGETS=none\\nUNIT_TALK_PICK_CARDS_ENABLED=false\\nUNIT_TALK_GAME_THREADS_ENABLED=false\\nUNIT_TALK_PICK_NOTICES_ENABLED=false\\nUNIT_TALK_GAME_THREADS_CHANNEL_ID=0",
    0,
  ],
];

test('EXECUTABLE: production confirm step reaches its failure classifier under bash -e when compose-exec fails', () => {
  const rules: Array<[string, string, number, string?]> = [
    [".unit-talk-release", BASE_ENV.IMAGE_TAG, 0],
    [
      "docker compose exec -T api printenv SYNDICATE_MACHINE_ENABLED",
      "",
      1,
      'service "api" is not running',
    ],
  ];
  const result = runScriptWithMocks(productionConfirmScript, rules);
  assert.notEqual(result.status, 0, 'script must fail closed when compose-exec fails');
  assert.match(
    result.stdout,
    /Production api service\/container could not be resolved/,
    `expected the classifier to run and identify the failure; got stdout: ${JSON.stringify(result.stdout)}`,
  );
});

test('EXECUTABLE: reverting to the pre-fix VAR=$(...); STATUS=$? pattern makes the classifier unreachable (proves the original bug)', () => {
  const buggyOldPattern = productionConfirmScript.replace(
    `if API_EXEC_OUTPUT=$(ssh "$DEPLOY_USER@$DEPLOY_HOST" \\
  "cd '$DEPLOY_PATH' && UNIT_TALK_IMAGE_TAG='$IMAGE_TAG' docker compose exec -T api printenv SYNDICATE_MACHINE_ENABLED" 2>&1); then
  API_EXEC_STATUS=0
else
  API_EXEC_STATUS=$?
fi`,
    `API_EXEC_OUTPUT=$(ssh "$DEPLOY_USER@$DEPLOY_HOST" \\
  "cd '$DEPLOY_PATH' && UNIT_TALK_IMAGE_TAG='$IMAGE_TAG' docker compose exec -T api printenv SYNDICATE_MACHINE_ENABLED" 2>&1)
API_EXEC_STATUS=$?`,
  );
  assert.notEqual(buggyOldPattern, productionConfirmScript, 'the reversion must actually change the script');

  const rules: Array<[string, string, number, string?]> = [
    [".unit-talk-release", BASE_ENV.IMAGE_TAG, 0],
    [
      "docker compose exec -T api printenv SYNDICATE_MACHINE_ENABLED",
      "",
      1,
      'service "api" is not running',
    ],
  ];
  const result = runScriptWithMocks(buggyOldPattern, rules);
  assert.notEqual(result.status, 0, 'the old pattern still fails closed (bash -e aborts) -- that was never the bug');
  assert.doesNotMatch(
    result.stdout,
    /Production api service\/container could not be resolved/,
    'the pre-fix pattern must NOT reach the classifier -- bash -e should abort at the plain assignment first',
  );
});

test('EXECUTABLE: production confirm step independently rejects a docker-inspect UNIT_TALK_ENABLED_TARGETS value that disagrees with compose-exec', () => {
  const rules = HAPPY_PATH_SSH_RULES.map((rule) => [...rule]) as Array<[string, string, number, string?]>;
  const workerEnvIdx = rules.findIndex((r) => r[0].includes(".Config.Env") && r[0].includes("'cid-worker'"));
  // compose-exec reports "none" (satisfies the parked-mode compose-level
  // assertion), but the container's real environment says "best-bets" --
  // exactly the scenario an independent cross-check exists to catch.
  rules[workerEnvIdx] = [
    "docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' 'cid-worker'",
    "UNIT_TALK_WORKER_AUTORUN=false\\nUNIT_TALK_ENABLED_TARGETS=best-bets\\nUNIT_TALK_PICK_CARDS_ENABLED=false\\nUNIT_TALK_GAME_THREADS_ENABLED=false\\nUNIT_TALK_PICK_NOTICES_ENABLED=false\\nUNIT_TALK_GAME_THREADS_CHANNEL_ID=0",
    0,
  ];
  const result = runScriptWithMocks(productionConfirmScript, rules);
  assert.notEqual(result.status, 0);
  assert.match(
    result.stdout,
    /docker-inspect value mismatch for worker\/UNIT_TALK_ENABLED_TARGETS/,
    `expected the inspect-layer mismatch to be caught; got stdout: ${JSON.stringify(result.stdout)}`,
  );
});

test('EXECUTABLE: removing UNIT_TALK_ENABLED_TARGETS from the docker-inspect loop lets the same real discrepancy through undetected (proves the original gap)', () => {
  const mutatedScript = productionConfirmScript.replace(
    ` \\
            "worker:UNIT_TALK_ENABLED_TARGETS:$REQUESTED_ENABLED_TARGETS"`,
    '',
  );
  assert.notEqual(mutatedScript, productionConfirmScript, 'the reversion must actually remove the loop entry');

  const rules = HAPPY_PATH_SSH_RULES.map((rule) => [...rule]) as Array<[string, string, number, string?]>;
  const workerEnvIdx = rules.findIndex((r) => r[0].includes(".Config.Env") && r[0].includes("'cid-worker'"));
  rules[workerEnvIdx] = [
    "docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' 'cid-worker'",
    "UNIT_TALK_WORKER_AUTORUN=false\\nUNIT_TALK_ENABLED_TARGETS=best-bets\\nUNIT_TALK_PICK_CARDS_ENABLED=false\\nUNIT_TALK_GAME_THREADS_ENABLED=false\\nUNIT_TALK_PICK_NOTICES_ENABLED=false\\nUNIT_TALK_GAME_THREADS_CHANNEL_ID=0",
    0,
  ];
  const result = runScriptWithMocks(mutatedScript, rules);
  assert.equal(
    result.status,
    0,
    `without the loop entry, the real best-bets/none discrepancy should go undetected and the script should exit 0; got: ${JSON.stringify(result)}`,
  );
});

test('EXECUTABLE: production confirm step rejects ambiguous container evidence when a service+project filter matches more than one container', () => {
  const rules = HAPPY_PATH_SSH_RULES.map((rule) => [...rule]) as Array<[string, string, number, string?]>;
  const workerPsIdx = rules.findIndex(
    (r) => r[0] === "docker ps -q --filter 'label=com.docker.compose.service=worker' --filter 'label=com.docker.compose.project=unit-talk' --filter 'status=running'",
  );
  rules[workerPsIdx] = [rules[workerPsIdx][0], "cid-worker-1\\ncid-worker-2", 0];
  const result = runScriptWithMocks(productionConfirmScript, rules);
  assert.notEqual(result.status, 0);
  assert.match(
    result.stdout,
    /expected exactly one, evidence is ambiguous/,
    `expected an ambiguous-match rejection; got stdout: ${JSON.stringify(result.stdout)}`,
  );
});

// ---------------------------------------------------------------------------
// UTV2-1923 — the bounded `human-capper` mode
// ---------------------------------------------------------------------------
//
// `human-capper` is a third deploy mode, not a loosening of `parked`. It is
// parked in every respect the readiness contract measures — provider
// ingestion, the syndicate machine, system picks — and differs in exactly one:
// the outbox worker is allowed to run, so that an operator-approved human
// capper pick has something to carry it.
//
// Two properties have to hold together, and the second is the one worth a
// test: the new mode does what it says, AND `parked` still does exactly what
// it did before. The audit above already proves the second for every gate it
// covers; these add the first, plus the assertions specific to this mode.

function modeCaseBlock(source: string, mode: string): string[] {
  const blocks: string[] = [];
  const pattern = new RegExp(`\\n\\s*${mode}\\)\\n([\\s\\S]*?);;`, 'gu');
  for (const match of source.matchAll(pattern)) {
    blocks.push(match[1] ?? '');
  }
  return blocks;
}

test('UTV2-1923: human-capper mode runs the worker and nothing else', () => {
  const blocks = modeCaseBlock(deployWorkflowSource, 'human-capper').filter((block) =>
    block.includes('SYNDICATE_MACHINE_ENABLED'),
  );
  assert.equal(blocks.length, 2, 'canary and production must each derive the mode');

  for (const block of blocks) {
    assert.match(block, /SYNDICATE_MACHINE_ENABLED=false/u);
    assert.match(block, /_ingestor_autorun=false/u);
    assert.match(block, /_ingestor_scheduling_enabled=false/u);
    assert.match(
      block,
      /_worker_autorun=true/u,
      'the worker is the single thing human-capper mode releases',
    );
  }
});

test('UTV2-1923: parked mode is unchanged — all four flags still false', () => {
  const blocks = modeCaseBlock(deployWorkflowSource, 'parked').filter((block) =>
    block.includes('SYNDICATE_MACHINE_ENABLED'),
  );
  assert.equal(blocks.length, 2);

  for (const block of blocks) {
    assert.match(block, /SYNDICATE_MACHINE_ENABLED=false/u);
    assert.match(block, /_ingestor_autorun=false/u);
    assert.match(block, /_ingestor_scheduling_enabled=false/u);
    assert.match(
      block,
      /_worker_autorun=false/u,
      'adding a third mode must not have released the worker in parked mode',
    );
  }
});

test('UTV2-1923: human-capper mode names its one target literally, not from a secret', () => {
  // The same refusal-to-trust-the-configured-value that parked mode makes.
  // `UNIT_TALK_ENABLED_TARGETS` is overridden rather than read, so a stale or
  // wrong secret cannot widen what this mode delivers to.
  const occurrences = deployWorkflowSource.match(
    /elif \[ "\$SYNDICATE_MACHINE_MODE" = "human-capper" \] \|\| \[ "\$SYNDICATE_MACHINE_MODE" = "human-capper-data" \]; then\n(?:.*\n)*?\s*_enabled_targets="official-picks"\n\s*_dist_targets="discord:official-picks"\n\s*_human_capper_delivery=true/gu,
  );
  assert.equal(occurrences?.length, 2, 'canary and production must both pin the target');
});

test('UTV2-1923: the API delivery posture defaults to false on every path', () => {
  const declarations = deployWorkflowSource.match(/^\s*_human_capper_delivery=false$/gmu);
  assert.equal(
    declarations?.length,
    2,
    'each deploy block must declare the posture off BEFORE the mode branch, so no path leaves it unset',
  );

  const writes = deployWorkflowSource.match(
    /"UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED=\$_human_capper_delivery"/gu,
  );
  assert.equal(writes?.length, 2, 'both env files must carry the posture');
});

test('UTV2-1923: human-capper mode refuses to deploy with a SHARED official-picks mapping', () => {
  // The assertion inverted when routing became per capper. A single mapping for
  // `discord:official-picks` is no longer the prerequisite -- it is the defect,
  // because it is the only way every capper's picks could reach one channel.
  const guards = deployWorkflowSource.match(
    /if \[ "\$SYNDICATE_MACHINE_MODE" = "human-capper" \] \|\| \[ "\$SYNDICATE_MACHINE_MODE" = "human-capper-data" \]; then\n\s*_official_channel=/gu,
  );
  assert.equal(guards?.length, 2, 'canary and production must both assert the mapping');

  assert.equal(
    (deployWorkflowSource.match(/Human capper target must not be shared-mapped/gu) ?? []).length,
    2,
    'both blocks must refuse a shared channel mapping for the human delivery target',
  );
  assert.equal(
    (deployWorkflowSource.match(/Human capper target unmapped/gu) ?? []).length,
    0,
    'the old "must be mapped" assertion must be gone, not merely supplemented',
  );
  assert.match(
    deployWorkflowSource,
    /cappers\.metadata\.discord\.picksChannelId/u,
    'the deploy must name where the destination actually comes from',
  );
});

test('UTV2-1923: the mode is not reachable from the syndicate-machine secret', () => {
  // `human-capper` is derived in the verify job from a repository *variable*,
  // after the secret has been validated as `active` or `parked`. It is
  // deliberately not a third accepted value of the secret: that keeps
  // activation a deliberate, separately-held decision rather than a typo in an
  // existing one.
  const secretCase = deployWorkflowSource.match(
    /case "\$SECRET_SYNDICATE_MACHINE_ENABLED" in\n([\s\S]*?)\n\s*esac/u,
  )?.[1];
  assert.ok(secretCase, 'the syndicate-machine secret must still be validated by a case block');
  assert.doesNotMatch(
    secretCase,
    /human-capper/u,
    'the secret validator must still accept only active and parked',
  );

  assert.match(
    deployWorkflowSource,
    /if \[ "\$syndicate_machine_mode" = "parked" \] && \[ "\$\{VAR_HUMAN_CAPPER_DELIVERY_ENABLED:-\}" = "true" \]; then\n\s*syndicate_machine_mode=human-capper/u,
  );
  assert.match(
    deployWorkflowSource,
    /elif \[ "\$syndicate_machine_mode" = "active" \] && \[ "\$\{VAR_HUMAN_CAPPER_DELIVERY_ENABLED:-\}" = "true" \]; then/u,
    'active + the human-capper variable must be a hard error, never a silent precedence',
  );
});

test('UTV2-1923: production readiness asserts the human-capper posture as tightly as parked', () => {
  assert.match(
    deployWorkflowSource,
    /if \[ "\$SYNDICATE_MACHINE_MODE" = "human-capper" \] && \[ "\$ENABLED_TARGETS_VALUE" != "official-picks" \]; then/u,
    'the production container must be confirmed to carry exactly the one target',
  );
});

// ── WORK-2026121520: human-capper-data ──────────────────────────────────────
//
// Human-capper plus bounded SGO ingestion. Two properties matter most: the
// ingestor cannot be switched on without a complete, valid budget, and turning
// it on changes nothing about delivery. Both are proven by running the real
// step scripts, not by matching their text.

const DATA_VARS: Record<string, string> = {
  UNIT_TALK_INGESTOR_LEAGUES: 'NBA',
  UNIT_TALK_INGESTOR_POLL_MS: '600000',
  UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '50',
  UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: '1000',
  UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY: '7000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '300000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY: '3000000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH: '100000',
};
const DATA_LINES = [
  ...Object.entries(DATA_VARS).map(([name, value]) => `${name}=${value}`),
  'UNIT_TALK_SGO_BUDGET_HEADROOM=0.7',
  'UNIT_TALK_SGO_STOP_FRACTION=0.8',
];
// WORK-2026121518's two storage limits: optional, and written only when set.
const STORAGE_LINES = [
  'UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES=40000000000',
  'UNIT_TALK_INGESTOR_MAX_DAILY_GROWTH_BYTES=6000000000',
];
const FLAG_LINES = [
  'UNIT_TALK_INGESTOR_SKIP_RESULTS=true',
  'UNIT_TALK_INGESTOR_HISTORY_RETENTION_ENABLED=false',
  'SYSTEM_PICK_SCANNER_ENABLED=false',
  'BOARD_PICK_WRITER_ENABLED=false',
];
const WEBHOOK = 'https://hooks.example.test/not-a-real-hook';
const WORKFLOW_SHA = 'a'.repeat(40);

/** Runs the real verify step in human-capper-data mode, with `overrides` applied. */
function validateDataMode(overrides: Record<string, string> = {}, options: { realPnpm?: boolean } = {}) {
  const script = runScript(
    workflowStep(
      workflowJob(parseYaml(deployWorkflowSource) as WorkflowRecord, 'verify'),
      'Validate production secret inventory',
    ),
  );
  const dir = mkdtempSync(join(tmpdir(), 'work-1520-verify-'));
  const outputPath = join(dir, 'output.txt');
  writeFileSync(outputPath, '');
  writeFileSync(join(dir, 'step.sh'), script);
  // `pnpm exec` costs about a second a call; most cases use tsx directly.
  writeFileSync(join(dir, 'pnpm'), '#!/usr/bin/env bash\nshift\nexec "./node_modules/.bin/$1" "${@:2}"\n');
  chmodSync(join(dir, 'pnpm'), 0o755);
  const secrets = Object.fromEntries(
    ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'DISCORD_BOT_TOKEN',
      'DISCORD_CLIENT_ID', 'UNIT_TALK_BOT_API_KEY', 'UNIT_TALK_INGESTOR_API_KEY', 'SGO_API_KEY',
      'UNIT_TALK_DEPLOY_HOST', 'UNIT_TALK_DEPLOY_SSH_KEY', 'CADDY_DOMAIN', 'UNIT_TALK_WEB_DOMAIN',
      'UNIT_TALK_SMART_FORM_DOMAIN', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'NEXTAUTH_SECRET',
      'ALLOWED_CAPPER_EMAILS'].map((name) => [`SECRET_${name}`, `fixture-${name}`]),
  );
  try {
    const result = spawnSync('bash', ['-e', join(dir, 'step.sh')], {
      cwd: process.cwd(),
      env: {
        HOME: process.env['HOME'] ?? dir,
        PATH: options.realPnpm ? process.env['PATH'] : `${dir}${delimiter}${process.env['PATH']}`,
        ...secrets,
        SECRET_SYNDICATE_MACHINE_ENABLED: 'false',
        SECRET_UNIT_TALK_OPS_ALERT_WEBHOOK_URL: WEBHOOK,
        VAR_HUMAN_CAPPER_DELIVERY_ENABLED: 'true',
        VAR_SGO_INGESTION_ENABLED: 'true',
        GITHUB_SHA: WORKFLOW_SHA,
        GITHUB_OUTPUT: outputPath,
        ...DATA_VARS,
        ...overrides,
      },
      encoding: 'utf8',
    });
    return { status: result.status, log: `${result.stdout}${result.stderr}`, output: readFileSync(outputPath, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertRefused(overrides: Record<string, string>, reason: RegExp) {
  const result = validateDataMode(overrides);
  const label = JSON.stringify(overrides);
  assert.notEqual(result.status, 0, `${label} must fail the deploy`);
  assert.match(result.log, reason, `${label} must say why`);
  assert.doesNotMatch(result.output, /^mode=/mu, `${label} must not emit any mode`);
  assert.doesNotMatch(result.output, /UNIT_TALK_SGO/u, `${label} must not emit any setting`);
}

test('WORK-2026121520: the verify step resolves human-capper-data and logs the settings', () => {
  const result = validateDataMode({}, { realPnpm: true });
  assert.equal(result.status, 0, result.log);
  assert.match(result.output, /^mode=human-capper-data$/mu);
  const emitted = result.output.match(/^sgo_data_env<<SGO_DATA_ENV_END\n([\s\S]*?)\nSGO_DATA_ENV_END$/mu)?.[1];
  assert.deepEqual(emitted?.split('\n'), DATA_LINES);
  for (const line of DATA_LINES) assert.ok(result.log.includes(line), `${line} must be in the deploy log`);
  assert.ok(!`${result.log}${result.output}`.includes(WEBHOOK), 'the webhook value must never be printed');
  assert.ok(!`${result.log}${result.output}`.includes('fixture-SGO_API_KEY'), 'no key may be printed');
});

test('WORK-2026121520: the mode is off unless the variable is exactly true, and only on top of human-capper', () => {
  for (const value of ['', 'false']) {
    const result = validateDataMode({ VAR_SGO_INGESTION_ENABLED: value });
    assert.equal(result.status, 0, result.log);
    assert.match(result.output, /^mode=human-capper$/mu);
    assert.doesNotMatch(result.output, /sgo_data_env/u);
  }
  for (const value of ['TRUE', 'yes', '1', ' true']) {
    assertRefused({ VAR_SGO_INGESTION_ENABLED: value }, /must be exactly 'true', 'false' or unset/u);
  }
  assertRefused({ VAR_HUMAN_CAPPER_DELIVERY_ENABLED: '' }, /the base mode is 'parked'/u);
  assertRefused(
    { SECRET_SYNDICATE_MACHINE_ENABLED: 'true', VAR_HUMAN_CAPPER_DELIVERY_ENABLED: '' },
    /the base mode is 'active'/u,
  );
  assertRefused({ VAR_PROVIDER_INGESTION_POSTURE: 'parked' }, /PROVIDER_INGESTION_POSTURE is 'parked'/u);
});

test('WORK-2026121520: results stay off unless their own variable is exactly true', () => {
  for (const value of ['', 'false', 'TRUE', 'True', '1', 'yes', ' true', 'true ', 'collect']) {
    const result = validateDataMode({ VAR_SGO_RESULTS_ENABLED: value });
    assert.equal(result.status, 0, result.log);
    assert.match(result.output, /^sgo_results=skip$/mu, JSON.stringify(value));
    assert.equal(/::warning::UNIT_TALK_SGO_RESULTS_ENABLED/u.test(result.log), !['', 'false'].includes(value), JSON.stringify(value));
  }
  const on = validateDataMode({ VAR_SGO_RESULTS_ENABLED: 'true' });
  assert.equal(on.status, 0, on.log);
  assert.match(on.output, /^sgo_results=collect$/mu);
  // GitHub blanks an output that contains a secret's value. SYNDICATE_MACHINE_ENABLED
  // is such a secret, so neither word may appear in what one job hands to the next.
  assert.doesNotMatch(on.output, /true|false/u);
  // Outside this mode the variable does nothing at all.
  const off = validateDataMode({ VAR_SGO_RESULTS_ENABLED: 'true', VAR_SGO_INGESTION_ENABLED: '' });
  assert.equal(off.status, 0, off.log);
  assert.doesNotMatch(off.output, /sgo_results/u);
});

test('WORK-2026121520: the results choice is handed from verify to canary to promote', () => {
  const workflow = parseYaml(deployWorkflowSource) as WorkflowRecord;
  const job = (id: string) => workflowJob(workflow, id) as { outputs?: Record<string, string>; env?: Record<string, string> };
  assert.equal(job('verify').outputs?.['sgo_results'], '${{ steps.syndicate-mode.outputs.sgo_results }}');
  assert.equal(job('canary').outputs?.['sgo_results'], '${{ needs.verify.outputs.sgo_results }}');
  assert.equal(job('canary').env?.['SGO_RESULTS'], '${{ needs.verify.outputs.sgo_results }}');
  assert.equal(job('promote').env?.['SGO_RESULTS'], '${{ needs.canary.outputs.sgo_results }}');
});

test('WORK-2026121520: every missing or invalid setting refuses the deploy', () => {
  for (const name of Object.keys(DATA_VARS)) {
    assertRefused({ [name]: '' }, new RegExp(name, 'u'));
    assertRefused({ [name]: 'junk' }, new RegExp(name, 'u'));
  }
  for (const leagues of ['nba', 'NBA,WNBA', 'NBA,', 'NBA,NBA', 'ncaaf', 'NCAAB,NCAAB', 'NBA,NCAA', 'ufc', 'MMA']) {
    assertRefused({ UNIT_TALK_INGESTOR_LEAGUES: leagues }, /UNIT_TALK_INGESTOR_LEAGUES/u);
  }
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ UNIT_TALK_INGESTOR_POLL_MS: '0' }, /UNIT_TALK_INGESTOR_POLL_MS/u],
    [{ UNIT_TALK_INGESTOR_POLL_MS: '1.5' }, /UNIT_TALK_INGESTOR_POLL_MS/u],
    [{ UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: 'unlimited' }, /PER_HOUR must be a positive whole number/u],
    [{ UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '1001' }, /PER_MINUTE must not exceed the hourly/u],
    [{ UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: '7001' }, /REQUESTS_PER_HOUR must not exceed the daily/u],
    [{ UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '3000001' }, /OBJECTS_PER_HOUR must not exceed the daily/u],
    [{ UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH: '142' }, /monthly object limit times the headroom/u],
    [{ UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '2' }, /request limit times the headroom/u],
    [{ UNIT_TALK_SGO_BUDGET_HEADROOM: '0.8' }, /must be below UNIT_TALK_SGO_STOP_FRACTION \(0\.8\)/u],
    [{ UNIT_TALK_SGO_STOP_FRACTION: '0.7' }, /\(0\.7\) must be below/u],
    [{ UNIT_TALK_SGO_BUDGET_HEADROOM: '0' }, /UNIT_TALK_SGO_BUDGET_HEADROOM must be above 0/u],
    [{ UNIT_TALK_SGO_STOP_FRACTION: '0.81' }, /UNIT_TALK_SGO_STOP_FRACTION must be above 0/u],
    [{ UNIT_TALK_SGO_STOP_CLEAR_ID: 'a b' }, /UNIT_TALK_SGO_STOP_CLEAR_ID/u],
    [{ UNIT_TALK_SGO_STOP_CLEAR_ID: 'a\nUNIT_TALK_ENABLED_TARGETS=best-bets' }, /UNIT_TALK_SGO_STOP_CLEAR_ID/u],
    [{ UNIT_TALK_OPEN_PICK_CHECK_MS: '30000' }, /UNIT_TALK_OPEN_PICK_CHECK_MS must be unset, or/u],
    [{ UNIT_TALK_OPEN_PICK_CHECK_MS: 'true' }, /UNIT_TALK_OPEN_PICK_CHECK_MS must be unset, or/u],
    [{ SECRET_UNIT_TALK_OPS_ALERT_WEBHOOK_URL: ' ' }, /UNIT_TALK_OPS_ALERT_WEBHOOK_URL is missing/u],
  ];
  for (const [overrides, reason] of cases) assertRefused(overrides, reason);
});

test('WORK-2026121520: unlimited windows, set shares and a clear id are passed through', () => {
  const result = validateDataMode({
    UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: 'unlimited',
    UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH: 'unlimited',
    UNIT_TALK_SGO_BUDGET_HEADROOM: '0.5',
    UNIT_TALK_SGO_STOP_FRACTION: '0.6',
    UNIT_TALK_SGO_STOP_CLEAR_ID: '11111111-2222-3333-4444-555555555555',
    UNIT_TALK_INGESTOR_LEAGUES: 'NBA, NHL',
    UNIT_TALK_OPEN_PICK_CHECK_MS: '60000',
  });
  assert.equal(result.status, 0, result.log);
  for (const line of [
    'UNIT_TALK_INGESTOR_LEAGUES=NBA,NHL',
    'UNIT_TALK_OPEN_PICK_CHECK_MS=60000',
    'UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE=unlimited',
    'UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH=unlimited',
    'UNIT_TALK_SGO_BUDGET_HEADROOM=0.5',
    'UNIT_TALK_SGO_STOP_FRACTION=0.6',
    'UNIT_TALK_SGO_STOP_CLEAR_ID=11111111-2222-3333-4444-555555555555',
  ]) assert.ok(result.output.split('\n').includes(line), line);
});

test('WORK-2026122861: college leagues and UFC pass the deploy check only when named', () => {
  for (const leagues of ['NCAAF', 'NCAAB', 'UFC', 'NBA,NFL,MLB,NHL,NCAAF,NCAAB,UFC']) {
    const result = validateDataMode({ UNIT_TALK_INGESTOR_LEAGUES: leagues });
    assert.equal(result.status, 0, result.log);
    assert.ok(result.output.split('\n').includes(`UNIT_TALK_INGESTOR_LEAGUES=${leagues}`), leagues);
  }
  assertRefused({ UNIT_TALK_INGESTOR_LEAGUES: '' }, /UNIT_TALK_INGESTOR_LEAGUES/u);
});

test('WORK-2026122861: every league the deploy check accepts is one the collector can start with', () => {
  const list = readFileSync(DEPLOY_WORKFLOW_PATH, 'utf8').match(/!(\[[^\]]*\])\.includes\(league\)/u);
  const accepted = JSON.parse(list![1]!) as string[];
  assert.ok(accepted.includes('UFC'));
  assert.deepEqual(accepted.filter((league) => !isReadableSgoLeague(league)), []);
});

test('WORK-2026121520: each storage limit is optional, passed through when valid, and refuses the deploy when not', () => {
  const [total, daily] = STORAGE_LINES.map((line) => line.split('=')) as [[string, string], [string, string]];
  const settings = (result: ReturnType<typeof validateDataMode>) =>
    result.output.split('\n').filter((line) => line.includes('_BYTES='));
  assert.deepEqual(settings(validateDataMode({ [total[0]]: '', [daily[0]]: ' ' })), [], 'unset keeps the ingestor defaults');
  assert.deepEqual(settings(validateDataMode({ [daily[0]]: daily[1] })), [STORAGE_LINES[1]]);
  const both = validateDataMode(Object.fromEntries([total, daily]));
  assert.equal(both.status, 0, both.log);
  assert.deepEqual(settings(both), STORAGE_LINES);
  for (const [name, ceiling] of [[total[0], '45000000000'], [daily[0], '6000000000']] as const) {
    assert.equal(validateDataMode({ [name]: ceiling }).status, 0, `${name} accepts its maximum`);
    for (const bad of [String(Number(ceiling) + 1), '0', '-1', '1.5', '1e9', '01', '4,000', '4_000', '4GB', `1\nUNIT_TALK_ENABLED_TARGETS=best-bets`]) {
      assertRefused({ [name]: bad }, new RegExp(`${name} must be`, 'u'));
    }
  }
});

test('WORK-2026121520: an image tag that is not the workflow commit is refused', () => {
  for (const tag of ['b'.repeat(40), 'v1.2.3', 'latest', 'aaaaaaa']) {
    assertRefused({ REQUESTED_IMAGE_TAG: tag }, /image_tag must be empty or this workflow's own commit/u);
  }
  assert.equal(validateDataMode({ REQUESTED_IMAGE_TAG: WORKFLOW_SHA }).status, 0);
  // Images are built from the workflow commit, so an old commit can only arrive
  // by running an old checkout. This proves the guard each such checkout lacks.
  const dir = mkdtempSync(join(tmpdir(), 'work-1520-old-'));
  try {
    const guard = deployWorkflowSource.match(/if ! (grep -q 'env\\\.UNIT_TALK_INGESTOR_HISTORY_RETENTION_ENABLED' (\S+)); then/u);
    assert.ok(guard, 'the retention guard check must exist');
    assert.equal(spawnSync('bash', ['-c', guard[1]!], { cwd: process.cwd() }).status, 0);
    writeFileSync(join(dir, 'old.ts'), 'runHistoryRetention();\n');
    assert.equal(spawnSync('bash', ['-c', guard[1]!.replace(guard[2]!, 'old.ts')], { cwd: dir }).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs a job's real env writer and returns the .env.production it would send. */
function writeProductionEnv(jobId: string, mode: string, overrides: Record<string, string> = {}) {
  const script = runScript(
    workflowStep(workflowJob(parseYaml(deployWorkflowSource) as WorkflowRecord, jobId), 'Write .env.production to server'),
  );
  const dir = mkdtempSync(join(tmpdir(), 'work-1520-env-'));
  try {
    writeFileSync(join(dir, 'ssh'), `#!/usr/bin/env bash\ncat > ${shQuote(join(dir, 'sent'))}\n`);
    chmodSync(join(dir, 'ssh'), 0o755);
    writeFileSync(join(dir, 'sent'), '');
    writeFileSync(join(dir, 'step.sh'), script);
    const result = spawnSync('bash', ['-e', join(dir, 'step.sh')], {
      cwd: process.cwd(),
      env: {
        PATH: `${dir}${delimiter}${process.env['PATH']}`,
        ...BASE_ENV,
        NEXTAUTH_SECRET: 'nextauth',
        // Hostile on purpose: neither delivery mode may read these two.
        UNIT_TALK_ENABLED_TARGETS: 'best-bets,trader-insights,exclusive-insights',
        UNIT_TALK_DISTRIBUTION_TARGETS: 'discord:123456789012345678',
        UNIT_TALK_OPS_ALERT_WEBHOOK_URL: WEBHOOK,
        SYNDICATE_MACHINE_MODE: mode,
        ...overrides,
      },
      encoding: 'utf8',
    });
    return {
      status: result.status,
      log: `${result.stdout}${result.stderr}`,
      lines: readFileSync(join(dir, 'sent'), 'utf8').split('\n').filter(Boolean),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SGO_DATA_ENV = DATA_LINES.join('\n');

for (const jobId of ['canary', 'promote']) {
  test(`WORK-2026121520 ${jobId}: data mode differs from human-capper only by ingestion settings, so delivery is identical`, () => {
    const humanCapper = writeProductionEnv(jobId, 'human-capper');
    const data = writeProductionEnv(jobId, 'human-capper-data', { SGO_DATA_ENV });
    assert.equal(humanCapper.status, 0, humanCapper.log);
    assert.equal(data.status, 0, data.log);

    // Exact on purpose: any other changed or added line, such as a target, a
    // channel map or a delivery flag, fails here.
    assert.deepEqual(data.lines.filter((line) => !humanCapper.lines.includes(line)), [
      'UNIT_TALK_INGESTOR_AUTORUN=true', ...DATA_LINES, ...FLAG_LINES,
    ]);
    assert.deepEqual(humanCapper.lines.filter((line) => !data.lines.includes(line)), [
      'UNIT_TALK_INGESTOR_AUTORUN=false',
    ]);
    const names = data.lines.map((line) => line.split('=')[0]);
    assert.equal(new Set(names).size, names.length, 'no variable may be written twice');
    for (const line of [
      'SYNDICATE_MACHINE_ENABLED=false',
      'UNIT_TALK_INGESTOR_SCHEDULING_ENABLED=false',
      'UNIT_TALK_ENABLED_TARGETS=official-picks',
      'UNIT_TALK_DISTRIBUTION_TARGETS=discord:official-picks',
    ]) assert.ok(data.lines.includes(line), line);
    assert.ok(!names.includes('UNIT_TALK_SGO_INGESTION_ENABLED'), 'the deploy switch must not reach a container');
    assert.ok(!names.includes('UNIT_TALK_PROVIDER_OFFER_STAGING_MODE'));
  });

  test(`WORK-2026121520 ${jobId}: storage limits reach the file when set, and nothing else changes`, () => {
    const without = writeProductionEnv(jobId, 'human-capper-data', { SGO_DATA_ENV });
    const withLimits = writeProductionEnv(jobId, 'human-capper-data', { SGO_DATA_ENV: [...DATA_LINES, ...STORAGE_LINES].join('\n') });
    assert.equal(withLimits.status, 0, withLimits.log);
    assert.deepEqual(withLimits.lines.filter((line) => !without.lines.includes(line)), STORAGE_LINES);
    assert.deepEqual(without.lines.filter((line) => !withLimits.lines.includes(line)), []);
  });

  test(`WORK-2026121520 ${jobId}: only the exact word collect turns results on, and turning them off again leaves nothing behind`, () => {
    const off = writeProductionEnv(jobId, 'human-capper-data', { SGO_DATA_ENV });
    for (const value of ['', 'skip', 'true', 'COLLECT', ' collect', 'junk']) {
      const result = writeProductionEnv(jobId, 'human-capper-data', { SGO_DATA_ENV, SGO_RESULTS: value });
      assert.equal(result.status, 0, result.log);
      assert.deepEqual(result.lines, off.lines, JSON.stringify(value));
    }
    assert.ok(off.lines.includes('UNIT_TALK_INGESTOR_SKIP_RESULTS=true'));
    const on = writeProductionEnv(jobId, 'human-capper-data', { SGO_DATA_ENV, SGO_RESULTS: 'collect' });
    assert.deepEqual(on.lines.filter((line) => !off.lines.includes(line)), ['UNIT_TALK_INGESTOR_SKIP_RESULTS=false']);
    assert.deepEqual(off.lines.filter((line) => !on.lines.includes(line)), ['UNIT_TALK_INGESTOR_SKIP_RESULTS=true']);
  });

  test(`WORK-2026121520 ${jobId}: the other three modes ignore the data settings completely`, () => {
    for (const mode of ['parked', 'human-capper', 'active']) {
      const plain = writeProductionEnv(jobId, mode);
      const withData = writeProductionEnv(jobId, mode, { SGO_DATA_ENV, SGO_RESULTS: 'collect' });
      assert.equal(plain.status, 0, plain.log);
      assert.deepEqual(withData.lines, plain.lines);
      assert.equal(plain.lines.some((line) => /SGO_MAX|INGESTOR_LEAGUES|SKIP_RESULTS|RETENTION|SCANNER|PICK_WRITER/u.test(line)), false);
    }
  });

  test(`WORK-2026121520 ${jobId}: data mode refuses a smuggled, missing or unmapped setting`, () => {
    const refusals: Array<[Record<string, string>, RegExp]> = [
      [{}, /UNIT_TALK_INGESTOR_LEAGUES is missing/u],
      [{ SGO_DATA_ENV: `${SGO_DATA_ENV}\nUNIT_TALK_ENABLED_TARGETS=best-bets` }, /Unexpected line/u],
      [{ SGO_DATA_ENV: `${SGO_DATA_ENV}\nUNIT_TALK_INGESTOR_HISTORY_RETENTION_ENABLED=true` }, /Unexpected line/u],
      [{ SGO_DATA_ENV, UNIT_TALK_OPS_ALERT_WEBHOOK_URL: '' }, /UNIT_TALK_OPS_ALERT_WEBHOOK_URL is empty/u],
      [{ SGO_DATA_ENV, UNIT_TALK_DISCORD_TARGET_MAP: '{"discord:official-picks":"1"}' }, /must not be shared-mapped/u],
    ];
    for (const line of DATA_LINES) {
      const name = line.split('=')[0]!;
      refusals.push([{ SGO_DATA_ENV: DATA_LINES.filter((other) => other !== line).join('\n') }, new RegExp(`${name} is missing`, 'u')]);
    }
    for (const [overrides, reason] of refusals) {
      const result = writeProductionEnv(jobId, 'human-capper-data', overrides);
      assert.notEqual(result.status, 0, `${reason} must refuse`);
      assert.match(result.log, reason);
      assert.deepEqual(result.lines, [], 'nothing may reach the server');
    }
    assert.notEqual(writeProductionEnv(jobId, 'human-capper-dat', { SGO_DATA_ENV }).status, 0, 'an unknown mode must fail');
  });
}

const DATA_CONTAINER_ENV: Record<'api' | 'ingestor' | 'worker', Record<string, string>> = {
  api: {
    SYNDICATE_MACHINE_ENABLED: 'false',
    SYSTEM_PICK_SCANNER_ENABLED: 'false',
    BOARD_PICK_WRITER_ENABLED: 'false',
    UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: 'true',
    UNIT_TALK_PICK_LINE_UPDATES_ENABLED: 'false',
    UNIT_TALK_PICK_HEDGE_UPDATES_ENABLED: 'false',
    UNIT_TALK_PICK_AVAILABILITY_UPDATES_ENABLED: 'false',
  },
  ingestor: {
    UNIT_TALK_INGESTOR_AUTORUN: 'true',
    UNIT_TALK_INGESTOR_SCHEDULING_ENABLED: 'false',
    UNIT_TALK_INGESTOR_SKIP_RESULTS: 'true',
    UNIT_TALK_INGESTOR_HISTORY_RETENTION_ENABLED: 'false',
    ...Object.fromEntries([...DATA_LINES, ...STORAGE_LINES].map((line) => line.split('=') as [string, string])),
  },
  worker: {
    UNIT_TALK_WORKER_AUTORUN: 'true',
    UNIT_TALK_ENABLED_TARGETS: 'official-picks',
    UNIT_TALK_DISTRIBUTION_TARGETS: 'discord:official-picks',
    UNIT_TALK_PICK_CARDS_ENABLED: 'false',
    UNIT_TALK_GAME_THREADS_ENABLED: 'false',
    UNIT_TALK_PICK_NOTICES_ENABLED: 'false',
    UNIT_TALK_GAME_THREADS_CHANNEL_ID: '0',
  },
};

function confirmDataMode(wrong?: { service: string; name: string; value: string; via: 'exec' | 'inspect' | 'both' }, results = 'skip', restarts?: Restarts) {
  const value = (service: string, name: string, right: string, via: string) =>
    wrong && wrong.service === service && wrong.name === name && (wrong.via === via || wrong.via === 'both') ? wrong.value : right;
  const rules: Array<[string, string, number, string?]> = [];
  for (const [service, env] of Object.entries(DATA_CONTAINER_ENV)) {
    for (const [name, right] of Object.entries(env)) {
      rules.push([`docker compose exec -T ${service} printenv ${name}`, value(service, name, right, 'exec'), 0]);
    }
    rules.push([
      `docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' 'cid-${service}'`,
      Object.entries(env).map(([name, right]) => `${name}=${value(service, name, right, 'inspect')}`).join('\\n'),
      0,
    ]);
  }
  return runScriptWithMocks(productionConfirmScript, [...rules, ...HAPPY_PATH_SSH_RULES], {
    SYNDICATE_MACHINE_MODE: 'human-capper-data',
    SGO_DATA_ENV: [...DATA_LINES, ...STORAGE_LINES].join('\n'),
    SGO_RESULTS: results,
  }, restarts);
}

test('EXECUTABLE WORK-2026121520: production readiness passes on the exact data-mode settings', () => {
  const result = confirmDataMode();
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /"mode":"human-capper-data"/u);
});

test('EXECUTABLE WORK-2026121520: production readiness requires results off, or on only when asked for', () => {
  const on = { service: 'ingestor', name: 'UNIT_TALK_INGESTOR_SKIP_RESULTS', value: 'false', via: 'both' } as const;
  assert.equal(confirmDataMode(on, 'collect').status, 0, 'results on, as asked');
  for (const results of ['skip', '', 'junk']) {
    assert.equal(confirmDataMode(undefined, results).status, 0, `${JSON.stringify(results)} means off`);
    assert.notEqual(confirmDataMode(on, results).status, 0, `${JSON.stringify(results)} must refuse a container with results on`);
  }
  assert.notEqual(confirmDataMode(undefined, 'collect').status, 0, 'a container still off is not what was asked for');
});

test('EXECUTABLE WORK-2026121520: production readiness fails on every single wrong value, by either reading', () => {
  for (const [service, env] of Object.entries(DATA_CONTAINER_ENV)) {
    for (const [name, right] of Object.entries(env)) {
      const value = right === 'true' ? 'false' : right === 'false' ? 'true' : `${right}9`;
      for (const via of ['exec', 'inspect'] as const) {
        const result = confirmDataMode({ service, name, value, via });
        assert.notEqual(result.status, 0, `${service} ${name}=${value} seen by ${via} must fail readiness`);
        assert.match(`${result.stdout}${result.stderr}`, new RegExp(name, 'u'));
      }
    }
  }
});

test('WORK-2026121520: with data-mode settings loaded, the ingestor asks for no results and starts no grading, but keeps SGO team ids', () => {
  for (const [results, skips] of [['skip', true], ['collect', false]] as const) {
    const { lines } = writeProductionEnv('promote', 'human-capper-data', { SGO_DATA_ENV, SGO_RESULTS: results });
    const child = spawnSync('node', ['--import', 'tsx', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mkdtempSync, rmSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      import { createInMemoryIngestorRepositoryBundle } from './packages/db/src/index.ts';
      import { runIngestorCycles } from './apps/ingestor/src/ingestor-runner.ts';
      const skipResults = process.env.UNIT_TALK_INGESTOR_SKIP_RESULTS === 'true';
      const repositories = createInMemoryIngestorRepositoryBundle();
      const startsAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
      const team = (id, long) => ({ teamID: id, names: { long } });
      const event = {
        eventID: 'evt-1520', leagueID: 'NBA', sportID: 'BASKETBALL', status: { startsAt, started: true, live: true },
        teams: { home: team('HOME_NBA', 'Hosts'), away: team('AWAY_NBA', 'Visitors') },
        players: {}, odds: {},
      };
      const urls = [];
      let gradingRuns = 0;
      const spoolDir = mkdtempSync(join(tmpdir(), 'work-1520-spool-'));
      const [cycle] = await runIngestorCycles({
        repositories, leagues: ['NBA'], apiKey: 'test-key', apiUrl: 'http://127.0.0.1:9', ingestorApiKey: 'k',
        maxCycles: 1, sleep: async () => {}, skipResults,
        providerPayloadArchivePolicy: { mode: 'fail_closed', spoolDir },
        triggerGradingRun: async () => { gradingRuns += 1; },
        fetchImpl: async (input) => {
          urls.push(String(input));
          return new Response(JSON.stringify({ data: [event] }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      });
      rmSync(spoolDir, { recursive: true, force: true });
      assert.equal(cycle.results[0]?.status, 'succeeded');
      const askedForResults = urls.some((url) => new URL(url).searchParams.get('finalized') === 'true');
      const stored = await repositories.events.findByExternalId('evt-1520');
      assert.equal(stored?.metadata?.home_team_external_id, 'HOME_NBA');
      assert.equal(stored?.metadata?.away_team_external_id, 'AWAY_NBA');
      process.stdout.write('RESULT ' + JSON.stringify({ requests: urls.length > 0, askedForResults, gradingRuns }));
    `], {
      cwd: process.cwd(),
      env: {
        PATH: process.env['PATH'],
        HOME: process.env['HOME'],
        ...Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])),
        // Never a real host, whatever the fixture says.
        SUPABASE_URL: 'http://127.0.0.1:9',
      },
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, `${child.stdout}${child.stderr}`);
    assert.deepEqual(JSON.parse(child.stdout.split('RESULT ')[1] ?? 'null'), {
      requests: true, askedForResults: !skips, gradingRuns: skips ? 0 : 1,
    }, results);
  }
  // The setting above is read the same way by the real entry point.
  assert.match(
    readFileSync(resolve(process.cwd(), 'apps/ingestor/src/index.ts'), 'utf8'),
    /const skipResults = env\.UNIT_TALK_INGESTOR_SKIP_RESULTS === 'true';/u,
  );
});

// ── Neither delivery switch can be turned on by this mode ───────────────────
//
// The two live switches are rows in `delivery_kill_switch`: `official-picks`
// (member posts) and `human-capper-recaps` (recaps). An environment file cannot
// change a row, so what must hold is that (a) nothing the deploy runs writes to
// that table, and (b) with this mode's exact environment loaded, the real worker
// and the real recap gate still stop unless the rows themselves say released.

test('WORK-2026121520: no deploy, rollback or alert command writes a delivery switch', () => {
  for (const file of ['.github/workflows/deploy.yml', 'deploy/rollback.sh', '.github/workflows/ingestor-staleness-alert.yml']) {
    const commands = readFileSync(resolve(process.cwd(), file), 'utf8')
      .replace(/\\\r?\n\s*/gu, ' ')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'));
    assert.equal(commands.some((line) => /kill-switch\b.*(curl|fetch)|\/api\/kill-switch|setKilled/u.test(line)), false, file);
    const touching = commands.filter((line) => line.includes('delivery_kill_switch') && !line.includes('echo '));
    assert.equal(touching.length, file.endsWith('deploy.yml') ? 1 : 0, `${file}: ${touching.join('\n')}`);
    for (const line of touching) {
      assert.match(line, /\$\(curl -sS --max-time 15 /u);
      assert.doesNotMatch(line, /(^|\s)(-X|--request|-d|--data\S*|--json|-T|-F|--upload-file)(\s|=|$)/u, 'the only access must be a plain read');
    }
  }
});

test('WORK-2026121520: with data-mode settings loaded, both delivery switches still decide, and default to stopped', async () => {
  const { lines } = writeProductionEnv('promote', 'human-capper-data', { SGO_DATA_ENV });
  const child = spawnSync('node', ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { createInMemoryRepositoryBundle, DatabaseDeliveryKillSwitchRepository } from './packages/db/src/index.ts';
    import { runWorkerCycles } from './apps/worker/src/runner.ts';
    import { isHumanCapperRecapStopped } from './apps/api/src/human-capper-recap-gate.ts';
    const RECAPS = 'human-capper-recaps', POSTS = 'official-picks';
    let sends = 0;
    const post = async (repositories) => (await runWorkerCycles({
      repositories, workerId: 'w', targets: process.env.UNIT_TALK_DISTRIBUTION_TARGETS.split(','), maxCycles: 1,
      persistenceMode: 'in_memory', workerHeartbeatIntervalMs: 0, autoRecoveryEnabled: false, sleep: async () => {},
      deliver: async () => { sends += 1; throw new Error('must not send'); },
    }))[0].results[0].status;
    const set = (repositories, target, killed) => repositories.killSwitch.setKilled({ target, killed, actor: 't', reason: 't' });

    const fresh = createInMemoryRepositoryBundle();
    assert.equal(await post(fresh), 'kill-switch-engaged', 'no row: posts stopped');
    assert.equal(await isHumanCapperRecapStopped(fresh), true, 'no row: recaps stopped');
    await set(fresh, POSTS, true); await set(fresh, RECAPS, true);
    assert.equal(await post(fresh), 'kill-switch-engaged');
    assert.equal(await isHumanCapperRecapStopped(fresh), true);
    // Each switch alone releases nothing about the other.
    await set(fresh, RECAPS, false);
    assert.equal(await post(fresh), 'kill-switch-engaged');
    assert.equal(await isHumanCapperRecapStopped(fresh), true);
    await set(fresh, RECAPS, true); await set(fresh, POSTS, false);
    assert.notEqual(await post(fresh), 'kill-switch-engaged', 'control: only the row releases posts');
    assert.equal(await isHumanCapperRecapStopped(fresh), true);
    await set(fresh, RECAPS, false);
    assert.equal(await isHumanCapperRecapStopped(fresh), false, 'control: only the rows release recaps');
    assert.equal(sends, 0);

    // The production repository, against a fake server: anything but an explicit
    // released row is stopped, and the only request it makes is a read.
    const methods = new Set();
    let reply;
    globalThis.fetch = async (_url, init) => { methods.add(init?.method ?? 'GET'); return reply(); };
    const json = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const live = new DatabaseDeliveryKillSwitchRepository({ url: 'http://127.0.0.1:9', key: 'k', role: 'service_role' });
    for (const target of [POSTS, RECAPS]) {
      for (const stopped of [json(200, []), json(200, [{ killed: true }]), json(500, { message: 'down' })]) {
        reply = stopped;
        assert.equal(await live.isKilled(target), true, target);
      }
      reply = json(200, [{ killed: false }]);
      assert.equal(await live.isKilled(target), false, 'control: the row is what decides');
    }
    assert.deepEqual([...methods], ['GET']);
    process.stdout.write('SWITCHES HOLD');
  `], {
    cwd: process.cwd(),
    env: {
      PATH: process.env['PATH'],
      HOME: process.env['HOME'],
      ...Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])),
      // Never a real host, whatever the fixture says.
      SUPABASE_URL: 'http://127.0.0.1:9',
    },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, `${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /SWITCHES HOLD$/u);
});

// ---------------------------------------------------------------------------
// WORK-2026121551 — one restart passes, a crash loop fails
// ---------------------------------------------------------------------------

const gap = (restarts: number): Look => ({ state: 'restarting', restarts });
const times = (n: number, look: Look): Look[] => Array.from({ length: n }, () => look);

function confirmWith(service: string, timeline: Look[], rules = HAPPY_PATH_SSH_RULES, script = productionConfirmScript) {
  return runScriptWithMocks(script, rules, {}, { service, timeline });
}
const CONFIRMED = /syndicate_machine_mode\.confirmed/g;
const wrongValue = (name: string) =>
  HAPPY_PATH_SSH_RULES.map((rule) =>
    rule[0].includes('printenv ' + name) ? ([rule[0], 'true', 0] as [string, string, number]) : rule,
  );

test('WORK-2026121551: settled containers are read once, with no wait', () => {
  const result = confirmWith('ingestor', [{}]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.match(CONFIRMED)?.length, 1);
  assert.doesNotMatch(result.stdout, /once more/);
});

for (const service of ['api', 'ingestor', 'worker']) {
  test('WORK-2026121551: one restart before the read passes: ' + service, () => {
    const result = confirmWith(service, [gap(0), gap(0), { restarts: 1, start: 10 }]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout.match(CONFIRMED)?.length, 1);
  });

  test('WORK-2026121551: a crash loop fails before any setting is read: ' + service, () => {
    const fast = Array.from({ length: 60 }, (_, i) => (i % 2 ? gap(i) : { restarts: i, start: 5 * i - 1 }));
    const slow = Array.from({ length: 60 }, (_, i) => ({ restarts: Math.floor(i / 8), start: 40 * Math.floor(i / 8) }));
    for (const timeline of [fast, slow]) {
      const result = confirmWith(service, timeline);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.ok(result.stdout.includes('::error::Production ' + service + ' is restarting repeatedly: 2 restarts'), result.stdout);
      assert.doesNotMatch(result.stdout, CONFIRMED);
    }
  });
}

test('WORK-2026121551: a container is settled 60 seconds after its start, not before', () => {
  // Started at second 5. Look 12 is at second 55 (50 seconds up), look 14 at 65 (60 up).
  const young: Look = { restarts: 1, start: 5 };
  assert.equal(confirmWith('ingestor', [...times(14, young), { state: 'exited' }]).status, 1, 'it stopped right after the read began');
  const atSixty = confirmWith('ingestor', [...times(15, young), { state: 'exited' }]);
  assert.equal(atSixty.status, 0, atSixty.stdout);
  const early = confirmWith('ingestor', [...times(13, young), { state: 'exited' }]);
  assert.equal(early.status, 1);
  assert.doesNotMatch(early.stdout, CONFIRMED);
});

test('WORK-2026121551: a container that never runs fails within 3 minutes', () => {
  for (const state of ['exited', 'created', 'restarting', 'paused']) {
    const result = confirmWith('ingestor', [{ state }]);
    assert.equal(result.status, 1, state);
    assert.match(result.stdout, /::error::Production services did not stay up for 60 seconds within 3 minutes: ingestor is/);
    assert.doesNotMatch(result.stdout, CONFIRMED);
  }
  // Look 37 is the last one, 3 minutes in.
  assert.equal(confirmWith('ingestor', [...times(37, { state: 'created' }), {}]).status, 1);
  assert.equal(confirmWith('ingestor', [...times(36, { state: 'created' }), {}]).status, 0);
});

test('WORK-2026121551: an unreadable or incomplete container list never counts as settled', () => {
  for (const only of ['permission denied', 'service=api cid-api running 0 2020-01-01T00:00:00Z']) {
    const result = confirmWith('ingestor', [{ only }]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /list of production containers is incomplete/);
  }
  assert.equal(confirmWith('ingestor', [{ only: 'connection reset' }, {}]).status, 0, 'one failed look is only a hiccup');
});

test('WORK-2026121551: one restart during the read is read once more, and that answer is final', () => {
  const restart = [{}, gap(0), { restarts: 1, start: 12 }];
  const pass = confirmWith('ingestor', restart);
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.equal(pass.stdout.match(CONFIRMED)?.length, 2);

  const fail = confirmWith('ingestor', restart, wrongValue('UNIT_TALK_INGESTOR_AUTORUN'));
  assert.equal(fail.status, 1);
  assert.equal(fail.stdout.match(/UNIT_TALK_INGESTOR_AUTORUN readiness RED/g)?.length, 2);
});

test('WORK-2026121551: a restart that is over by the second look is still noticed', () => {
  const result = confirmWith('worker', [{}, { restarts: 1, start: 3 }]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /once more/);
  // Started again without Docker counting it: the start time alone must show it.
  assert.match(confirmWith('worker', [{}, { start: 3 }]).stdout, /once more/);
});

test('WORK-2026121551: a second restart, during the second read, fails', () => {
  const result = confirmWith('ingestor', [{}, ...times(13, { restarts: 1, start: 3 }), { restarts: 2, start: 66 }]);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /restarted again while its settings were read/);
});

test('WORK-2026121551: a replaced container fails', () => {
  const result = confirmWith('worker', [{}, { id: 'cid-other', start: 3 }]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /::error::The production worker container was replaced while this step ran/);
});

test('WORK-2026121551: a wrong value from a running container fails at once', () => {
  const result = confirmWith('ingestor', [{}], wrongValue('UNIT_TALK_WORKER_AUTORUN'));
  assert.equal(result.status, 1);
  assert.equal(result.stdout.match(/UNIT_TALK_WORKER_AUTORUN readiness RED/g)?.length, 1);
  assert.doesNotMatch(result.stdout, /once more/);
});

test('WORK-2026121551: the look covers exactly the containers this step reads', () => {
  assert.ok(productionConfirmScript.includes(SNAPSHOT_COMMAND));
});

test('WORK-2026121551: a container that is down at the look after the reads gets one more pass', () => {
  // Docker hasn't counted the restart yet: the count is still 0 while it is down.
  for (const state of ['restarting', 'exited']) {
    const back = confirmWith('ingestor', [{}, { state }, { restarts: 1, start: 8 }]);
    assert.equal(back.status, 0, back.stdout + back.stderr);
    assert.equal(back.stdout.match(CONFIRMED)?.length, 2);

    const downTwice = confirmWith('ingestor', [{}, { state }, {}, { state }]);
    assert.equal(downTwice.status, 1, 'down at the look after the second read');
    assert.match(downTwice.stdout, /restarted again while its settings were read/);
  }
});

test('WORK-2026121551: a read that fails because its container is down gets one more pass', () => {
  for (const [service, command] of [
    ['api', 'exec -T api printenv SYNDICATE_MACHINE_ENABLED'],
    ['ingestor', 'exec -T ingestor printenv UNIT_TALK_INGESTOR_SCHEDULING_ENABLED'],
    ['worker', 'exec -T worker printenv UNIT_TALK_ENABLED_TARGETS'],
    ['ingestor', "docker inspect --format '{{.Config.Image}}' 'cid-ingestor'"],
  ] as const) {
    // Still down at the look after the failed read, with the old restart count.
    const result = runScriptWithMocks(productionConfirmScript, HAPPY_PATH_SSH_RULES, {}, {
      service,
      timeline: [{}, gap(0), { restarts: 1, start: 8 }],
      down: { afterLook: 1, command },
    });
    assert.equal(result.status, 0, command + result.stdout + result.stderr);
    assert.equal(result.stdout.match(CONFIRMED)?.length, 1);
    assert.match(result.stdout, /once more/);

    // Down again in the second pass: final.
    const again = runScriptWithMocks(productionConfirmScript, HAPPY_PATH_SSH_RULES, {}, {
      service,
      timeline: [{}, gap(0), {}, gap(0)],
      down: { afterLook: 1, command },
    });
    assert.equal(again.status, 1, command);
  }
  // The container runs and never restarted, but the read fails: no second pass.
  const missing = runScriptWithMocks(productionConfirmScript, HAPPY_PATH_SSH_RULES, {}, {
    service: 'ingestor',
    timeline: [{}],
    down: { afterLook: 1, command: 'exec -T ingestor printenv UNIT_TALK_INGESTOR_AUTORUN' },
  });
  assert.equal(missing.status, 1);
  assert.doesNotMatch(missing.stdout, /once more/);
});

const HUMAN_CAPPER_RULES = HAPPY_PATH_SSH_RULES.map(([match, stdout, code, stderr]) => {
  if (match.includes('printenv UNIT_TALK_WORKER_AUTORUN')) return [match, 'true', 0];
  if (match.includes('printenv UNIT_TALK_ENABLED_TARGETS')) return [match, 'official-picks', 0];
  if (match.includes('.Config.Env') && match.includes("'cid-worker'"))
    return [match, 'UNIT_TALK_WORKER_AUTORUN=true\\nUNIT_TALK_ENABLED_TARGETS=official-picks\\nUNIT_TALK_PICK_CARDS_ENABLED=false\\nUNIT_TALK_GAME_THREADS_ENABLED=false\\nUNIT_TALK_PICK_NOTICES_ENABLED=false\\nUNIT_TALK_GAME_THREADS_CHANNEL_ID=0', 0];
  return stderr === undefined ? [match, stdout, code] : [match, stdout, code, stderr];
}) as Array<[string, string, number, string?]>;

const confirmHumanCapper = (restarts: Restarts) =>
  runScriptWithMocks(productionConfirmScript, HUMAN_CAPPER_RULES, { SYNDICATE_MACHINE_MODE: 'human-capper' }, restarts);
const confirmData = (restarts: Restarts) => confirmDataMode(undefined, 'skip', restarts);

for (const [mode, confirm, lastRead] of [
  ['human-capper', confirmHumanCapper, 'exec -T worker printenv UNIT_TALK_ENABLED_TARGETS'],
  ['human-capper-data', confirmData, 'exec -T ingestor printenv UNIT_TALK_INGESTOR_SKIP_RESULTS'],
] as const) {
  test('WORK-2026121551: one restart passes and a crash loop fails in mode ' + mode, () => {
    const service = lastRead.includes('worker') ? 'worker' : 'ingestor';
    const steady = confirm({ service, timeline: [{}] });
    assert.equal(steady.status, 0, steady.stdout + steady.stderr);
    assert.ok(steady.stdout.includes('"mode":"' + mode + '"'));

    const back = { restarts: 1, start: 8 };
    for (const restarts of [
      { service, timeline: [gap(0), back] },
      { service, timeline: [{}, gap(0), back] },
      { service, timeline: [{}, gap(0), back], down: { afterLook: 1, command: lastRead } },
    ]) {
      const result = confirm(restarts);
      assert.equal(result.status, 0, JSON.stringify(restarts) + result.stdout + result.stderr);
    }
    const loop = confirm({ service, timeline: [gap(0), { restarts: 1, start: 6 }, gap(1), { restarts: 2, start: 16 }] });
    assert.equal(loop.status, 1);
    assert.doesNotMatch(loop.stdout, CONFIRMED);
  });
}

test('WORK-2026121551: a read that answers correctly but ends in an error still fails', () => {
  const rules = HAPPY_PATH_SSH_RULES.map(([match, stdout, code, stderr]) =>
    [match, stdout, match === '.unit-talk-release' ? 1 : code, ...(stderr === undefined ? [] : [stderr])]) as typeof HAPPY_PATH_SSH_RULES;
  const result = runScriptWithMocks(productionConfirmScript, rules);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, CONFIRMED);
});

// ---------------------------------------------------------------------------
// WORK-2026121566: the worker's pick card and game thread switches. Each is off
// unless its GitHub variable is exactly 'true'; threads also need a valid channel
// id, which is a secret and is never printed.
// ---------------------------------------------------------------------------

type Rule = [string, string, number, string?];
const CARDS = 'UNIT_TALK_PICK_CARDS_ENABLED';
const THREADS = 'UNIT_TALK_GAME_THREADS_ENABLED';
const NOTICES = 'UNIT_TALK_PICK_NOTICES_ENABLED';
const CHANNEL = 'UNIT_TALK_GAME_THREADS_CHANNEL_ID';
const LINES = 'UNIT_TALK_PICK_LINE_UPDATES_ENABLED';
const HEDGES = 'UNIT_TALK_PICK_HEDGE_UPDATES_ENABLED';
const PLAYERS = 'UNIT_TALK_PICK_AVAILABILITY_UPDATES_ENABLED';
const SWITCH_NAMES = [CARDS, THREADS, NOTICES, LINES, HEDGES, PLAYERS, CHANNEL] as const;
/** The API saves line, hedge and player updates. The worker owns the rest. */
const serviceOf = (name: string) => (name === LINES || name === HEDGES || name === PLAYERS ? 'api' : 'worker');
const VALID_CHANNEL = '987654321098765432';
const OTHER_CHANNEL = '987654321098765433';
const INVALID_CHANNELS = [
  '', // missing
  '9876543210987654', // too short
  '987654321098765432101', // too long
  '087654321098765432', // starts with zero
  '18446744073709551616', // above the 64-bit limit
  '98765432109876543x', // not a number
];
const ODD_WORDS = ['TRUE', ' true', '1', 'yes'];
const SWITCH_MODES = ['parked', 'human-capper', 'human-capper-data', 'active'] as const;
const leaksChannel = (text: string) => text.includes(VALID_CHANNEL) || text.includes(OTHER_CHANNEL);

function chooseSwitches(env: Record<string, string>) {
  const script = runScript(
    workflowStep(
      workflowJob(parseYaml(deployWorkflowSource) as WorkflowRecord, 'verify'),
      "Choose the worker's pick card and game thread switches",
    ),
  );
  const dir = mkdtempSync(join(tmpdir(), 'work-1566-verify-'));
  try {
    writeFileSync(join(dir, 'output.txt'), '');
    writeFileSync(join(dir, 'step.sh'), script);
    const result = spawnSync('bash', ['-e', join(dir, 'step.sh')], {
      env: { PATH: process.env['PATH'], GITHUB_OUTPUT: join(dir, 'output.txt'), SYNDICATE_MACHINE_MODE: 'human-capper', ...env },
      encoding: 'utf8',
    });
    return { status: result.status, log: `${result.stdout}${result.stderr}`, output: readFileSync(join(dir, 'output.txt'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('WORK-2026121566: verify turns each switch on only for exactly true, and warns on an odd value by name', () => {
  for (const value of [undefined, '', 'false', ...ODD_WORDS]) {
    const env = value === undefined ? {} : { VAR_PICK_CARDS_ENABLED: value, VAR_GAME_THREADS_ENABLED: value, VAR_PICK_NOTICES_ENABLED: value, VAR_LINE_UPDATES_ENABLED: value, VAR_HEDGE_UPDATES_ENABLED: value, VAR_PLAYER_UPDATES_ENABLED: value };
    const result = chooseSwitches({ ...env, [CHANNEL]: VALID_CHANNEL });
    const label = JSON.stringify(value);
    assert.equal(result.status, 0, label + result.log);
    assert.equal(result.output, 'pick_cards=hide\ngame_threads=closed\npick_notices=hold\nline_updates=skip\nhedge_updates=skip\nplayer_updates=skip\n', label);
    const odd = value !== undefined && ODD_WORDS.includes(value);
    assert.equal(/::warning::UNIT_TALK_PICK_CARDS_ENABLED is not exactly 'true'/u.test(result.log), odd, label);
    assert.equal(/::warning::UNIT_TALK_GAME_THREADS_ENABLED is not exactly 'true'/u.test(result.log), odd, label);
    assert.equal(/::warning::UNIT_TALK_PICK_NOTICES_ENABLED is not exactly 'true'/u.test(result.log), odd, label);
    assert.equal(/::warning::UNIT_TALK_PICK_LINE_UPDATES_ENABLED is not exactly 'true'/u.test(result.log), odd, label);
    assert.equal(/::warning::UNIT_TALK_PICK_HEDGE_UPDATES_ENABLED is not exactly 'true'/u.test(result.log), odd, label);
    assert.equal(/::warning::UNIT_TALK_PICK_AVAILABILITY_UPDATES_ENABLED is not exactly 'true'/u.test(result.log), odd, label);
    assert.match(result.log, /^Worker switches: pick cards off, game threads off, pick notices off, line updates off, hedge updates off, player updates off \(mode human-capper\)\.$/mu);
  }
});

test('WORK-2026121566: verify turns each switch on alone, hands on no true or false, and parked turns both off', () => {
  for (const mode of ['human-capper', 'human-capper-data', 'active']) {
    const cards = chooseSwitches({ SYNDICATE_MACHINE_MODE: mode, VAR_PICK_CARDS_ENABLED: 'true' });
    assert.equal(cards.output, 'pick_cards=show\ngame_threads=closed\npick_notices=hold\nline_updates=skip\nhedge_updates=skip\nplayer_updates=skip\n', mode);
    const threads = chooseSwitches({ SYNDICATE_MACHINE_MODE: mode, VAR_GAME_THREADS_ENABLED: 'true', [CHANNEL]: VALID_CHANNEL });
    assert.equal(threads.output, 'pick_cards=hide\ngame_threads=open\npick_notices=hold\nline_updates=skip\nhedge_updates=skip\nplayer_updates=skip\n', mode);
    assert.match(threads.log, new RegExp(`^Worker switches: pick cards off, game threads on, pick notices off, line updates off, hedge updates off, player updates off \\(mode ${mode}\\)\\.$`, 'mu'));
    assert.doesNotMatch(threads.output, /true|false/u, 'GitHub blanks an output holding a secret value');
    assert.ok(!leaksChannel(threads.log + threads.output), 'the channel id is never printed or handed on');
    const notices = chooseSwitches({ SYNDICATE_MACHINE_MODE: mode, VAR_PICK_NOTICES_ENABLED: 'true' });
    assert.equal(notices.output, 'pick_cards=hide\ngame_threads=closed\npick_notices=send\nline_updates=skip\nhedge_updates=skip\nplayer_updates=skip\n', mode);
    assert.match(notices.log, new RegExp(`^Worker switches: pick cards off, game threads off, pick notices on, line updates off, hedge updates off, player updates off \\(mode ${mode}\\)\\.$`, 'mu'));
    const lines = chooseSwitches({ SYNDICATE_MACHINE_MODE: mode, VAR_LINE_UPDATES_ENABLED: 'true' });
    assert.equal(lines.output, 'pick_cards=hide\ngame_threads=closed\npick_notices=hold\nline_updates=save\nhedge_updates=skip\nplayer_updates=skip\n', mode);
    assert.match(lines.log, /pick notices off, line updates on, hedge updates off, player updates off /u);
    const hedges = chooseSwitches({ SYNDICATE_MACHINE_MODE: mode, VAR_HEDGE_UPDATES_ENABLED: 'true' });
    assert.equal(hedges.output, 'pick_cards=hide\ngame_threads=closed\npick_notices=hold\nline_updates=skip\nhedge_updates=save\nplayer_updates=skip\n', mode);
    assert.match(hedges.log, /line updates off, hedge updates on, player updates off /u);
    const players = chooseSwitches({ SYNDICATE_MACHINE_MODE: mode, VAR_PLAYER_UPDATES_ENABLED: 'true' });
    assert.equal(players.output, 'pick_cards=hide\ngame_threads=closed\npick_notices=hold\nline_updates=skip\nhedge_updates=skip\nplayer_updates=save\n', mode);
    assert.match(players.log, /pick notices off, line updates off, hedge updates off, player updates on /u);
  }
  const parked = chooseSwitches({
    SYNDICATE_MACHINE_MODE: 'parked', VAR_PICK_CARDS_ENABLED: 'true', VAR_GAME_THREADS_ENABLED: 'true', VAR_PICK_NOTICES_ENABLED: 'true',
    VAR_LINE_UPDATES_ENABLED: 'true', VAR_HEDGE_UPDATES_ENABLED: 'true', VAR_PLAYER_UPDATES_ENABLED: 'true', [CHANNEL]: VALID_CHANNEL,
  });
  assert.equal(parked.status, 0, parked.log);
  assert.equal(parked.output, 'pick_cards=hide\ngame_threads=closed\npick_notices=hold\nline_updates=skip\nhedge_updates=skip\nplayer_updates=skip\n');
});

test('WORK-2026121566: verify keeps threads off without a valid channel id, with a warning', () => {
  for (const channel of INVALID_CHANNELS) {
    const result = chooseSwitches({ VAR_GAME_THREADS_ENABLED: 'true', [CHANNEL]: channel });
    assert.equal(result.status, 0, result.log);
    assert.equal(result.output, 'pick_cards=hide\ngame_threads=closed\npick_notices=hold\nline_updates=skip\nhedge_updates=skip\nplayer_updates=skip\n', JSON.stringify(channel));
    assert.match(result.log, /::warning::UNIT_TALK_GAME_THREADS_ENABLED is 'true', but the secret UNIT_TALK_GAME_THREADS_CHANNEL_ID is missing or not a valid Discord id/u);
    assert.ok(!result.log.includes(channel) || channel === '', 'the channel id is never printed');
  }
  const limit = chooseSwitches({ VAR_GAME_THREADS_ENABLED: 'true', [CHANNEL]: '18446744073709551615' });
  assert.equal(limit.output, 'pick_cards=hide\ngame_threads=open\npick_notices=hold\nline_updates=skip\nhedge_updates=skip\nplayer_updates=skip\n', 'the 64-bit limit itself is valid');
});

test('WORK-2026121566: the switch words are handed from verify to canary to promote, and the channel id only through secrets', () => {
  const workflow = parseYaml(deployWorkflowSource) as WorkflowRecord;
  const job = (id: string) => workflowJob(workflow, id) as { outputs?: Record<string, string>; env?: Record<string, string> };
  for (const [output, envName] of [['pick_cards', 'PICK_CARDS'], ['game_threads', 'GAME_THREADS'], ['pick_notices', 'PICK_NOTICES'],
    ['line_updates', 'LINE_UPDATES'], ['hedge_updates', 'HEDGE_UPDATES'], ['player_updates', 'PLAYER_UPDATES']] as const) {
    assert.equal(job('verify').outputs?.[output], `\${{ steps.worker-switches.outputs.${output} }}`);
    assert.equal(job('canary').outputs?.[output], `\${{ needs.verify.outputs.${output} }}`);
    assert.equal(job('canary').env?.[envName], `\${{ needs.verify.outputs.${output} }}`);
    assert.equal(job('promote').env?.[envName], `\${{ needs.canary.outputs.${output} }}`);
  }
  for (const [jobId, stepName] of [
    ['verify', "Choose the worker's pick card and game thread switches"],
    ['canary', 'Write .env.production to server'],
    ['promote', 'Write .env.production to server'],
    ['promote', 'Confirm syndicate machine gate in production container'],
  ] as const) {
    assert.equal(objectField(workflowStep(workflowJob(workflow, jobId), stepName), 'env')[CHANNEL], `\${{ secrets.${CHANNEL} }}`, `${jobId}: ${stepName}`);
  }
  const references = deployWorkflowSource.match(/\$\{\{[^}]*UNIT_TALK_GAME_THREADS_CHANNEL_ID[^}]*\}\}/gu) ?? [];
  assert.equal(references.length, 4);
  for (const reference of references) assert.equal(reference, `\${{ secrets.${CHANNEL} }}`);
  for (const id of ['verify', 'canary', 'promote']) {
    assert.ok(!JSON.stringify(job(id).outputs ?? {}).includes('CHANNEL'), `${id} must not hand the channel id on`);
  }
});

function writeWithMode(jobId: string, mode: string, overrides: Record<string, string> = {}) {
  return writeProductionEnv(jobId, mode, mode === 'human-capper-data' ? { SGO_DATA_ENV, ...overrides } : overrides);
}
const withoutSwitches = (lines: string[]) => lines.filter((line) => !SWITCH_NAMES.some((name) => line.startsWith(`${name}=`)));
const OFF_LINES = [`${CARDS}=false`, `${THREADS}=false`, `${CHANNEL}=0`, `${NOTICES}=false`, `${LINES}=false`, `${HEDGES}=false`, `${PLAYERS}=false`];

for (const jobId of ['canary', 'promote']) {
  test(`WORK-2026121566 ${jobId}: with nothing set, every mode writes the same file plus exactly seven lines, all off`, () => {
    for (const mode of SWITCH_MODES) {
      const result = writeWithMode(jobId, mode);
      assert.equal(result.status, 0, mode + result.log);
      assert.deepEqual(result.lines.filter((line) => !withoutSwitches(result.lines).includes(line)), OFF_LINES, mode);
      // main at a93c23ace wrote 50 lines, 64 in human-capper-data; WORK-2026121566
      // added three, the pick notices switch one, line and player updates two, and hedge updates one. An order that adds a setting updates this count on purpose.
      assert.equal(result.lines.length, mode === 'human-capper-data' ? 71 : 57, `${mode}: no other line may be added or removed`);
      const names = result.lines.map((line) => line.split('=')[0]);
      assert.equal(new Set(names).size, names.length, `${mode}: no variable may be written twice`);
    }
  });

  test(`WORK-2026121566 ${jobId}: only the exact words turn a switch on, and only its own lines change`, () => {
    for (const mode of SWITCH_MODES) {
      const off = writeWithMode(jobId, mode, { [CHANNEL]: VALID_CHANNEL });
      const changed = (overrides: Record<string, string>) => {
        const result = writeWithMode(jobId, mode, { [CHANNEL]: VALID_CHANNEL, ...overrides });
        assert.equal(result.status, 0, result.log);
        assert.ok(!leaksChannel(result.log), 'the channel id is never printed');
        return result.lines.filter((line) => !off.lines.includes(line));
      };
      assert.ok(off.lines.includes(`${CHANNEL}=${VALID_CHANNEL}`), mode);
      for (const word of ['', 'hide', 'closed', 'true', 'false', 'SHOW', ' show', 'OPEN', 'open ', 'SEND', 'send ', 'hold', 'SAVE', 'save ', 'skip', 'junk']) {
        assert.deepEqual(changed({ PICK_CARDS: word, GAME_THREADS: word, PICK_NOTICES: word, LINE_UPDATES: word, HEDGE_UPDATES: word, PLAYER_UPDATES: word }), [], `${mode} ${JSON.stringify(word)}`);
      }
      const parked = mode === 'parked';
      assert.deepEqual(changed({ PICK_CARDS: 'show' }), parked ? [] : [`${CARDS}=true`], mode);
      assert.deepEqual(changed({ GAME_THREADS: 'open' }), parked ? [] : [`${THREADS}=true`], mode);
      assert.deepEqual(changed({ PICK_NOTICES: 'send' }), parked ? [] : [`${NOTICES}=true`], mode);
      assert.deepEqual(changed({ LINE_UPDATES: 'save' }), parked ? [] : [`${LINES}=true`], mode);
      assert.deepEqual(changed({ HEDGE_UPDATES: 'save' }), parked ? [] : [`${HEDGES}=true`], mode);
      assert.deepEqual(changed({ PLAYER_UPDATES: 'save' }), parked ? [] : [`${PLAYERS}=true`], mode);
      assert.deepEqual(changed({ PICK_CARDS: 'show', GAME_THREADS: 'open' }), parked ? [] : [`${CARDS}=true`, `${THREADS}=true`], mode);
    }
  });

  test(`WORK-2026121566 ${jobId}: threads stay off and the channel is 0 when this job's own channel id is not valid`, () => {
    for (const channel of INVALID_CHANNELS) {
      const result = writeWithMode(jobId, 'human-capper', { GAME_THREADS: 'open', PICK_CARDS: 'show', [CHANNEL]: channel });
      assert.equal(result.status, 0, result.log);
      assert.deepEqual(result.lines.filter((line) => SWITCH_NAMES.some((name) => line.startsWith(`${name}=`))),
        [`${CARDS}=true`, `${THREADS}=false`, `${CHANNEL}=0`, `${NOTICES}=false`, `${LINES}=false`, `${HEDGES}=false`, `${PLAYERS}=false`], JSON.stringify(channel));
      assert.match(result.log, /::warning::The verify job turned game threads on, but UNIT_TALK_GAME_THREADS_CHANNEL_ID is missing or not a valid Discord id in this job/u);
    }
  });
}

// The production check after a deploy: each mode's own readings, with the
// worker's and the API's settings set to `exec` (compose exec) and `inspect` (docker inspect).
// A null value is missing from that reading.
type SwitchValues = Partial<Record<(typeof SWITCH_NAMES)[number], string | null>>;
const ON_IN = (mode: string): SwitchValues =>
  mode === 'parked'
    ? { [CARDS]: 'false', [THREADS]: 'false', [NOTICES]: 'false', [LINES]: 'false', [HEDGES]: 'false', [PLAYERS]: 'false', [CHANNEL]: VALID_CHANNEL }
    : { [CARDS]: 'true', [THREADS]: 'true', [NOTICES]: 'true', [LINES]: 'true', [HEDGES]: 'true', [PLAYERS]: 'true', [CHANNEL]: VALID_CHANNEL };
const ALL_OFF: SwitchValues = { [CARDS]: 'false', [THREADS]: 'false', [NOTICES]: 'false', [LINES]: 'false', [HEDGES]: 'false', [PLAYERS]: 'false', [CHANNEL]: '0' };

function modeRules(mode: (typeof SWITCH_MODES)[number]): Rule[] {
  if (mode === 'parked') return HAPPY_PATH_SSH_RULES;
  if (mode === 'human-capper') return HUMAN_CAPPER_RULES;
  if (mode === 'human-capper-data') {
    const rules: Rule[] = [];
    for (const [service, env] of Object.entries(DATA_CONTAINER_ENV)) {
      for (const [name, value] of Object.entries(env)) rules.push([`docker compose exec -T ${service} printenv ${name}`, value, 0]);
      rules.push([
        `docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' 'cid-${service}'`,
        Object.entries(env).map(([name, value]) => `${name}=${value}`).join('\\n'),
        0,
      ]);
    }
    return [...rules, ...HAPPY_PATH_SSH_RULES];
  }
  const on = ['SYNDICATE_MACHINE_ENABLED', 'UNIT_TALK_INGESTOR_AUTORUN', 'UNIT_TALK_INGESTOR_SCHEDULING_ENABLED', 'UNIT_TALK_WORKER_AUTORUN'];
  return HAPPY_PATH_SSH_RULES.map(([match, stdout, code, stderr]) => {
    if (on.some((name) => match.endsWith(`printenv ${name}`))) return [match, 'true', 0] as Rule;
    if (match.includes('.Config.Env')) return [match, on.reduce((text, name) => text.replace(`${name}=false`, `${name}=true`), stdout), code] as Rule;
    return (stderr === undefined ? [match, stdout, code] : [match, stdout, code, stderr]) as Rule;
  });
}

function switchRules(rules: Rule[], exec: SwitchValues, inspect: SwitchValues): Rule[] {
  return rules.map((rule) => {
    const [match, stdout, code] = rule;
    for (const name of SWITCH_NAMES) {
      if (match.endsWith(`exec -T ${serviceOf(name)} printenv ${name}`) && name in exec) {
        const value = exec[name];
        return (value === null ? [match, '', 1] : [match, value, 0]) as Rule;
      }
    }
    const service = match.includes('.Config.Env') ? ['api', 'worker'].find((id) => match.includes(`'cid-${id}'`)) : undefined;
    if (service) {
      const own = SWITCH_NAMES.filter((name) => serviceOf(name) === service);
      const kept = stdout.split('\\n').filter((line) => !own.some((name) => line.startsWith(`${name}=`)));
      const added = own.filter((name) => inspect[name] !== null && inspect[name] !== undefined).map((name) => `${name}=${inspect[name]}`);
      return [match, [...kept, ...added].join('\\n'), code] as Rule;
    }
    return rule;
  });
}

function confirmSwitches(mode: (typeof SWITCH_MODES)[number], env: Record<string, string>, exec: SwitchValues, inspect = exec, restarts?: Restarts) {
  const extra = mode === 'human-capper-data' ? { SGO_DATA_ENV: [...DATA_LINES, ...STORAGE_LINES].join('\n'), SGO_RESULTS: 'skip' } : {};
  return runScriptWithMocks(productionConfirmScript, switchRules(modeRules(mode), exec, inspect), {
    SYNDICATE_MACHINE_MODE: mode, ...extra, ...env,
  }, restarts);
}

const SWITCHES_ON_ENV = { PICK_CARDS: 'show', GAME_THREADS: 'open', PICK_NOTICES: 'send', LINE_UPDATES: 'save', HEDGE_UPDATES: 'save', PLAYER_UPDATES: 'save', [CHANNEL]: VALID_CHANNEL };

test('WORK-2026121566: the production check passes when the worker has exactly what was asked, in every mode', () => {
  for (const mode of SWITCH_MODES) {
    const off = confirmSwitches(mode, {}, ALL_OFF);
    assert.equal(off.status, 0, mode + off.stdout + off.stderr);
    const on = confirmSwitches(mode, SWITCHES_ON_ENV, ON_IN(mode));
    assert.equal(on.status, 0, mode + on.stdout + on.stderr);
    assert.ok(on.stdout.match(CONFIRMED), mode);
    const noChannel = confirmSwitches(mode, { ...SWITCHES_ON_ENV, [CHANNEL]: 'not-an-id' },
      { ...ON_IN(mode), [THREADS]: 'false', [CHANNEL]: '0' });
    assert.equal(noChannel.status, 0, `${mode}: threads off and channel 0 without a valid secret ${noChannel.stdout}${noChannel.stderr}`);
  }
});

test('WORK-2026121566: the production check fails on each setting wrong, by either reading alone, and never prints the channel id', () => {
  for (const mode of SWITCH_MODES) {
    const right = ON_IN(mode);
    const wrongs: Array<[string, string | null]> = [
      [CARDS, right[CARDS] === 'true' ? 'false' : 'true'],
      [CARDS, null],
      [THREADS, right[THREADS] === 'true' ? 'false' : 'true'],
      [THREADS, null],
      [NOTICES, right[NOTICES] === 'true' ? 'false' : 'true'],
      [NOTICES, null],
      [LINES, right[LINES] === 'true' ? 'false' : 'true'],
      [LINES, null],
      [HEDGES, right[HEDGES] === 'true' ? 'false' : 'true'],
      [HEDGES, null],
      [PLAYERS, right[PLAYERS] === 'true' ? 'false' : 'true'],
      [PLAYERS, null],
      [CHANNEL, OTHER_CHANNEL],
      [CHANNEL, '0'],
      [CHANNEL, null],
    ];
    for (const [name, value] of wrongs) {
      for (const via of ['exec', 'inspect'] as const) {
        const wrong = { ...right, [name]: value };
        const result = confirmSwitches(mode, SWITCHES_ON_ENV, via === 'exec' ? wrong : right, via === 'inspect' ? wrong : right);
        const label = `${mode} ${name}=${String(value)} via ${via}`;
        assert.equal(result.status, 1, label + result.stdout + result.stderr);
        assert.equal(result.stdout.match(CONFIRMED), null, label);
        assert.match(result.stdout + result.stderr, new RegExp(name), label);
        assert.ok(!leaksChannel(result.stdout + result.stderr), `${label}: the channel id must never be printed`);
      }
    }
  }
});

test('WORK-2026121566: a restart during the switch reads is read once more, and a second one fails', () => {
  for (const name of SWITCH_NAMES) {
    const service = serviceOf(name);
    const command = `exec -T ${service} printenv ${name}`;
    const once = confirmSwitches('human-capper', SWITCHES_ON_ENV, ON_IN('human-capper'), ON_IN('human-capper'),
      { service, timeline: [{}, gap(0), { restarts: 1, start: 8 }], down: { afterLook: 1, command } });
    assert.equal(once.status, 0, name + once.stdout + once.stderr);
    assert.match(once.stdout, /once more/);
    const twice = confirmSwitches('human-capper', SWITCHES_ON_ENV, ON_IN('human-capper'), ON_IN('human-capper'),
      { service, timeline: [{}, gap(0), {}, gap(0)], down: { afterLook: 1, command } });
    assert.equal(twice.status, 1, name);
    assert.ok(!leaksChannel(once.stdout + once.stderr + twice.stdout + twice.stderr));
  }
});

// WORK-2026121566: the card needs participantResolution to find the right
// player's photo. This follows one submitted player prop from the API's
// submission route, through the real official-picks release, to the real
// worker loop with a fake sender. Storage is in memory and nothing leaves the
// machine. The API and worker may not import each other, so it runs here, in a
// child process, as the WORK-2026121520 switch test above does.
test('WORK-2026121566: a submitted player prop reaches the worker with participantResolution unchanged', () => {
  const child = spawnSync('node', ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { readRuntimeVersionInfoFromProcessEnv } from './apps/api/src/runtime-version.ts';
    import { signCapperToken } from './apps/api/src/auth.ts';
    import { createApiServer } from './apps/api/src/server.ts';
    import { runWorkerCycles } from './apps/worker/src/runner.ts';
    import { resolveTargetRegistry, V1_REFERENCE_DATA } from './packages/contracts/src/index.ts';
    import { createInMemoryRepositoryBundle, InMemoryParticipantRepository, InMemoryReferenceDataRepository } from './packages/db/src/index.ts';
    import { createErrorTracker, createLogger, createMetricsCollector } from './packages/observability/src/index.ts';

    const realFetch = globalThis.fetch;
    // Nothing may leave the machine: only this test's own API, and a stand-in
    // for the league's player list that the API checks a photo against.
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
      if (!url.startsWith('https://stats.nba.com/stats/commonallplayers')) throw new Error('no stand-in for ' + url);
      return Response.json({ resultSets: [{
        headers: ['PERSON_ID', 'DISPLAY_FIRST_LAST', 'TEAM_CITY', 'TEAM_NAME', 'TEAM_ABBREVIATION'],
        rowSet: [[1628369, 'Jayson Tatum', 'Boston', 'Celtics', 'BOS']],
      }] });
    };
    const GUILD = '100000000000000001', SECRET = 'made-up-secret-that-is-long-enough-for-this-test';
    const ids = { knicks: '00000000-0000-4000-8000-000000000001', celtics: '00000000-0000-4000-8000-000000000002', player: '00000000-0000-4000-8000-000000000003' };
    const now = new Date().toISOString();
    const row = (id, name, type, externalId, metadata = {}) => ({ id, display_name: name, external_id: externalId, participant_type: type, league: 'NBA', sport: 'NBA', metadata, created_at: now, updated_at: now });
    const rows = [
      row(ids.knicks, 'Knicks', 'team', 'NEW_YORK_KNICKS_NBA'),
      row(ids.celtics, 'Celtics', 'team', 'BOSTON_CELTICS_NBA'),
      row(ids.player, 'Jayson Tatum', 'player', 'JAYSON_TATUM_1_NBA', { team_external_id: 'BOSTON_CELTICS_NBA', headshot_url: 'https://cdn.nba.com/headshots/nba/latest/1040x760/1628369.png' }),
    ];
    const repositories = {
      ...createInMemoryRepositoryBundle(),
      participants: new InMemoryParticipantRepository(rows),
      referenceData: new InMemoryReferenceDataRepository(V1_REFERENCE_DATA, { participants: rows }),
    };
    repositories.cappers.seed({ id: 'griff843', display_name: 'griff843', active: true,
      metadata: { discord: { guildId: GUILD, picksChannelId: '100000000000000002', discussionChannelId: '100000000000000003' } },
      created_at: now, updated_at: now });
    await repositories.killSwitch.setKilled({ target: 'official-picks', killed: false, actor: 'test' });

    const participantResolution = {
      resolution: 'canonical', sportId: 'NBA', eventId: null,
      away: { participantId: ids.knicks, participantType: 'team', displayName: 'Knicks' },
      home: { participantId: ids.celtics, participantType: 'team', displayName: 'Celtics' },
      team: { participantId: ids.celtics, participantType: 'team', displayName: 'Celtics' },
      player: { participantId: ids.player, participantType: 'player', displayName: 'Jayson Tatum' },
    };
    const server = createApiServer({ runtime: {
      repositories, persistenceMode: 'in_memory', runtimeMode: 'fail_open',
      authConfig: { enabled: true, keys: new Map(), jwtSecret: SECRET }, bodyLimitBytes: 64 * 1024,
      submissionRateLimit: { maxRequests: 10, windowMs: 60000, keyStrategy: 'submitted_identity', store: 'memory' },
      logger: createLogger({ service: 'api', writer: { write() {} } }), errorTracker: createErrorTracker({ service: 'api' }),
      now: Date.now, metricsCollector: createMetricsCollector(), versionInfo: readRuntimeVersionInfoFromProcessEnv(),
      rateLimitStore: { consume: () => ({ exceeded: false, limit: 10, remaining: 9, resetAt: 0 }) },
    } });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    let pickId;
    try {
      const token = await signCapperToken({ sub: 'griff843', capperId: 'griff843', displayName: 'griff843' }, SECRET, '5m');
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/submissions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'smart-form', market: 'player.points', selection: 'Jayson Tatum Points O 27.5', line: 27.5, odds: -115, stakeUnits: 1,
          eventName: 'Knicks @ Celtics',
          metadata: {
            ticketType: 'single', sport: 'NBA', marketType: 'player-prop', capper: 'griff843', eventName: 'Knicks @ Celtics',
            distributionMode: 'delivery-eligible', participantResolution,
            player: 'Jayson Tatum', playerId: ids.player, participantId: ids.player, statType: 'Points', overUnder: 'over',
            team: 'Celtics', teamId: ids.celtics,
          },
        }),
      });
      const body = await response.json();
      assert.equal(response.status, 201, JSON.stringify(body));
      assert.equal(body.data?.deliveryPosture, 'delivered', 'released the way an official pick is');
      pickId = body.data.pickId;
    } finally {
      server.close();
    }

    const queued = await repositories.outbox.listByPickId(pickId);
    assert.equal(queued.length, 1);
    assert.deepEqual(queued[0].payload.metadata.participantResolution, participantResolution, 'unchanged in the queue');

    const delivered = [];
    const [cycle] = await runWorkerCycles({
      repositories, workerId: 'work-1566', targets: ['discord:official-picks'],
      targetRegistry: resolveTargetRegistry({ UNIT_TALK_ENABLED_TARGETS: 'official-picks' }),
      maxCycles: 1, persistenceMode: 'in_memory',
      deliver: async (outbox) => {
        delivered.push(outbox.payload.metadata.participantResolution);
        return { receiptType: 'test', status: 'sent', channel: 'discord:official-picks', externalId: 'm-1', payload: {} };
      },
    });
    assert.equal(cycle?.results[0]?.status, 'sent', JSON.stringify(cycle?.results));
    assert.deepEqual(delivered, [participantResolution], 'unchanged at the worker');
    process.stdout.write('RESOLUTION ARRIVES');
  `], {
    cwd: process.cwd(),
    env: {
      PATH: process.env['PATH'],
      HOME: process.env['HOME'],
      UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: 'true',
      UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: 'griff843',
      UNIT_TALK_ENABLED_TARGETS: 'official-picks',
      DISCORD_GUILD_ID: '100000000000000001',
      DISCORD_CAPPER_CHANNEL_ID: '100000000000000004',
    },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, `${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /RESOLUTION ARRIVES$/u);
});
