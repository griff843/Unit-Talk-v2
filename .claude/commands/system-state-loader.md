---
description: "Use after a restart or lost context, when you need to know what is merged, in progress and live before acting."
---

# /system-state-loader

Read the current state. Never assume it from memory.

1. Your own work: `git status --short --branch`, then `git fetch origin main` and `git log --oneline HEAD..origin/main`.
2. Work in progress: the open pull requests on GitHub, and whether any touches the same files.
3. What is next and what is on hold: `docs/mission/plan.md`, checked against 1 and 2.
4. Only when the task depends on what is running: the last successful `Deploy` run and its commit, then `/operator-runbook`. Merged does not mean deployed.

`docs/06_status/` holds dated snapshots and history. Live evidence wins over it.

Start when you can name the task, its branch and what would show it works. If the plan and GitHub disagree, say so and go by GitHub.
