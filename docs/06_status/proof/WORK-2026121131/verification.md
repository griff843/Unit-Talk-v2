# PROOF: WORK-2026121131

MERGE_SHA: 559d08848004629f642f0c653a3e7c9eb0d61192

Issue: WORK-2026121131
Tier: T3
Lane type: hygiene
Branch: claude/work-2026121131-clv-feedback-tests
Verified source SHA: aed52e6b85373dbbdf4d2984d93e835ef22b9d37 (later commits touch only `docs/06_status/proof/WORK-2026121131/**` and the lane manifest)
result: pass

## Summary

`clv-feedback.test.ts` now seeds a real `capper_id`, keeping `source` as the intake channel, and calls `computeClvTrustAdjustment` with the capper id. It adds the UTV2-1907 guards, the exact-2% boundary and the lookback cutoff. The file and `closing-line-recovery-service.test.ts` are registered in `test:apps-api-core`, and both entries are removed from the executable-wiring baseline (amendment of 2026-12-15). No product code changed.

## ASSERTIONS:

- [x] `clv-feedback.test.ts` passes 14/14 (Linux, cloud). On `main`, 6 of 9 fail.
- [x] `pnpm test:apps-api-core` runs both newly registered files: exit 0, pass 931, fail 0.
- [x] `pnpm ops:automation-coverage-check`: verdict PASS. Baseline tests drop from 117 to 115/119, with no stale or new unwired entry.
- [x] Mutation controls (each restored after): matching on `pick.source` fails 10 tests. Removing the caller refusal alone fails 1. Removing both unattributed guards fails 1. Changing the band to `>= 2` fails 1. Removing the per-pick skip alone fails 0, an equivalent mutant as the work order records: the caller refusal already returns null for the only input where they differ.

## EVIDENCE:

```text
$ npx tsx --test apps/api/src/clv-feedback.test.ts
# pass 14
# fail 0
$ npx tsx --test apps/api/src/closing-line-recovery-service.test.ts
# pass 5
# fail 0
$ pnpm ops:automation-coverage-check
[automation-coverage] verdict=PASS fail=0 warn=133 classified=15
[executable-wiring] verdict=PASS required_roots=verify
[executable-wiring] baseline tests=115/119 capabilities=17/18
mutations: source-match fail 10 | caller-refusal removed fail 1 | both guards removed fail 1 | per-pick skip only fail 0 (equivalent) | threshold >=2 fail 1
```

## Verification

Run as a non-root user in the lane worktree on the source SHA, with no database credentials:

```text
pnpm verify:static   exit 0 (part of pnpm verify; unit suites pass 8964, fail 0, skipped 17)
pnpm test:live-db    not run locally; live-DB suites run only in CI (per-PR ephemeral DB / staging-ci)
pnpm type-check      exit 0
pnpm lint            exit 0
$ tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS (no rules matched)
```

## Runtime Verification

No runtime surface. Only tests, a test-script line and the wiring ledger changed. SHA aed52e6b85373dbbdf4d2984d93e835ef22b9d37.

## Merge SHA Binding

Merge SHA: `559d08848004629f642f0c653a3e7c9eb0d61192`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1938
