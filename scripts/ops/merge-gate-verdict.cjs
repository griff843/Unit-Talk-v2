'use strict';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded by actions/github-script, which has no ES module loader
const { findOwnerReservedPaths } = require('./owner-reserved-paths.cjs');

// UTV2-1543: pure T1 pm-verdict/v1 parsing and validation logic.
//
// CommonJS (not TypeScript) so merge-gate.yml's actions/github-script step
// can `require()` this file directly from the checked-out workspace without
// a build step -- github-script runs plain Node, not tsx. Keeping this out
// of the workflow YAML means the parsing/validation rules are covered by
// scripts/ops/merge-gate-verdict.test.ts instead of only exercised live.

/**
 * Parses a pm-verdict/v1 comment body. Returns null if the first three
 * required lines (PM_VERDICT, schema, Issue) don't match -- matching the
 * existing "silently ignored" behavior documented in
 * docs/05_operations/schemas/pm-verdict-v1.md for schema mismatches.
 *
 * PR: and Head SHA: are looked up anywhere in the remaining lines (not a
 * fixed position), since real verdict comments include free-form scope-of-
 * approval text between the header fields.
 *
 * UTV2-1926: `bounce` carries the canonical `Bounce:` field, which
 * docs/05_operations/schemas/pm-verdict-v1.md validation rule 6 REQUIRES on a
 * CHANGES_REQUIRED verdict and requires to be numeric. It is `null` when the
 * field is absent, non-numeric, negative, or otherwise malformed -- i.e. when
 * the comment is not a valid bounce declaration under the schema. Parsing
 * still succeeds in that case, because an invalid CHANGES_REQUIRED must keep
 * BLOCKING via the latest-verdict rule; what it must not do is contribute to
 * the bounce limit. Refusing to parse it here would turn a PM refusal into a
 * silent pass, which is the opposite failure.
 */
function parseVerdict(body) {
  if (!body) return null;
  const normalized = body.replace(/\\n/g, '\n');
  const lines = normalized.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) return null;

  const verdictMatch = lines[0].replace(/^\$/, '').match(/^PM_VERDICT:\s+(APPROVED|CHANGES_REQUIRED)$/i);
  if (!verdictMatch) return null;
  if (lines[1] !== 'schema: pm-verdict/v1') return null;
  const issueMatch = lines[2].match(/^Issue:\s+((?:UTV2|UNI|WORK)-\d+)$/i);
  if (!issueMatch) return null;

  const field = (name) => {
    const re = new RegExp('^' + name + ':\\s+(.+)$', 'i');
    const hit = lines.find((l) => re.test(l));
    return hit ? hit.replace(re, '$1').trim() : null;
  };

  const prField = field('PR');
  const prMatch = prField ? prField.match(/#?(\d+)/) : null;
  const prNumber = prMatch ? Number(prMatch[1]) : null;
  const headSha = field('Head SHA');

  // UTV2-1926: the whole field must be a non-negative integer. `Bounce: 2 of
  // 3`, `Bounce: two`, `Bounce: -1` and `Bounce:` are all malformed, and a
  // malformed declaration is not a bounce.
  const bounceField = field('Bounce');
  const bounceIsNumeric = typeof bounceField === 'string' && /^\d+$/.test(bounceField);
  const bounce = bounceIsNumeric ? Number(bounceField) : null;

  return {
    verdict: verdictMatch[1].toUpperCase(),
    issueId: issueMatch[1],
    prNumber: Number.isFinite(prNumber) ? prNumber : null,
    headSha: headSha || null,
    bounce: Number.isInteger(bounce) ? bounce : null,
  };
}

/**
 * Validates the T1 pm-verdict/v1 gate against live PR context. Returns an
 * array of error strings; empty means the gate passes.
 *
 * @param {Array<{user: string|null, userType: string|null, parsed: object, createdAt: string}>} verdicts
 *   Already-parsed verdict records (parseVerdict result attached), in
 *   ascending creation-time order -- the caller filters out non-matching
 *   comments (parsed === null) before calling this.
 * @param {{prNumber: number, headSha: string, authorizedReviewers: Set<string>}} ctx
 */
function validateT1Verdicts(verdicts, ctx) {
  const errors = [];
  const codes = [];
  const push = (message, code = null) => {
    errors[errors.length] = message;
    codes[codes.length] = code;
  };
  const finish = () => {
    if (errors.length !== codes.length) {
      throw new Error(
        `validateT1Verdicts: ${errors.length} errors but ${codes.length} codes; refusing desynchronised evidence`,
      );
    }
    Object.defineProperty(errors, 'codes', { value: codes, enumerable: false });
    return errors;
  };

  if (verdicts.length === 0) {
    push('T1 requires a valid pm-verdict/v1 comment. PM must post a structured verdict.');
    return finish();
  }

  // UTV2-1554: authorization filtering happens BEFORE latest-verdict
  // selection, not after. Any GitHub user can post a comment that
  // structurally parses as a pm-verdict/v1 verdict -- CODEOWNERS membership
  // is what makes it count, not comment recency. An unauthorized or
  // bot-authored comment must never be treated as "the latest verdict" in
  // either direction: it must not block a valid owner APPROVED, and it must
  // not supersede a valid owner CHANGES_REQUIRED.
  const isAuthorized = (v) => v.userType !== 'Bot' && ctx.authorizedReviewers.has(v.user);
  const authorized = verdicts.filter(isAuthorized);

  if (authorized.length === 0) {
    // No authorized verdict exists. Report why the most recent raw comment
    // doesn't count (preserves prior single-comment diagnostics), then fail
    // closed exactly as the no-comments-at-all case above.
    const rawLatest = verdicts[verdicts.length - 1];
    if (rawLatest.userType === 'Bot') {
      push(
        `PM verdict from bot account "${rawLatest.user}" is not authorized. Must be a human CODEOWNERS member.`,
      );
    } else {
      push(
        `PM verdict author "${rawLatest.user}" is not in CODEOWNERS. Authorized: ${[...ctx.authorizedReviewers].join(', ')}.`,
      );
    }
    push('T1 requires a valid pm-verdict/v1 comment. PM must post a structured verdict.');
    return finish();
  }

  const latest = authorized[authorized.length - 1];

  if (latest.parsed.verdict !== 'APPROVED') {
    push(`Most recent PM verdict is "${latest.parsed.verdict}", not "APPROVED".`);
  } else {
    // PR/head-SHA freshness only gates verdicts intended to approve the
    // merge -- a CHANGES_REQUIRED verdict already blocks above regardless.
    if (!latest.parsed.prNumber) {
      push('T1 pm-verdict/v1 comment is missing a "PR:" field. PM must bind the verdict to this exact PR.');
    } else if (latest.parsed.prNumber !== ctx.prNumber) {
      push(`PM verdict PR mismatch: comment declares PR #${latest.parsed.prNumber}, actual is #${ctx.prNumber}.`);
    }

    if (!latest.parsed.headSha) {
      push(
        'T1 pm-verdict/v1 comment is missing a "Head SHA:" field. PM must bind approval to the exact reviewed head.',
      );
    } else if (latest.parsed.headSha.toLowerCase() !== ctx.headSha.toLowerCase()) {
      push(
        `PM verdict is stale: comment approved head SHA "${latest.parsed.headSha}", current PR head is "${ctx.headSha}". A fresh verdict bound to the new head is required.`,
        STALE_HEAD,
      );
    }
  }

  // Bounce limit check.
  //
  // Two independent rules, and conflating them was UTV2-1926:
  //
  //   1. TRUST. Only authorized verdicts are considered at all. Otherwise an
  //      unauthorized commenter could spam CHANGES_REQUIRED-shaped comments to
  //      force a false bounce-limit trip -- the same trust boundary as above.
  //   2. SCHEMA. Bounce state is whatever the PM DECLARED in the canonical
  //      `Bounce:` field, never the lifetime count of CHANGES_REQUIRED-shaped
  //      comments. docs/05_operations/schemas/pm-verdict-v1.md makes that field
  //      required and numeric on a CHANGES_REQUIRED verdict (validation rule 6)
  //      and makes bounce 3 the trigger for Failed / PM triage. A comment with
  //      no `Bounce:` field, or a malformed one, is not a valid bounce
  //      declaration and contributes nothing here.
  //
  // The counting implementation this replaces made a PR unmergeable on ANY
  // verdict once three CHANGES_REQUIRED-shaped comments existed, because the
  // check runs unconditionally -- a later APPROVED clears the latest-verdict
  // error and leaves this one standing. On #1592 three such comments existed
  // and none carried a Bounce field at all.
  //
  // MAX, not latest: a PM who later posts `Bounce: 1` on a PR already at
  // bounce 3 must not thereby reset the freeze. The freeze is a ratchet.
  //
  // An invalid CHANGES_REQUIRED still BLOCKS -- via the latest-verdict rule
  // above, which this does not touch. Excluding it here narrows the freeze,
  // never the refusal.
  const changesRequested = authorized.filter((v) => v.parsed.verdict === 'CHANGES_REQUIRED');
  const declaredBounces = changesRequested
    .map((v) => v.parsed.bounce)
    .filter((n) => Number.isInteger(n) && n >= 1);
  const bounceState = declaredBounces.length > 0 ? Math.max(...declaredBounces) : 0;
  if (bounceState >= BOUNCE_LIMIT) {
    push(
      `Bounce limit exceeded (PM declared Bounce: ${bounceState}). Issue should be moved to Failed for PM triage.`,
    );
  }

  return finish();
}

const STALE_HEAD = 'stale_head';
const BOUNCE_LIMIT = 3;

// ── WORK-2026122516: independent review ─────────────────────────────────────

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
    // Prose only: other files in these directories are read by checks.
    /^(?:docs\/(?:06_status|audits|archive)|\.ops)\/.*\.md$/.test(p) ||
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
 *   comments       [{ user, userType, body, createdAt, updatedAt }], oldest first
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
  const ownerVerdict = latestDecision(authorized, 'PM_VERDICT', parseVerdict);
  if (ownerVerdict && (ownerVerdict.malformed || ownerVerdict.parsed.verdict === 'CHANGES_REQUIRED')) {
    return refuse(
      [
        `The latest PM verdict ${ownerVerdict.malformed ? 'could not be read' : 'is CHANGES_REQUIRED'}. ` +
          'Only a newer PM verdict clears it, not a review.',
      ],
      { ownerRequired: true },
    );
  }
  const bounces = authorized.map((c) => parseVerdict(c.body)?.bounce ?? 0);
  if (Math.max(0, ...bounces) >= BOUNCE_LIMIT) {
    return refuse(['The PM\'s bounce limit was reached on this PR. A review cannot clear it.'], { ownerRequired: true });
  }

  const latest = latestDecision(authorized, 'INDEPENDENT_REVIEW', parseIndependentReview);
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
  for (const c of authorized) {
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
 * Owner approval by GitHub review: the owner's latest decisive review approves
 * this exact head. Any other account's approval counts for nothing; the
 * repository is public, so anyone can submit one.
 */
function hasOwnerReviewApproval(reviews, ctx) {
  const latest = new Map();
  for (const r of reviews) {
    if (r.user?.type === 'Bot' || !ctx.authorizedReviewers.has(r.user?.login)) continue;
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) latest.set(r.user.login, r);
  }
  const decisive = [...latest.values()].filter((r) => r.state !== 'DISMISSED');
  return (
    decisive.some((r) => r.state === 'APPROVED' && r.commit_id === ctx.headSha) &&
    decisive.every((r) => r.state === 'APPROVED')
  );
}

/**
 * The one merge decision, shared by merge-gate.yml, the merge wrapper and
 * truth-check. Takes GitHub's raw answers so that no caller can prepare them
 * differently.
 *
 * T1 without a review is returned unsatisfied: its owner path (label, verdict,
 * carry-forward) belongs to the callers that already implement it.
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
      errors: [`This PR targets "${ctx.pull.base?.ref}", not main, so what it would merge cannot be judged.`],
    };
  }
  const comments = ctx.comments.map((c) => ({
    user: c.user?.login, userType: c.user?.type, body: c.body, createdAt: c.created_at, updatedAt: c.updated_at,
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
    comments,
    changedFiles: ctx.files.length === ctx.pull.changed_files ? ctx.files : null,
    commitMessages: ctx.commits.length === ctx.pull.commits ? ctx.commits.map((c) => c.commit.message) : null,
  });
  const ownerReviews = ctx.reviews.filter(
    (r) => r.user?.type !== 'Bot' && ctx.authorizedReviewers.has(r.user?.login) &&
      ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state),
  );
  if (ownerReviews.at(-1)?.state === 'CHANGES_REQUESTED') {
    return {
      ...review, satisfied: false, ownerRequired: true, basis: null,
      errors: [...review.errors, 'The owner requested changes in a GitHub review that is still open.'],
    };
  }
  if (review.satisfied || ctx.tier === 'T1') return review;

  const verdicts = comments
    .map((c) => ({ ...c, parsed: parseVerdict(c.body) }))
    .filter((v) => v.parsed !== null);
  const verdictErrors = validateT1Verdicts(verdicts, ctx);
  const authorized = comments.filter((c) => c.userType !== 'Bot' && ctx.authorizedReviewers.has(c.user));
  const latest = latestDecision(authorized, 'PM_VERDICT', parseVerdict);
  const approvedByVerdict = verdictErrors.length === 0 && !latest?.malformed;
  const refused = latest?.malformed || latest?.parsed?.verdict === 'CHANGES_REQUIRED';
  if (approvedByVerdict || (!refused && hasOwnerReviewApproval(ctx.reviews, ctx))) {
    return { ...review, satisfied: true, basis: 'owner_approval', errors: [] };
  }
  return { ...review, errors: [...review.errors, ...verdictErrors.map((e) => `Owner approval: ${e.replace(/^T1 /, '')}`)] };
}

module.exports = {
  evaluateMergeApproval,
  parseVerdict,
  validateT1Verdicts,
  STALE_HEAD,
  parseIndependentReview,
  evaluateIndependentReview,
  hasOwnerReviewApproval,
};
