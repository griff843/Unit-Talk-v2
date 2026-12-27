'use strict';

// WORK-2026122516: who may let a merge through. One decision, shared by merge-gate.yml, the merge
// wrapper and truth-check.
//
// CommonJS, and loaded by merge-gate.yml from the PR's BASE commit, for the reasons given in
// merge-gate-verdict.cjs. That is also why this module has to be on main before the workflow that
// needs it: a PR that adds both would be judged by a base that has neither.

// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded by actions/github-script, which has no ES module loader
const { parseVerdict, validateT1Verdicts, STALE_HEAD } = require('./merge-gate-verdict.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded by actions/github-script, which has no ES module loader
const { findOwnerReservedPaths } = require('./owner-reserved-paths.cjs');

const BOUNCE_LIMIT = 3;

/**
 * Why an APPROVED comment from the owner's account is not the owner's decision, or null.
 *
 * Agents post from the owner's account. GitHub records the app a comment came through, so an
 * approval written by a cloud session or the ChatGPT connector can be told from one typed on
 * GitHub. An edit is refused because GitHub does not say who made it. Missing fields refuse, so a
 * caller that forgets to pass them cannot let an approval through.
 *
 * It cannot see an agent that uses the owner's own token or browser: those look like the owner.
 */
function whyNotOwnersApproval({ app, createdAt, updatedAt }) {
  if (app !== null) return `was posted through the app "${app ?? 'unknown'}", not by the owner on GitHub`;
  if (!createdAt || updatedAt !== createdAt) return 'was edited after posting. Post a new one';
  return null;
}

/** The app GitHub says a comment was posted through: null for none, undefined when not reported. */
function postingApp(comment) {
  const app = comment.performed_via_github_app;
  return app ? (app.slug ?? String(app.id)) : app;
}

/**
 * validateT1Verdicts, counting only approvals the owner typed on GitHub.
 *
 * An approval posted through an app counts for nothing: it neither approves nor replaces the owner's
 * own refusal. A refusal counts whoever posted it. Same arguments and result as validateT1Verdicts;
 * each record also needs `app` and `updatedAt`.
 */
function validateOwnerVerdicts(verdicts, ctx) {
  const isAuthorized = (v) => v.userType !== 'Bot' && ctx.authorizedReviewers.has(v.user);
  const counted = verdicts.filter((v) => v.parsed.verdict !== 'APPROVED' || v.app === null);
  const latest = counted.filter(isAuthorized).at(-1) ?? verdicts.filter(isAuthorized).at(-1);
  const notOwners = latest?.parsed.verdict === 'APPROVED' ? whyNotOwnersApproval(latest) : null;
  if (!notOwners) return validateT1Verdicts(counted, ctx);
  const errors = [`The PM verdict ${notOwners}.`];
  Object.defineProperty(errors, 'codes', { value: [null], enumerable: false });
  return errors;
}

// GitHub Apps that may review T1 work, by numeric app id. Each must be an identity that the sessions
// writing the code cannot use: its key is held where they cannot read it.
//
// Empty until the owner registers one (docs/05_operations/policies/GITHUB_APP_MANIFESTS_PR1.md,
// App 2). While it is empty every T1 merge needs the owner, because a review posted from the shared
// account proves nothing about who wrote it (T1M_DELEGATION_FINAL_PM_DECISION.md, sections 7 and 8).
const REVIEWER_APP_IDS = new Set([]);

const SHA_RE = /^[0-9a-f]{40}$/i;
const SESSION_RE = /^(?:https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]+|codex:[A-Za-z0-9._-]{6,})$/;

/**
 * Parses an independent-review/v1 comment. Returns null unless the first two
 * lines match; a recognised comment with bad fields still parses, so that a
 * malformed newer review cannot leave an older PASS standing.
 */
function parseIndependentReview(body) {
  if (!body) return null;
  const lines = String(body).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const head = (lines[0] ?? '').match(/^INDEPENDENT_REVIEW:\s+(PASS|CHANGES_REQUIRED)$/);
  if (!head || lines[1] !== 'schema: independent-review/v1') return null;
  const field = (name) => {
    const prefix = `${name}:`;
    const hit = lines.find((l) => l.startsWith(prefix));
    return hit ? hit.slice(prefix.length).trim() : null;
  };
  const pr = (field('PR') ?? '').match(/^#?(\d+)$/);
  return {
    verdict: head[1],
    issueId: field('Issue'),
    prNumber: pr ? Number(pr[1]) : null,
    headSha: field('Head SHA'),
    executorSession: field('Executor-Session'),
    reviewerSession: field('Reviewer-Session'),
    findings: field('Findings'),
  };
}

/**
 * What a T3 change may merge without a review: tests, status documents and the
 * PR's own lane records. Another lane's record may hold its P0 flag. This lists
 * what is safe, not what is not: contracts, policies and product documents
 * instruct agents and capture decisions, so any document not named here needs a
 * review.
 */
function isReviewExemptPath(filePath, issueId) {
  const p = String(filePath).replaceAll('\\', '/');
  return (
    // Decision records and other work orders live beside these, so each is named.
    p === 'docs/06_status/CURRENT_STATE.md' ||
    p === 'docs/06_status/KNOWN_DEBT.md' ||
    p === `.ops/work/${issueId}.md` ||
    /^docs\/mission\/plan[\w-]*\.md$/.test(p) ||
    p === `docs/06_status/lanes/${issueId}.json` ||
    p === `.ops/sync/${issueId}.yml` ||
    p.startsWith(`docs/06_status/proof/${issueId}/`) ||
    /\.test\.(?:ts|tsx|mjs|cjs)$/.test(p)
  );
}

// Words that make a comment a refusal, however it is laid out.
const REFUSES =
  '(?:CHANGES?[\\s_-]*(?:REQUIRED|REQUESTED|NEEDED)|FAIL(?:ED|S)?|REJECT(?:ED|S)?|REFUSED?|BLOCK(?:ED|S)|' +
  '(?<!\\b(?:no|non|not|nothing|none)[\\s-]+)BLOCKING|NOT[\\s_-]+(?:APPROVED|PASS(?:ED)?)|DO[\\s_-]+NOT[\\s_-]+(?:MERGE|APPROVE))\\b';
const REFUSING_LINE = new RegExp(`^(?:(?:verdict|result|decision|status)\\W+)?${REFUSES}`, 'i');

/**
 * The latest decision of one kind among authorized comments: `parsed`, or
 * `malformed: true` when a newer comment opens like that decision but does not
 * parse. A refusal with a typo must never leave an older approval standing.
 */
function latestDecision(comments, marker, parse) {
  // A colon, or a word that refuses, separates a decision from prose such as
  // "Independent review posted".
  const name = `^${marker.replace('_', '[\\s_-]*')}`;
  const opensWithMarker = new RegExp(name, 'i');
  const opensLikeOne = new RegExp(
    `${name}(?:\\w*[\\s*_\`]*:|.*\\b${REFUSES})`,
    'i',
  );
  let latest = null;
  for (const comment of comments) {
    const parsed = parse(comment.body);
    if (parsed) {
      latest = { comment, parsed, malformed: false };
      continue;
    }
    const [firstLine, secondLine = ''] = String(comment.body ?? '')
      .split(/\r?\n/)
      .filter((line) => !/^\s*(?:```|~~~)/.test(line))
      .map((line) => line.replace(/^[^A-Za-z]+/, ''))
      .filter(Boolean);
    if (
      firstLine &&
      (opensLikeOne.test(firstLine) || (opensWithMarker.test(firstLine) && REFUSING_LINE.test(secondLine)))
    ) latest = { comment, parsed: null, malformed: true };
  }
  return latest;
}

/**
 * The refusal that stands between a PR and any merge, or null: a PM verdict that refuses, one that
 * cannot be read or was edited, or an open "Request changes" review by the owner.
 *
 * @param {object} ctx  authorizedReviewers, comments (as in evaluateIndependentReview), reviews
 */
function findOwnerRefusal(ctx) {
  const comments = ctx.comments.filter(
    (c) => c.userType !== 'Bot' && ctx.authorizedReviewers.has(c.user) &&
      (c.app === null || parseVerdict(c.body)?.verdict !== 'APPROVED'),
  );
  const latest = latestDecision(comments, 'PM_VERDICT', parseVerdict);
  if (latest?.malformed) return 'The latest PM verdict could not be read. Only a newer PM verdict clears it, not a review.';
  if (latest?.parsed.verdict === 'CHANGES_REQUIRED') {
    return 'The latest PM verdict is CHANGES_REQUIRED. Only a newer PM verdict clears it, not a review.';
  }
  // An edited approval may have been a refusal.
  if (latest && latest.comment.updatedAt !== latest.comment.createdAt) {
    return 'The latest PM verdict was edited after posting. Only a newer PM verdict clears it, not a review.';
  }
  const lastReview = (ctx.reviews ?? []).filter(
    (r) => r.user?.type !== 'Bot' && ctx.authorizedReviewers.has(r.user?.login) &&
      ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state),
  ).at(-1);
  return lastReview?.state === 'CHANGES_REQUESTED'
    ? 'The owner requested changes in a GitHub review that is still open.'
    : null;
}

/**
 * Decides whether a PR may merge without the owner.
 *
 * GitHub cannot tell the owner's comments from an agent's, because both post
 * from one account. What is checked is what can be: the review names this PR
 * and this exact head, was never edited, and comes from a session that wrote
 * none of the PR's commits.
 *
 * @param {object} ctx
 *   issueId, tier, prNumber, headSha, authorizedReviewers
 *   p0Required     true when the lane manifest, on main or at the head, puts this work under the P0 protocol
 *   changedFiles   GitHub's file entries ({ filename, previous_filename, patch })
 *                  or null when the list could not be read in full
 *   commitMessages string[] or null when the list could not be read in full
 *   comments       [{ user, userType, app, appId, body, createdAt, updatedAt }], oldest first
 *   reviewerAppIds the apps that may review T1 work; REVIEWER_APP_IDS unless a test says otherwise
 * @returns {{ satisfied: boolean, ownerRequired: boolean, basis: string|null,
 *             reserved: Array<{path: string, group: string, reason: string}>, errors: string[] }}
 */
function evaluateIndependentReview(ctx) {
  const refuse = (errors, extra = {}) => ({
    satisfied: false, ownerRequired: false, basis: null, reserved: [], errors, ...extra,
  });
  if (!Array.isArray(ctx.changedFiles) || ctx.changedFiles.length === 0) {
    return refuse(
      ['The full list of changed files could not be read, so the owner must approve this merge.'],
      { ownerRequired: true },
    );
  }
  const changedPaths = ctx.changedFiles.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));
  const reserved = findOwnerReservedPaths(ctx.changedFiles);
  if (reserved.length > 0) {
    return refuse(
      [`Owner approval is required: ${reserved.map((r) => `${r.path} (${r.reason})`).join('; ')}.`],
      { ownerRequired: true, reserved },
    );
  }

  if (ctx.p0Required) {
    return refuse(['P0 work always needs the owner\'s approval.'], { ownerRequired: true });
  }

  const authorized = ctx.comments.filter(
    (c) => c.userType !== 'Bot' && ctx.authorizedReviewers.has(c.user),
  );
  const refusal = findOwnerRefusal(ctx);
  if (refusal) return refuse([refusal], { ownerRequired: true });
  const bounces = authorized.map((c) => parseVerdict(c.body)?.bounce ?? 0);
  if (Math.max(0, ...bounces) >= BOUNCE_LIMIT) {
    return refuse(['The PM\'s bounce limit was reached on this PR. A review cannot clear it.'], { ownerRequired: true });
  }

  const reviewerAppIds = ctx.reviewerAppIds ?? REVIEWER_APP_IDS;
  // An app posts as a bot user, so its reviews are admitted by id and only as reviews.
  const isReviewerApp = (c) => c.userType === 'Bot' && reviewerAppIds.has(c.appId);
  if (ctx.tier === 'T1' && reviewerAppIds.size === 0) {
    return refuse(
      ['T1 needs the owner: no reviewer identity separate from the shared account is registered yet.'],
      { ownerRequired: true },
    );
  }
  const reviewComments = ctx.comments.filter((c) => authorized.includes(c) || isReviewerApp(c));
  const latest = latestDecision(reviewComments, 'INDEPENDENT_REVIEW', parseIndependentReview);
  if (latest?.malformed) {
    return refuse(['The latest independent review does not follow independent-review/v1. Post a valid one.']);
  }
  if (!latest) {
    if (ctx.tier === 'T3' && changedPaths.every((p) => isReviewExemptPath(p, ctx.issueId))) {
      return { satisfied: true, ownerRequired: false, basis: 't3_docs_or_tests', reserved, errors: [] };
    }
    return refuse(['No independent-review/v1 comment was found on this PR.']);
  }

  const { comment, parsed } = latest;
  const errors = [];
  const push = (message) => errors.push(`Independent review: ${message}`);
  if (parsed.verdict !== 'PASS') push(`the latest one is ${parsed.verdict}.`);
  if (ctx.tier === 'T1' && !isReviewerApp(comment)) {
    push('a T1 review must come from the registered reviewer app, not from the shared account.');
  }
  if (!comment.createdAt || comment.updatedAt !== comment.createdAt) {
    push('the comment was edited after posting. Post a new one.');
  }
  if ((parsed.issueId ?? '').toUpperCase() !== String(ctx.issueId ?? '').toUpperCase()) {
    push(`names issue "${parsed.issueId}", not ${ctx.issueId}.`);
  }
  if (parsed.prNumber !== ctx.prNumber) push(`names PR "${parsed.prNumber}", not #${ctx.prNumber}.`);
  if (!SHA_RE.test(parsed.headSha ?? '') || parsed.headSha.toLowerCase() !== ctx.headSha.toLowerCase()) {
    push(`covers head "${parsed.headSha}", but the PR is at ${ctx.headSha}. Review the new head.`);
  }
  if (!parsed.findings) push('"Findings:" is empty. Write what was found, or "none".');
  const reviewer = parsed.reviewerSession ?? '';
  // Asking another session until one passes is not a fix: each session that
  // refused this head must pass it. An edited PASS may have been a refusal.
  const lastByReviewer = new Map();
  for (const c of reviewComments) {
    const r = parseIndependentReview(c.body);
    if (r?.headSha?.toLowerCase() !== ctx.headSha.toLowerCase()) continue;
    lastByReviewer.set(r.reviewerSession, r.verdict === 'PASS' && c.updatedAt === c.createdAt);
  }
  for (const [session, passed] of lastByReviewer) {
    if (!passed && session !== reviewer) {
      push(`${session ?? 'an unnamed reviewer'} refused this same head. That reviewer must pass it, or the PR must change.`);
    }
  }
  const executor = parsed.executorSession ?? '';
  if (!SESSION_RE.test(reviewer)) push('"Reviewer-Session:" is missing or malformed.');
  if (!SESSION_RE.test(executor)) push('"Executor-Session:" is missing or malformed.');
  if (reviewer && reviewer === executor) push('the reviewer is the session that did the work.');
  if (!Array.isArray(ctx.commitMessages) || ctx.commitMessages.length === 0) {
    push('the PR\'s commits could not be read in full, so its authors are unknown.');
  } else {
    // The executor must own up to the commits, or "someone else" means nothing.
    const mentions = (session) => {
      const id = session.replace(/^.*\//, '').replace(/^codex:/, '');
      const word = new RegExp(`(?<![A-Za-z0-9_-])${id.replace(/[.]/g, '\\.')}(?![A-Za-z0-9_-])`);
      return ctx.commitMessages.some((message) => word.test(String(message)));
    };
    if (SESSION_RE.test(executor) && !mentions(executor)) {
      push('"Executor-Session:" is not named in any commit of this PR.');
    }
    if (SESSION_RE.test(reviewer) && mentions(reviewer)) push('the reviewer\'s session wrote a commit in this PR.');
  }
  return errors.length > 0
    ? refuse(errors)
    : { satisfied: true, ownerRequired: false, basis: 'independent_review', reserved, errors: [] };
}

/**
 * The one merge decision, shared by merge-gate.yml, the merge wrapper and
 * truth-check. Takes GitHub's raw answers so that no caller can prepare them
 * differently.
 *
 * T1 without a review is returned unsatisfied: its owner path (verdict, carry-forward)
 * belongs to the callers that already implement it. They must also refuse on `ownerRefusal`,
 * and read `ownerVerdict` rather than judging the comments again.
 *
 * @param {object} ctx
 *   issueId, tier, prNumber, headSha, p0Required, authorizedReviewers
 *   pull      { base: { ref }, changed_files, commits }
 *   files, commits, comments, reviews   GitHub's complete lists, oldest first
 */
function evaluateMergeApproval(ctx) {
  if (ctx.pull.base?.ref !== 'main') {
    return {
      satisfied: false,
      ownerRequired: true,
      basis: null,
      reserved: [],
      ownerRefusal: null,
      ownerVerdict: { valid: false, onlyStale: false },
      errors: [`This PR targets "${ctx.pull.base?.ref}", not main, so what it would merge cannot be judged.`],
    };
  }
  const comments = ctx.comments.map((c) => ({
    user: c.user?.login, userType: c.user?.type, app: postingApp(c), appId: c.performed_via_github_app?.id,
    body: c.body, createdAt: c.created_at, updatedAt: c.updated_at,
  }));
  // GitHub cuts long lists short without saying so. A list whose length is not
  // the PR's own count is treated as unreadable.
  const review = evaluateIndependentReview({
    issueId: ctx.issueId,
    tier: ctx.tier,
    prNumber: ctx.prNumber,
    headSha: ctx.headSha,
    p0Required: ctx.p0Required,
    authorizedReviewers: ctx.authorizedReviewers,
    reviewerAppIds: ctx.reviewerAppIds,
    comments,
    reviews: ctx.reviews,
    changedFiles: ctx.files.length === ctx.pull.changed_files ? ctx.files : null,
    commitMessages: ctx.commits.length === ctx.pull.commits ? ctx.commits.map((c) => c.commit.message) : null,
  });
  const ownerRefusal = findOwnerRefusal({ authorizedReviewers: ctx.authorizedReviewers, comments, reviews: ctx.reviews });
  const verdictErrors = validateOwnerVerdicts(
    comments.map((c) => ({ ...c, parsed: parseVerdict(c.body) })).filter((v) => v.parsed !== null),
    ctx,
  );
  const decision = {
    ...review,
    ownerRefusal,
    ownerVerdict: {
      valid: verdictErrors.length === 0,
      onlyStale: verdictErrors.length > 0 && verdictErrors.codes.every((code) => code === STALE_HEAD),
    },
  };
  if (ownerRefusal) {
    return {
      ...decision, satisfied: false, ownerRequired: true, basis: null,
      errors: [...new Set([...review.errors, ownerRefusal])],
    };
  }
  if (review.satisfied || ctx.tier === 'T1') return decision;
  // Only the comment approves. GitHub does not report which app posted a review, so an approving
  // review cannot be told from an agent's.
  if (verdictErrors.length === 0) {
    return { ...decision, satisfied: true, basis: 'owner_approval', errors: [] };
  }
  return { ...decision, errors: [...review.errors, ...verdictErrors.map((e) => `Owner approval: ${e.replace(/^T1 /, '')}`)] };
}

module.exports = {
  parseVerdict,
  STALE_HEAD,
  REVIEWER_APP_IDS,
  postingApp,
  whyNotOwnersApproval,
  validateOwnerVerdicts,
  findOwnerRefusal,
  parseIndependentReview,
  evaluateIndependentReview,
  evaluateMergeApproval,
};
