# PROOF: WORK-2026121004

MERGE_SHA: ce8f5c103bf563ae5ee7a921a6feb2117a3e28ab

> Pre-merge the merge row is intentionally the placeholder; the Execution SHA row carries
> the verified implementation identity. `post-merge-lane-close.yml` rebinds merge
> authority only after GitHub supplies the merged-PR attestation.

Generated at: 2026-12-11T00:30:23.020Z
Issue: WORK-2026121004
Tier: T3
Lane type: governance
Branch: claude/work-2026121004-pb2-ci-baseline-proposal
PR URL: https://github.com/griff843/Unit-Talk-v2/pull/1903
Head SHA: 8c5c081a7d9cd8e0fb328e70ef1c2abe7100a145
result: not_run

## ASSERTIONS:

This lane is a proposal only. Each box can be checked against the diff.

- [x] `docs/05_operations/proposals/PB2_CI_BASELINE_EVIDENCE.md` exists. It records the PM's adoption of the direction (2026-12-10) and has these sections: objective; current behaviour with code references; design (resolver, provenance, invalidation key, waiver means no execution, bounded execution with INFRA, journal-not-authority recovery, Agent-OS reuse); trust argument; failure modes; alternatives; coordination; rollout as four slices; rollback; decision.
- [x] `.ops/work/WORK-2026121004.md` records the PM decision verbatim and the admission record. The docs-only admission is marked non-compliant and superseded, and `scope-override/v1` is named as the reconciliation mechanism.
- [x] `docs/06_status/proof/WORK-2026121004/admission-reconciliation.md` carries the evidence: the full-baseline preflight check table and verdict, the exact-base `verify` check run, and the lockfile and workflow digests.
- [x] An exact-head Codex review was requested with `@codex review`. Its result is recorded on the PR.
- [x] No change to `scripts/**`, `.github/**`, `.lane/**` or any policy document. The diff against `origin/main` is the work order, the proposal under `docs/05_operations/proposals/`, and this lane's own proof, manifest and sync file.

## EVIDENCE:

```
$ git diff --name-only origin/main...HEAD
.ops/sync/WORK-2026121004.yml
.ops/work/WORK-2026121004.md
docs/05_operations/proposals/PB2_CI_BASELINE_EVIDENCE.md
docs/06_status/lanes/WORK-2026121004.json
docs/06_status/proof/WORK-2026121004/admission-reconciliation.md
docs/06_status/proof/WORK-2026121004/diff-summary.md
docs/06_status/proof/WORK-2026121004/verification.md
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 7
Rules matched: (none) — no R-level artifacts required for this diff
```

## Verification
- [x] `npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: PASS (output above).
- The full baseline (PB1 `pnpm type-check` PASS; PB2 `pnpm test` waived at T3) ran 17:29–19:19 on 2026-12-10 (see `admission-reconciliation.md`). The required CI `verify` context on the PR head is the authority for `pnpm type-check`, `pnpm test` and `pnpm verify`.

## Runtime Verification
- Generated foundation artifact. Replace or append command output when runtime proof is executed.

## Merge SHA Binding

Merge SHA: ce8f5c103bf563ae5ee7a921a6feb2117a3e28ab
PR: https://github.com/griff843/Unit-Talk-v2/pull/1903
Approved PR head: pending merge
Execution SHA: 8c5c081a7d9cd8e0fb328e70ef1c2abe7100a145
