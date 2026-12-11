# PROOF: WORK-2026121008

MERGE_SHA: fe115ad7c5e9e3e4f1da3840a76698211c9ed4f8

> Pre-merge the merge row is intentionally the placeholder; the Execution SHA row carries
> the verified implementation identity. `post-merge-lane-close.yml` rebinds merge
> authority only after GitHub supplies the merged-PR attestation.

Generated at: 2026-12-11T13:58:54.365Z
Issue: WORK-2026121008
Tier: T3
Lane type: hygiene
Branch: claude/work-2026121008-windows-test-portability
PR URL: https://github.com/griff843/Unit-Talk-v2/pull/1908
Head SHA: fc5f4d5edfa8dcb5ab7d6491b918dc6c3aaaf578
result: partial (host prerequisites and 2 PM-decision cases remain; see Evidence)

## ASSERTIONS:

- [x] All 22 changed files are test code. No runtime, workflow or hook file changed. No skip, no loosened assertion, no deleted case.
- [x] The B1 and B2 files that pass on this Windows host after the fix: staging-path-enforcement, assert-unmodified-vs-base, conveyor-workflow, command-center-bridge, proof-generate, ci-db-proof-harvest, proof-repair, proof-schema, proof-rebind, proof-coverage-guard, codex-exec, claude-exec, execution-checkpoint, execution-packet, shared, delegation-state, merge-gate-verdict, lane-maximizer.
- [x] workflow-hardening no longer reaches the real `gh`. It asserts that the fake `gh` resolves and fails fast without `jq`.
- [ ] Host-dependent cases still fail locally (no jq, python3 stub, pnpm 9). They pass when the prerequisite is present.
- [ ] Two cases need a PM decision: deploy-config-rollback (POSIX mode) and verify-semaphore (a real signal).

## EVIDENCE:

```
Per-file `npx tsx --test <file>` on the Windows control checkout, failing cases before -> after:
staging-path-enforcement 1->0 | deploy-parked-mode 11->1 (0 with a real python3) | deploy-config-rollback 1->1 (PM)
assert-unmodified-vs-base 3->0 | conveyor-workflow 3->0 | verify-semaphore 1->1 (PM) | command-center-bridge 2->0
workflow-hardening 5->4 (2 with a real python3; the remaining 2 need jq) | proof-generate 5->0 | ci-db-proof-harvest 5->0
proof-repair 1->0 | proof-schema 7->0 | proof-rebind 14->0 | proof-coverage-guard 8->0
proof-check 34->33 (1 with a real python3; that 1 is a hook runtime bug, moved to WORK-2026121101)
codex-exec 5->0 | execution-checkpoint 5->0 | execution-packet 2->0 | lane-link-pr 1->1 (0 with jq) | shared 1->0
delegation-state 1->0 | merge-gate-verdict 1->0 | lane-maximizer 1->0 | claude-exec 3->0 | codex-receive 1->1 (pnpm 9 host)
eslint on every changed file: exit 0
CI verify (Linux) runs the full suite on the PR head and is authoritative.
```

## Verification
- [x] eslint on the changed files: exit 0
- [x] Per-file Windows runs as above
- [ ] `pnpm test` (full, Windows): not yet green; it depends on host prerequisites and the PM-decision cases
