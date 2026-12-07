---
name: watch-pr
description: Wait for a pull request's CI or review without sleep-polling. Use when you have pushed a branch or opened a PR and need its checks to finish before the next step.
category: verification
---

# Watch a PR without polling

Sleep-then-check loops were the noisiest failure pattern in 53 audited sessions (about 90 blocked `sleep` chains and about 50 "is it green yet?" nudges). Use one of these instead, in this order:

1. **Native subscription, when the harness offers it** (Claude Code on the web / project threads): subscribe to the PR's activity and end the turn. CI results, reviews and merges wake you.
2. **Background watch** (local Claude Code or Codex): run `gh pr checks <number> --watch --fail-fast` as a background task, and continue other work. You are notified when it exits.
3. **Scheduled wake-up**, when neither exists: schedule one check sized to the job's real duration (a 6-minute CI run gets one check at about 6 minutes, not twelve 30-second ones).

When the result arrives:
- Green: report the outcome with the run link, then continue.
- Red: read the failing job's log (`gh run view <run-id> --log-failed`), find the root cause, fix and push. One re-run at most for a suspected flake, and say so.
- Never skip, disable or weaken a test to get green.

Report proactively. The owner should not have to ask for status.
