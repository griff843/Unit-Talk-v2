# PROOF: WORK-2026120602

MERGE_SHA: 4c067851a063d0af2e924e77e3b5d88c02d22572

Issue: WORK-2026120602
Tier: T1
result: pass

## ASSERTIONS:

- [x] `publish --target branch` writes the readiness ledger to `ops/readiness-ledger` and leaves `main` untouched (`readiness-ledger-store.test.ts`, "CLI dry run: publish then show, with main untouched").
- [x] The regression gate's baseline is the newest published ledger: ledger branch or `main`, whichever has the newer `generated_at` (store tests "stale branch under the default target").
- [x] Ledger branch present but ledger file missing fails closed: `LedgerIntegrityError`, `show` exits 2 (distinct from 1, "no ledger").
- [x] A failed branch fetch or an unreachable remote throws `LedgerReadError`; it never degrades to another copy.
- [x] Rollback (`READINESS_LEDGER_TARGET=main`) reads `main` even when an abandoned branch copy is newer, and the gate keeps the PR-edit check on the proposed ledger file.
- [x] The refresh workflow snapshot fails closed on any `show` exit other than 0 or 1 (`readiness-refresh-workflow.test.ts`).

## EVIDENCE:

```
$ pnpm lint                → exit 0   (3a597a0)
$ pnpm type-check          → exit 0
$ pnpm build               → exit 0
$ pnpm test (non-root)     → tests 3840, pass 3829, fail 1, skipped 10
    fail: scripts/codex-receive.test.ts — cannot lock ref under root-owned .git (environment);
          same file as root at the same tree: 6/6 pass
$ pnpm exec tsx --test scripts/ops/readiness-ledger-store.test.ts scripts/ops/readiness-refresh.test.ts \
    scripts/ci/readiness-refresh-workflow.test.ts scripts/ci/temp-workspace-cleanup-guard.test.ts
  tests 106, pass 106, fail 0
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
  Verdict: PASS  Changed files: 13  Rules matched: (none)
$ pnpm ops:automation-coverage-check
  [automation-coverage] verdict=PASS fail=0   [executable-wiring] verdict=PASS
```

## Verification

All commands above ran on 3a597a0beef4b7b510f6f8f422e7ead45bf5d99d, the lane-admitted squash of the Codex-reviewed c4edf48 (no code change). `pnpm verify` as a whole needs `local.env` (env:check), which the cloud session lacks; the binding gates are CI `verify` and `Writable DB proof (staging only)` on the PR head. No runtime proof is claimed: this lane changes no application runtime, schema, production, deployment or delivery path.

## Merge SHA Binding

Merge SHA: `4c067851a063d0af2e924e77e3b5d88c02d22572`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1881
