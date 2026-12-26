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
  describeRef,
  evaluateRuntimeCoadmission,
  parseCoadmissionPolicy,
  proveRuntimeIndependence,
  readCoadmissionPolicyFromMain,
  resolveRuntimeCoadmission,
  type CoadmissionLane,
  type CoadmissionPolicy,
} from './runtime-coadmission.js';

const NOW = Date.parse('2026-12-22T13:00:00.000Z');
const ON: CoadmissionPolicy = { ...DISABLED_POLICY, enabled: true };
const config = getEffectiveConfig(loadConcurrencyConfig(), new Date(NOW));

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

const prove = (a: CoadmissionLane, b: CoadmissionLane) =>
  proveRuntimeIndependence(a, b, { nowMs: NOW, policy: ON });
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

test('only a literal true turns the policy on, and a bad limit turns it off', () => {
  assert.equal(parseCoadmissionPolicy(null).enabled, false);
  assert.equal(parseCoadmissionPolicy('not json').enabled, false);
  assert.equal(parseCoadmissionPolicy('{}').enabled, false);
  for (const value of ['"true"', '1', '"yes"', 'null', '[]']) {
    assert.equal(parseCoadmissionPolicy(`{"runtime_coadmission":{"enabled":${value}}}`).enabled, false);
  }
  assert.equal(parseCoadmissionPolicy('{"runtime_coadmission":{"enabled":true}}').enabled, true);
  for (const bad of ['"max_runtime_lanes":3', '"max_runtime_lanes":"2"', '"max_heartbeat_age_hours":1000']) {
    assert.equal(parseCoadmissionPolicy(`{"runtime_coadmission":{"enabled":true,${bad}}}`).enabled, false);
  }
});

test('isolated runtime lanes are admitted, and only the two blanket violations are dropped', () => {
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
  assert.deepEqual(codes(prove(incoming([...BETA, ALPHA[0]!]), peer())), ['file_overlap']);
  // A change made outside the declared scope still counts as a write.
  const actual = prove(incoming(BETA, { changed_files: [...BETA, ALPHA[0]!] }), peer());
  assert.deepEqual(codes(actual), ['changed_outside_scope', 'file_overlap']);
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
    ['peer branch unreadable', incoming(), peer(ALPHA, { head_unreadable: true })],
    ['incoming branch unreadable', incoming(BETA, { head_unreadable: true }), peer()],
    ['peer is not runtime', incoming(), peer(ALPHA, { lane_type: 'modeling' })],
  ];
  for (const [name, a, b] of cases) {
    assert.deepEqual(codes(prove(a, b)), ['ownership_uncertain'], name);
  }
});

test('migrations, schema and an active migration lane stay refused', () => {
  for (const file of [
    'supabase/migrations/20261222_x.sql',
    'packages/db/src/database.types.ts',
    'supabase/config.toml',
    'db/migrations-rollback/x.down.sql',
    'apps/api/src/fixtures/seed.sql',
  ]) {
    assert.deepEqual(codes(prove(incoming([...BETA, file]), peer())), ['shared_surface'], file);
    assert.deepEqual(codes(prove(incoming(), peer([...ALPHA, file]))), ['shared_surface'], file);
  }
  const migration = lane('WORK-3', ['supabase/migrations/1.sql'], { lane_type: 'migration' });
  const { violations, decision } = decide(incoming(), [peer(), migration]);
  assert.equal(decision.reason, 'other_forbidden_combination_active');
  assert.equal(decision.violations, violations);
});

test('shared resources stay refused: only single files in apps/ and docs/ are isolated', () => {
  const shared = [
    // Singleton paths.
    'packages/contracts/src/index.ts',
    'packages/domain/src/clv.ts',
    'packages/db/src/repositories.ts',
    'apps/worker/src/runner.ts',
    'apps/api/src/distribution-service.ts',
    'apps/api/src/auth.ts',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.github/workflows/ci.yml',
    // Every other package and every script, lane machinery included.
    'packages/config/src/env.ts',
    'packages/observability/src/index.ts',
    'scripts/ops/lane-start.ts',
    'scripts/ops/concurrency-rules.ts',
    'scripts/ops/runtime-coadmission.ts',
    'scripts/ops/shared.ts',
    'scripts/ci/merge-gate.ts',
    'scripts/run.sh',
    // Policy, authority and other lanes' records.
    'docs/governance/CONCURRENCY_CONFIG.json',
    'docs/governance/BOOTSTRAP_AUTHORIZATIONS.json',
    'docs/mission/intent.md',
    'docs/05_operations/STANDING_GUARDRAILS.md',
    'docs/05_operations/DELEGATION_POLICY.md',
    'docs/06_status/lanes/WORK-7.json',
    'docs/06_status/proof/WORK-7/evidence.json',
    // Build, deployment and environment configuration, at any depth.
    '.github/CODEOWNERS.md',
    'CODEOWNERS.txt',
    '.claude/settings.json',
    'deploy/compose.yml',
    'docker-compose.prod.yml',
    'tsconfig.base.json',
    'eslint.config.mjs',
    'apps/api/package.json',
    'apps/api/tsconfig.json',
    'apps/api/prod.env',
    'apps/api/Dockerfile.prod',
    'apps/api/fly.toml',
    'local.env',
  ];
  for (const file of shared) {
    assert.deepEqual(codes(prove(incoming([...BETA, file]), peer())), ['shared_surface'], `incoming ${file}`);
    assert.deepEqual(codes(prove(incoming(), peer([...ALPHA, file]))), ['shared_surface'], `peer ${file}`);
  }
  // Two lanes each changing a protected service file is today's board hard failure.
  assert.deepEqual(codes(prove(incoming(), peer(['apps/api/src/gamma-service.ts']))), ['shared_surface']);
  // One protected service file on one side, plain app and doc files on the other.
  assert.equal(prove(incoming(), peer([...ALPHA, 'apps/command-center/src/lib/view.tsx', 'docs/notes.md'])).independent, true);
  // package.json on both sides.
  assert.deepEqual(
    codes(prove(incoming([...BETA, 'package.json']), peer([...ALPHA, 'package.json']))),
    ['file_overlap', 'shared_surface'],
  );
});

test('package.json may change only its scripts', () => {
  const base = '{"name":"x","scripts":{"test":"a"},"dependencies":{"y":"1"}}';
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
  const records = incoming([...BETA, 'docs/06_status/proof/WORK-2/**'], {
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
  assert.deepEqual(codes(prove(foreign, peer())), ['changed_outside_scope', 'shared_surface']);
  // A widened scope is judged on what it now claims.
  assert.deepEqual(codes(prove(incoming(), peer([...ALPHA, 'packages/db/src/x.ts']))), ['shared_surface']);
  // The proof names the scope and the commits it judged, so it can be rechecked.
  const before = prove(incoming(), peer(ALPHA, { head_sha: 'a'.repeat(40) }));
  assert.equal(before.peer_head, 'a'.repeat(40));
  assert.equal(before.incoming_head, null);
  assert.notEqual(prove(incoming(), peer([...ALPHA, 'docs/a.md'])).peer_scope_hash, before.peer_scope_hash);
});

test('a scope that is not a list of single files stays refused', () => {
  for (const folder of [
    'apps/api/src/**',
    'apps/ingestor/src',
    'apps/worker',
    'apps/worker/',
    'packages/domain/src',
    'packages/config',
    'apps',
    'docs/06_status/proof/WORK-7/**',
    '.claude/hooks/**',
  ]) {
    assert.equal(prove(incoming([...BETA, folder]), peer(['docs/a.md'])).independent, false, folder);
    assert.equal(prove(incoming(), peer(['docs/a.md', folder])).independent, false, folder);
  }
  assert.deepEqual(codes(prove(incoming([...BETA, 'apps/ingestor/src']), peer())), ['scope_unbounded']);
  assert.deepEqual(codes(prove(incoming([]), peer())), ['scope_missing']);
  for (const bad of [
    '',
    '/etc/passwd.ts',
    '../x.ts',
    'apps/*/src/x.ts',
    'apps/api/src/{a,b}.ts',
    'apps//api/src/x.ts',
    'apps/./api/src/x.ts',
    './apps/api/src/x.ts',
    ' apps/api/src/x.ts',
    'apps\\api\\src\\x.ts',
  ]) {
    assert.ok(codes(prove(incoming([...BETA, bad]), peer())).includes('scope_malformed'), JSON.stringify(bad));
  }
  const noScope = { ...peer(), file_scope_lock: undefined } as unknown as CoadmissionLane;
  assert.equal(prove(incoming(), noScope).independent, false);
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
  const { violations, decision } = decide(incoming(), [peer(ALPHA, { heartbeat_at: undefined })]);
  assert.equal(decision.applied, false);
  assert.equal(decision.violations, violations);
  assert.equal(decision.proofs.length, 1);
});

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};

/** A checkout with a real `origin`, so the admission path can ask the remote. */
function sandbox(configText: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-coadmission-'));
  const origin = path.join(root, 'origin.git');
  const dir = path.join(root, 'checkout');
  const run = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', env: GIT_ENV });
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  run(root, 'init', '-q', '--bare', '-b', 'main', origin);
  run(root, 'init', '-q', '-b', 'main', dir);
  run(dir, 'remote', 'add', 'origin', origin);
  for (const file of [...ALPHA, ...BETA, 'apps/api/src/alpha-lib.ts']) write(file, 'export {};\n');
  write('package.json', '{"scripts":{"t":"a"},"dependencies":{"y":"1"}}');
  write('docs/governance/CONCURRENCY_CONFIG.json', configText);
  run(dir, 'add', '-A');
  run(dir, 'commit', '-q', '-m', 'base');
  run(dir, 'push', '-q', '-u', 'origin', 'main');
  const resolve = (active: CoadmissionLane[], a: CoadmissionLane = incoming()) =>
    resolveRuntimeCoadmission({
      cwd: dir,
      violations: currentViolations(a, active),
      incoming: a,
      active,
      config,
      nowMs: NOW,
    });
  return {
    dir,
    run: (...args: string[]) => run(dir, ...args),
    write,
    resolve,
    /** Pushes a branch to origin without leaving any local ref for it. */
    pushUnfetched(branch: string, change: () => void) {
      const tracking = `refs/remotes/origin/${branch}`;
      let before: string | null = null;
      try {
        before = run(dir, 'rev-parse', '--verify', '--quiet', tracking).trim();
      } catch {
        before = null;
      }
      run(dir, 'checkout', '-q', '-b', 'tmp-push', before ?? 'main');
      change();
      run(dir, 'add', '-A');
      run(dir, 'commit', '-q', '-m', branch);
      run(dir, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
      run(dir, 'checkout', '-q', 'main');
      run(dir, 'branch', '-q', '-D', 'tmp-push');
      // Put the tracking ref back, as in a checkout that has not fetched since.
      if (before === null) run(dir, 'update-ref', '-d', tracking);
      else run(dir, 'update-ref', tracking, before);
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
const ENABLED = '{"runtime_coadmission":{"enabled":true}}';

test('the switch is read from origin/main only', () => {
  const box = sandbox('{}');
  try {
    // An uncommitted edit, a local main commit and a missing origin/main all leave it off.
    box.write('docs/governance/CONCURRENCY_CONFIG.json', ENABLED);
    assert.equal(readCoadmissionPolicyFromMain(box.dir).enabled, false);
    box.run('commit', '-q', '-am', 'local only');
    assert.equal(readCoadmissionPolicyFromMain(box.dir).enabled, false);
    const violations = currentViolations(incoming(), [peer()]);
    const off = box.resolve([peer()]);
    assert.equal(off.applied, false);
    assert.equal(off.reason, 'policy_disabled');
    assert.deepEqual(off.violations, violations);
    assert.deepEqual(off.proofs, []);
    assert.equal(off.source_sha, null);
    box.run('update-ref', '-d', 'refs/remotes/origin/main');
    assert.equal(readCoadmissionPolicyFromMain(box.dir).enabled, false);
    assert.equal(box.resolve([peer()]).applied, false);
  } finally {
    box.cleanup();
  }
});

test('removing the key on main turns the waiver off in a checkout that has not fetched', () => {
  const box = sandbox(ENABLED);
  try {
    assert.equal(box.resolve([peer()]).applied, true);
    box.pushUnfetched('main', () => box.write('docs/governance/CONCURRENCY_CONFIG.json', '{}'));
    assert.equal(readCoadmissionPolicyFromMain(box.dir).enabled, true, 'local ref is stale');
    const result = box.resolve([peer()]);
    assert.equal(result.applied, false);
    assert.equal(result.reason, 'policy_disabled');
  } finally {
    box.cleanup();
  }
});

test('an unreachable remote refuses', () => {
  const box = sandbox(ENABLED);
  try {
    box.run('remote', 'set-url', 'origin', path.join(box.dir, 'gone.git'));
    const result = box.resolve([peer()]);
    assert.equal(result.applied, false);
    assert.equal(result.reason, 'base_unreadable');
  } finally {
    box.cleanup();
  }
});

test('each runtime lane is read at its current remote head, fetched or not', () => {
  const box = sandbox(ENABLED);
  try {
    // No branch anywhere and no pull request: judged on declared scope.
    const fresh = box.resolve([peer()]);
    assert.equal(fresh.applied, true);
    assert.match(fresh.source_sha ?? '', /^[0-9a-f]{40}$/u);
    assert.equal(fresh.proofs[0]!.peer_head, null);
    // A pull request with no readable branch is refused.
    assert.deepEqual(codes(box.resolve([peer(ALPHA, { has_open_pr: true })]).proofs[0]!), ['ownership_uncertain']);
    // A pushed branch this checkout never fetched is still read, with or without a pull request.
    box.pushUnfetched('claude/work-1', () => box.write('apps/api/src/beta-service.ts', 'export const x = 1;\n'));
    const unfetched = box.resolve([peer()]);
    assert.equal(unfetched.applied, false);
    assert.deepEqual(codes(unfetched.proofs[0]!), ['changed_outside_scope', 'file_overlap', 'shared_surface']);
    assert.match(unfetched.proofs[0]!.peer_head ?? '', /^[0-9a-f]{40}$/u);
    // A later push moves the head the next decision judges.
    box.pushUnfetched('claude/work-1', () => {
      box.write('apps/api/src/beta-service.ts', 'export {};\n');
      box.write('apps/api/src/alpha-controller.ts', 'export const y = 2;\n');
    });
    const moved = box.resolve([peer()]);
    assert.equal(moved.applied, true);
    assert.notEqual(moved.proofs[0]!.peer_head, unfetched.proofs[0]!.peer_head);
  } finally {
    box.cleanup();
  }
});

test('the incoming lane’s own branch is read, local or pushed', () => {
  const box = sandbox(ENABLED);
  try {
    // Readmission of a local-only branch that strays into the peer's file.
    box.run('checkout', '-q', '-b', 'claude/work-2');
    box.write('apps/api/src/alpha-controller.ts', 'export const z = 3;\n');
    box.run('commit', '-q', '-am', 'stray');
    box.run('checkout', '-q', 'main');
    const local = box.resolve([peer()]);
    assert.equal(local.applied, false);
    assert.deepEqual(codes(local.proofs[0]!), ['changed_outside_scope', 'file_overlap']);
    // The same for a branch that exists only on the remote.
    box.pushUnfetched('claude/work-5', () => box.write('apps/api/src/alpha-controller.ts', 'export const z = 4;\n'));
    const remote = box.resolve([peer()], incoming(BETA, { branch: 'claude/work-5' }));
    assert.deepEqual(codes(remote.proofs[0]!), ['changed_outside_scope', 'file_overlap']);
  } finally {
    box.cleanup();
  }
});

test('a rename counts as a change to the old path, and package.json is compared at the merge base', () => {
  const box = sandbox(ENABLED);
  try {
    box.run('checkout', '-q', '-b', 'claude/work-1');
    box.run('mv', 'apps/api/src/alpha-lib.ts', 'apps/api/src/alpha-lib2.ts');
    box.write('package.json', '{"scripts":{"t":"a b"},"dependencies":{"y":"1"}}');
    box.run('commit', '-q', '-am', 'rename');
    box.run('checkout', '-q', 'main');
    const described = describeRef(box.dir, peer(), 'refs/heads/claude/work-1', 'origin/main');
    assert.deepEqual(described.changed_files, [
      'apps/api/src/alpha-lib.ts',
      'apps/api/src/alpha-lib2.ts',
      'package.json',
    ]);
    assert.equal(JSON.parse(described.package_json!.base!).scripts.t, 'a');
    assert.equal(JSON.parse(described.package_json!.head!).scripts.t, 'a b');
    assert.equal(describeRef(box.dir, peer(), 'refs/heads/nope', 'origin/main').head_unreadable, true);
  } finally {
    box.cleanup();
  }
});
