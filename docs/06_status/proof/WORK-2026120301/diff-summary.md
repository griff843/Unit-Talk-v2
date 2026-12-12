# Diff summary: WORK-2026120301

Push-triggered post-merge closeouts left the per-issue sync file tracked; this gates its deletion on the trusted post-merge context too.

| File | Change |
|---|---|
| `scripts/ops/lane-close.ts` | New `trustedPostMergeCloseout` option; sync-file deletion gated on `trustedBindingRepair || trustedPostMergeCloseout`; `main()` passes `isTrustedPostMergeAutomation()` |
| `scripts/ops/lane-close.test.ts` | Three WORK-2026120301 tests |
| `.ops/work/WORK-2026120301.md` | Work order |
| `docs/06_status/lanes/WORK-2026120301.json`, `.ops/sync/WORK-2026120301.yml`, `docs/06_status/proof/WORK-2026120301/*` | Lane files from `ops:lane-start` and this proof |

## SHA Binding

Merge SHA: e71a8f5320c9f5cff9635796bc1fe403692c69bc
PR: pending
