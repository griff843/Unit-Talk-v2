---
name: branch-hygiene
description: Keep Unit Talk branch, worktree, and staging state clean. Use when splitting mixed work, staging coherent slices, merging finished branches, or pruning stale Codex branches safely.
category: governance
owner: codex
trigger: Splitting mixed work, staging coherent slices, merging finished branches, or pruning stale Codex branches.
---

# Branch Hygiene

Use this when repo state is mixed or when finishing a task.

## Core habits

- one task per branch
- stage only that task's files
- verify before commit when feasible
- keep `main` clean and synced
- never delete active worktree branches blindly

## Safe workflow

1. Inspect:
```bash
git status --short
git diff --stat
```
2. Isolate a slice:
```bash
git add <intended files>
git diff --cached --name-only
```
3. Commit on the task's own branch.
4. After merge, remove your worktree as `AGENTS.md` says. GitHub squashes merges, so a merged branch still looks unmerged to `git branch --merged`: check the pull request instead.

## Never do

- `git reset --hard`
- broad cleanup without a branch/worktree audit
- deleting branches with attached worktrees unless explicitly intended

- `git worktree prune`, or `--force` on `git worktree remove`
