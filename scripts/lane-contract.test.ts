import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import {
  isLaneExecutorType,
  isLaneType,
  loadLaneManifest,
  matchesAny,
  validateLaneAuthority,
  type LaneManifestContract,
} from './lane-contract.js';

const baseManifest: LaneManifestContract = {
  schema_version: 1,
  lane_id: 'hygiene',
  lane_type: 'hygiene',
  allowed_path_globs: ['.lane/**', 'scripts/**', 'package.json'],
  forbidden_path_globs: ['supabase/migrations/**', 'packages/**/database.types.ts'],
  required_proof_artifacts: ['diff-summary.md', 'verification.md'],
  ci_requirements: ['pnpm verify'],
  merge_policy: 'green verify',
  concurrency_notes: 'no overlap',
};

test('lane taxonomy separates domain lane types from executor lane types', () => {
  assert.equal(isLaneType('runtime'), true);
  assert.equal(isLaneExecutorType('runtime'), false);
  assert.equal(isLaneType('codex-cli'), false);
  assert.equal(isLaneExecutorType('codex-cli'), true);
});

test('lane authority fails on files outside allowed paths', () => {
  const result = validateLaneAuthority({
    manifest: baseManifest,
    changedFiles: ['apps/api/src/server.ts'],
  });

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.violations.map((violation) => violation.code),
    ['outside_allowed_paths'],
  );
});

test('lane authority fails closed on migration-sensitive files outside migration lane', () => {
  const result = validateLaneAuthority({
    manifest: baseManifest,
    changedFiles: ['supabase/migrations/202605150001_test.sql'],
  });

  assert.equal(result.ok, false);
  assert.ok(result.violations.some((violation) => violation.code === 'forbidden_path'));
  assert.ok(result.violations.some((violation) => violation.code === 'migration_lane_required'));
});

test('migration lane requires active migration lock for schema changes', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-contract-'));
  const migrationManifest: LaneManifestContract = {
    ...baseManifest,
    lane_id: 'migration',
    lane_type: 'migration',
    allowed_path_globs: ['supabase/migrations/**', 'packages/**/database.types.ts'],
    forbidden_path_globs: [],
    required_proof_artifacts: ['diff-summary.md', 'verification.md', 'db-smoke.log'],
    requires_migration_lock: true,
  };

  const result = validateLaneAuthority({
    manifest: migrationManifest,
    changedFiles: ['packages/db/src/database.types.ts'],
    repoRoot,
  });

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.violations.map((violation) => violation.code),
    ['migration_lock_required'],
  );
});

test('migration lane passes when active lock exists', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-contract-'));
  const lockPath = path.join(repoRoot, '.lane', 'migration-lock.yml');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, 'schema_version: 1\nissue_id: UTV2-960\n', 'utf8');
  const migrationManifest: LaneManifestContract = {
    ...baseManifest,
    lane_id: 'migration',
    lane_type: 'migration',
    allowed_path_globs: ['supabase/migrations/**', 'packages/**/database.types.ts'],
    forbidden_path_globs: [],
    required_proof_artifacts: ['diff-summary.md', 'verification.md', 'db-smoke.log'],
    requires_migration_lock: true,
  };

  const result = validateLaneAuthority({
    manifest: migrationManifest,
    changedFiles: ['supabase/migrations/202605150001_test.sql'],
    repoRoot,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

// ── UTV2-1541: real governance.yml allowlist gaps ──────────────────────────────
// Regression coverage against the ACTUAL .lane/lanes/governance.yml on disk, not
// a synthetic manifest -- these two paths caused real Lane Authority failures on
// PR #1218 (UTV2-1536, AGENTS.md) and PR #1219 (UTV2-1537,
// docs/06_status/INCIDENTS/**, rejected because matchesAny()'s micromatch call has
// no `nocase` option and the allowlist only had the lowercase `incidents/**` form).

test('governance lane accepts AGENTS.md', () => {
  const manifest = loadLaneManifest('governance');
  const result = validateLaneAuthority({
    manifest,
    changedFiles: ['AGENTS.md'],
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test('governance lane accepts docs/06_status/INCIDENTS/** (case-correct)', () => {
  const manifest = loadLaneManifest('governance');
  const result = validateLaneAuthority({
    manifest,
    changedFiles: ['docs/06_status/INCIDENTS/INC-2026-07-14-example.md'],
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test('governance lane still accepts the legacy lowercase docs/06_status/incidents/** form', () => {
  const manifest = loadLaneManifest('governance');
  const result = validateLaneAuthority({
    manifest,
    changedFiles: ['docs/06_status/incidents/some-legacy-note.md'],
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test('governance lane still rejects an unrelated path after the AGENTS.md/INCIDENTS additions', () => {
  const manifest = loadLaneManifest('governance');
  const result = validateLaneAuthority({
    manifest,
    changedFiles: ['apps/worker/src/something.ts'],
  });

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.violations.map((violation) => violation.code),
    ['outside_allowed_paths'],
  );
});

test('governance lane still rejects a mixed-case near-miss on the incidents path (matching stays case-sensitive)', () => {
  const manifest = loadLaneManifest('governance');
  const result = validateLaneAuthority({
    manifest,
    changedFiles: ['docs/06_status/Incidents/wrong-case.md'],
  });

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.violations.map((violation) => violation.code),
    ['outside_allowed_paths'],
  );
});

test('UTV2-1715: delivery-ui admits apps/web without widening into other lanes', () => {
  // apps/web is the public member-facing site and lives on `main`, but it
  // appeared in no lane type's allowlist, so every lane touching it failed
  // Lane Authority with `outside_allowed_paths` and no lane type could
  // legally carry the change.
  const deliveryUi = loadLaneManifest('delivery-ui');

  const admitted = validateLaneAuthority({
    manifest: deliveryUi,
    changedFiles: ['apps/web/src/app/page.tsx', 'apps/web/src/styles/globals.css'],
  });
  assert.equal(admitted.ok, true);
  assert.deepEqual(admitted.violations, []);

  // The correction adds one delivery surface. It must not become a general
  // write channel into runtime, package, migration, or workflow authority.
  for (const isolated of [
    'apps/api/src/board-pick-writer.ts',
    'packages/domain/src/index.ts',
    'supabase/migrations/20260101000000_example.sql',
    '.github/workflows/ci.yml',
  ]) {
    const refused = validateLaneAuthority({
      manifest: deliveryUi,
      changedFiles: [isolated],
    });
    assert.equal(refused.ok, false, `delivery-ui must not admit ${isolated}`);
  }

  // No other lane type gains apps/web as a side effect.
  for (const laneType of ['runtime', 'modeling', 'hygiene', 'verification', 'governance'] as const) {
    const other = validateLaneAuthority({
      manifest: loadLaneManifest(laneType),
      changedFiles: ['apps/web/src/app/page.tsx'],
    });
    assert.equal(other.ok, false, `${laneType} must not admit apps/web`);
  }
});

// ── WORK-2026121302: a lane may change its own work order ──

const migrationLaneManifest: LaneManifestContract = {
  ...baseManifest,
  lane_id: 'migration',
  lane_type: 'migration',
  allowed_path_globs: ['supabase/migrations/**', 'db/migrations-rollback/**', '.ops/sync/**'],
  forbidden_path_globs: ['apps/**'],
};

function codes(result: ReturnType<typeof validateLaneAuthority>): string[] {
  return result.violations.map((violation) => violation.code);
}

test('WORK-2026121302 AC10/AC11: a migration lane changing its own work order passes', () => {
  const result = validateLaneAuthority({
    manifest: migrationLaneManifest,
    changedFiles: ['.ops/work/UTV2-1980.md'],
    issueId: 'UTV2-1980',
  });
  assert.equal(result.ok, true, JSON.stringify(result.violations));
});

test("WORK-2026121302 AC10/AC11: the same lane changing another issue's work order fails", () => {
  for (const other of [
    '.ops/work/UTV2-1981.md',
    '.ops/work/UTV2-19800.md',
    '.ops/work/utv2-1980.md',
    '.ops/work/UTV2-1980.md.bak',
    '.ops/work/sub/UTV2-1980.md',
    '.ops/work/UTV2-1980.yml',
    '.ops/UTV2-1980.md',
  ]) {
    const result = validateLaneAuthority({
      manifest: migrationLaneManifest,
      changedFiles: ['.ops/work/UTV2-1980.md', other],
      issueId: 'UTV2-1980',
    });
    assert.deepEqual(codes(result), ['outside_allowed_paths'], other);
    assert.equal(result.violations[0]?.file, other);
  }
});

test('WORK-2026121302 AC11: without an issue id the check is exactly as before', () => {
  const result = validateLaneAuthority({
    manifest: migrationLaneManifest,
    changedFiles: ['.ops/work/UTV2-1980.md'],
  });
  assert.deepEqual(codes(result), ['outside_allowed_paths']);
});

test('WORK-2026121302: a forbidden glob still refuses the own work order, and a malformed id is refused', () => {
  const forbidding = { ...migrationLaneManifest, forbidden_path_globs: ['.ops/work/**'] };
  const result = validateLaneAuthority({
    manifest: forbidding,
    changedFiles: ['.ops/work/UTV2-1980.md'],
    issueId: 'UTV2-1980',
  });
  assert.deepEqual(codes(result), ['forbidden_path']);
  for (const bad of ['', 'utv2-1980', 'UTV2-', 'UTV2-1980/../x', '../UTV2-1980', 'XYZ-1']) {
    assert.throws(
      () => validateLaneAuthority({ manifest: migrationLaneManifest, changedFiles: [], issueId: bad }),
      /Invalid lane issue id/u,
      JSON.stringify(bad),
    );
  }
});

test('WORK-2026121302 AC10: every repository lane type admits its own work order and no other', () => {
  const lanes = fs.readdirSync(path.join(process.cwd(), '.lane', 'lanes'))
    .filter((file) => file.endsWith('.yml'))
    .map((file) => file.replace(/\.yml$/u, ''))
    .filter((lane) => isLaneType(lane));
  assert.ok(lanes.length >= 5, `lane types found: ${lanes.join(', ')}`);
  for (const lane of lanes) {
    const manifest = loadLaneManifest(lane);
    const own = validateLaneAuthority({ manifest, changedFiles: ['.ops/work/WORK-2026121302.md'], issueId: 'WORK-2026121302' });
    assert.equal(own.ok, true, `${lane}: ${JSON.stringify(own.violations)}`);
    const other = validateLaneAuthority({ manifest, changedFiles: ['.ops/work/WORK-2026121301.md'], issueId: 'WORK-2026121302' });
    const broad = matchesAny('.ops/work/WORK-2026121301.md', manifest.allowed_path_globs);
    assert.equal(other.ok, broad, `${lane}: another work order passes only where the lane already lists it`);
  }
});

test('WORK-2026121302: lane-check.yml passes the issue id to lane:check', () => {
  const workflow = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'lane-check.yml'), 'utf8');
  assert.match(workflow, /pnpm lane:check \\\n\s+--lane "\$LANE_TYPE" \\\n\s+--issue "\$ISSUE_ID" \\/u);
  assert.match(workflow, /ISSUE_ID: \$\{\{ steps\.lane_type\.outputs\.issue_id \}\}/u);
});

test('WORK-2026121302: lane:check --issue admits the own work order end to end; without it the CLI refuses as before', () => {
  const run = (extra: string[]) => spawnSync(
    process.execPath,
    ['--import', 'tsx', path.join(process.cwd(), 'scripts', 'lane-check.ts'), '--lane', 'migration', '--file', '.ops/work/UTV2-1980.md', '--json', ...extra],
    { encoding: 'utf8' },
  );
  const withIssue = run(['--issue', 'UTV2-1980']);
  assert.equal(withIssue.status, 0, withIssue.stdout + withIssue.stderr);
  assert.match(withIssue.stdout, /"code": "lane_authority_pass"/u);
  const without = run([]);
  assert.equal(without.status, 1, without.stdout + without.stderr);
  assert.match(without.stdout, /outside_allowed_paths/u);
  const otherIssue = run(['--issue', 'UTV2-1981']);
  assert.equal(otherIssue.status, 1, otherIssue.stdout + otherIssue.stderr);
  const malformed = run(['--issue', '../x']);
  assert.equal(malformed.status, 1, malformed.stdout + malformed.stderr);
  assert.match(malformed.stdout, /Invalid lane issue id/u);
});

function laneCheckSteps(): Array<Record<string, unknown>> {
  const text = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'lane-check.yml'), 'utf8');
  const workflow = YAML.parse(text) as { jobs: Record<string, { steps?: Array<Record<string, unknown>> }> };
  return Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
}

function runLinearStep(npxBehaviour: string): { status: number | null; output: string } {
  const step = laneCheckSteps().find((entry) => entry['name'] === 'Post Linear triage comment on lane check failure');
  assert.ok(step, 'the Linear triage step exists');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-check-linear-'));
  try {
    fs.writeFileSync(path.join(dir, 'npx'), `#!/bin/bash\n${npxBehaviour}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'lane-check-output.txt'), 'lane:check FAIL lane=migration\n');
    const result = spawnSync('bash', ['-c', String(step['run'])], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env['PATH'] ?? ''}`,
        LINEAR_API_TOKEN: 'fixture-token',
        ISSUE_ID: 'UTV2-1980',
        LANE_TYPE: 'migration',
        PR_NUMBER: '1775',
        PR_TITLE: 'fixture',
        PR_URL: 'https://github.com/griff843/Unit-Talk-v2/pull/1775',
        RUN_URL: 'https://github.com/griff843/Unit-Talk-v2/actions/runs/1',
      },
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('WORK-2026121302 AC12: an issue id Linear does not know is skipped and logged, never failing the triage step', () => {
  const missing = runLinearStep('echo "Error: Issue not found: UTV2-1980" >&2; exit 1');
  assert.equal(missing.status, 0, missing.output);
  assert.match(missing.output, /UTV2-1980 is not in Linear; skipping Linear triage comment/u);
});

test('WORK-2026121302 AC12: any other Linear failure still fails the step, and success stays success', () => {
  for (const behaviour of [
    'echo "Error: getaddrinfo ENOTFOUND api.linear.app" >&2; exit 1',
    'echo "Error: Issue not found: UTV2-1981" >&2; exit 1',
    'exit 7',
  ]) {
    const result = runLinearStep(behaviour);
    assert.notEqual(result.status, 0, `${behaviour}: ${result.output}`);
  }
  assert.equal(runLinearStep('exit 0').status, 0);
});

test('WORK-2026121302 AC12/AC13: the job still fails on a lane authority failure after the triage step', () => {
  const steps = laneCheckSteps();
  const authority = steps.find((entry) => entry['id'] === 'lane_authority');
  const failStep = steps.find((entry) => entry['name'] === 'Fail on lane authority check failure');
  assert.equal(authority?.['continue-on-error'], true);
  assert.equal(failStep?.['if'], "steps.lane_authority.outcome == 'failure'");
  assert.equal(String(failStep?.['run']).trim(), 'exit 1');
  const linearIndex = steps.findIndex((entry) => entry['name'] === 'Post Linear triage comment on lane check failure');
  assert.ok(linearIndex >= 0 && steps.indexOf(failStep!) > linearIndex, 'the fail step runs after the triage step');
});
