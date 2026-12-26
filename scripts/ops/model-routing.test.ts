import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildCodexModelArgs,
  loadModelRoutingPolicy,
  reconcileObservedModelRouting,
  reResolveModelRouting,
  verifyRoutingApproval,
  type RoutingApproval,
  type RoutingApprovalComment,
  resolveLegacyModelRouting,
  resolveModelProfile,
  validateOverride,
  validatePersistedModelRouting,
  validatePreMergeModelRoutingEvidence,
  type ModelRoutingBlock,
  type ModelRoutingPolicy,
} from './model-routing.js';

// A fixed synthetic policy, independent of the real policy file on disk, so these tests
// stay deterministic even if the canonical policy is later re-versioned or re-tuned.
function fixturePolicy(): ModelRoutingPolicy {
  return {
    policy_version: '1.0.0',
    schema_version: 1,
    description: 'test fixture',
    verified_against: {},
    profiles: {
      'codex-luna-medium': {
        model: 'gpt-5.6-luna',
        reasoning_effort: 'medium',
        enabled: true,
        permitted_tiers: ['T2'],
        use_cases: ['clear-scope-t2-implementation'],
        requires_pm_authorization: false,
        description: 'default T2 profile',
      },
      'codex-sol-medium': {
        model: 'gpt-5.6-sol',
        reasoning_effort: 'medium',
        enabled: true,
        permitted_tiers: ['T1', 'T2'],
        use_cases: ['complex-t2-multi-file-or-multi-package', 'failure-rescue-lane'],
        requires_pm_authorization: false,
        description: 'complex work',
      },
      'codex-sol-high': {
        model: 'gpt-5.6-sol',
        reasoning_effort: 'high',
        enabled: true,
        permitted_tiers: ['T1', 'T2'],
        use_cases: ['failure-rescue-lane'],
        requires_pm_authorization: false,
        description: 'rescue escalation',
      },
      'codex-sol-max': {
        model: 'gpt-5.6-sol',
        reasoning_effort: 'max',
        enabled: true,
        permitted_tiers: ['T1', 'T2'],
        use_cases: ['rescue-threshold-exceeded-after-sol-high-failed'],
        requires_pm_authorization: true,
        description: 'stuck-lane escalation only',
      },
      'codex-luna-low': {
        model: 'gpt-5.6-luna',
        reasoning_effort: 'low',
        enabled: true,
        permitted_tiers: ['T2'],
        use_cases: ['fine-grained-edit'],
        requires_pm_authorization: false,
        description: 'narrow work',
      },
    },
    reasoning_effort_catalog: {
      'gpt-5.6-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      'gpt-5.6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    legacy_compatibility: {
      default_profile: 'codex-luna-medium',
      description: 'test fixture legacy default',
    },
  };
}

test('the real canonical policy file loads and validates', () => {
  // Self-consistency check on the shipped policy -- not the fixture above.
  const policy = loadModelRoutingPolicy();
  assert.strictEqual(policy.schema_version, 1);
  assert.ok(policy.policy_version.length > 0);
  assert.strictEqual(policy.policy_version, '4.0.0');
  const table = Object.fromEntries(
    Object.entries(policy.profiles).map(([name, p]) => [
      name,
      [p.model, p.reasoning_effort, p.enabled, p.requires_pm_authorization, p.permitted_tiers.join('+')],
    ]),
  );
  assert.deepStrictEqual(table, {
    'codex-luna-low': ['gpt-6-luna', 'low', true, false, 'T2'],
    'codex-luna-medium': ['gpt-6-luna', 'medium', true, false, 'T2'],
    'codex-sol-medium': ['gpt-6.2-sol', 'medium', true, false, 'T1+T2'],
    'codex-sol-high': ['gpt-6.2-sol', 'high', true, false, 'T1+T2'],
    'codex-astra-low': ['gpt-6.3-astra', 'low', true, false, 'T1+T2'],
    'codex-astra-medium': ['gpt-6.3-astra', 'medium', true, false, 'T1+T2'],
    'codex-astra-high': ['gpt-6.3-astra', 'high', true, true, 'T1'],
    'codex-terra-medium': ['gpt-6-luna', 'medium', true, false, 'T2'],
    'codex-sol-max': ['gpt-6.1-sol', 'max', false, true, 'T1+T2'],
  });
  assert.ok(policy.reasoning_effort_catalog['gpt-6.3-astra']!.includes('persistent'));
  assert.strictEqual(policy.legacy_compatibility.default_profile, 'codex-luna-medium');
});

test('scenario 1: standard clear-scope T2 resolves to codex-luna-medium', () => {
  const policy = fixturePolicy();
  const result = resolveModelProfile({ profileName: 'codex-luna-medium', tier: 'T2', policy });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.model_routing?.model, 'gpt-5.6-luna');
  assert.strictEqual(result.model_routing?.reasoning_effort, 'medium');
  assert.strictEqual(result.model_routing?.selected_by, 'three-brain');
});

test('scenario 2: complex multi-package T2 resolves to codex-sol-medium', () => {
  const policy = fixturePolicy();
  const result = resolveModelProfile({ profileName: 'codex-sol-medium', tier: 'T2', policy });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.model_routing?.model, 'gpt-5.6-sol');
  assert.strictEqual(result.model_routing?.reasoning_effort, 'medium');
});

test('scenario 3: failure-rescue lane resolves to codex-sol-high', () => {
  const policy = fixturePolicy();
  // Rescue is a use_case documented on codex-sol-high, not a distinct code path --
  // the routing rule itself lives in three-brain.md and selects this same profile.
  const result = resolveModelProfile({ profileName: 'codex-sol-high', tier: 'T2', policy });
  assert.strictEqual(result.ok, true);
  assert.ok(policy.profiles['codex-sol-high']!.use_cases.includes('failure-rescue-lane'));
});

// PM review finding #3: a caller-supplied authorized_by/reason override is not proof of
// PM authorization -- it is self-asserted. codex-sol-max (requires_pm_authorization:
// true) is refused regardless of any override, unless a pm-verdict/v1
// approval comment is verified. This fixture deliberately sets
// codex-sol-max.enabled: true so these tests exercise the requires_pm_authorization
// rejection itself (defense in depth), independent of the real policy's enabled: false.

test('scenario 4 & 19: codex-sol-max is rejected with no override', () => {
  const policy = fixturePolicy();
  const result = resolveModelProfile({ profileName: 'codex-sol-max', tier: 'T2', policy });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'TRUSTED_AUTHORIZATION_UNAVAILABLE');
});

test('scenario 4 & 19: codex-sol-max is rejected even with a well-formed, "authorized" override', () => {
  const policy = fixturePolicy();
  const result = resolveModelProfile({
    profileName: 'codex-sol-max',
    tier: 'T2',
    policy,
    override: { authorized_by: 'griff', reason: 'stuck lane, sol-high failed twice' },
  });
  assert.strictEqual(result.ok, false, 'a caller-supplied override must never unlock a requires_pm_authorization profile');
  assert.strictEqual(result.code, 'TRUSTED_AUTHORIZATION_UNAVAILABLE');
});

test('scenario 19: codex-sol-max is rejected the same way regardless of override content quality', () => {
  const policy = fixturePolicy();
  const withEmptyAuthority = resolveModelProfile({
    profileName: 'codex-sol-max',
    tier: 'T2',
    policy,
    override: { authorized_by: '', reason: 'stuck lane' },
  });
  const withEmptyReason = resolveModelProfile({
    profileName: 'codex-sol-max',
    tier: 'T2',
    policy,
    override: { authorized_by: 'griff', reason: '' },
  });
  assert.strictEqual(withEmptyAuthority.ok, false);
  assert.strictEqual(withEmptyAuthority.code, 'TRUSTED_AUTHORIZATION_UNAVAILABLE');
  assert.strictEqual(withEmptyReason.ok, false);
  assert.strictEqual(withEmptyReason.code, 'TRUSTED_AUTHORIZATION_UNAVAILABLE');
});

test('the real canonical policy disables codex-sol-max as defense in depth beyond the code-level rejection', () => {
  const policy = loadModelRoutingPolicy();
  assert.strictEqual(policy.profiles['codex-sol-max']!.enabled, false);
  assert.strictEqual(policy.profiles['codex-sol-max']!.requires_pm_authorization, true);
});

test('scenario 5: codex-luna-low is enabled for narrow T2 work', () => {
  const policy = fixturePolicy();
  const result = resolveModelProfile({ profileName: 'codex-luna-low', tier: 'T2', policy });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.model_routing?.model, 'gpt-5.6-luna');
  assert.strictEqual(result.model_routing?.reasoning_effort, 'low');
});

test('scenario 8: unknown profile fails closed', () => {
  const policy = fixturePolicy();
  const result = resolveModelProfile({ profileName: 'codex-nonexistent', tier: 'T2', policy });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'PROFILE_UNKNOWN');
});

test('profile not permitted for the requested tier fails closed', () => {
  const policy = fixturePolicy();
  // codex-luna-medium is T2-only in the fixture policy.
  const result = resolveModelProfile({ profileName: 'codex-luna-medium', tier: 'T1', policy });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'PROFILE_NOT_PERMITTED_FOR_TIER');
});

test('scenario 11: invalid reasoning effort fails closed', () => {
  const policy = fixturePolicy();
  // Bypass loadModelRoutingPolicy's own load-time shape validation to exercise
  // resolveModelProfile's independent, defensive re-check of the effort catalog.
  policy.profiles['codex-luna-medium']!.reasoning_effort = 'ludicrous' as never;
  const result = resolveModelProfile({ profileName: 'codex-luna-medium', tier: 'T2', policy });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'REASONING_EFFORT_INVALID');
});

test('scenario 10: manifest model drift from policy fails closed (tamper detection)', () => {
  const policy = fixturePolicy();
  const result = validatePersistedModelRouting(
    {
      profile: 'codex-luna-medium',
      model: 'gpt-9.9-fictional', // does not match what policy defines for this profile
      reasoning_effort: 'medium',
      selected_by: 'three-brain',
      policy_version: '1.0.0',
    },
    'T2',
    policy,
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'MODEL_MISMATCH');
});

test('manifest reasoning_effort drift from policy fails closed', () => {
  const policy = fixturePolicy();
  const result = validatePersistedModelRouting(
    {
      profile: 'codex-luna-medium',
      model: 'gpt-5.6-luna',
      reasoning_effort: 'ultra', // policy says medium for this profile
      selected_by: 'three-brain',
      policy_version: '1.0.0',
    },
    'T2',
    policy,
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'REASONING_EFFORT_INVALID');
});

test('scenario 12: policy-version mismatch is handled deterministically (fail closed)', () => {
  const policy = fixturePolicy();
  const result = validatePersistedModelRouting(
    {
      profile: 'codex-luna-medium',
      model: 'gpt-5.6-luna',
      reasoning_effort: 'medium',
      selected_by: 'three-brain',
      policy_version: '0.9.0', // stale
    },
    'T2',
    policy,
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'POLICY_VERSION_MISMATCH');
});

test('validatePersistedModelRouting accepts a manifest that matches current policy exactly', () => {
  const policy = fixturePolicy();
  const result = validatePersistedModelRouting(
    {
      profile: 'codex-luna-medium',
      model: 'gpt-5.6-luna',
      reasoning_effort: 'medium',
      selected_by: 'three-brain',
      policy_version: '1.0.0',
    },
    'T2',
    policy,
  );
  assert.strictEqual(result.ok, true);
});

test('scenario 13: legacy manifest resolution is explicit and reports legacy_resolved', () => {
  const policy = fixturePolicy();
  const result = resolveLegacyModelRouting('T2', policy);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.model_routing?.profile, policy.legacy_compatibility.default_profile);
  assert.strictEqual(result.model_routing?.legacy_resolved, true);
});

test('scenario 14 & 15 & 17: buildCodexModelArgs always emits explicit --model and reasoning effort', () => {
  const args = buildCodexModelArgs({ model: 'gpt-5.6-luna', reasoning_effort: 'medium' });
  assert.deepStrictEqual(args, ['--model', 'gpt-5.6-luna', '--effort', 'medium']);
});

test('validateOverride rejects whitespace-only fields', () => {
  const result = validateOverride({ authorized_by: '   ', reason: 'valid reason' });
  assert.strictEqual(result.ok, false);
});

test('validateOverride accepts a well-formed override', () => {
  const result = validateOverride({ authorized_by: 'griff', reason: 'explicit escalation' });
  assert.strictEqual(result.ok, true);
});

test('validateOverride treats an absent override as valid (no override present)', () => {
  const result = validateOverride(undefined);
  assert.strictEqual(result.ok, true);
});

test('an override on a profile that does not require one is still structurally validated', () => {
  const policy = fixturePolicy();
  const result = resolveModelProfile({
    profileName: 'codex-luna-medium',
    tier: 'T2',
    policy,
    override: { authorized_by: 'griff', reason: '' },
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'OVERRIDE_INVALID');
});

test('loadModelRoutingPolicy throws on a missing file', () => {
  assert.throws(() => loadModelRoutingPolicy('/nonexistent/path/codex-model-routing.json'), /not found/);
});

test('loadModelRoutingPolicy rejects a profile whose reasoning_effort is outside its model catalog', () => {
  const policy = fixturePolicy();
  policy.profiles['codex-luna-medium']!.reasoning_effort = 'ultra-plus' as never;
  const tmpPath = path.join(os.tmpdir(), `codex-model-routing-fixture-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(tmpPath, JSON.stringify(policy));
  try {
    assert.throws(() => loadModelRoutingPolicy(tmpPath), /reasoning_effort_catalog/);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
});

test('pre-merge sidecar contract rejects the real #1434/#1435 branch-SHA-as-merge shape', () => {
  for (const [issueId, branchSha] of [
    ['UTV2-1383', '825259a0b5279ab9c35508582ac1eedb5aa7398f'],
    ['UTV2-1667', '8856a4c1a089638e88fa12f251c2d1541afaad39'],
  ] as const) {
    const result = validatePreMergeModelRoutingEvidence({
      issue_id: issueId,
      merge_sha: branchSha,
      model: 'gpt-5.6-sol',
      reasoning_effort: 'high',
      override_used: false,
    }, { expectedIssueId: issueId });
    assert.equal(result.valid, false);
    assert.ok(result.violations.some((violation) => /top-level merge_sha is forbidden/.test(violation)));
  }
});

test('pre-merge sidecar contract accepts execution identity without claiming merge authority', () => {
  const result = validatePreMergeModelRoutingEvidence({
    issue_id: 'UTV2-1729',
    execution_sha: 'a'.repeat(40),
    model_profile: 'codex-sol-high',
    model: 'gpt-5.6-sol',
    reasoning_effort: 'high',
    policy_version: '1.0.0',
    override_used: false,
  }, {
    expectedIssueId: 'UTV2-1729',
    manifestRouting: {
      profile: 'codex-sol-high',
      model: 'gpt-5.6-sol',
      reasoning_effort: 'high',
      selected_by: 'three-brain',
      policy_version: '1.0.0',
    },
  });
  assert.deepEqual(result, { valid: true, violations: [] });
});

// ── WORK-2026102902: reconciling a lane to the model its session reported running ──

const DECLARED: ModelRoutingBlock = {
  profile: 'codex-luna-medium',
  model: 'gpt-5.6-luna',
  reasoning_effort: 'medium',
  selected_by: 'three-brain',
  policy_version: '1.0.0',
};
const HEAD = 'a'.repeat(40);
const OBSERVED = { profile: 'session-default', model: 'gpt-6.1-sol', reasoning_effort: null, source: 'executor report in proof' };
const APPROVAL: RoutingApproval = {
  comment_url: 'https://github.com/o/r/pull/1800#issuecomment-1',
  reviewer: 'griff843',
  pr_number: 1800,
  head_sha: HEAD,
};
const NOW = '2026-10-29T12:00:00.000Z';
const CONTEXT = { repository: 'o/r', issueId: 'WORK-2026102806', prNumber: 1800, headSha: HEAD, model: 'gpt-6.1-sol', reasoningEffort: 'unavailable' };

function verdictComment(overrides: Partial<RoutingApprovalComment> = {}, body?: string): RoutingApprovalComment {
  return {
    html_url: APPROVAL.comment_url,
    issue_url: 'https://api.github.com/repos/o/r/issues/1800',
    user: { login: 'griff843', type: 'User' },
    body:
      body ??
      ['PM_VERDICT: APPROVED', 'schema: pm-verdict/v1', 'Issue: WORK-2026102806', 'PR: 1800', `Head SHA: ${HEAD}`,
        'Routing reconciliation: gpt-6.1-sol / unavailable'].join('\n'),
    ...overrides,
  };
}

test('reconcileObservedModelRouting records the report as unverified, the unexposed effort as unavailable, and keeps the declaration', () => {
  const result = reconcileObservedModelRouting(DECLARED, OBSERVED, APPROVAL, NOW);
  assert.deepStrictEqual(result, {
    profile: 'session-default',
    model: 'gpt-6.1-sol',
    reasoning_effort: 'unavailable',
    selected_by: 'manual-override',
    policy_version: '1.0.0',
    override: {
      authorized_by: 'griff843',
      reason: `pm-verdict/v1 APPROVED ${APPROVAL.comment_url}`,
      at: NOW,
      declared: { profile: 'codex-luna-medium', model: 'gpt-5.6-luna', reasoning_effort: 'medium', selected_by: 'three-brain' },
      observation: { verification: 'unverified-external-session', source: 'executor report in proof', unavailable_fields: ['reasoning_effort'] },
      approval: APPROVAL,
    },
  });
});

test('a reported reasoning effort is recorded with no unavailable fields', () => {
  const result = reconcileObservedModelRouting(DECLARED, { ...OBSERVED, reasoning_effort: 'high' }, APPROVAL, NOW);
  assert.strictEqual(result.reasoning_effort, 'high');
  assert.deepStrictEqual(result.override?.observation?.unavailable_fields, []);
});

test('the unavailable sentinel cannot be passed off as an observed reasoning effort', () => {
  assert.throws(
    () => reconcileObservedModelRouting(DECLARED, { ...OBSERVED, reasoning_effort: 'Unavailable' }, APPROVAL, NOW),
    /is not an observed reasoning effort/,
  );
});

test('a second reconciliation keeps the first declaration', () => {
  const first = reconcileObservedModelRouting(DECLARED, OBSERVED, APPROVAL, NOW);
  const second = reconcileObservedModelRouting(first, { ...OBSERVED, reasoning_effort: 'high' }, APPROVAL, NOW);
  assert.strictEqual(second.reasoning_effort, 'high');
  assert.deepStrictEqual(second.override?.declared, first.override?.declared);
});

test('reconcileObservedModelRouting refuses a no-op and names every empty field', () => {
  assert.throws(
    () => reconcileObservedModelRouting(DECLARED, { profile: 'codex-luna-medium', model: 'gpt-5.6-luna', reasoning_effort: 'medium', source: 's' }, APPROVAL, NOW),
    /already equals the manifest model_routing/,
  );
  assert.throws(
    () => reconcileObservedModelRouting(DECLARED, { profile: ' ', model: '', reasoning_effort: ' ', source: '' }, APPROVAL, NOW),
    /requires non-empty profile, model, source, reasoning_effort$/,
  );
});

test('verifyRoutingApproval takes the reviewer from the GitHub comment author', () => {
  assert.deepStrictEqual(verifyRoutingApproval(verdictComment(), CONTEXT), APPROVAL);
});

test('adversarial: approvals that are forged, stale, misdirected or for other values are refused', () => {
  const refuse = (comment: RoutingApprovalComment, pattern: RegExp, context = CONTEXT) =>
    assert.throws(() => verifyRoutingApproval(comment, context), pattern);
  refuse(verdictComment({ user: { login: 'mallory', type: 'User' } }), /"mallory" is not a CODEOWNERS reviewer/);
  refuse(verdictComment({ user: { login: 'griff843', type: 'Bot' } }), /is a bot/);
  refuse(verdictComment({ user: null }), /not a CODEOWNERS reviewer/);
  refuse(verdictComment({}, 'authorized_by: griff843\nRouting reconciliation: gpt-6.1-sol / unavailable'), /not a pm-verdict\/v1 verdict/);
  refuse(
    verdictComment({}, verdictComment().body!.replace('PM_VERDICT: APPROVED', 'PM_VERDICT: CHANGES_REQUIRED')),
    /verdict is CHANGES_REQUIRED/,
  );
  refuse(verdictComment({}, verdictComment().body!.replace('WORK-2026102806', 'WORK-2026102807')), /Issue WORK-2026102807 is not/);
  refuse(verdictComment({}, verdictComment().body!.replace('PR: 1800', 'PR: 1801')), /PR 1801 is not #1800/);
  refuse(verdictComment(), /is not the PR head/, { ...CONTEXT, headSha: 'b'.repeat(40) });
  refuse(verdictComment(), /does not contain the line "Routing reconciliation: gpt-6.1-sol \/ medium"/, { ...CONTEXT, reasoningEffort: 'medium' });
  refuse(verdictComment(), /Routing reconciliation: gpt-5.6-sol/, { ...CONTEXT, model: 'gpt-5.6-sol' });
});

test('adversarial: a genuine matching verdict posted on a different PR or repository is refused', () => {
  const refuse = (overrides: Partial<RoutingApprovalComment>, pattern: RegExp) =>
    assert.throws(() => verifyRoutingApproval(verdictComment(overrides), CONTEXT), pattern);
  refuse(
    { issue_url: 'https://api.github.com/repos/o/r/issues/1799', html_url: 'https://github.com/o/r/pull/1799#issuecomment-1' },
    /comment is on https:\/\/api.github.com\/repos\/o\/r\/issues\/1799, not .*issues\/1800/,
  );
  refuse({ issue_url: 'https://api.github.com/repos/o/r/issues/1799' }, /comment is on .*issues\/1799/);
  refuse({ html_url: 'https://github.com/o/r/pull/1799#issuecomment-1' }, /is not on o\/r PR #1800/);
  refuse(
    { issue_url: 'https://api.github.com/repos/x/r/issues/1800', html_url: 'https://github.com/x/r/pull/1800#issuecomment-1' },
    /comment is on https:\/\/api.github.com\/repos\/x\/r\/issues\/1800/,
  );
  refuse({ issue_url: undefined }, /comment is on <no issue_url>/);
  refuse({ html_url: 'https://github.com/o/r/pull/18000#issuecomment-1' }, /is not on o\/r PR #1800/);
});

function honestSidecar(reconciled: ModelRoutingBlock) {
  return {
    issue_id: 'WORK-2026102806',
    model_profile: reconciled.profile,
    model: reconciled.model,
    reasoning_effort: reconciled.reasoning_effort,
    policy_version: '1.0.0',
    override_used: true,
    override_authorized_by: 'griff843',
    execution_verification: 'unverified-external-session',
    unavailable_fields: ['reasoning_effort'],
  };
}

test('a reconciled manifest accepts only a sidecar that carries the unverified flag and unavailable fields', () => {
  const reconciled = reconcileObservedModelRouting(DECLARED, OBSERVED, APPROVAL, NOW);
  assert.deepStrictEqual(
    validatePreMergeModelRoutingEvidence(honestSidecar(reconciled), { expectedIssueId: 'WORK-2026102806', manifestRouting: reconciled }),
    { valid: true, violations: [] },
  );
});

test('adversarial: fabricated sidecars cannot pass against a reconciled manifest', () => {
  const reconciled = reconcileObservedModelRouting(DECLARED, OBSERVED, APPROVAL, NOW);
  const violations = (sidecar: Record<string, unknown>) =>
    validatePreMergeModelRoutingEvidence(sidecar, { manifestRouting: reconciled }).violations;
  const honest = honestSidecar(reconciled);
  assert.ok(violations({ ...honest, execution_verification: 'verified' }).some((v) => v.startsWith('execution_verification')));
  const { execution_verification: _dropped, ...unflagged } = honest;
  assert.ok(violations(unflagged).some((v) => v.startsWith('execution_verification')));
  assert.ok(violations({ ...honest, reasoning_effort: 'medium', unavailable_fields: [] }).includes('reasoning_effort does not match manifest model_routing'));
  assert.ok(violations({ ...honest, unavailable_fields: [] }).some((v) => v.startsWith('unavailable_fields')));
  assert.ok(violations({ ...honest, override_authorized_by: 'mallory' }).some((v) => v.startsWith('override_authorized_by')));
  assert.ok(
    violations({ ...honest, model_profile: 'codex-luna-medium', model: 'gpt-5.6-luna', reasoning_effort: 'medium', override_used: false })
      .includes('model does not match manifest model_routing'),
  );
});

test('codex-exec refuses a reconciled lane even when the reported values match a policy profile', () => {
  const reconciled = reconcileObservedModelRouting(
    DECLARED,
    { profile: 'codex-sol-medium', model: 'gpt-5.6-sol', reasoning_effort: 'medium', source: 's' },
    APPROVAL,
    NOW,
  );
  const result = validatePersistedModelRouting(reconciled, 'T2', fixturePolicy());
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'RECONCILED_OBSERVATION');
});

// ── WORK-2026102906: re-resolve a lane's routing onto a new policy version ──

function nextPolicy(): ModelRoutingPolicy {
  const policy = fixturePolicy();
  policy.policy_version = '2.0.0';
  policy.profiles['codex-luna-medium']!.model = 'gpt-6-luna';
  policy.profiles['codex-sol-high']!.model = 'gpt-6.1-sol';
  policy.reasoning_effort_catalog['gpt-6-luna'] = ['low', 'medium', 'high'];
  policy.reasoning_effort_catalog['gpt-6.1-sol'] = ['low', 'medium', 'high', 'max'];
  return policy;
}

const PINNED_V1: ModelRoutingBlock = {
  profile: 'codex-luna-medium',
  model: 'gpt-5.6-luna',
  reasoning_effort: 'medium',
  selected_by: 'three-brain',
  policy_version: '1.0.0',
};

test('re-resolve moves a stranded lane to the current policy, same profile, and codex-exec then accepts it', () => {
  const policy = nextPolicy();
  assert.strictEqual(validatePersistedModelRouting(PINNED_V1, 'T2', policy).code, 'POLICY_VERSION_MISMATCH');
  const next = reResolveModelRouting(PINNED_V1, 'T2', NOW, policy);
  assert.deepStrictEqual(next, {
    profile: 'codex-luna-medium',
    model: 'gpt-6-luna',
    reasoning_effort: 'medium',
    selected_by: 'three-brain',
    policy_version: '2.0.0',
    re_resolutions: [
      { from_policy_version: '1.0.0', from_model: 'gpt-5.6-luna', from_reasoning_effort: 'medium', to_policy_version: '2.0.0', at: NOW },
    ],
  });
  assert.strictEqual(validatePersistedModelRouting(next, 'T2', policy).ok, true);
});

test('re-resolve appends to earlier re-resolutions and keeps an audit override', () => {
  const policy = nextPolicy();
  const earlier = { from_policy_version: '0.9.0', from_model: 'm', from_reasoning_effort: 'medium', to_policy_version: '1.0.0', at: 'then' };
  const override = { authorized_by: 'griff843', reason: 'operator chose high' };
  const next = reResolveModelRouting(
    { ...PINNED_V1, profile: 'codex-sol-high', model: 'gpt-5.6-sol', reasoning_effort: 'high', selected_by: 'manual-override', override, re_resolutions: [earlier] },
    'T1',
    NOW,
    policy,
  );
  assert.strictEqual(next.model, 'gpt-6.1-sol');
  assert.strictEqual(next.selected_by, 'manual-override');
  assert.deepStrictEqual(next.override, override);
  assert.deepStrictEqual(next.re_resolutions?.map((r) => r.to_policy_version), ['1.0.0', '2.0.0']);
});

test('adversarial: re-resolve never substitutes a profile the new policy removed, disabled or denies the tier', () => {
  const removed = nextPolicy();
  delete removed.profiles['codex-luna-medium'];
  removed.legacy_compatibility.default_profile = 'codex-luna-low';
  assert.throws(() => reResolveModelRouting(PINNED_V1, 'T2', NOW, removed), /PROFILE_UNKNOWN/);
  const disabled = nextPolicy();
  disabled.profiles['codex-luna-medium']!.enabled = false;
  assert.throws(() => reResolveModelRouting(PINNED_V1, 'T2', NOW, disabled), /PROFILE_DISABLED/);
  assert.throws(() => reResolveModelRouting(PINNED_V1, 'T1', NOW, nextPolicy()), /PROFILE_NOT_PERMITTED_FOR_TIER/);
  const gated = nextPolicy();
  gated.profiles['codex-luna-medium']!.requires_pm_authorization = true;
  assert.throws(() => reResolveModelRouting(PINNED_V1, 'T2', NOW, gated), /TRUSTED_AUTHORIZATION_UNAVAILABLE/);
});

test('re-resolve refuses a reconciled lane and a lane already on the current policy', () => {
  const reconciled = reconcileObservedModelRouting(DECLARED, OBSERVED, APPROVAL, NOW);
  assert.throws(() => reResolveModelRouting(reconciled, 'T2', NOW, nextPolicy()), /reconciled to an observed execution/);
  assert.throws(() => reResolveModelRouting(PINNED_V1, 'T2', NOW, fixturePolicy()), /already on policy version 1\.0\.0/);
});

// ── WORK-2026110803: reconciled sidecar builder ───────────────────────────────

import { buildReconciledModelRoutingSidecar } from './model-routing.js';

const RECONCILED_BLOCK = {
  profile: 'codex-sol-medium',
  model: 'claude-sonnet-5-5',
  reasoning_effort: 'medium',
  selected_by: 'manual-override' as const,
  policy_version: '3.0.0',
  override: {
    authorized_by: 'griff843',
    reason: 'pm-verdict/v1 APPROVED https://github.com/o/r/pull/1#issuecomment-1',
    declared: { profile: 'codex-sol-medium', model: 'gpt-6.1-sol', reasoning_effort: 'medium', selected_by: 'three-brain' },
    observation: { verification: 'unverified-external-session' as const, source: 'transcript', unavailable_fields: ['reasoning_effort'] },
    approval: { comment_url: 'https://github.com/o/r/pull/1#issuecomment-1', reviewer: 'griff843', pr_number: 1, head_sha: 'a'.repeat(40) },
  },
};

test('buildReconciledModelRoutingSidecar carries the manifest unavailable fields and unverified flag', () => {
  const sidecar = buildReconciledModelRoutingSidecar({
    issueId: 'WORK-1',
    manifestSchemaVersion: 2,
    routing: { ...RECONCILED_BLOCK, reasoning_effort: 'unavailable' },
    now: '2026-11-09T00:00:00.000Z',
  });
  assert.deepStrictEqual(sidecar.unavailable_fields, ['reasoning_effort']);
  assert.strictEqual(sidecar.execution_verification, 'unverified-external-session');
  assert.strictEqual(sidecar.declared_routing.model, 'gpt-6.1-sol');
});

test('buildReconciledModelRoutingSidecar refuses a block that was never reconciled', () => {
  assert.throws(
    () =>
      buildReconciledModelRoutingSidecar({
        issueId: 'WORK-1',
        manifestSchemaVersion: 2,
        routing: { ...RECONCILED_BLOCK, selected_by: 'three-brain' as const, override: undefined },
        now: '2026-11-09T00:00:00.000Z',
      }),
    /was not reconciled/,
  );
});

// ── WORK-2026122305: policy 4.0.0 profiles, approval-gated Astra high, Desktop sessions ──

const ASTRA_HIGH_CONTEXT = { repository: 'o/r', issueId: 'WORK-2026102806', prNumber: 1800, headSha: HEAD };

function routingVerdict(line: string, overrides: Partial<RoutingApprovalComment> = {}): RoutingApprovalComment {
  return verdictComment(
    overrides,
    ['PM_VERDICT: APPROVED', 'schema: pm-verdict/v1', 'Issue: WORK-2026102806', 'PR: 1800', `Head SHA: ${HEAD}`, line].join('\n'),
  );
}

const ASTRA_HIGH_VERDICT = routingVerdict('Routing reconciliation: gpt-6.3-astra / high');

test('the shipped policy resolves every approval-free profile on exactly its permitted tiers', () => {
  const policy = loadModelRoutingPolicy();
  const expected: Record<string, string[]> = {
    'codex-luna-low': ['T2'],
    'codex-luna-medium': ['T2'],
    'codex-sol-medium': ['T1', 'T2'],
    'codex-sol-high': ['T1', 'T2'],
    'codex-astra-low': ['T1', 'T2'],
    'codex-astra-medium': ['T1', 'T2'],
  };
  for (const [profileName, tiers] of Object.entries(expected)) {
    for (const tier of ['T1', 'T2', 'T3']) {
      const result = resolveModelProfile({ profileName, tier, policy });
      if (tiers.includes(tier)) {
        assert.strictEqual(result.code, 'OK', `${profileName} on ${tier}`);
        assert.strictEqual(result.model_routing!.selected_by, 'three-brain');
        assert.strictEqual(result.model_routing!.override, undefined);
      } else {
        assert.strictEqual(result.code, 'PROFILE_NOT_PERMITTED_FOR_TIER', `${profileName} on ${tier}`);
      }
    }
  }
});

test('codex-astra-high is refused with no approval and with a caller-supplied override', () => {
  for (const override of [undefined, { authorized_by: 'griff843', reason: 'approved in chat' }]) {
    const result = resolveModelProfile({ profileName: 'codex-astra-high', tier: 'T1', override });
    assert.strictEqual(result.code, 'TRUSTED_AUTHORIZATION_UNAVAILABLE');
    assert.strictEqual(result.model_routing, undefined);
  }
});

test('codex-astra-high resolves with an approval verifyRoutingApproval accepts, and records its author', () => {
  const result = resolveModelProfile({
    profileName: 'codex-astra-high',
    tier: 'T1',
    override: { authorized_by: 'mallory', reason: 'caller text' },
    approval: { comment: ASTRA_HIGH_VERDICT, context: ASTRA_HIGH_CONTEXT },
  });
  assert.strictEqual(result.code, 'OK');
  assert.deepStrictEqual(result.model_routing, {
    profile: 'codex-astra-high',
    model: 'gpt-6.3-astra',
    reasoning_effort: 'high',
    selected_by: 'manual-override',
    policy_version: loadModelRoutingPolicy().policy_version,
    override: { authorized_by: 'griff843', reason: `pm-verdict/v1 APPROVED ${APPROVAL.comment_url}`, approval: APPROVAL },
  });
});

test('adversarial: an approval does not unlock codex-astra-high when it is forged, stale or for other values', () => {
  const attempt = (comment: RoutingApprovalComment, context = ASTRA_HIGH_CONTEXT, tier = 'T1') =>
    resolveModelProfile({ profileName: 'codex-astra-high', tier, approval: { comment, context } });
  const refused: Array<[ReturnType<typeof attempt>, RegExp]> = [
    [attempt(routingVerdict('Routing reconciliation: gpt-6.3-astra / high', { user: { login: 'mallory', type: 'User' } })), /not a CODEOWNERS reviewer/],
    [attempt(routingVerdict('Routing reconciliation: gpt-6.3-astra / medium')), /does not contain the line/],
    [attempt(ASTRA_HIGH_VERDICT, { ...ASTRA_HIGH_CONTEXT, headSha: 'b'.repeat(40) }), /is not the PR head/],
    [attempt(ASTRA_HIGH_VERDICT, { ...ASTRA_HIGH_CONTEXT, prNumber: 1801 }), /is not/],
    [attempt({} as RoutingApprovalComment), /not a pm-verdict\/v1 verdict/],
  ];
  for (const [result, message] of refused) {
    assert.strictEqual(result.code, 'TRUSTED_AUTHORIZATION_UNAVAILABLE');
    assert.match(result.message, message);
  }
  assert.strictEqual(attempt(ASTRA_HIGH_VERDICT, ASTRA_HIGH_CONTEXT, 'T2').code, 'PROFILE_NOT_PERMITTED_FOR_TIER');
  // An approval is not a way around a disabled profile either.
  const disabled = resolveModelProfile({
    profileName: 'codex-sol-max',
    tier: 'T1',
    approval: { comment: routingVerdict('Routing reconciliation: gpt-6.1-sol / max'), context: ASTRA_HIGH_CONTEXT },
  });
  assert.strictEqual(disabled.code, 'PROFILE_DISABLED');
});

const DESKTOP = { profile: 'codex-desktop', model: 'gpt-6.3-astra', reasoning_effort: 'medium', source: 'Codex Desktop session' };
const DECLARED_V4: ModelRoutingBlock = {
  profile: 'codex-sol-medium',
  model: 'gpt-6.2-sol',
  reasoning_effort: 'medium',
  selected_by: 'three-brain',
  policy_version: '4.0.0',
};

test('a Desktop session on an enabled, permitted profile reconciles to it with no approval', () => {
  const result = reconcileObservedModelRouting(DECLARED_V4, DESKTOP, null, NOW, { tier: 'T1' });
  assert.deepStrictEqual(result, {
    profile: 'codex-astra-medium',
    model: 'gpt-6.3-astra',
    reasoning_effort: 'medium',
    selected_by: 'three-brain',
    policy_version: '4.0.0',
    override: {
      authorized_by: 'codex-model-routing.json@4.0.0',
      reason: 'observed gpt-6.3-astra / medium equals enabled profile codex-astra-medium, permitted for T1; no approval required',
      at: NOW,
      declared: { profile: 'codex-sol-medium', model: 'gpt-6.2-sol', reasoning_effort: 'medium', selected_by: 'three-brain' },
      observation: { verification: 'unverified-external-session', source: 'Codex Desktop session', unavailable_fields: [] },
    },
  });
  // It is still a report about an external session: codex-exec never spawns from it.
  assert.strictEqual(validatePersistedModelRouting(result, 'T1').code, 'RECONCILED_OBSERVATION');
});

test('a Desktop session that ran exactly the declared routing is a no-op and the lane stays runnable', () => {
  for (const approval of [null, APPROVAL]) {
    const same = reconcileObservedModelRouting(DECLARED_V4, { ...DESKTOP, model: 'gpt-6.2-sol' }, approval, NOW, { tier: 'T2' });
    assert.strictEqual(same, DECLARED_V4);
    assert.strictEqual(validatePersistedModelRouting(same, 'T2').code, 'OK');
  }
  // The same model at an unreported effort is not the declared routing.
  assert.throws(
    () => reconcileObservedModelRouting(DECLARED_V4, { ...DESKTOP, model: 'gpt-6.2-sol', reasoning_effort: null }, null, NOW, { tier: 'T2' }),
    /needs a verified pm-verdict/,
  );
});

test('a disabled profile never matches, even when it needs no approval', () => {
  const policy = fixturePolicy();
  const observed = { ...DESKTOP, model: 'gpt-5.6-sol', reasoning_effort: 'high' };
  const reconcile = () => reconcileObservedModelRouting(DECLARED, observed, null, NOW, { tier: 'T2', policy });
  assert.strictEqual(reconcile().profile, 'codex-sol-high');
  policy.profiles['codex-sol-high']!.enabled = false;
  assert.strictEqual(policy.profiles['codex-sol-high']!.requires_pm_authorization, false);
  assert.throws(reconcile, /needs a verified pm-verdict\/v1 approval/);
});

test("the lane's own profile wins over an alias listed before it in the policy", () => {
  const base = fixturePolicy();
  const policy: ModelRoutingPolicy = {
    ...base,
    policy_version: '2.0.0',
    profiles: { 'codex-alias': { ...base.profiles['codex-sol-medium']! }, ...base.profiles },
  };
  // Pinned to an older model, so the observation differs from the declaration and is matched.
  const pinned: ModelRoutingBlock = {
    profile: 'codex-sol-medium',
    model: 'gpt-5.5-sol',
    reasoning_effort: 'medium',
    selected_by: 'three-brain',
    policy_version: '1.0.0',
  };
  const observed = { ...DESKTOP, model: 'gpt-5.6-sol' };
  assert.strictEqual(reconcileObservedModelRouting(pinned, observed, null, NOW, { tier: 'T2', policy }).profile, 'codex-sol-medium');
  assert.strictEqual(
    reconcileObservedModelRouting({ ...pinned, profile: 'codex-luna-medium' }, observed, null, NOW, { tier: 'T2', policy }).profile,
    'codex-alias',
  );
});

// Pins a known gap, not a goal: sidecar support for matched blocks is the T1 follow-up.
// No writer can produce a sidecar for a matched block today, so such a lane cannot close.
test('a matched block has no sidecar path yet: codex-exec evidence and the reconciled writer are both refused', () => {
  const matched = reconcileObservedModelRouting(DECLARED_V4, DESKTOP, null, NOW, { tier: 'T1' });
  const plain = {
    issue_id: 'WORK-1',
    model_profile: matched.profile,
    model: matched.model,
    reasoning_effort: matched.reasoning_effort,
    policy_version: matched.policy_version,
    override_used: false,
  };
  const violations = (sidecar: unknown) =>
    validatePreMergeModelRoutingEvidence(sidecar, { expectedIssueId: 'WORK-1', manifestRouting: matched }).violations;
  assert.deepStrictEqual(violations(plain), [
    'execution_verification must be "unverified-external-session" for a reconciled lane',
    'unavailable_fields does not match manifest model_routing.override.observation',
    'override_authorized_by does not match manifest model_routing.override.authorized_by',
  ]);
  // The reconciled writer always records override_used: true, which a three-brain block refuses.
  const reconciledShape = {
    ...plain,
    override_used: true,
    override_authorized_by: matched.override!.authorized_by,
    execution_verification: 'unverified-external-session',
    unavailable_fields: [],
  };
  assert.deepStrictEqual(violations(reconciledShape), ['override_used does not match manifest model_routing.selected_by']);
  assert.throws(
    () => buildReconciledModelRoutingSidecar({ issueId: 'WORK-1', manifestSchemaVersion: 2, routing: matched, now: NOW }),
    /was not reconciled \(no declared routing, observation and approval/,
  );
});

test('an alias never replaces the canonical profile in the shipped policy', () => {
  const luna = reconcileObservedModelRouting(DECLARED_V4, { ...DESKTOP, model: 'gpt-6-luna' }, null, NOW, { tier: 'T2' });
  assert.strictEqual(luna.profile, 'codex-luna-medium');
});

test('an observation that is not an eligible profile still needs a verified approval', () => {
  const cases: Array<[{ model?: string; reasoning_effort?: string | null }, string]> = [
    [{ model: 'gpt-6' }, 'T1'],
    [{ model: 'GPT-6.3-Astra' }, 'T1'],
    [{ model: 'unavailable' }, 'T1'],
    [{ reasoning_effort: 'xhigh' }, 'T1'],
    [{ reasoning_effort: null }, 'T1'],
    [{ reasoning_effort: 'high' }, 'T1'], // codex-astra-high: enabled, but approval-gated
    [{ model: 'gpt-6.1-sol', reasoning_effort: 'max' }, 'T1'], // codex-sol-max: disabled
    [{ model: 'gpt-6-luna' }, 'T1'], // codex-luna-medium: T2 only
    [{}, 'T3'],
  ];
  for (const [change, tier] of cases) {
    const observed = { ...DESKTOP, ...change };
    assert.throws(
      () => reconcileObservedModelRouting(DECLARED_V4, observed, null, NOW, { tier }),
      /needs a verified pm-verdict\/v1 approval/,
      JSON.stringify([change, tier]),
    );
    const approved = reconcileObservedModelRouting(DECLARED_V4, observed, APPROVAL, NOW, { tier });
    assert.strictEqual(approved.selected_by, 'manual-override');
    assert.strictEqual(approved.profile, 'codex-desktop');
    assert.deepStrictEqual(approved.override?.approval, APPROVAL);
  }
});

test('without a lane tier nothing is matched, and an approved reconciliation is replaced only under an approval', () => {
  assert.throws(() => reconcileObservedModelRouting(DECLARED_V4, DESKTOP, null, NOW), /needs a verified pm-verdict/);
  assert.strictEqual(reconcileObservedModelRouting(DECLARED_V4, DESKTOP, APPROVAL, NOW).selected_by, 'manual-override');
  const approved = reconcileObservedModelRouting(DECLARED_V4, { ...DESKTOP, model: 'gpt-6' }, APPROVAL, NOW, { tier: 'T1' });
  assert.throws(() => reconcileObservedModelRouting(approved, DESKTOP, null, NOW, { tier: 'T1' }), /already reconciled under an approval/);
});
