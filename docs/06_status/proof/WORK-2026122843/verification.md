# PROOF: WORK-2026122843

MERGE_SHA: d2d8ab7e0765eb0fa8fa44ae9cf20f688c23223a

> Pre-merge the merge row is intentionally the placeholder; the Execution SHA row carries
> the verified implementation identity. `post-merge-lane-close.yml` rebinds merge
> authority only after GitHub supplies the merged-PR attestation.

Generated at: 2026-12-29T16:58:24.298Z
Issue: WORK-2026122843
Tier: T3
Lane type: verification
Branch: codex/work-2026122843-replay-regressions
PR URL: https://github.com/griff843/Unit-Talk-v2/pull/2072
Head SHA: 84e7ef6c9c5aa0c28680fd5bb09c310337ea2184
result: not_run

## ASSERTIONS:

- [ ] Replace with the acceptance criteria this lane claims to satisfy, one per line.
- [ ] Every box left unchecked is an unmet criterion, not a formatting placeholder.

## EVIDENCE:

The measured commands are recorded below. Replace the block with real output
when the commands are executed; a fenced block is required and must not be empty.

```
$ pnpm type-check
$ pnpm test
$ pnpm verify
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
(not run by proof-generate)
```

## Verification
- [ ] `pnpm type-check`: not run by proof-generate
- [ ] `pnpm test`: not run by proof-generate
- [ ] `pnpm verify`: not run by proof-generate
- [ ] `npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: not run by proof-generate

## Runtime Verification
- Generated foundation artifact. Replace or append command output when runtime proof is executed.

## Merge SHA Binding

Merge SHA: d2d8ab7e0765eb0fa8fa44ae9cf20f688c23223a
PR: https://github.com/griff843/Unit-Talk-v2/pull/2072
Approved PR head: 84e7ef6c9c5aa0c28680fd5bb09c310337ea2184
Execution SHA: 84e7ef6c9c5aa0c28680fd5bb09c310337ea2184
