import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ROOT } from './shared.js';
import {
  evaluatePreMergeAuthorization,
  isMergeGateGreenOnHead,
  defaultFetchLaneManifestAtHead,
  decodeLaneManifestPayload,
  resolveTierFromManifest,
  pmVerdictRequiredForTier,
  LaneManifestLookupError,
  type PreMergeAuthorizationDeps,
  type PreMergeAuthorizationInput,
  resolveBootstrapTier,
  isBootstrapDiffInScope,
  BOOTSTRAP_ALLOWED_FILES,
} from './pre-merge-authorization.js';
import {
  evaluateRequiredCheckResults,
  type GitHubCheckRun,
  type IndependentReviewDecision,
  type RequiredCheckIdentity,
} from './truth-check-lib.js';

const INPUT: PreMergeAuthorizationInput = {
  owner: 'griff843',
  repo: 'Unit-Talk-v2',
  prNumber: 1592,
  token: 'test-token',
};

const CURRENT_HEAD_SHA = '05abe4bf3f9c4870137d3dece41a30d1947ba1c3';
const STALE_HEAD_SHA = '17417b95a72c534b262c0cc2a6e3562627380de4';

function approvedVerdictBody(headSha: string, prNumber = INPUT.prNumber): string {
  return [
    'PM_VERDICT: APPROVED',
    'schema: pm-verdict/v1',
    'Issue: UTV2-1592',
    `PR: ${prNumber}`,
    `Head SHA: ${headSha}`,
  ].join('\n');
}

function pmVerdictComment(
  body: string,
  overrides: { login?: string; type?: string; app?: string; updated?: string } = {},
) {
  return {
    body,
    user: { login: overrides.login ?? 'griff843', type: overrides.type ?? 'User' },
    html_url: 'https://github.com/griff843/Unit-Talk-v2/pull/1592#issuecomment-1',
    created_at: '2026-07-26T00:00:00.000Z',
    updated_at: overrides.updated ?? '2026-07-26T00:00:00.000Z',
    performed_via_github_app: overrides.app ? { id: 1, slug: overrides.app } : null,
  };
}

function checkRun(name: string, conclusion: 'success' | 'failure', id: number): GitHubCheckRun {
  return {
    id,
    name,
    status: 'completed',
    conclusion,
    completed_at: '2026-07-26T00:05:00.000Z',
  };
}

/** Wires deps so the required-check evaluation runs through the real, exported
 * evaluateRequiredCheckResults matcher against a fixed set of check-runs --
 * this is what makes the "exact identity" tests below meaningful rather than
 * trivially injected. */
function depsWithCheckRuns(
  requiredChecks: RequiredCheckIdentity[],
  checkRuns: GitHubCheckRun[],
): Pick<PreMergeAuthorizationDeps, 'fetchRequiredCheckContexts' | 'fetchChecksForSha' | 'evaluateMergeApproval'> {
  return {
    evaluateMergeApproval: async () => NO_REVIEW,
    fetchRequiredCheckContexts: async () => requiredChecks,
    fetchChecksForSha: async () =>
      evaluateRequiredCheckResults({ requiredChecks, statuses: [], checkRuns }),
  };
}

const GREEN_REQUIRED_CHECKS: RequiredCheckIdentity[] = [
  { context: 'Merge Gate', app_id: null },
  { context: 'Executor Result Validation', app_id: null },
];

const GREEN_CHECK_RUNS: GitHubCheckRun[] = [
  checkRun('Merge Gate', 'success', 1),
  checkRun('Executor Result Validation', 'success', 2),
];

test('green path: all required checks pass with exact identity and a valid current-head PM verdict authorizes the merge', async () => {
  const deps: PreMergeAuthorizationDeps = {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    fetchComments: async () => [pmVerdictComment(approvedVerdictBody(CURRENT_HEAD_SHA))],
    fetchHeadSha: async () => CURRENT_HEAD_SHA,
  };

  const receipt = await evaluatePreMergeAuthorization(INPUT, deps);

  assert.strictEqual(receipt.authorized, true);
  assert.strictEqual(receipt.headSha, CURRENT_HEAD_SHA);
  assert.strictEqual(receipt.pmVerdict.valid, true);
  assert.strictEqual(receipt.pmVerdict.parsedHeadSha, CURRENT_HEAD_SHA);
  assert.strictEqual(receipt.reason, undefined);
  assert.ok(receipt.requiredChecks.every((entry) => entry.passed));
});

test("reproduces a prior lane's incident as a fixture: a required context absent entirely (not failing -- missing) rejects the merge", async () => {
  // "Executor Result Validation" is required but never appears in the
  // check-run results at all (matched: false, source: null) -- exactly the
  // shape of that incident, as opposed to a context that ran and failed.
  const requiredChecks: RequiredCheckIdentity[] = [
    { context: 'Merge Gate', app_id: null },
    { context: 'Executor Result Validation', app_id: null },
  ];
  const checkRuns: GitHubCheckRun[] = [checkRun('Merge Gate', 'success', 1)];

  const deps: PreMergeAuthorizationDeps = {
    ...depsWithCheckRuns(requiredChecks, checkRuns),
    fetchComments: async () => [pmVerdictComment(approvedVerdictBody(CURRENT_HEAD_SHA))],
    fetchHeadSha: async () => CURRENT_HEAD_SHA,
  };

  const receipt = await evaluatePreMergeAuthorization(INPUT, deps);

  assert.strictEqual(receipt.authorized, false);
  assert.match(receipt.reason ?? '', /Executor Result Validation/);
  const missingEntry = receipt.requiredChecks.find((entry) => entry.context === 'Executor Result Validation');
  assert.ok(missingEntry, 'expected a receipt entry for Executor Result Validation');
  assert.strictEqual(missingEntry?.matched, false);
  assert.strictEqual(missingEntry?.source, null);
});

test('"Merge Gate Evaluator" succeeding is never accepted as a substitute for the "Merge Gate" check itself', async () => {
  // Only the job name "Merge Gate Evaluator" reports success; the actual
  // "Merge Gate" custom check context never appears. If these were ever
  // conflated, this would incorrectly authorize the merge.
  const requiredChecks: RequiredCheckIdentity[] = [{ context: 'Merge Gate', app_id: null }];
  const checkRuns: GitHubCheckRun[] = [checkRun('Merge Gate Evaluator', 'success', 9)];

  const deps: PreMergeAuthorizationDeps = {
    ...depsWithCheckRuns(requiredChecks, checkRuns),
    fetchComments: async () => [pmVerdictComment(approvedVerdictBody(CURRENT_HEAD_SHA))],
    fetchHeadSha: async () => CURRENT_HEAD_SHA,
  };

  const receipt = await evaluatePreMergeAuthorization(INPUT, deps);

  assert.strictEqual(receipt.authorized, false);
  const mergeGateEntry = receipt.requiredChecks.find((entry) => entry.context === 'Merge Gate');
  assert.strictEqual(mergeGateEntry?.matched, false);
  assert.strictEqual(mergeGateEntry?.passed, false);
  // The evaluator job must never even be reported against the required
  // "Merge Gate" context -- there is no candidate for it at all.
  assert.strictEqual(mergeGateEntry?.candidateId, null);
});

test('a malformed PM verdict (missing the Head SHA field) rejects the merge', async () => {
  const malformedBody = ['PM_VERDICT: APPROVED', 'schema: pm-verdict/v1', 'Issue: UTV2-1592', `PR: ${INPUT.prNumber}`].join(
    '\n',
  );
  const deps: PreMergeAuthorizationDeps = {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    fetchComments: async () => [pmVerdictComment(malformedBody)],
    fetchHeadSha: async () => CURRENT_HEAD_SHA,
  };

  const receipt = await evaluatePreMergeAuthorization(INPUT, deps);

  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.pmVerdict.valid, false);
  assert.match(receipt.reason ?? '', /Head SHA/);
});

test('a schema-valid PM verdict bound to a stale head SHA (a push landed after approval) rejects the merge', async () => {
  const deps: PreMergeAuthorizationDeps = {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    fetchComments: async () => [pmVerdictComment(approvedVerdictBody(STALE_HEAD_SHA))],
    fetchHeadSha: async () => CURRENT_HEAD_SHA,
  };

  const receipt = await evaluatePreMergeAuthorization(INPUT, deps);

  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.pmVerdict.valid, false);
  assert.strictEqual(receipt.pmVerdict.parsedHeadSha, STALE_HEAD_SHA);
  assert.strictEqual(receipt.headSha, CURRENT_HEAD_SHA);
  assert.match(receipt.reason ?? '', /stale/i);
});

function verifiedCarryForward(overrides: Record<string, unknown> = {}) {
  return {
    schema: 'approval-carry-forward/v1',
    verdict: 'VERIFIED',
    issue_id: 'UTV2-1592',
    original_verdict_sha: STALE_HEAD_SHA,
    original_verdict_url: 'https://github.com/griff843/Unit-Talk-v2/pull/1592#issuecomment-1',
    current_head_sha: CURRENT_HEAD_SHA,
    conditions: ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'].map((id) => ({ id, status: 'pass' })),
    ...overrides,
  };
}

function t1CarryForwardDeps(
  collectCarryForward: NonNullable<PreMergeAuthorizationDeps['collectCarryForward']>,
  fetchPullRequestState: NonNullable<PreMergeAuthorizationDeps['fetchPullRequestState']> = async () => ({
    headSha: CURRENT_HEAD_SHA,
    labels: ['tier:T1'],
    headRef: 'codex/utv2-1592-carry-forward',
  }),
): PreMergeAuthorizationDeps {
  return {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    fetchComments: async () => [pmVerdictComment(approvedVerdictBody(STALE_HEAD_SHA))],
    fetchPullRequestState,
    fetchLaneManifestAtHead: async () => ({ tier: 'T1' }),
    collectCarryForward,
  };
}

test('WORK-2026100801: pre-merge authorization accepts only a freshly recomputed exact-approval carry-forward', async () => {
  let calls = 0;
  const receipt = await evaluatePreMergeAuthorization(
    INPUT,
    t1CarryForwardDeps(async (args) => {
      calls += 1;
      assert.deepStrictEqual(args, { prNumber: INPUT.prNumber, issueId: 'UTV2-1592' });
      return verifiedCarryForward();
    }),
  );
  assert.strictEqual(calls, 1);
  assert.strictEqual(receipt.authorized, true);
  assert.strictEqual(receipt.pmVerdict.valid, false, 'the immutable original verdict remains stale');
  assert.strictEqual(receipt.approvalCarryForward?.valid, true);
  assert.strictEqual(receipt.approvalCarryForward?.originalVerdictSha, STALE_HEAD_SHA);
  assert.strictEqual(receipt.approvalCarryForward?.successorHeadSha, CURRENT_HEAD_SHA);
  assert.strictEqual(receipt.approvalCarryForward?.conditions.length, 7);
});

test('WORK-2026100801: malformed, refused, incomplete, forged, or failed collector evidence refuses', async () => {
  const cases: Array<{ name: string; collect: NonNullable<PreMergeAuthorizationDeps['collectCarryForward']> }> = [
    { name: 'absent', collect: async () => null },
    { name: 'unparseable shape', collect: async () => ({ nope: true }) },
    { name: 'refused withdrawal', collect: async () => verifiedCarryForward({ verdict: 'REFUSED', refusals: ['C4: later withdrawal'] }) },
    { name: 'failed checks', collect: async () => verifiedCarryForward({ conditions: verifiedCarryForward().conditions.map((c, i) => i === 3 ? { ...c, status: 'fail' } : c) }) },
    { name: 'wrong PR approval', collect: async () => verifiedCarryForward({ original_verdict_url: 'https://example.test/forged' }) },
    { name: 'wrong head', collect: async () => verifiedCarryForward({ current_head_sha: 'f'.repeat(40) }) },
    { name: 'timed out', collect: async () => { throw new Error('collector timed out'); } },
  ];
  for (const fixture of cases) {
    const receipt = await evaluatePreMergeAuthorization(INPUT, t1CarryForwardDeps(fixture.collect));
    assert.strictEqual(receipt.authorized, false, fixture.name);
    assert.strictEqual(receipt.approvalCarryForward?.valid, false, fixture.name);
  }
});

test('WORK-2026100801: a posted carry-forward receipt is never authority', async () => {
  let collectorCalled = false;
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    fetchComments: async () => [pmVerdictComment([
      'APPROVAL_CARRY_FORWARD: VERIFIED',
      'schema: approval-carry-forward/v1',
      `Current-Head-SHA: ${CURRENT_HEAD_SHA}`,
    ].join('\n'))],
    fetchPullRequestState: async () => ({
      headSha: CURRENT_HEAD_SHA,
      labels: ['tier:T1'],
      headRef: 'codex/utv2-1592-carry-forward',
    }),
    fetchLaneManifestAtHead: async () => ({ tier: 'T1' }),
    collectCarryForward: async () => { collectorCalled = true; return verifiedCarryForward(); },
  });
  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(collectorCalled, false, 'receipt-shaped comments must not invoke or replace the collector');
});

test('WORK-2026100801: live head movement during collector execution refuses authorization', async () => {
  let reads = 0;
  const receipt = await evaluatePreMergeAuthorization(
    INPUT,
    t1CarryForwardDeps(
      async () => verifiedCarryForward(),
      async () => ({
        headSha: reads++ === 0 ? CURRENT_HEAD_SHA : 'e'.repeat(40),
        labels: ['tier:T1'],
        headRef: 'codex/utv2-1592-carry-forward',
      }),
    ),
  );
  assert.strictEqual(receipt.authorized, false);
  assert.match(receipt.approvalCarryForward?.reason ?? '', /live PR head moved/);
});

test('WORK-2026100801 rework: required checks are re-read after collection and newer pending evidence refuses', async () => {
  let checkReads = 0;
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...t1CarryForwardDeps(async () => verifiedCarryForward()),
    fetchChecksForSha: async (_args) => {
      checkReads += 1;
      return evaluateRequiredCheckResults({
        requiredChecks: GREEN_REQUIRED_CHECKS,
        statuses: [],
        checkRuns: checkReads === 1
          ? GREEN_CHECK_RUNS
          : [
              ...GREEN_CHECK_RUNS,
              {
                ...checkRun('Merge Gate', 'success', 3),
                status: 'in_progress',
                conclusion: null,
                completed_at: null,
                started_at: '2026-07-26T00:06:00.000Z',
              },
            ],
      });
    },
  });

  assert.strictEqual(checkReads, 2);
  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.requiredChecks.find((entry) => entry.context === 'Merge Gate')?.candidateId, 3);
  assert.strictEqual(receipt.requiredChecks.find((entry) => entry.context === 'Merge Gate')?.passed, false);
  assert.match(receipt.approvalCarryForward?.reason ?? '', /required checks changed/);
});

test('WORK-2026100801 rework: a newer failed run during collection replaces the earlier green run', async () => {
  let checkReads = 0;
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...t1CarryForwardDeps(async () => verifiedCarryForward()),
    fetchChecksForSha: async () => {
      checkReads += 1;
      return evaluateRequiredCheckResults({
        requiredChecks: GREEN_REQUIRED_CHECKS,
        statuses: [],
        checkRuns: checkReads === 1
          ? GREEN_CHECK_RUNS
          : [
              ...GREEN_CHECK_RUNS,
              {
                ...checkRun('Executor Result Validation', 'failure', 4),
                completed_at: '2026-07-26T00:07:00.000Z',
              },
            ],
      });
    },
  });

  assert.strictEqual(receipt.authorized, false);
  const executor = receipt.requiredChecks.find((entry) => entry.context === 'Executor Result Validation');
  assert.strictEqual(executor?.candidateId, 4);
  assert.strictEqual(executor?.conclusion, 'failure');
  assert.strictEqual(executor?.passed, false);
});

test('WORK-2026100801 rework: a required context added during collection is missing and refuses', async () => {
  let contextReads = 0;
  const addedContext = { context: 'New Protected Check', app_id: null };
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...t1CarryForwardDeps(async () => verifiedCarryForward()),
    fetchRequiredCheckContexts: async () => {
      contextReads += 1;
      return contextReads === 1 ? GREEN_REQUIRED_CHECKS : [...GREEN_REQUIRED_CHECKS, addedContext];
    },
    fetchChecksForSha: async ({ requiredChecks }) =>
      evaluateRequiredCheckResults({ requiredChecks, statuses: [], checkRuns: GREEN_CHECK_RUNS }),
  });

  assert.strictEqual(contextReads, 2);
  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.requiredChecks.find((entry) => entry.context === addedContext.context)?.matched, false);
  assert.match(receipt.reason ?? '', /New Protected Check/);
});

test('WORK-2026100801 rework: approval withdrawal and a governance pause during collection refuse', async () => {
  for (const fixture of [
    { name: 'withdrawal', finalLabels: ['tier:T1'], withdraw: true },
    { name: 'governance pause', finalLabels: ['tier:T1', 'governance:pause'], withdraw: false },
  ]) {
    let commentReads = 0;
    let stateReads = 0;
    const receipt = await evaluatePreMergeAuthorization(INPUT, {
      ...t1CarryForwardDeps(async () => verifiedCarryForward()),
      fetchComments: async () => {
        commentReads += 1;
        return commentReads === 1 || !fixture.withdraw
          ? [pmVerdictComment(approvedVerdictBody(STALE_HEAD_SHA))]
          : [
              pmVerdictComment(approvedVerdictBody(STALE_HEAD_SHA)),
              pmVerdictComment(approvedVerdictBody(STALE_HEAD_SHA).replace('APPROVED', 'CHANGES_REQUIRED')),
            ];
      },
      fetchPullRequestState: async () => {
        stateReads += 1;
        return {
          headSha: CURRENT_HEAD_SHA,
          labels: stateReads === 1 ? ['tier:T1'] : fixture.finalLabels,
          headRef: 'codex/utv2-1592-carry-forward',
        };
      },
    });
    assert.strictEqual(receipt.authorized, false, fixture.name);
    assert.strictEqual(receipt.approvalCarryForward?.valid, false, fixture.name);
  }
});

test('race-prevention: the head SHA is re-fetched fresh on every call, and it is the last fetch performed before the decision', async () => {
  const shas = ['sha-from-first-call', 'sha-from-second-call'];
  let headShaCallIndex = 0;
  const fetchOrder: string[] = [];

  const deps: PreMergeAuthorizationDeps = {
    fetchRequiredCheckContexts: async () => {
      fetchOrder.push('requiredChecks');
      return GREEN_REQUIRED_CHECKS;
    },
    fetchComments: async () => {
      fetchOrder.push('comments');
      // Approve against whichever head SHA this call is about to resolve to,
      // so the only thing under test is freshness/ordering of the head-SHA
      // fetch itself, not verdict staleness.
      const sha = shas[headShaCallIndex];
      return [pmVerdictComment(approvedVerdictBody(sha))];
    },
    fetchChecksForSha: async () =>
      evaluateRequiredCheckResults({
        requiredChecks: GREEN_REQUIRED_CHECKS,
        statuses: [],
        checkRuns: GREEN_CHECK_RUNS.map((run) => ({ ...run })),
      }),
    fetchHeadSha: async () => {
      fetchOrder.push('headSha');
      const sha = shas[headShaCallIndex];
      headShaCallIndex += 1;
      return sha;
    },
  };

  const first = await evaluatePreMergeAuthorization(INPUT, deps);
  assert.strictEqual(first.headSha, 'sha-from-first-call');
  assert.strictEqual(first.authorized, true);

  const second = await evaluatePreMergeAuthorization(INPUT, deps);
  assert.strictEqual(second.headSha, 'sha-from-second-call');
  assert.strictEqual(second.authorized, true);

  // The head-SHA fetch must be the LAST fetch performed within each call --
  // proving the decision is made against the freshest possible state, not a
  // value captured earlier and left to go stale.
  assert.strictEqual(fetchOrder.length, 6);
  assert.deepStrictEqual(fetchOrder.slice(0, 3), ['requiredChecks', 'comments', 'headSha']);
  assert.deepStrictEqual(fetchOrder.slice(3, 6), ['requiredChecks', 'comments', 'headSha']);
});

test('allowAdminMergeGateBypass is never applied pre-merge: a Merge-Gate-only failure is not bypassed', async () => {
  // Mirrors the post-merge admin-bypass shape (only "Merge Gate"-family
  // checks missing) to prove that shape is NOT special-cased here the way
  // truth-check-lib's post-merge path special-cases it.
  const requiredChecks: RequiredCheckIdentity[] = [{ context: 'Merge Gate', app_id: null }];
  const checkRuns: GitHubCheckRun[] = [];

  const deps: PreMergeAuthorizationDeps = {
    ...depsWithCheckRuns(requiredChecks, checkRuns),
    fetchComments: async () => [pmVerdictComment(approvedVerdictBody(CURRENT_HEAD_SHA))],
    fetchHeadSha: async () => CURRENT_HEAD_SHA,
  };

  const receipt = await evaluatePreMergeAuthorization(INPUT, deps);

  assert.strictEqual(receipt.authorized, false);
  assert.match(receipt.reason ?? '', /Merge Gate/);
});

test('no pm-verdict/v1 comment at all rejects the merge even when required checks pass', async () => {
  const deps: PreMergeAuthorizationDeps = {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    fetchComments: async () => [],
    fetchHeadSha: async () => CURRENT_HEAD_SHA,
  };

  const receipt = await evaluatePreMergeAuthorization(INPUT, deps);

  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.pmVerdict.valid, false);
  assert.strictEqual(receipt.pmVerdict.commentUrl, null);
  assert.match(receipt.reason ?? '', /pm-verdict\/v1/);
});

test('an unresolvable head SHA fails closed instead of skipping the check', async () => {
  const deps: PreMergeAuthorizationDeps = {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    fetchComments: async () => [pmVerdictComment(approvedVerdictBody(CURRENT_HEAD_SHA))],
    fetchHeadSha: async () => null,
  };

  const receipt = await evaluatePreMergeAuthorization(INPUT, deps);

  assert.strictEqual(receipt.authorized, false);
  assert.ok(receipt.reason);
});

// ─────────────────────────────────────────────────────────────────────────────
// UTV2-1661: tier-aware pm-verdict requirement.
//
// `authorized` used to unconditionally AND in `pmVerdict.valid`, which
// double-gated T2/T3 PRs against a rule that only applies to T1. Per CLAUDE.md,
// only T1 required a pm-verdict/v1 comment. Since WORK-2026122516 every tier also needs
// a satisfied merge decision, which these tests inject.
// ─────────────────────────────────────────────────────────────────────────────

const NO_REVIEW: IndependentReviewDecision = {
  satisfied: false,
  ownerRequired: false,
  basis: null,
  reserved: [],
  errors: ['No independent-review/v1 comment was found on this PR.'],
  ownerRefusal: null,
  ownerVerdict: { valid: false, onlyStale: false },
};

function stateDeps(
  labels: string[],
  manifestTier: string | null = null,
): Pick<
  PreMergeAuthorizationDeps,
  'fetchPullRequestState' | 'fetchLaneManifestAtHead' | 'evaluateMergeApproval'
> {
  return {
    evaluateMergeApproval: async () => NO_REVIEW,
    fetchPullRequestState: async () => ({
      headSha: CURRENT_HEAD_SHA,
      labels,
      headRef: 'codex/utv2-1661-tier-aware-merge-authorization',
    }),
    fetchLaneManifestAtHead: async () => (manifestTier === null ? null : { tier: manifestTier }),
  };
}

test('UTV2-1661 regression: a T2 PR with green checks and a satisfied merge decision needs NO pm-verdict', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T2'], 'T2'),
    evaluateMergeApproval: async () => PASSING_REVIEW,
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, true);
  assert.strictEqual(receipt.tier.resolved, 'T2');
  assert.strictEqual(receipt.tier.source, 'lane_manifest');
  assert.strictEqual(receipt.tier.pmVerdictRequired, false);
  // The T1-only message must not appear on a T2 PR -- that was the live symptom.
  assert.strictEqual(receipt.reason, undefined);
});

test('UTV2-1661: a T3 PR with green checks and a satisfied merge decision needs no pm-verdict', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T3'], 'T3'),
    evaluateMergeApproval: async () => PASSING_REVIEW,
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, true);
  assert.strictEqual(receipt.tier.resolved, 'T3');
  assert.strictEqual(receipt.tier.pmVerdictRequired, false);
});

test('UTV2-1661: a T1 PR with all required checks green but NO pm-verdict is still refused', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T1'], 'T1'),
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.tier.resolved, 'T1');
  assert.strictEqual(receipt.tier.pmVerdictRequired, true);
});

const PASSING_REVIEW: IndependentReviewDecision = {
  satisfied: true,
  ownerRequired: false,
  basis: 'independent_review',
  reserved: [],
  errors: [],
  ownerRefusal: null,
  ownerVerdict: { valid: false, onlyStale: false },
};

test('WORK-2026122516: a T1 PR with a satisfied independent review needs no owner verdict', async () => {
  const seen: string[] = [];
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T1'], 'T1'),
    fetchComments: async () => [],
    evaluateMergeApproval: async (input) => {
      seen.push(`${input.issueId} ${input.tier} ${input.headSha}`);
      return PASSING_REVIEW;
    },
  });

  assert.strictEqual(receipt.authorized, true, receipt.reason);
  assert.strictEqual(receipt.tier.pmVerdictRequired, false);
  assert.strictEqual(receipt.mergeApproval?.basis, 'independent_review');
  assert.deepStrictEqual(seen, [`UTV2-1661 T1 ${CURRENT_HEAD_SHA}`]);
});

test('WORK-2026122516: a green Merge Gate alone authorizes no tier, because a PR controls its own gate workflow', async () => {
  for (const tier of ['T1', 'T2', 'T3']) {
    const receipt = await evaluatePreMergeAuthorization(INPUT, {
      ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
      ...stateDeps([`tier:${tier}`], tier),
      fetchComments: async () => [],
    });
    assert.strictEqual(receipt.authorized, false, tier);
    assert.match(receipt.reason ?? '', /No independent-review/, tier);
  }
});

test('WORK-2026122516: at T2 and T3 an owner verdict does not outrank a refused merge decision', async () => {
  for (const tier of ['T2', 'T3']) {
    const receipt = await evaluatePreMergeAuthorization(INPUT, {
      ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
      ...stateDeps([`tier:${tier}`], tier),
      fetchComments: async () => [pmVerdictComment(approvedVerdictBody(CURRENT_HEAD_SHA))],
    });
    assert.strictEqual(receipt.pmVerdict.valid, true, tier);
    assert.strictEqual(receipt.authorized, false, tier);
  }
});

test('WORK-2026122516: only a verdict the owner typed authorizes a T1 merge, and no label is needed', async () => {
  const run = (overrides: Parameters<typeof pmVerdictComment>[1], decision: Partial<IndependentReviewDecision> = {}) =>
    evaluatePreMergeAuthorization(INPUT, {
      ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
      ...stateDeps(['tier:T1'], 'T1'),
      fetchComments: async () => [pmVerdictComment(approvedVerdictBody(CURRENT_HEAD_SHA), overrides)],
      evaluateMergeApproval: async () => ({ ...NO_REVIEW, ...decision }),
    });

  assert.strictEqual((await run({})).authorized, true);
  const viaApp = await run({ app: 'chatgpt-codex-connector' });
  assert.strictEqual(viaApp.authorized, false);
  assert.match(viaApp.reason ?? '', /posted through the app "chatgpt-codex-connector"/);
  assert.strictEqual((await run({ updated: '2026-07-26T01:00:00.000Z' })).authorized, false);

  // A refusal that only the shared decision can see outranks a valid verdict.
  const refused = await run({}, { ownerRefusal: 'The owner requested changes.' });
  assert.strictEqual(refused.authorized, false);
  assert.match(refused.reason ?? '', /The owner requested changes/);
});

test('WORK-2026122516: the merge wrapper honours a later owner refusal, with the real decision and a green Merge Gate', async () => {
  const { evaluateMergeApproval } = createRequire(import.meta.url)('./merge-approval.cjs') as {
    evaluateMergeApproval: (ctx: Record<string, unknown>) => IndependentReviewDecision;
  };
  type Comment = ReturnType<typeof pmVerdictComment>;
  type Review = { state: string; user: { login: string; type: string } };
  const run = (tier: string, comments: Comment[], reviews: Review[] = []) =>
    evaluatePreMergeAuthorization(INPUT, {
      ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
      ...stateDeps([`tier:${tier}`], tier),
      fetchComments: async () => comments,
      evaluateMergeApproval: async (input) =>
        evaluateMergeApproval({
          ...input,
          authorizedReviewers: new Set(['griff843']),
          pull: { base: { ref: 'main' }, changed_files: 1, commits: 1 },
          files: [{ filename: 'apps/api/src/recap-service.ts' }],
          commits: [{ commit: { message: 'x' } }],
          comments,
          reviews,
        }),
    });
  const approval = pmVerdictComment(approvedVerdictBody(CURRENT_HEAD_SHA));
  const refusal = pmVerdictComment('PM_VERDICT: CHANGES_REQUIRED\nschema: pm-verdict/v1\nIssue: UTV2-1592\nBounce: 1');
  const github = (state: string) => ({ state, user: { login: 'griff843', type: 'User' } });
  for (const tier of ['T1', 'T2', 'T3']) {
    assert.strictEqual((await run(tier, [approval])).authorized, true, `${tier}: approved`);
    assert.strictEqual((await run(tier, [approval, refusal])).authorized, false, `${tier}: refused`);
    assert.strictEqual((await run(tier, [approval, pmVerdictComment('PM VERDICT: CHANGES REQUIRED')])).authorized, false, `${tier}: typo`);
    assert.strictEqual((await run(tier, [approval], [github('CHANGES_REQUESTED')])).authorized, false, `${tier}: changes requested`);
    assert.strictEqual((await run(tier, [approval, refusal, approval])).authorized, true, `${tier}: approved again`);
  }
});

test('WORK-2026122516: a T1 verdict does not authorize a merge while the shared decision cannot be read', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T1'], 'T1'),
    fetchComments: async () => [pmVerdictComment(approvedVerdictBody(CURRENT_HEAD_SHA))],
    evaluateMergeApproval: async () => {
      throw new Error('HTTP 502');
    },
  });
  assert.strictEqual(receipt.pmVerdict.valid, true);
  assert.strictEqual(receipt.authorized, false);
});

test('WORK-2026122516: P0 work is passed to the decision as P0', async () => {
  let p0: boolean | undefined;
  await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T1'], 'T1'),
    fetchLaneManifestAtHead: async () => ({ tier: 'T1', p0_protocol: { required: true } }),
    fetchComments: async () => [],
    evaluateMergeApproval: async (input) => {
      p0 = input.p0Required;
      return NO_REVIEW;
    },
  });
  assert.strictEqual(p0, true);
});

test('WORK-2026122516: a PR cannot drop the P0 flag that main records', async () => {
  let p0: boolean | undefined;
  const refs: string[] = [];
  await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T1'], 'T1'),
    fetchLaneManifestAtHead: async ({ headSha }) => {
      refs.push(headSha);
      return { tier: 'T1', p0_protocol: { required: headSha === 'main' } };
    },
    fetchComments: async () => [],
    evaluateMergeApproval: async (input) => {
      p0 = input.p0Required;
      return NO_REVIEW;
    },
  });
  assert.strictEqual(p0, true);
  assert.deepStrictEqual(refs, [CURRENT_HEAD_SHA, 'main']);
});

test('WORK-2026122516: a T1 review never stands in when it is refused, unreadable, or the gate or labels disagree', async () => {
  const base = {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T1'], 'T1'),
    fetchComments: async () => [],
    evaluateMergeApproval: async () => PASSING_REVIEW,
  };
  const cases: Array<[string, Partial<PreMergeAuthorizationDeps>, RegExp?]> = [
    [
      'owner-reserved path',
      {
        evaluateMergeApproval: async () => ({
          ...NO_REVIEW,
          ownerRequired: true,
          errors: ['Owner approval is required: CLAUDE.md.'],
        }),
      },
      /Owner approval is required: CLAUDE\.md/,
    ],
    [
      'review unreadable',
      {
        evaluateMergeApproval: async () => {
          throw new Error('HTTP 502');
        },
      },
      /could not be evaluated: HTTP 502/,
    ],
    [
      'Merge Gate red on this head',
      depsWithCheckRuns(GREEN_REQUIRED_CHECKS, [
        checkRun('Merge Gate', 'failure', 1),
        checkRun('Executor Result Validation', 'success', 2),
      ]),
    ],
    [
      'tier label disagrees with the manifest',
      { fetchPullRequestState: stateDeps(['tier:T2'], 'T1').fetchPullRequestState! },
    ],
  ];
  for (const [name, override, reason] of cases) {
    const receipt = await evaluatePreMergeAuthorization(INPUT, { ...base, ...override });
    assert.strictEqual(receipt.authorized, false, name);
    if (reason) assert.match(receipt.reason ?? '', reason, name);
  }
});

test('UTV2-1661 fail-closed: an UNLABELLED PR is held to the strict T1 rule, not relaxed', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps([], null),
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.tier.resolved, null);
  assert.strictEqual(receipt.tier.source, 'unresolved');
  assert.strictEqual(receipt.tier.pmVerdictRequired, true);
});

test('UTV2-1661 fail-closed: a malformed tier label does not resolve and does not relax the gate', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T4', 'tier-T2', 'T2'], null),
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.tier.resolved, null);
  assert.strictEqual(receipt.tier.pmVerdictRequired, true);
});

test('UTV2-1661: tier never overrides required checks -- a T3 PR with a failing check is refused', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, [
      checkRun('Merge Gate', 'failure', 1),
      checkRun('Executor Result Validation', 'success', 2),
    ]),
    ...stateDeps(['tier:T3'], 'T3'),
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, false);
  assert.match(receipt.reason ?? '', /required checks missing or failing/);
});

test('UTV2-1661: the legacy fetchHeadSha dep surfaces no labels, so it stays on the strict path', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    fetchHeadSha: async () => CURRENT_HEAD_SHA,
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.tier.resolved, null);
  assert.strictEqual(receipt.tier.pmVerdictRequired, true);
});

test('UTV2-1661: a stale-SHA verdict on a T2 PR is recorded but does not block a satisfied merge decision', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T2'], 'T2'),
    evaluateMergeApproval: async () => PASSING_REVIEW,
    fetchComments: async () => [pmVerdictComment(approvedVerdictBody(STALE_HEAD_SHA))],
  });

  assert.strictEqual(receipt.authorized, true);
  assert.strictEqual(receipt.pmVerdict.valid, false);
  assert.strictEqual(receipt.pmVerdict.parsedHeadSha, STALE_HEAD_SHA);
  assert.strictEqual(receipt.reason, undefined);
});

// ─────────────────────────────────────────────────────────────────────────────
// UTV2-1661 correction round. Two changes to the authority model:
//   (a) the tier comes from the LANE MANIFEST at the PR head; PR labels are
//       mirrored evidence only and can never be what relaxes T1 authority;
//   (b) relaxation additionally requires the exact `Merge Gate` context to be
//       present and green ON THE CURRENT HEAD, closing the relabel/check race.
// ─────────────────────────────────────────────────────────────────────────────

test('UTV2-1661: a T1 manifest with a mutable T2 label cannot relax authority', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T2'], 'T1'),
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, false, 'a label must never downgrade a T1 lane');
  assert.strictEqual(receipt.tier.resolved, 'T1');
  assert.strictEqual(receipt.tier.source, 'lane_manifest');
  assert.strictEqual(receipt.tier.labelTier, 'T2');
  assert.strictEqual(receipt.tier.pmVerdictRequired, true);
});

test('UTV2-1661: manifest/label disagreement fails closed even when both are non-T1', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T3'], 'T2'),
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, false, 'disagreement means the classification is unproven');
  assert.strictEqual(receipt.tier.labelDisagreement, true);
  assert.strictEqual(receipt.tier.pmVerdictRequired, true);
});

test('UTV2-1661: a T2 manifest with Merge Gate MISSING from required-check discovery fails closed', async () => {
  // Discovery returns only Executor Result Validation -- no Merge Gate identity at all.
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(
      [{ context: 'Executor Result Validation', app_id: null }],
      [checkRun('Executor Result Validation', 'success', 2)],
    ),
    ...stateDeps(['tier:T2'], 'T2'),
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, false, 'an omitted Merge Gate must not silently relax the gate');
  assert.strictEqual(receipt.tier.mergeGateGreenOnHead, false);
  assert.strictEqual(receipt.tier.pmVerdictRequired, true);
});

test('UTV2-1661: a T2 manifest with an empty required-check set fails closed', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns([], []),
    ...stateDeps(['tier:T2'], 'T2'),
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, false, 'an empty evidence set is not proof of a green Merge Gate');
  assert.strictEqual(receipt.tier.mergeGateGreenOnHead, false);
});

test('UTV2-1661: a T2 manifest with a stale / non-current-head Merge Gate fails closed', async () => {
  // Merge Gate is required but produced no run on THIS head, so it cannot be
  // bound to the current head -- exactly the relabel/check race being closed.
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, [
      checkRun('Executor Result Validation', 'success', 2),
    ]),
    ...stateDeps(['tier:T2'], 'T2'),
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.tier.mergeGateGreenOnHead, false);
  assert.strictEqual(receipt.tier.pmVerdictRequired, true);
});

test('UTV2-1661: a T2 manifest with a current-head GREEN Merge Gate and a satisfied merge decision is authorized', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    ...stateDeps(['tier:T2'], 'T2'),
    evaluateMergeApproval: async () => PASSING_REVIEW,
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, true);
  assert.strictEqual(receipt.tier.mergeGateGreenOnHead, true);
  assert.strictEqual(receipt.tier.pmVerdictRequired, false);
  assert.strictEqual(receipt.reason, undefined);
});

test('UTV2-1661: a manifest read failure fails closed rather than relaxing', async () => {
  const receipt = await evaluatePreMergeAuthorization(INPUT, {
    ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
    fetchPullRequestState: async () => ({
      headSha: CURRENT_HEAD_SHA,
      labels: ['tier:T2'],
      headRef: 'codex/utv2-1661-tier-aware-merge-authorization',
    }),
    fetchLaneManifestAtHead: async () => {
      throw new Error('HTTP 401: Bad credentials');
    },
    fetchComments: async () => [],
  });

  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.tier.resolved, null);
  assert.strictEqual(receipt.tier.source, 'unresolved');
  assert.strictEqual(receipt.tier.pmVerdictRequired, true);
});

test('UTV2-1661: isMergeGateGreenOnHead is exact-identity and fails closed on ambiguity', () => {
  assert.strictEqual(isMergeGateGreenOnHead([{ context: 'Merge Gate', matched: true, passed: true }]), true);
  assert.strictEqual(isMergeGateGreenOnHead([{ context: 'Merge Gate', matched: true, passed: false }]), false);
  assert.strictEqual(isMergeGateGreenOnHead([{ context: 'Merge Gate', matched: false, passed: true }]), false);
  // "Merge Gate Evaluator" is the job name, never a substitute for the context.
  assert.strictEqual(
    isMergeGateGreenOnHead([{ context: 'Merge Gate Evaluator', matched: true, passed: true }]),
    false,
  );
  // Duplicate identities are ambiguous.
  assert.strictEqual(
    isMergeGateGreenOnHead([
      { context: 'Merge Gate', matched: true, passed: true },
      { context: 'Merge Gate', matched: true, passed: false },
    ]),
    false,
  );
  assert.strictEqual(isMergeGateGreenOnHead([]), false);
  assert.strictEqual(isMergeGateGreenOnHead(null), false);
});

test('UTV2-1661: the corrected lane manifest records the Codex executor identity, not claude', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'docs', '06_status', 'lanes', 'UTV2-1661.json'), 'utf8'),
  ) as { executor: string; created_by: string; branch: string };

  assert.strictEqual(manifest.executor, 'codex-cli');
  assert.strictEqual(manifest.created_by, 'codex-cli');
  assert.match(
    manifest.branch,
    /^codex\//,
    'the routing identity in the manifest must match the codex/ branch it runs on',
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// UTV2-1661 production-wiring round. The default fetchLaneManifestAtHead used
// to be `async () => null`, so real CLI execution could never resolve a T2/T3
// manifest and the original double-gate survived in production even though the
// injected-fixture tests all passed. These exercise the DEFAULT path.
// ─────────────────────────────────────────────────────────────────────────────

const MANIFEST_INPUT = { ...INPUT, issueId: 'UTV2-1661', headSha: CURRENT_HEAD_SHA };

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

function withStubbedFetch<T>(stub: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

test('UTV2-1661 default path: reads the manifest at the EXACT head SHA, not the branch ref', async () => {
  let requestedUrl = '';
  const manifest = await withStubbedFetch(
    (async (url: string) => {
      requestedUrl = String(url);
      return jsonResponse(200, { content: b64({ issue_id: 'UTV2-1661', tier: 'T2' }) });
    }) as unknown as typeof fetch,
    () => defaultFetchLaneManifestAtHead(MANIFEST_INPUT),
  );

  assert.strictEqual(resolveTierFromManifest(manifest), 'T2');
  assert.match(requestedUrl, /docs\/06_status\/lanes\/UTV2-1661\.json/);
  assert.match(
    requestedUrl,
    new RegExp(`ref=${CURRENT_HEAD_SHA}`),
    'the manifest must be pinned to the exact head SHA -- a branch ref moves',
  );
});

test('UTV2-1661 default path: a confirmed 404 resolves to unresolved/strict, not an error', async () => {
  const manifest = await withStubbedFetch(
    (async () => jsonResponse(404, { message: 'Not Found' })) as unknown as typeof fetch,
    () => defaultFetchLaneManifestAtHead(MANIFEST_INPUT),
  );

  assert.strictEqual(manifest, null);
  assert.strictEqual(resolveTierFromManifest(manifest), null);
  assert.strictEqual(
    pmVerdictRequiredForTier({ manifestTier: null, labelTier: 'T2', mergeGateGreenOnHead: true }),
    true,
    'a confirmed-absent manifest must keep the strict requirement',
  );
});

for (const status of [401, 403, 429, 500, 502, 503]) {
  test(`UTV2-1661 default path: HTTP ${status} fails closed rather than resolving a tier`, async () => {
    await assert.rejects(
      withStubbedFetch(
        (async () => jsonResponse(status, { message: 'nope' })) as unknown as typeof fetch,
        () => defaultFetchLaneManifestAtHead(MANIFEST_INPUT),
      ),
      (error: unknown) => {
        assert.ok(error instanceof LaneManifestLookupError);
        assert.strictEqual(error.code, 'lane_manifest_lookup_failed');
        return true;
      },
    );
  });
}

test('UTV2-1661 default path: a network failure fails closed', async () => {
  await assert.rejects(
    withStubbedFetch(
      (async () => {
        throw new Error('could not resolve host: api.github.com');
      }) as unknown as typeof fetch,
      () => defaultFetchLaneManifestAtHead(MANIFEST_INPUT),
    ),
    LaneManifestLookupError,
  );
});

test('UTV2-1661 default path: malformed base64 / JSON / identity mismatch each fail closed', () => {
  assert.throws(
    () => decodeLaneManifestPayload({ content: '' }, 'UTV2-1661'),
    LaneManifestLookupError,
    'an empty body is not a tier',
  );
  assert.throws(
    () => decodeLaneManifestPayload({ content: Buffer.from('not json', 'utf8').toString('base64') }, 'UTV2-1661'),
    LaneManifestLookupError,
    'a malformed manifest is an unknown tier, not a T2/T3 one',
  );
  assert.throws(
    () => decodeLaneManifestPayload({ content: b64({ issue_id: 'UTV2-9999', tier: 'T3' }) }, 'UTV2-1661'),
    LaneManifestLookupError,
    'a manifest for a different issue must never supply this lane its tier',
  );
});

test('UTV2-1661 integration: the default path drives a real T2 authorization end-to-end', async () => {
  const receipt = await withStubbedFetch(
    (async () => jsonResponse(200, { content: b64({ issue_id: 'UTV2-1661', tier: 'T2' }) })) as unknown as typeof fetch,
    () =>
      evaluatePreMergeAuthorization(INPUT, {
        ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
        // NOTE: fetchLaneManifestAtHead deliberately NOT injected -- this
        // exercises the production default that previously returned null.
        fetchPullRequestState: async () => ({
          headSha: CURRENT_HEAD_SHA,
          labels: ['tier:T2'],
          headRef: 'codex/utv2-1661-tier-aware-merge-authorization',
        }),
        evaluateMergeApproval: async () => PASSING_REVIEW,
        fetchComments: async () => [],
      }),
  );

  assert.strictEqual(receipt.authorized, true, 'the default production path must resolve T2 and relax the verdict');
  assert.strictEqual(receipt.tier.resolved, 'T2');
  assert.strictEqual(receipt.tier.source, 'lane_manifest');
  assert.strictEqual(receipt.tier.mergeGateGreenOnHead, true);
});

test('UTV2-1661 integration: the default path keeps a T1 lane strict end-to-end', async () => {
  const receipt = await withStubbedFetch(
    (async () => jsonResponse(200, { content: b64({ issue_id: 'UTV2-1661', tier: 'T1' }) })) as unknown as typeof fetch,
    () =>
      evaluatePreMergeAuthorization(INPUT, {
        ...depsWithCheckRuns(GREEN_REQUIRED_CHECKS, GREEN_CHECK_RUNS),
        fetchPullRequestState: async () => ({
          headSha: CURRENT_HEAD_SHA,
          labels: ['tier:T2'],
          headRef: 'codex/utv2-1661-tier-aware-merge-authorization',
        }),
        fetchComments: async () => [],
      }),
  );

  assert.strictEqual(receipt.authorized, false);
  assert.strictEqual(receipt.tier.resolved, 'T1');
  assert.strictEqual(receipt.tier.labelDisagreement, true);
});

// ── UTV2-1619 capability 19: bootstrap identity in the merge wrapper ──────────
// The merge wrapper is a second, independent authority. These assertions exist
// because a bootstrap PR passed every required check and was still refused here,
// which reintroduced the deadlock at the final step.

const BOOTSTRAP_NOW = new Date('2026-08-05T00:00:00Z');

function bootstrapDoc(overrides: Record<string, unknown> = {}) {
  return {
    authorizations: [
      {
        issue_id: 'UTV2-1619',
        lane_type: 'governance',
        tier: 'T2',
        authorized_by: 'griff843',
        authorized_at: '2026-08-05',
        expires_at: '2026-09-05',
        milestone: 'Milestone 1',
        reason: 'admission dependency',
        ...overrides,
      },
    ],
  };
}

test('BMW-1: a matching unexpired governance identity resolves the tier', () => {
  assert.strictEqual(
    resolveBootstrapTier({ doc: bootstrapDoc(), issueId: 'UTV2-1619', now: BOOTSTRAP_NOW }),
    'T2',
  );
});

test('BMW-2: an identity for a different issue does not resolve', () => {
  assert.strictEqual(
    resolveBootstrapTier({ doc: bootstrapDoc(), issueId: 'UTV2-1620', now: BOOTSTRAP_NOW }),
    null,
  );
});

test('BMW-3: a non-governance identity does not resolve', () => {
  assert.strictEqual(
    resolveBootstrapTier({
      doc: bootstrapDoc({ lane_type: 'runtime' }),
      issueId: 'UTV2-1619',
      now: BOOTSTRAP_NOW,
    }),
    null,
  );
});

test('BMW-4: an expired identity does not resolve', () => {
  assert.strictEqual(
    resolveBootstrapTier({
      doc: bootstrapDoc({ expires_at: '2026-08-04' }),
      issueId: 'UTV2-1619',
      now: BOOTSTRAP_NOW,
    }),
    null,
  );
});

test('BMW-5: an invalid tier does not resolve', () => {
  for (const tier of ['T4', 'high', '', 'TX']) {
    assert.strictEqual(
      resolveBootstrapTier({
        doc: bootstrapDoc({ tier }),
        issueId: 'UTV2-1619',
        now: BOOTSTRAP_NOW,
      }),
      null,
      `tier ${JSON.stringify(tier)} must not resolve`,
    );
  }
});

test('BMW-6: two active identities fail closed rather than selecting one', () => {
  const doc = {
    authorizations: [
      ...bootstrapDoc().authorizations,
      { ...bootstrapDoc().authorizations[0], issue_id: 'UTV2-1620' },
    ],
  };
  assert.strictEqual(
    resolveBootstrapTier({ doc, issueId: 'UTV2-1619', now: BOOTSTRAP_NOW }),
    null,
  );
});

test('BMW-7: a missing or empty document does not resolve', () => {
  assert.strictEqual(resolveBootstrapTier({ doc: null, issueId: 'UTV2-1619', now: BOOTSTRAP_NOW }), null);
  assert.strictEqual(
    resolveBootstrapTier({ doc: { authorizations: [] }, issueId: 'UTV2-1619', now: BOOTSTRAP_NOW }),
    null,
  );
});

test('BMW-8: the diff-scope constraint accepts only bootstrap-related paths', () => {
  assert.strictEqual(
    isBootstrapDiffInScope([
      'docs/governance/BOOTSTRAP_AUTHORIZATIONS.json',
      '.github/workflows/merge-gate.yml',
      'scripts/ops/bootstrap-authorization.ts',
      'docs/06_status/proof/UTV2-1619/verification.md',
      'package.json',
    ]),
    true,
  );
});

test('BMW-9: any application or runtime file refuses the head fallback', () => {
  for (const intruder of [
    'apps/worker/src/index.ts',
    'packages/domain/src/scoring.ts',
    'supabase/migrations/0001_x.sql',
    'docs/06_status/proof/UTV2-1620/verification.md',
  ]) {
    assert.strictEqual(
      isBootstrapDiffInScope(['docs/governance/BOOTSTRAP_AUTHORIZATIONS.json', intruder]),
      false,
      `${intruder} must refuse the head fallback`,
    );
  }
});

test('BMW-10: an empty changed-file list proves nothing and is refused', () => {
  assert.strictEqual(isBootstrapDiffInScope([]), false);
});

test('BMW-11: the merge wrapper allowlist admits no application or runtime path', () => {
  for (const entry of BOOTSTRAP_ALLOWED_FILES) {
    for (const prefix of ['apps/', 'packages/', 'supabase/', 'infra/']) {
      assert.ok(!entry.startsWith(prefix), `${entry} must not be allowlisted`);
    }
  }
});
