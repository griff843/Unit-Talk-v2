---
description: "Use before saying a change works or is ready to merge: what to run, and what counts as evidence."
---

# /verification

If a check is missing, uncertain or older than the change, the answer is not "pass". The merge rules are in the "Merging" section of `CLAUDE.md`.

## Before merging

- [ ] `pnpm verify` is green on the final commit, locally or as the `verify` check
- [ ] New behavior has a test that fails without the change
- [ ] The diff holds only what the task needs
- [ ] `independent-review` is green on the same commit
- [ ] Each result in the pull request is one you saw, and what was not tested is named

**When the change touches the database** (migrations, `packages/db`, a service in `apps/api`): run it against a real database, staging or the pull request's own, never only in memory. For a migration, also check that its number is newer than every applied one, regenerate types with `pnpm supabase:types`, and add the rollback file.

**When it changes what a running service does:** merging does not deploy it. "Works in production" needs the deployed commit and an observed result.

Choose further checks from what could go wrong. Stop when the acceptance evidence is enough. Don't repeat a check that already passed on the same commit.

## Verdicts

- `PASS`: it ran, you saw the output, all green
- `FAIL`: name the check
- `INCOMPLETE`: a needed check could not run. Name what was missing
- `STALE`: the evidence is from another commit

## Saying it

State the result, the evidence and the commit, then the limits. "Should work", "probably" and "looks good" are not results. Answer review feedback with the fix or the reason, not with praise.
