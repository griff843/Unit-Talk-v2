# PROOF: WORK-2026122581

MERGE_SHA: c8d00254137498cfef5b56a17b6e9d9576f05669

> Pre-merge the merge row is intentionally the placeholder; the Execution SHA row carries
> the verified implementation identity. `post-merge-lane-close.yml` rebinds merge
> authority only after GitHub supplies the merged-PR attestation.

Generated at: 2026-12-26T04:27:19.544Z
Issue: WORK-2026122581
Tier: T3
Lane type: delivery-ui
Branch: claude/work-2026122581-website-membership-rules
PR URL: https://github.com/griff843/Unit-Talk-v2/pull/2047
Head SHA: be89abc2d7149ecb3d5d1b2fe6aa19fe7798b706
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

Merge SHA: c8d00254137498cfef5b56a17b6e9d9576f05669
PR: https://github.com/griff843/Unit-Talk-v2/pull/2047
Approved PR head: be89abc2d7149ecb3d5d1b2fe6aa19fe7798b706
Execution SHA: be89abc2d7149ecb3d5d1b2fe6aa19fe7798b706
