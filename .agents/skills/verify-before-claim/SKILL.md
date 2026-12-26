---
name: verify-before-claim
description: Use when reporting work as done or reviewing a PR, for the completion evidence and the bounded review rule.
category: verification
---

# Done and review

**Done** means the repository's gate (CLAUDE.md or AGENTS.md: `pnpm verify`, `npm test`) passed once on the final head. Report counts and the CI link, not adjectives, and say in one line what you did not verify. A capability "works" only when you saw it work in this repo, not when it is documented or installed. Never bypass the gate: no skipped tests, `--no-verify` or loosened assertions.

**Reviews** follow Agent-OS `docs/review-convention.md`. Bind each review to the exact head SHA. A finding that touches trust boundaries, authentication, authorization, secrets, injection, sender validation or fail-open behaviour blocks at any priority label. Fix other findings in the same PR when about 20 lines or fewer; otherwise file a linked issue. After two full rounds, review only the delta, and never re-review an unchanged head. The repository's own merge gate wins.
