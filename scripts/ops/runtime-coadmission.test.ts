import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { checkConcurrencyLimits } from './concurrency-rules.js';
import { getEffectiveConfig, loadConcurrencyConfig } from './concurrency-config.js';
import {
  DISABLED_POLICY,
  evaluateRuntimeCoadmission,
  importClosure,
  parseCoadmissionPolicy,
  proveRuntimeIndependence,
  readCoadmissionPolicyFromMain,
  resolveRuntimeCoadmission,
  type CoadmissionLane,
  type CoadmissionPolicy,
  type SourceReader,
} from './runtime-coadmission.js';

const NOW = Date.parse('2026-12-22T13:00:00.000Z');
const ON: CoadmissionPolicy = { ...DISABLED_POLICY, enabled: true };
const config = getEffectiveConfig(loadConcurrencyConfig(), new Date(NOW));

/** Two unrelated corners of the API, plus one file both sides can reach. */
const TREE: Record<string, string> = {
  'apps/api/src/alpha-controller.ts': "import { alpha } from './alpha-lib.js';\nexport const a = alpha;",
  'apps/api/src/alpha-lib.ts': 'export const alpha = 1;',
  'apps/api/src/alpha-controller.test.ts': "import { a } from './alpha-controller.js';",
  'apps/api/src/beta-service.ts': "import { beta } from './beta-lib.js';\nexport const b = beta;",
  'apps/api/src/beta-lib.ts': 'export const beta = 2;',
  'apps/api/src/beta-service.test.ts': "import { b } from './beta-service.js';",
  'apps/api/src/gamma-service.ts': 'export const g = 3;',
  'apps/api/src/uses-beta.ts': "import { b } from './beta-service.js';\nexport const u = b;",
  'apps/api/src/uses-beta-deep.ts': "export { u } from './uses-beta.js';",
  'apps/api/src/server.test.ts': "import './alpha-controller.js';\nimport './beta-service.js';",
  'apps/api/src/broken.ts': "import { x } from './does-not-exist.js';",
  'apps/command-center/src/lib/view.ts': "import { h } from '@/lib/helper';\nimport { t } from '../../../../packages/db/dist/types.js';",
  'apps/command-center/src/lib/helper.ts': 'export const h = 1;',
  'packages/db/src/types.ts': 'export const t = 1;',
  'packages/db/src/index.ts': "export * from './types.js';",
  'package.json': '{"name":"x","scripts":{"test":"a"},"dependencies":{"y":"1"}}',
};
const read: SourceReader = (file) => TREE[file] ?? null;

function lane(id: string, files: string[], extra: Partial<CoadmissionLane> = {}): CoadmissionLane {
  return {
    issue_id: id,
    lane_type: 'runtime',
    status: 'in_review',
    executor: 'claude',
    branch: `claude/${id.toLowerCase()}`,
    worktree_path: `/w/${id}`,
    heartbeat_at: '2026-12-22T12:00:00.000Z',
    file_scope_lock: files,
    ...extra,
  };
}
const ALPHA = ['apps/api/src/alpha-controller.ts', 'apps/api/src/alpha-controller.test.ts'];
const BETA = ['apps/api/src/beta-service.ts', 'apps/api/src/beta-service.test.ts'];
const incoming = (files = BETA, extra: Partial<CoadmissionLane> = {}) =>
  lane('WORK-2', files, { status: 'started', ...extra });
const peer = (files = ALPHA, extra: Partial<CoadmissionLane> = {}) => lane('WORK-1', files, extra);

function prove(a: CoadmissionLane, b: CoadmissionLane, reader: SourceReader = read) {
  return proveRuntimeIndependence(a, b, { read: reader, nowMs: NOW, policy: ON });
}
const codes = (proof: { refusals: { code: string }[] }) =>
  [...new Set(proof.refusals.map((r) => r.code))].sort();

/** What lane-start gets from the current rules for a second runtime lane. */
function currentViolations(a: CoadmissionLane, active: CoadmissionLane[]) {
  return checkConcurrencyLimits(active as never, a.lane_type as never, 'claude', config, {
    fileScopeLock: a.file_scope_lock,
  });
}
function decide(
  a: CoadmissionLane,
  active: CoadmissionLane[],
  policy: CoadmissionPolicy = ON,
  overrides: { merge_serialized_max?: number } = {},
) {
  const violations = currentViolations(a, active);
  const decision = evaluateRuntimeCoadmission({
    violations,
    incoming: a,
    active,
    policy,
    config: { ...config, ...overrides },
    read,
    nowMs: NOW,
  });
  return { violations, decision };
}

test('current policy refuses any second runtime lane, whatever it touches', () => {
  assert.deepEqual(
    currentViolations(incoming(), [peer()]).map((v) => v.code),
    ['singleton_type_conflict', 'forbidden_combination'],
  );
});

test('with the policy off, every violation is returned unchanged', () => {
  const { violations, decision } = decide(incoming(), [peer()], DISABLED_POLICY);
  assert.equal(decision.applied, false);
  assert.equal(decision.reason, 'policy_disabled');
  assert.equal(decision.violations, violations);
  assert.deepEqual(decision.proofs, []);
});

test('the policy on main is off, and only a literal true turns it on', () => {
  assert.deepEqual(readCoadmissionPolicyFromMain(process.cwd()), DISABLED_POLICY);
  assert.equal(parseCoadmissionPolicy(null).enabled, false);
  assert.equal(parseCoadmissionPolicy('not json').enabled, false);
  assert.equal(parseCoadmissionPolicy('{}').enabled, false);
  for (const value of ['"true"', '1', '"yes"', 'null', '[]']) {
    assert.equal(parseCoadmissionPolicy(`{"runtime_coadmission":{"enabled":${value}}}`).enabled, false);
  }
  assert.equal(parseCoadmissionPolicy('{"runtime_coadmission":{"enabled":true}}').enabled, true);
  // A limit that would widen the waiver disables it instead.
  for (const bad of ['"max_runtime_lanes":3', '"max_runtime_lanes":"2"', '"max_heartbeat_age_hours":1000']) {
    assert.equal(parseCoadmissionPolicy(`{"runtime_coadmission":{"enabled":true,${bad}}}`).enabled, false);
  }
});

test('independent runtime lanes are admitted, and only the two blanket violations are dropped', () => {
  const { decision } = decide(incoming(), [peer()]);
  assert.equal(decision.applied, true);
  assert.deepEqual(decision.waived, ['forbidden_combination', 'singleton_type_conflict']);
  assert.deepEqual(decision.violations, []);
  assert.equal(decision.proofs[0]!.independent, true);
});

test('caps and other violations survive the waiver', () => {
  const fillers = Array.from({ length: 9 }, (_, i) =>
    lane(`WORK-9${i}`, [`docs/x${i}.md`], { lane_type: 'hygiene', status: 'started' }),
  );
  const { decision } = decide(incoming(), [peer(), ...fillers]);
  assert.equal(decision.applied, true);
  assert.deepEqual(
    decision.violations.map((v) => v.code).sort(),
    ['claude_cap_exceeded', 'total_cap_exceeded'],
  );
});

test('a non-runtime lane and a lane with nothing to waive are untouched', () => {
  const hygiene = lane('WORK-2', ['docs/a.md'], { lane_type: 'hygiene', status: 'started' });
  assert.equal(decide(hygiene, [peer()]).decision.reason, 'not_a_runtime_lane');
  assert.equal(decide(incoming(), []).decision.reason, 'nothing_to_waive');
});

test('overlapping writes stay refused', () => {
  const same = prove(incoming([...BETA, ALPHA[0]!]), peer());
  assert.ok(codes(same).includes('file_overlap'));
  // A change made outside the declared scope still counts as a write.
  const actual = prove(incoming(BETA, { changed_files: [...BETA, ALPHA[0]!] }), peer());
  assert.ok(codes(actual).includes('file_overlap'));
  assert.equal(decide(incoming([...BETA, ALPHA[0]!]), [peer()]).decision.applied, false);
});

test('stale ownership stays refused', () => {
  const stale = peer(ALPHA, { heartbeat_at: '2026-12-19T12:59:00.000Z' });
  assert.deepEqual(codes(prove(incoming(), stale)), ['ownership_stale']);
  assert.equal(decide(incoming(), [stale]).decision.reason, 'independence_not_proven');
  const edge = peer(ALPHA, { heartbeat_at: '2026-12-19T13:00:00.000Z' });
  assert.equal(prove(incoming(), edge).independent, true);
});

test('uncertain ownership stays refused', () => {
  const cases: [string, CoadmissionLane, CoadmissionLane][] = [
    ['no heartbeat', incoming(), peer(ALPHA, { heartbeat_at: undefined })],
    ['unreadable heartbeat', incoming(), peer(ALPHA, { heartbeat_at: 'soon' })],
    ['future heartbeat', incoming(), peer(ALPHA, { heartbeat_at: '2026-12-22T14:00:00.000Z' })],
    ['no executor', incoming(), peer(ALPHA, { executor: undefined })],
    ['no branch', incoming(), peer(ALPHA, { branch: undefined })],
    ['unknown status', incoming(), peer(ALPHA, { status: 'mystery' })],
    ['same branch', incoming(BETA, { branch: 'claude/work-1' }), peer()],
    ['same worktree', incoming(BETA, { worktree_path: '/w/WORK-1' }), peer()],
    ['same id', lane('WORK-1', BETA), peer()],
    ['branch unreadable', incoming(), peer(ALPHA, { head_unreadable: true })],
    ['peer is not runtime', incoming(), peer(ALPHA, { lane_type: 'modeling' })],
  ];
  for (const [name, a, b] of cases) {
    assert.deepEqual(codes(prove(a, b)), ['ownership_uncertain'], name);
  }
});

test('migrations and schema changes stay refused on either side', () => {
  for (const file of ['supabase/migrations/20261222_x.sql', 'packages/db/src/database.types.ts', 'supabase/config.toml']) {
    assert.ok(codes(prove(incoming([...BETA, file]), peer())).includes('schema_change'), file);
    assert.ok(codes(prove(incoming(), peer([...ALPHA, file]))).includes('schema_change'), file);
  }
  // An active migration lane keeps the migration/runtime rule in force.
  const migration = lane('WORK-3', ['supabase/migrations/1.sql'], { lane_type: 'migration' });
  const { violations, decision } = decide(incoming(), [peer(), migration]);
  assert.equal(decision.reason, 'other_forbidden_combination_active');
  assert.equal(decision.violations, violations);
});

test('shared resources stay refused', () => {
  const shared = [
    'packages/contracts/src/index.ts',
    'packages/domain/src/clv.ts',
    'packages/db/src/repositories.ts',
    'packages/db/src/runtime-repositories.ts',
    'packages/db/src/lifecycle.ts',
    'apps/worker/src/runner.ts',
    'apps/api/src/distribution-service.ts',
    'apps/api/src/auth.ts',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.github/workflows/ci.yml',
    '.github/CODEOWNERS',
    'deploy/compose.yml',
    'scripts/ops/lane-start.ts',
    'scripts/ops/merge-wrapper.ts',
    'docs/05_operations/DELEGATION_POLICY.md',
    'local.env',
  ];
  for (const file of shared) {
    assert.ok(codes(prove(incoming([...BETA, file]), peer())).includes('shared_resource'), `incoming ${file}`);
    assert.ok(codes(prove(incoming(), peer([...ALPHA, file]))).includes('shared_resource'), `peer ${file}`);
  }
  // Two lanes each changing a protected service file is today's board hard failure.
  assert.deepEqual(codes(prove(incoming(), peer(['apps/api/src/gamma-service.ts']))), ['shared_resource']);
  // One protected service file, on one side, is the single allowed case.
  assert.equal(prove(incoming(), peer()).independent, true);
  // package.json on both sides.
  assert.deepEqual(
    codes(prove(incoming([...BETA, 'package.json']), peer([...ALPHA, 'package.json']))),
    ['file_overlap', 'shared_resource'],
  );
});

test('package.json may change only its scripts', () => {
  const base = TREE['package.json']!;
  const withChange = (head: string | null) =>
    incoming([...BETA, 'package.json'], {
      changed_files: [...BETA, 'package.json'],
      package_json: { base, head },
    });
  const scripts = '{"name":"x","scripts":{"test":"a b"},"dependencies":{"y":"1"}}';
  const deps = '{"name":"x","scripts":{"test":"a"},"dependencies":{"y":"2"}}';
  assert.equal(prove(withChange(scripts), peer()).independent, true);
  assert.deepEqual(codes(prove(withChange(deps), peer())), ['dependency_change']);
  assert.deepEqual(codes(prove(withChange('{broken'), peer())), ['dependency_change']);
  assert.deepEqual(codes(prove(withChange(null), peer())), ['dependency_change']);
  // Before a branch exists the rule is recorded as an obligation, not assumed met.
  const fresh = prove(incoming([...BETA, 'package.json']), peer());
  assert.equal(fresh.independent, true);
  assert.deepEqual(fresh.conditions.map((c) => c.code), ['package_json_scripts_only_pending']);
});

test('scope expansion stays refused', () => {
  // A change outside the declared scope, on either lane.
  const drift = incoming(BETA, { changed_files: [...BETA, 'apps/api/src/beta-lib.ts'] });
  assert.deepEqual(codes(prove(drift, peer())), ['changed_outside_scope']);
  const peerDrift = peer(ALPHA, { changed_files: [...ALPHA, 'apps/api/src/alpha-lib.ts'] });
  assert.deepEqual(codes(prove(incoming(), peerDrift)), ['changed_outside_scope']);
  // The lane's own records are not an expansion.
  const records = incoming(BETA, {
    changed_files: [
      ...BETA,
      '.ops/work/WORK-2.md',
      '.ops/sync/WORK-2.yml',
      'docs/06_status/lanes/WORK-2.json',
      'docs/06_status/proof/WORK-2/verification.md',
    ],
  });
  assert.equal(prove(records, peer()).independent, true);
  // Another lane's records are.
  const foreign = incoming(BETA, { changed_files: [...BETA, 'docs/06_status/lanes/WORK-1.json'] });
  assert.deepEqual(codes(prove(foreign, peer())), ['changed_outside_scope']);
  // A widened scope is judged on what it now claims: here it reaches the peer's code.
  const widened = peer([...ALPHA, 'apps/api/src/uses-beta.ts']);
  assert.deepEqual(codes(prove(incoming(), widened)), ['source_coupled']);
  // The scope hash in the proof changes with the scope, so a receipt can be rechecked.
  assert.notEqual(prove(incoming(), widened).peer_scope_hash, prove(incoming(), peer()).peer_scope_hash);
  // A folder of code cannot be enumerated, so it cannot be proven.
  assert.deepEqual(codes(prove(incoming(['apps/api/src/**']), peer())), ['file_overlap', 'scope_unbounded']);
  assert.equal(prove(incoming([...BETA, 'docs/06_status/proof/WORK-2/**']), peer()).independent, true);
});

test('missing or malformed scope stays refused', () => {
  assert.deepEqual(codes(prove(incoming([]), peer())), ['scope_missing']);
  for (const bad of ['', '/etc/passwd', '../x.ts', 'apps/*/src/x.ts']) {
    assert.ok(codes(prove(incoming([...BETA, bad]), peer())).includes('scope_malformed'), bad);
  }
  const noScope = { ...peer(), file_scope_lock: undefined } as unknown as CoadmissionLane;
  assert.equal(prove(incoming(), noScope).independent, false);
});

test('code that imports the other lane’s code stays refused, in either direction', () => {
  for (const file of ['apps/api/src/uses-beta.ts', 'apps/api/src/uses-beta-deep.ts']) {
    assert.deepEqual(codes(prove(incoming(), peer([file]))), ['source_coupled'], file);
    assert.deepEqual(codes(prove(peer([file], { status: 'started' }), lane('WORK-2', BETA))), ['source_coupled'], file);
  }
  // A lane's own version of a file is what gets read.
  const head: SourceReader = (file) =>
    file === 'apps/api/src/alpha-lib.ts' ? "import './beta-service.js';" : read(file);
  assert.deepEqual(codes(prove(incoming(), peer([...ALPHA, 'apps/api/src/alpha-lib.ts']), head)), ['source_coupled']);
});

test('tests that reach the other lane’s code are an integration obligation, not a refusal', () => {
  const proof = prove(incoming(), peer([...ALPHA, 'apps/api/src/server.test.ts']));
  assert.equal(proof.independent, true);
  assert.deepEqual(proof.conditions.map((c) => c.code), ['integration_recheck_required']);
});

test('imports that cannot be resolved or read stay refused', () => {
  assert.deepEqual(codes(prove(incoming(), peer(['apps/api/src/broken.ts']))), ['imports_unresolved']);
  const failing: SourceReader = (file) => (file === 'apps/api/src/alpha-lib.ts' ? undefined : read(file));
  assert.deepEqual(codes(prove(incoming(), peer(), failing)), ['imports_unreadable']);
  const throwing: SourceReader = () => {
    throw new Error('disk');
  };
  assert.deepEqual(codes(prove(incoming(), peer(), throwing)), ['check_failed']);
});

test('import resolution follows aliases, workspace packages and build output', () => {
  const closure = importClosure(['apps/command-center/src/lib/view.ts'], read);
  assert.deepEqual(closure.unresolved, []);
  assert.ok(closure.files.has('apps/command-center/src/lib/helper.ts'));
  assert.ok(closure.files.has('packages/db/src/types.ts'));
  const viaPackage: SourceReader = (file) =>
    file === 'apps/api/src/alpha-lib.ts' ? "import { t } from '@unit-talk/db';" : read(file);
  assert.ok(importClosure(['apps/api/src/alpha-lib.ts'], viaPackage).files.has('packages/db/src/types.ts'));
});

test('integration must stay serialized and at most two runtime lanes may run', () => {
  assert.equal(decide(incoming(), [peer()], ON, { merge_serialized_max: 2 }).decision.reason, 'integration_not_serialized');
  const third = lane('WORK-3', ['apps/api/src/gamma-service.ts'], { status: 'started' });
  const two = [peer(), lane('WORK-2', ['apps/api/src/beta-lib.ts'])];
  const { violations, decision } = decide(third, two);
  assert.equal(decision.reason, 'runtime_lane_limit_reached');
  assert.equal(decision.violations, violations);
  // A parked or closed runtime lane does not count, exactly as in the current rules.
  const parked = lane('WORK-4', ['apps/api/src/gamma-service.ts'], { status: 'parked' });
  assert.equal(decide(incoming(), [peer(), parked]).decision.applied, true);
});

test('one unproven peer keeps every violation', () => {
  const policy = { ...ON, max_runtime_lanes: 2 };
  const { violations, decision } = decide(incoming(), [peer(ALPHA, { heartbeat_at: undefined })], policy);
  assert.equal(decision.applied, false);
  assert.equal(decision.violations, violations);
  assert.equal(decision.proofs.length, 1);
});

function repo(setup: (run: (...args: string[]) => void, write: (file: string, text: string) => void) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-coadmission-'));
  const run = (...args: string[]) =>
    void execFileSync('git', args, {
      cwd: dir,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.invalid',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.invalid',
      },
    });
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  run('init', '-q', '-b', 'main');
  setup(run, write);
  return dir;
}

test('the admission path reads the switch and each branch from git', () => {
  const dir = repo((run, write) => {
    for (const [file, text] of Object.entries(TREE)) write(file, text);
    write('docs/governance/CONCURRENCY_CONFIG.json', '{"runtime_coadmission":{"enabled":true}}');
    run('add', '-A');
    run('commit', '-q', '-m', 'base');
    run('update-ref', 'refs/remotes/origin/main', 'HEAD');
    // The active lane's pushed branch reaches into the incoming lane's code.
    run('checkout', '-q', '-b', 'claude/work-1');
    write('apps/api/src/alpha-controller.ts', "import './beta-service.js';");
    run('commit', '-q', '-am', 'peer');
    run('update-ref', 'refs/remotes/origin/claude/work-1', 'HEAD');
    run('checkout', '-q', 'main');
  });
  try {
    const input = {
      cwd: dir,
      violations: currentViolations(incoming(), [peer()]),
      incoming: incoming(),
      config,
      nowMs: NOW,
    };
    // The policy comes from origin/main; the peer's own head is what is judged.
    const coupled = resolveRuntimeCoadmission({ ...input, active: [peer()] });
    assert.equal(coupled.applied, false);
    assert.deepEqual(codes(coupled.proofs[0]!), ['source_coupled']);
    // A peer with a PR whose branch is not readable here is refused.
    const unread = resolveRuntimeCoadmission({
      ...input,
      active: [{ ...peer(ALPHA, { branch: 'claude/not-fetched' }), pr_url: 'https://example.invalid/1' } as CoadmissionLane],
    });
    assert.deepEqual(codes(unread.proofs[0]!), ['ownership_uncertain']);
    // A peer with no pushed branch yet is judged on the base tree.
    const fresh = resolveRuntimeCoadmission({ ...input, active: [peer(ALPHA, { branch: 'claude/new' })] });
    assert.equal(fresh.applied, true);
    assert.match(fresh.source_sha ?? '', /^[0-9a-f]{40}$/u);
    // Editing the working copy does not switch the policy: only origin/main does.
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD~0'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'docs/governance/CONCURRENCY_CONFIG.json'), '{}');
    assert.equal(resolveRuntimeCoadmission({ ...input, active: [peer(ALPHA, { branch: 'claude/new' })] }).applied, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('with the switch absent on main the admission path reads nothing and changes nothing', () => {
  const dir = repo((run, write) => {
    write('docs/governance/CONCURRENCY_CONFIG.json', '{}');
    run('add', '-A');
    run('commit', '-q', '-m', 'base');
    run('update-ref', 'refs/remotes/origin/main', 'HEAD');
    // A working copy that claims the policy is on must not count.
    write('docs/governance/CONCURRENCY_CONFIG.json', '{"runtime_coadmission":{"enabled":true}}');
  });
  try {
    const violations = currentViolations(incoming(), [peer()]);
    const result = resolveRuntimeCoadmission({
      cwd: dir,
      violations,
      incoming: incoming(),
      active: [peer()],
      config,
      nowMs: NOW,
    });
    assert.equal(result.applied, false);
    assert.equal(result.reason, 'policy_disabled');
    assert.equal(result.violations, violations);
    assert.equal(result.source_sha, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
