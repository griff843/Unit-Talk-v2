# Schema: independent-review/v1

> A separate session's review of one exact PR head. It lets a PR merge without the owner when the PR touches no
> owner-reserved path. Validated by `.github/workflows/merge-gate.yml` through `scripts/ops/merge-gate-verdict.cjs`,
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
   replaces it. (An owner-approved T1 merge ignores malformed comments, as before.)
2. `Issue`, `PR` and `Head SHA` match the PR's lane, number and current head. A push needs a new review.
3. The comment was posted by an account in the gate's authorized set, is not from a bot, and was never edited.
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
  delivery target, a change to how picks are sent (`apps/worker/src/distribution-worker.ts`, `runner.ts`) or to how
  production is built and deployed (`docker-compose.prod.yml`, `Dockerfile`, `deploy/`), a script that edits production rows, or a workspace package that a scheduled production workflow
  imports (`packages/config`, `contracts`, `db`, `domain` and `observability` today).
- Check that no test was removed from `package.json`.
- For a live database test added to `docs/05_operations/db-writer-classification.json`, read the test: it must refuse to
  run against production and clean up what it writes.
- Do not fix the change. A session that writes a commit in the PR can no longer review it.

## What this does not prove

Every session, and the owner, posts from one GitHub account. The gate can check what a review says and that its
session wrote none of the commits. It cannot prove which session, or which person, posted it. A dishonest or careless
agent could post a false review, delete a refusal, or leave the reviewer's own commits unmarked. Such a session could
also post as the owner; that was already true before this schema. The limits on the damage are the reserved paths, the required checks and the owner's
approval of every deployment. A separate reviewer account would close the gap.
