# Diff summary: WORK-2026122720

Verified source commit: `596702825ea00a022ce1257de377439f1b4e5f37`.

Figures from `git diff --shortstat 507496bd7...596702825 -- . ':!docs/06_status' ':!.ops'`: 9 files changed, 1677 insertions(+), 8 deletions(-). Scope of this figure: code, tests, the workflow and the wiring baseline, without the lane records, the work order and this proof.

| File | Change |
|---|---|
| `scripts/ops/merge-approval.cjs` | The new approval decision. Nothing live reads it. |
| `scripts/ops/owner-reserved-paths.cjs` | The list of paths whose merge always needs the owner. Nothing live reads it. |
| `scripts/ops/approval-shadow.mjs`, `.github/workflows/approval-shadow.yml` | A daily read-only report that compares the live Merge Gate with the new decision. It is not a required check. |
| `scripts/ops/merge-approval-cases.ts`, `scripts/ops/owner-reserved-paths-cases.ts`, `scripts/ops/approval-shadow-cases.mjs` | Their tests. |
| `scripts/ops/merge-gate-verdict.test.ts` | Loads those tests, so `test:ops` runs them and `package.json` stays unchanged. |
| `docs/05_operations/executable-wiring-baseline.json` | Removes the entry for `scripts/ops/apply-branch-protection.sh`. |
| `.ops/work/WORK-2026122720.md` | The work order. |

`merge-gate.yml` and `merge-gate-verdict.cjs` are the same as on main. No migration, deploy, setting or member post.

## SHA Binding

Merge SHA: pending merge
Verified source commit: 596702825ea00a022ce1257de377439f1b4e5f37
PR: https://github.com/griff843/Unit-Talk-v2/pull/2066
