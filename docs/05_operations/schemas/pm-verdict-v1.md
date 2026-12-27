# Schema: pm-verdict/v1

> Comment schema for PM review verdicts. Posted on PRs by authorized human PM.
> Validated by `.github/workflows/merge-gate.yml`.
> Spec: `docs/05_operations/GOVERNED_LOOP_SPEC.md` section 2C.

## Format: APPROVED

```
PM_VERDICT: APPROVED
schema: pm-verdict/v1
Issue: UTV2-###
PR: NNN
Head SHA: <exact 40-char SHA of the reviewed PR head>

Checks:
- [x] Scope aligned with issue
- [x] Acceptance criteria met
- [x] CI green on head SHA
- [x] Proof artifacts present and SHA-bound
- [x] No governance drift
- [x] No out-of-scope changes
```

`PR:` and `Head SHA:` are **required for every tier** (T1 since UTV2-1543, all tiers since WORK-2026122516). An APPROVED
verdict binds the PM's review to one exact, immutable head. `PR:` and
`Head SHA:` may appear anywhere after the `Issue:` line, not only
immediately following it.

## Format: CHANGES_REQUIRED

```
PM_VERDICT: CHANGES_REQUIRED
schema: pm-verdict/v1
Issue: UTV2-###
Bounce: 1 | 2

Required Changes:
1. <specific, actionable change with file path>
2. <specific, actionable change with file path>

Next Steps:
1. <concrete action>
2. Re-post executor result when fixed
```

## When it is needed

When a PR touches a path in `scripts/ops/owner-reserved-paths.cjs`, and for every T1 PR until a reviewer app is registered. It is the
whole approval: no label or GitHub review is needed or read. Other PRs may merge on an
`independent-review/v1` PASS instead (`independent-review-v1.md`). Only the owner posts a verdict; an agent
never does, even after the owner says yes in chat.

## One comment for the scope override too

When the PR also changes files outside its lane's `file_scope_lock`, add the paths to the same comment, one per line, and the
file scope check reads it as a `scope-override/v1` for that head:

```
Paths:
- path/one.ts
- path/two/**
```

A verdict without `Paths:` grants none.

## Validation Rules

1. Line 1 must match `PM_VERDICT: (APPROVED|CHANGES_REQUIRED)`
2. Line 2 must be exactly `schema: pm-verdict/v1`
3. `Issue:` must match `(UTV2|UNI|WORK)-\d+`
4. Author must be in `.github/CODEOWNERS` (currently: `griff843`)
5. Author must NOT be a bot account
5a. An APPROVED verdict must be typed on GitHub. One posted through an app (GitHub's `performed_via_github_app`) approves
   nothing and does not replace an earlier refusal. A refusal counts whoever posted it
5b. An APPROVED verdict must not be edited after posting. Post a new one instead
5c. A comment that opens like a verdict but does not follow this schema, or an open GitHub "Request changes" by the owner,
   blocks the merge until a newer valid verdict, or the withdrawal of that review
6. If `CHANGES_REQUIRED`: `Bounce:` field required with numeric value
7. If the **latest** verdict on the PR is `APPROVED`:
   `PR:` must be present and equal the evaluated PR number; `Head SHA:`
   must be present and equal the PR's current head SHA exactly. A verdict
   approved before a rebase, push, or any other head change no longer
   satisfies the gate — no content-based inference (e.g. "the diff didn't
   actually change") exempts this; a fresh verdict bound to the new head
   is always required. `CHANGES_REQUIRED` verdicts are not subject to this
   check (they already block merge on their own).

## Authorization

Only comments from CODEOWNERS members are valid verdicts. Bot-generated verdicts, comments from unknown users, and comments with schema mismatches are silently ignored by the merge gate.

## What this does not prove

Agents work from the owner's GitHub account. Rule 5a catches a cloud session or a connector. It cannot catch an agent that uses
the owner's own token or signed-in browser: GitHub reports those exactly like the owner's typing. Only separate identities for
agents close that.

## Bounce Limit

Maximum 2 bounces (CHANGES_REQUIRED cycles). On bounce 3, the issue moves to `Failed` with labels `needs-reframe` + `pm-triage`. PM must re-scope, close, or reassign.
