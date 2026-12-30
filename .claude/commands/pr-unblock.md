---
description: "Use when a PR is red, blocked or stalled and the refusing check is not obvious."
---

# /pr-unblock

Find out what refuses the merge before changing anything. The rules are in the "Merging" section of `CLAUDE.md`.

`main` needs two checks on the pull request's latest commit, `verify` and `independent-review`, a branch that is up to date with `main`, and every comment thread resolved. Anything else that is red does not block the merge. Still read it: it may be right.

Confirm from GitHub, not from this file:

```bash
gh api repos/:owner/:repo/rules/branches/main --jq '.[] | select(.type=="required_status_checks") | .parameters'
gh api repos/:owner/:repo/pulls/<number> --jq '[.head.sha, .draft, .mergeable_state]'
gh api "repos/:owner/:repo/commits/<head sha>/check-runs?per_page=100" --jq '.check_runs[] | [.name, .status, .conclusion] | @tsv'
```

## Match the symptom

| What you see | What to do |
| --- | --- |
| `independent-review` never appeared | Nobody asked. Comment `@codex review`. A push needs a new request |
| It is red with findings | Fix them and ask again. Resolving a comment does not clear it. If a finding is wrong, explain it to Griff |
| It waits for Griff | The change touches a path in `.github/CODEOWNERS`. Give Griff the full commit id. Never post `/approve` without their yes to that exact commit |
| Both checks are green but the merge is refused | The branch is behind `main`, a comment thread is open, or the pull request is a draft |
| `mergeable_state` says `unstable` | A check that isn't required is red or running. The merge is still possible |
| `verify` failed on `pnpm audit --prod` | A new advisory hits every pull request. Fix it in its own pull request with an override in `pnpm-workspace.yaml` (pnpm ignores overrides in `package.json` here) |
| `verify` failed, tests pass locally | Check that you ran `pnpm exec tsx`, not a global `tsx`, and that you tested the same commit |

**Rerun the whole run, never one job and never only the failed jobs.** `verify` uses files that the database jobs of the same attempt produce. Alone, it fails for lack of them or tests nothing.

After any push, both checks start again. Let `verify` finish, then ask for the review.

Never bypass a check, weaken a test to get green, or push an empty commit to restart one.
