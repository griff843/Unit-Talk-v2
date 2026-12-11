# PROOF: WORK-2026121006

MERGE_SHA: a8fa2a24fac2d228dee592ea1c9916ee8d8a34fe

> Pre-merge the merge row is intentionally the placeholder; the Execution SHA row carries
> the verified implementation identity. `post-merge-lane-close.yml` rebinds merge
> authority only after GitHub supplies the merged-PR attestation.

Generated at: 2026-12-11T13:04:49.180Z
Issue: WORK-2026121006
Tier: T3
Lane type: governance
Branch: claude/work-2026121006-bounded-baseline-exec
PR URL: https://github.com/griff843/Unit-Talk-v2/pull/1907
Head SHA: d02a12ce49ba9d911ee4d740cc6d1d0d1ff915c4
result: pass (lane-scoped; full `pnpm test` runs in CI `verify`)

## ASSERTIONS:

- [x] PB1 and PB2 run under `runBoundedCommand` with 15- and 45-minute bounds. A timeout kills the process tree and records `infra_error`, and the verdict is `INFRA`, never `pass`.
- [x] A waiver never absorbs a PB2 `infra_error` (#1905's `waiverAbsorbs`). A waived PB2 is never handed to the bounded runner.
- [x] The verify slot is released after the tree kill, including with a real slot and heartbeat.
- [x] The preflight token is stamped at verdict time, not run start.
- [x] Windows deep tree: a production-shaped 6-level tree with a Worker is fully killed. Two escape cases (`start /b`, detached orphan) are documented as known limitations, with tests asserting that they survive.
- [x] Lane-record reconciliation for #1905 is recorded in `docs/06_status/proof/WORK-2026121007/reconciliation.md`. No manifest is fabricated.
- [x] Native admission evidence: T3 preflight with `--skip PB2` returned VERDICT PASS (38 checks) in 56 s, with PB2 not executed, and lane-start returned `lane_started`.

## EVIDENCE:

```
$ npx tsx --test scripts/ops/process-tree.test.ts scripts/ops/preflight.test.ts
ℹ tests 110
ℹ pass 109
ℹ fail 0
ℹ skipped 1   (POSIX-only real-signal test; win32 host)
$ npx eslint scripts/ops/process-tree.ts scripts/ops/process-tree.test.ts scripts/ops/preflight.ts scripts/ops/preflight.test.ts
exit 0
$ pnpm type-check
exit 0   (does not include scripts/)
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS — Changed files: 8 — Rules matched: (none)
$ pnpm ops:preflight WORK-2026121006 --tier T3 --branch claude/work-2026121006-bounded-baseline-exec ... --skip PB2 --waiver-reason "..."
[WAIVED] PB2 - PB2 not executed: waived before execution
VERDICT: PASS (38 checks)   wall time 56 s (Windows control checkout)
$ pnpm test
not run locally: class-B Windows ops/ci failures are tracked by H11b (WORK-2026121008). CI `verify` runs the full suite on the PR head.
```

## Verification
- [x] `pnpm type-check`: exit 0
- [x] lane tests (process-tree and preflight): 109/109 pass, 1 POSIX-only skip
- [x] `npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`: PASS
- [ ] `pnpm test` (full): not run locally; CI `verify` is the authority
