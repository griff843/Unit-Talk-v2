// Loaded by merge-gate-verdict.test.ts, which test:ops runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateIndependentReview,
  evaluateMergeApproval,
  parseIndependentReview,
  parseVerdict,
  REVIEWER_APP_IDS,
  validateOwnerVerdicts,
} from './merge-approval.cjs';

const PR_NUMBER = 1230;
const HEAD_SHA = '05abe4bf3f9c4870137d3dece41a30d1947ba1c3';
const OLD_HEAD_SHA = '17417b95a72c534b262c0cc2a6e3562627380de4';
const REVIEWERS = new Set(['griff843']);

function approvedComment({ pr = PR_NUMBER, headSha = HEAD_SHA, issue = 'UTV2-1501' } = {}) {
  return [
    'PM_VERDICT: APPROVED',
    'schema: pm-verdict/v1',
    `Issue: ${issue}`,
    `PR: ${pr}`,
    `Head SHA: ${headSha}`,
    '',
    'Scope of approval: something.',
  ].join('\n');
}

/**
 * UTV2-1926: a CHANGES_REQUIRED body. `bounce` omitted produces a body with NO
 * `Bounce:` line at all -- the exact shape of the historical #1592 comments,
 * and invalid under docs/05_operations/schemas/pm-verdict-v1.md rule 6.
 */
function changesRequiredComment({ bounce = undefined, issue = 'UTV2-1501' } = {}) {
  return [
    'PM_VERDICT: CHANGES_REQUIRED',
    'schema: pm-verdict/v1',
    `Issue: ${issue}`,
    ...(bounce === undefined ? [] : [`Bounce: ${bounce}`]),
    '',
    'Scope: something needs changing.',
  ].join('\n');
}

function verdictRecord(body, overrides = {}) {
  return {
    user: 'griff843',
    userType: 'User',
    parsed: parseVerdict(body),
    app: null,
    createdAt: '2026-07-17T00:00:00Z',
    updatedAt: '2026-07-17T00:00:00Z',
    ...overrides,
  };
}

const EXECUTOR = 'https://claude.ai/code/session_01Executor';
const REVIEWER = 'https://claude.ai/code/session_01Reviewer';
const WORK_ISSUE = 'WORK-2026122516';

function reviewBody(overrides: Record<string, string> = {}) {
  const fields: Record<string, string> = {
    INDEPENDENT_REVIEW: 'PASS',
    schema: 'independent-review/v1',
    Issue: WORK_ISSUE,
    PR: `#${PR_NUMBER}`,
    'Head SHA': HEAD_SHA,
    'Executor-Session': EXECUTOR,
    'Reviewer-Session': REVIEWER,
    Findings: 'none',
    ...overrides,
  };
  return Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join('\n');
}

function posted(body: string, overrides: Record<string, unknown> = {}) {
  return {
    user: 'griff843',
    userType: 'User',
    body,
    app: null,
    createdAt: '2026-12-25T20:00:00Z',
    updatedAt: '2026-12-25T20:00:00Z',
    ...overrides,
  };
}

const entries = (...names: string[]) => names.map((filename) => ({ filename }));

function reviewCtx(overrides: Record<string, unknown> = {}) {
  return {
    issueId: WORK_ISSUE,
    tier: 'T2',
    prNumber: PR_NUMBER,
    headSha: HEAD_SHA,
    authorizedReviewers: REVIEWERS,
    changedFiles: [{ filename: 'apps/api/src/submission-service.ts' }] as Array<Record<string, string>>,
    commitMessages: [`fix: something\n\nClaude-Session: ${EXECUTOR}`],
    comments: [posted(reviewBody())],
    ...overrides,
  };
}

test('independent review: a PASS from another session on this exact head satisfies T2 and T3', () => {
  for (const tier of ['T2', 'T3']) {
    const decision = evaluateIndependentReview(reviewCtx({ tier }));
    assert.deepEqual(decision.errors, [], tier);
    assert.equal(decision.satisfied, true, tier);
    assert.equal(decision.basis, 'independent_review', tier);
  }
});

test('independent review: every incomplete, stale, forged or self-written review is refused', () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['no review', { comments: [] }, /No independent-review/],
    ['changes required', { comments: [posted(reviewBody({ INDEPENDENT_REVIEW: 'CHANGES_REQUIRED' }))] }, /CHANGES_REQUIRED/],
    ['older head', { comments: [posted(reviewBody({ 'Head SHA': OLD_HEAD_SHA }))] }, /Review the new head/],
    ['short sha', { comments: [posted(reviewBody({ 'Head SHA': HEAD_SHA.slice(0, 9) }))] }, /covers head/],
    ['another PR', { comments: [posted(reviewBody({ PR: '#1' }))] }, /names PR/],
    ['another issue', { comments: [posted(reviewBody({ Issue: 'WORK-1' }))] }, /names issue/],
    ['edited', { comments: [posted(reviewBody(), { updatedAt: '2026-12-25T21:00:00Z' })] }, /edited/],
    ['no findings', { comments: [posted(reviewBody({ Findings: '' }))] }, /Findings/],
    ['same session', { comments: [posted(reviewBody({ 'Reviewer-Session': EXECUTOR }))] }, /did the work/],
    ['no session', { comments: [posted(reviewBody({ 'Reviewer-Session': 'me' }))] }, /malformed/],
    [
      'reviewer wrote a commit',
      { commitMessages: [`a\n\nClaude-Session: ${EXECUTOR}`, `b\n\nClaude-Session: ${REVIEWER}`] },
      /wrote a commit/,
    ],
    ['commits unreadable', { commitMessages: null }, /could not be read in full/],
    ['files unreadable', { changedFiles: null }, /could not be read/],
    ['outsider', { comments: [posted(reviewBody(), { user: 'outsider' })] }, /No independent-review/],
    ['bot', { comments: [posted(reviewBody(), { userType: 'Bot' })] }, /No independent-review/],
    [
      'newer failing review',
      { comments: [posted(reviewBody()), posted(reviewBody({ INDEPENDENT_REVIEW: 'CHANGES_REQUIRED' }))] },
      /CHANGES_REQUIRED/,
    ],
    [
      'owner asked for changes',
      {
        comments: [
          posted(`PM_VERDICT: CHANGES_REQUIRED\nschema: pm-verdict/v1\nIssue: ${WORK_ISSUE}\nBounce: 1`),
          posted(reviewBody()),
        ],
      },
      /Only a newer PM verdict/,
    ],
  ];
  for (const [name, overrides, reason] of cases) {
    const decision = evaluateIndependentReview(reviewCtx(overrides));
    assert.equal(decision.satisfied, false, name);
    assert.match(decision.errors.join(' '), reason, name);
  }
});

test('independent review: an owner-reserved path always needs the owner, whatever the tier or review', () => {
  for (const file of [
    'supabase/migrations/20261225000000_x.sql',
    '.github/workflows/deploy.yml',
    'packages/contracts/src/promotion.ts',
    'apps/web/src/lib/site-config.ts',
    'CLAUDE.md',
    'scripts/ops/merge-gate-verdict.cjs',
    'scripts/ops/merge-approval.cjs',
    'docs/06_status/SOLE_OWNER_GOVERNANCE_RATIFICATION_2026-07-22.md',
    'scripts/ops/owner-reserved-paths.cjs',
  ]) {
    for (const tier of ['T1', 'T2', 'T3']) {
      const decision = evaluateIndependentReview(
        reviewCtx({ tier, changedFiles: entries('docs/readme.md', file) }),
      );
      assert.equal(decision.satisfied, false, `${tier} ${file}`);
      assert.equal(decision.ownerRequired, true, `${tier} ${file}`);
      assert.deepEqual(decision.reserved.map((entry: { path: string }) => entry.path), [file]);
    }
  }
});

test('independent review: only a T3 change to records or tests needs no review', () => {
  const files = ['docs/06_status/CURRENT_STATE.md', 'docs/mission/plan.md', `docs/06_status/lanes/${WORK_ISSUE}.json`, `docs/06_status/proof/${WORK_ISSUE}/evidence.json`, `.ops/work/${WORK_ISSUE}.md`, 'apps/api/src/a.test.ts'];
  const none = { comments: [], changedFiles: entries(...files) };
  assert.equal(evaluateIndependentReview(reviewCtx({ ...none, tier: 'T3' })).satisfied, true);
  assert.equal(evaluateIndependentReview(reviewCtx({ ...none, tier: 'T2' })).satisfied, false);
  assert.equal(
    evaluateIndependentReview(reviewCtx({ comments: [], tier: 'T3', changedFiles: entries(...files, 'apps/api/src/a.ts') })).satisfied,
    false,
  );
});

test('independent review: other comments are not mistaken for one', () => {
  assert.equal(parseIndependentReview(null), null);
  assert.equal(parseIndependentReview('I think INDEPENDENT_REVIEW: PASS'), null);
  assert.equal(parseIndependentReview('INDEPENDENT_REVIEW: PASS\nschema: other/v1'), null);
  assert.equal(parseIndependentReview(reviewBody())?.prNumber, PR_NUMBER);
});

test('owner approval: only a comment the owner typed on GitHub, left as posted', () => {
  const ctx = { prNumber: PR_NUMBER, headSha: HEAD_SHA, authorizedReviewers: REVIEWERS };
  const approval = (overrides = {}) => verdictRecord(approvedComment(), overrides);
  const refusal = verdictRecord(changesRequiredComment({ bounce: 1 }));
  const errors = (...records) => validateOwnerVerdicts(records, ctx).join(' ');

  assert.equal(errors(approval()), '');
  assert.match(errors(approval({ app: 'claude' })), /posted through the app "claude"/);
  assert.match(errors(approval({ app: undefined })), /posted through the app "unknown"/);
  assert.match(errors(approval({ updatedAt: '2026-07-18T00:00:00Z' })), /edited after posting/);
  assert.match(errors(approval({ updatedAt: undefined })), /edited after posting/);
  // An agent's approval changes nothing in either direction.
  assert.equal(errors(approval(), approval({ app: 'claude' })), '');
  assert.match(errors(refusal, approval({ app: 'claude' })), /CHANGES_REQUIRED/);
  // A refusal counts whoever posted it.
  assert.match(errors(approval(), { ...refusal, app: 'claude' }), /CHANGES_REQUIRED/);
});

test('merge decision: a later owner refusal outranks an approval and a passing review, at every tier', () => {
  const raw = (body: string, app: string | null = null) => ({
    user: { login: 'griff843', type: 'User' }, body, created_at: 'x', updated_at: 'x',
    performed_via_github_app: app ? { id: 1, slug: app } : null,
  });
  const approval = raw(approvedComment({ issue: WORK_ISSUE }));
  const refusal = raw(changesRequiredComment({ issue: WORK_ISSUE, bounce: 1 }));
  const review = (state: string) => ({ state, user: { login: 'griff843', type: 'User' } });
  const decide = (tier: string, file: string, comments: unknown[], reviews: unknown[] = []) =>
    evaluateMergeApproval({
      issueId: WORK_ISSUE, tier, prNumber: PR_NUMBER, headSha: HEAD_SHA, p0Required: false, authorizedReviewers: REVIEWERS,
      pull: { base: { ref: 'main' }, changed_files: 1, commits: 1 },
      files: entries(file), commits: [{ commit: { message: `x\n\nClaude-Session: ${EXECUTOR}` } }], comments, reviews,
    });
  for (const tier of ['T1', 'T2', 'T3']) {
    for (const file of ['apps/api/src/a.ts', 'apps/api/src/recap-service.ts']) {
      const name = `${tier} ${file}`;
      const before = [raw(reviewBody()), approval];
      const approved = decide(tier, file, before);
      assert.equal(approved.ownerVerdict.valid && !approved.ownerRefusal, true, `${name}: approved`);
      const vetoes: Array<[string, unknown[], unknown[]]> = [
        ['refused', [...before, refusal], []],
        ['refused through an app', [...before, raw(refusal.body, 'claude')], []],
        ['refused with a typo', [...before, raw('PM VERDICT: CHANGES REQUIRED')], []],
        ['changes requested on GitHub', before, [review('APPROVED'), review('CHANGES_REQUESTED')]],
        ['refused, then a new review passes', [...before, refusal, raw(reviewBody())], []],
        ['refused, then an agent approves', [...before, refusal, raw(approval.body, 'claude')], []],
      ];
      for (const [veto, comments, reviews] of vetoes) {
        const decision = decide(tier, file, comments, reviews);
        assert.equal(decision.satisfied, false, `${name}: ${veto}`);
        assert.ok(decision.ownerRefusal, `${name}: ${veto}`);
      }
      assert.equal(decide(tier, file, [...before, refusal, approval]).ownerRefusal, null, `${name}: approved again`);
    }
  }
});

test('independent review: T1 needs a registered reviewer app; the shared account is not one', () => {
  assert.equal(REVIEWER_APP_IDS.size, 0, 'registering an app is the owner\'s decision');
  const decide = (comments, reviewerAppIds = new Set([42])) =>
    evaluateIndependentReview(reviewCtx({ tier: 'T1', reviewerAppIds, comments }));
  const byApp = (appId, body = reviewBody()) =>
    posted(body, { user: 'unit-talk-reviewer[bot]', userType: 'Bot', app: 'unit-talk-reviewer', appId });

  assert.equal(decide([byApp(42)]).satisfied, true);
  assert.equal(decide([byApp(7)]).satisfied, false);
  assert.match(decide([posted(reviewBody())]).errors.join(' '), /registered reviewer app/);
  assert.equal(decide([posted(reviewBody())], new Set()).ownerRequired, true);
  // The app may review. It cannot speak as the owner, and its refusal counts.
  assert.equal(decide([byApp(42), byApp(42, reviewBody({ INDEPENDENT_REVIEW: 'CHANGES_REQUIRED' }))]).satisfied, false);
  const verdict = byApp(42, approvedComment({ issue: WORK_ISSUE }));
  assert.match(
    validateOwnerVerdicts([{ ...verdict, parsed: parseVerdict(verdict.body) }], { prNumber: PR_NUMBER, headSha: HEAD_SHA, authorizedReviewers: REVIEWERS }).join(' '),
    /requires a valid pm-verdict/,
  );
});

test('independent review: a malformed newer refusal blocks instead of leaving an older PASS standing', () => {
  for (const body of [
    'INDEPENDENT_REVIEW: FAIL\nschema: independent-review/v1',
    'INDEPENDENT_REVIEW: CHANGES REQUIRED\nschema: independent-review/v1',
    '**INDEPENDENT_REVIEW: CHANGES_REQUIRED**\nschema: independent-review/v1',
    '```\nINDEPENDENT_REVIEW: CHANGES_REQUIRED\n```',
    'Independent review: changes required',
    'INDEPENDENT_REVIEW_V1: CHANGES_REQUIRED',
    'PM  VERDICT: CHANGES REQUIRED',
    `INDEPENDENT_REVIEW: CHANGES_REQUIRED\nIssue: ${WORK_ISSUE}\nschema: independent-review/v1`,
    // No colon after the marker.
    'INDEPENDENT_REVIEW CHANGES_REQUIRED',
    'PM_VERDICT CHANGES_REQUIRED',
    `PM verdict for #${PR_NUMBER}: CHANGES_REQUIRED`,
    'Independent review of this head - FAILED',
    'PM verdict is not approved',
    'INDEPENDENT_REVIEW - DO NOT MERGE',
    'INDEPENDENT_REVIEW BLOCKING',
    'INDEPENDENT_REVIEW\nCHANGES_REQUIRED',
    'Independent review\n**Verdict: do not merge**',
    'PM_VERDICT: CHANGES_REQUIRED\nDo not merge',
    `PM_VERDICT: CHANGES_REQUIRED\nschema: pm-verdict/v1\nPR: ${PR_NUMBER}\nIssue: ${WORK_ISSUE}`,
  ]) {
    assert.equal(evaluateIndependentReview(reviewCtx({ comments: [posted(reviewBody()), posted(body)] })).satisfied, false, body);
  }
  // A later valid review clears a malformed one; talking about reviews is not one.
  assert.equal(
    evaluateIndependentReview(
      reviewCtx({ comments: [posted('INDEPENDENT_REVIEW: FAIL'), posted(reviewBody()), posted('Waiting for PM_VERDICT.'), posted('Independent review posted; merging now'), posted('Independent review done, nothing blocking'), posted('Independent review posted.\nNon-blocking findings only.')] }),
    ).satisfied,
    true,
  );
});

test('independent review: another session cannot pass a head that a reviewer refused', () => {
  const refusal = posted(reviewBody({ INDEPENDENT_REVIEW: 'CHANGES_REQUIRED' }));
  const other = 'https://claude.ai/code/session_01Another';
  const decide = (...comments: unknown[]) => evaluateIndependentReview(reviewCtx({ comments }));

  assert.match(decide(refusal, posted(reviewBody({ 'Reviewer-Session': other }))).errors.join(' '), /refused this same head/);
  assert.equal(decide(refusal, posted(reviewBody())).satisfied, true, 'the same reviewer may pass it');
  assert.equal(
    decide(refusal, posted(reviewBody({ INDEPENDENT_REVIEW: 'CHANGES_REQUIRED', 'Reviewer-Session': other })), posted(reviewBody({ 'Reviewer-Session': other }))).satisfied,
    false,
    'every session that refused must pass it',
  );
  const edited = posted(reviewBody(), { updatedAt: '2026-12-25T21:00:00Z' });
  assert.equal(decide(edited, posted(reviewBody({ 'Reviewer-Session': other }))).satisfied, false, 'an edited PASS may have been a refusal');
  const older = posted(reviewBody({ INDEPENDENT_REVIEW: 'CHANGES_REQUIRED', 'Head SHA': OLD_HEAD_SHA }));
  assert.equal(decide(older, posted(reviewBody({ 'Reviewer-Session': other }))).satisfied, true, 'the PR changed since');
});

test('independent review: P0 work and a declared bounce limit still need the owner', () => {
  assert.equal(evaluateIndependentReview(reviewCtx({ p0Required: true })).ownerRequired, true);
  const verdict = (state: string, extra: string) =>
    posted(`PM_VERDICT: ${state}\nschema: pm-verdict/v1\nIssue: ${WORK_ISSUE}\n${extra}`);
  const bounced = evaluateIndependentReview(
    reviewCtx({
      comments: [
        verdict('CHANGES_REQUIRED', 'Bounce: 3'),
        verdict('APPROVED', `PR: ${PR_NUMBER}\nHead SHA: ${HEAD_SHA}`),
        posted(reviewBody()),
      ],
    }),
  );
  assert.equal(bounced.satisfied, false);
  assert.match(bounced.errors.join(' '), /bounce limit/);
});

test('independent review: the executor must be named in a commit, and the reviewer in none, however written', () => {
  const cases: Array<[string, string[]]> = [
    ['no trailer', ['fix: x']],
    ['reviewer in brackets', [`x\n\nClaude-Session: ${EXECUTOR}`, `y\n\nClaude-Session: <${REVIEWER}>`]],
    ['reviewer with a slash', [`x\n\nClaude-Session: ${EXECUTOR}`, `y\n\n* Claude-Session: ${REVIEWER}/`]],
  ];
  for (const [name, commitMessages] of cases) {
    assert.equal(evaluateIndependentReview(reviewCtx({ commitMessages })).satisfied, false, name);
  }
});

test('independent review: docs that checks read are not exempt from a T3 review', () => {
  for (const file of [
    'docs/05_operations/r1-r5-rules.json',
    'docs/anything.json',
    'scripts/ci/ingestor-alert-wiring.test.ts',
    // Another lane's record can hold its P0 flag.
    'docs/06_status/lanes/WORK-1.json',
    'docs/06_status/proof/WORK-1/evidence.json',
    // Contracts and product documents, reserved or not.
    'docs/03_product/MEMBERSHIP_PRODUCT_CONTRACT.md',
    'docs/03_product/smart-form/intent.md',
    'docs/05_operations/RECAP_CONTRACT.md',
    'docs/02_architecture/contracts/new.md',
    'docs/new-policy.md',
    // Decision records, history and another lane's order.
    'docs/06_status/PROGRAM.md',
    'docs/archive/old.md',
    '.ops/work/WORK-1.md',
  ]) {
    assert.equal(
      evaluateIndependentReview(reviewCtx({ tier: 'T3', comments: [], changedFiles: entries(file) })).satisfied,
      false,
      file,
    );
  }
});
