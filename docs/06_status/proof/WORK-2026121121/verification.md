# PROOF: WORK-2026121121

MERGE_SHA: 1b8118fceaf063423b6e63a13d40ade7acfeb527

> Pre-merge the merge row is intentionally the placeholder; the Execution SHA row carries
> the verified implementation identity. `post-merge-lane-close.yml` rebinds merge
> authority only after GitHub supplies the merged-PR attestation.

Generated at: 2026-12-12T08:47:21.113Z
Issue: WORK-2026121121
Tier: T3
Lane type: hygiene
Branch: claude/work-2026121121-proof-rebind-win32-dir-fsync
PR URL: https://github.com/griff843/Unit-Talk-v2/pull/1918
Head SHA: 1cf52dbbf7d9198ddb3e854abbf52b345f9f1feb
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

Merge SHA: 1b8118fceaf063423b6e63a13d40ade7acfeb527
PR: https://github.com/griff843/Unit-Talk-v2/pull/1918
Approved PR head: 1cf52dbbf7d9198ddb3e854abbf52b345f9f1feb
Execution SHA: 1cf52dbbf7d9198ddb3e854abbf52b345f9f1feb
