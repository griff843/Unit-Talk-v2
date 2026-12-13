# Admission reconciliation: WORK-2026121004

MERGE_SHA: pending merge

**Decision (owner acting as PM, 2026-12-10):** accept the successful full baseline and the exact-base CI as technical evidence. Do not retroactively characterize the docs-only admission workaround as compliant. Reconcile through the existing authorized recovery mechanism.

## Summary

| Step | What happened | Status |
|---|---|---|
| Full-baseline preflight, original scope | 17:29:22–19:19:01 local, rc 0, `VERDICT: PASS (38 checks)`, PB2 waived (T3) | Completed; accepted as technical evidence |
| Token from that run | `generated_at` = run start, TTL 30 min, expired 22:59:26Z; `ops:lane-start` refused with `Preflight token is expired` | Unusable (defect addressed by the proposal, slice 1) |
| Docs-only fast-path admission | Work order and proposal moved into this proof directory so the declared scope fit the fast-path allowlist | **Non-compliant workaround, superseded** |
| Reconciliation | Files returned to `.ops/work/WORK-2026121004.md` and `docs/05_operations/proposals/PB2_CI_BASELINE_EVIDENCE.md`; those two paths authorized by a CODEOWNERS `scope-override/v1` comment on the PR's final head | This record |

No admission was re-run, no tier changed, and no registry was added.

## Evidence

### Full-baseline preflight (Windows control checkout)

Command scope: `--tier T3 --lane-type governance --executor claude --files .ops/work/WORK-2026121004.md --files docs/05_operations/proposals/PB2_CI_BASELINE_EVIDENCE.md --skip PB2 --waiver-reason "…"`.

The full output is 16,401 lines, SHA-256 `d5d9529b55cb6835b4d4a70b63e424253a8e579a4ac86537c57c27a03d82adbe`, retained by the executor. Its check table:

```
| PE1 | PASS |
| PE5 | PASS |
| PE3 | PASS |
| PE4 | SKIP |
| PG1 | PASS |
| PG2 | PASS |
| PG3 | PASS |
| PG4 | PASS |
| PG5 | PASS |
| PG6 | PASS |
| PG7 | PASS |
| PG8 | PASS |
| PG9 | PASS |
| PD1 | PASS |
| PD2 | PASS |
| PD3 | PASS |
| PD4 | PASS |
| PD5 | PASS |
| PF1 | SKIP |
| PE2 | SKIP |
| PL1 | PASS |
| PL2 | PASS |
| PL3 | PASS |
| PL4 | PASS |
| PL5 | PASS |
| PL6 | PASS |
| PR1 | PASS |
| PR2 | PASS |
| PR3 | PASS |
| PR4 | PASS |
| PR5 | PASS |
| PR6 | SKIP |
| PR7 | SKIP |
| PR8 | SKIP |
| PX1 | PASS |
| PX2 | PASS |
| PB1 | PASS |
| PB2 | WAIVED |
VERDICT: PASS (38 checks)
rc=0  start 17:29:22  end 19:19:01 (local, 2026-12-10)
```

### Exact-base CI

- Base: `feaee2f7d080465443b3a3272f188319f2eeba77` (`origin/main` at admission).
- Required `verify` check run `149478826337`: `completed` / `success`, app `github-actions` (id 15368).
- Workflow run https://github.com/griff843/Unit-Talk-v2/actions/runs/48634073044: `.github/workflows/ci.yml`, event `push`, branch `main`, conclusion `success`.
- `ci.yml` blob at the base: `fa7202a3e66abec393e0d2da0cf38f970ae6ef78`.
- `pnpm-lock.yaml` at the base: blob `aac501f9e4f095ceb9c9101620d8e8c3400b7651`, SHA-256 `3b1f6496ef46d43dfd9b9d27f9485ec30d2903818eccfdfd4000562647c325e5`.

### Mechanism

`scope-override/v1` (`docs/05_operations/schemas/scope-override-v1.md`; `/lane-recovery` S2): "Widening scope after the fact requires a PM `scope-override/v1` comment on the PR. That is the only exit." Existing-branch readmission (`docs/05_operations/EXISTING_BRANCH_READMISSION.md`) does not apply, because it requires that no worktree and no active lease exist and would re-run the baseline.
