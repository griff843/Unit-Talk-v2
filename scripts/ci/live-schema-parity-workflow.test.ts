import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

const workflowPath = path.join(process.cwd(), '.github', 'workflows', 'live-schema-parity.yml');

test('live-schema-parity workflow wires compare output through the drift gate', () => {
  const text = fs.readFileSync(workflowPath, 'utf8');
  const workflow = YAML.parse(text) as {
    jobs?: {
      'schema-parity'?: {
        steps?: Array<Record<string, unknown>>;
      };
    };
  };

  const steps = workflow.jobs?.['schema-parity']?.steps ?? [];
  const compareStep = steps.find((step) => step.name === 'Compare scratch schema to live schema');
  const gateStep = steps.find((step) => step.name === 'Authorize schema drift gate');
  const artifactStep = steps.find((step) => step.name === 'Upload schema parity artifact');

  assert.ok(compareStep);
  assert.ok(gateStep);
  assert.ok(artifactStep);
  assert.strictEqual(compareStep?.id, 'compare');
  assert.strictEqual(compareStep?.['continue-on-error'], true);
  assert.strictEqual(gateStep?.if, 'always()');
  // Invoked via `pnpm exec tsx <script>` rather than a `pnpm <pkg-script> -- <args>` alias:
  // the latter forwards a literal `--` that the gate's arg parser rejects. (UTV2-1274)
  assert.match(String(gateStep?.run ?? ''), /pnpm exec tsx scripts\/ci\/schema-drift-gate\.ts/);
  assert.match(String(gateStep?.run ?? ''), /--report artifacts\/schema-parity\/live-schema-parity\.json/);
  assert.match(String(artifactStep?.with ? (artifactStep.with as Record<string, unknown>).path : ''), /artifacts\/schema-parity\/?/);
  assert.match(text, /scripts\/ci\/schema-drift-gate\.ts/);
});

test('live-schema-parity is non-skippable when required (D-CONST-7 fail-closed gate)', () => {
  const text = fs.readFileSync(workflowPath, 'utf8');
  const workflow = YAML.parse(text) as {
    jobs?: {
      'check-config'?: { outputs?: Record<string, unknown> };
      'enforce-parity-required'?: {
        if?: string;
        steps?: Array<Record<string, unknown>>;
      };
    };
  };

  // check-config must publish a `required` flag derived from the opt-in env var.
  const checkConfig = workflow.jobs?.['check-config'];
  assert.ok(checkConfig, 'check-config job must exist');
  assert.ok(
    String(checkConfig?.outputs?.required ?? '').includes('required'),
    'check-config must output a `required` flag',
  );
  assert.match(text, /CI_REQUIRE_SCHEMA_PARITY/, 'enforcement is gated on CI_REQUIRE_SCHEMA_PARITY');

  // A required parity run with no DB configured must FAIL closed, never silent-skip.
  const enforce = workflow.jobs?.['enforce-parity-required'];
  assert.ok(enforce, 'enforce-parity-required job must exist');
  assert.match(
    String(enforce?.if ?? ''),
    /db-configured.*!=.*'true'.*required.*==.*'true'/s,
    'enforcement runs only when parity is required AND the DB is unconfigured',
  );
  const failStep = (enforce?.steps ?? []).find((step) =>
    /exit 1/.test(String((step as Record<string, unknown>).run ?? '')),
  );
  assert.ok(failStep, 'enforce-parity-required must contain an `exit 1` fail-closed step');
});

/**
 * WORK-2026121302: the Supabase CLI decides which local Postgres image builds the
 * comparison schema, so an unpinned CLI silently changes what parity compares against.
 * Returns the problem with a setup-cli version, or null when it is an exact release.
 */
function setupCliVersionProblem(version: unknown): string | null {
  if (version === undefined || version === null || String(version).trim() === '') {
    return 'supabase/setup-cli has no version';
  }
  const value = String(version).trim();
  if (value === 'latest') return 'supabase/setup-cli version is "latest"';
  if (!/^\d+\.\d+\.\d+$/u.test(value)) return `supabase/setup-cli version "${value}" is not an exact MAJOR.MINOR.PATCH`;
  return null;
}

test('WORK-2026121302: live-schema-parity pins the Supabase CLI to an exact release', () => {
  const workflow = YAML.parse(fs.readFileSync(workflowPath, 'utf8')) as {
    jobs?: Record<string, { steps?: Array<Record<string, unknown>> }>;
  };
  const setupSteps = Object.values(workflow.jobs ?? {})
    .flatMap((job) => job.steps ?? [])
    .filter((step) => String(step.uses ?? '').startsWith('supabase/setup-cli@'));
  assert.ok(setupSteps.length > 0, 'the workflow installs the Supabase CLI');
  for (const step of setupSteps) {
    const version = (step.with as Record<string, unknown> | undefined)?.version;
    assert.equal(setupCliVersionProblem(version), null, `pinned version required, got ${JSON.stringify(version)}`);
  }
});

test('WORK-2026121302: the pin check refuses latest, a missing version and anything but an exact release', () => {
  for (const bad of [undefined, null, '', '  ', 'latest', '3', '3.1', 'v3.1.0', '3.1.x', '^3.1.0', '3.1.0-beta.1', '>=3.1.0']) {
    assert.notEqual(setupCliVersionProblem(bad), null, `must refuse ${JSON.stringify(bad)}`);
  }
  for (const good of ['3.1.0', '3.5.0', '10.22.333']) {
    assert.equal(setupCliVersionProblem(good), null, `must accept ${good}`);
  }
});
