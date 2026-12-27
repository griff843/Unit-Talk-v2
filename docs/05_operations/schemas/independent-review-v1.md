# Schema: independent-review/v1

> A separate session's review of one exact PR head. It lets a PR merge without the owner when the PR touches no
> owner-reserved path. Validated by `.github/workflows/merge-gate.yml` through `scripts/ops/merge-approval.cjs`,
> and again by `ops:merge-wrapper` at every tier and by `ops:truth-check` for T1.

## Format

```
INDEPENDENT_REVIEW: PASS
schema: independent-review/v1
Issue: WORK-##########
PR: #NNN
Head SHA: <40-char sha>
Executor-Session: https://claude.ai/code/session_...
Reviewer-Session: https://claude.ai/code/session_...
Findings: none, or what was found and why it does not block
```

`INDEPENDENT_REVIEW: CHANGES_REQUIRED` refuses the merge until a newer review passes. A Codex session is written
`codex:<session id>`.

## Validation rules

1. The first two lines are exactly as shown. The latest review on the PR is the one that counts. A newer comment that
   opens like a review or a PM verdict but does not follow the schema, with or without the colon, stops a review-based merge until a valid one
   replaces it. An owner's verdict that cannot be read also stops an owner-approved merge.
2. `Issue`, `PR` and `Head SHA` match the PR's lane, number and current head. A push needs a new review.
3. The comment was posted by an account in the gate's authorized set, is not from a bot, and was never edited. A registered
   reviewer app (`REVIEWER_APP_IDS` in `merge-approval.cjs`) may post one too. **For T1 only such an app may.** The set is
   empty today, so no review passes a T1 PR yet.
4. The executor's session is named in at least one commit (`Claude-Session:` or `Codex-Session:`). The reviewer's session is
   not the executor's and is named in none.
5. `Findings:` is not empty. Every session that returned `CHANGES_REQUIRED` on a head must pass that head itself, or the
   PR must change; another session can review the next head.
6. A review never overrides the owner: an outstanding `PM_VERDICT: CHANGES_REQUIRED`, an open GitHub "Request changes", or
   a declared bounce limit still blocks.
7. A review is not accepted for a PR that touches a path in `scripts/ops/owner-reserved-paths.cjs`, is under the P0
   protocol, or targets a branch other than `main`, or when the full list of changed files or commits cannot be read.

## What the reviewer does

- Read the whole diff against the work order, and run or check the tests that cover it.
- Name each risk listed in `DELEGATION_POLICY.md` "Always name in the review" that applies, and say it was checked.
- Look for what the path list cannot see, and return CHANGES_REQUIRED if any of it lacks the owner's approval: a new
  delivery target, a script that edits production rows, or a workflow that starts to run
  production code by a route the path list does not follow.
- Check that no test was removed from `package.json`.
- For a live database test added to `docs/05_operations/db-writer-classification.json`, read the test: it must refuse to
  run against production and clean up what it writes.
- Do not fix the change. A session that writes a commit in the PR can no longer review it.

## Cost

A review names one exact head, so a sync with main needs a new one. The merge train does not carry a review over and will
refuse such a PR until it has one: sync first, then ask for the review, then merge.

## What this does not prove

Every session, and the owner, posts from one GitHub account. The gate can check what a review says and that its
session wrote none of the commits. It cannot prove which session, or which person, posted it. A dishonest or careless
agent could post a false review, delete a refusal, or leave the reviewer's own commits unmarked. Such a session could
also post as the owner with the owner's own token or browser; an approval posted through an app is refused. The limits on the damage are the reserved paths, the required checks and the owner's
approval of every deployment. That is why a T1 review needs a registered reviewer app, whose key the
working sessions cannot read. `T1M_DELEGATION_FINAL_PM_DECISION.md` sections 7 and 8 ask for the same.
