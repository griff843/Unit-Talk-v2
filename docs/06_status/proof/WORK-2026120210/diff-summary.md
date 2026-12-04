# Diff summary: WORK-2026120210

Retires the Linear workflow. Committed repo work orders (`.ops/work/WORK-<n>.md`) become the only source of work identity, tier, lane type and acceptance criteria. The content is squashed from the earlier Linear-retirement content branch (PR #1859) at `f76a725f1`, plus a track-a monitor fix. Head under test: `825195b361a107072b5b2402e8e6a37ddb7e5df4`.

177 files changed against `origin/main`: 157 modified, 14 deleted, 6 added (2,121 insertions, 10,296 deletions), before this proof commit.

| Area | Change |
|---|---|
| `scripts/ops/` preflight, lane-start, lane-close, lane-finalize, truth-check-lib, execution-packet, orchestration-reconciler, shared, work-orders, daily-digest, ops-brief, codex-* | Read committed work orders instead of Linear. A missing work order is a refusal. Truth-check L1 to L4 are retired. C1 and C7 evaluate from the manifest and GitHub. Runtime proof is required for T1 only. There is no tracker write on close or finalize. |
| `scripts/ops/track-a-monitor.ts`, `scripts/ops/track-a-triggers.ts`, `scripts/ci/track-a-monitor-workflow.test.ts` | A failed prior-state read no longer creates a duplicate monitor issue (`canPostMonitorComment`), with tests. |
| `.github/workflows/**` | `linear-auto-close.yml` and `queue-grooming.yml` deleted, and `LINEAR_*` removed from the workflows. `merge-gate.yml` changes are comment-only, and its decision logic is unchanged. Alerts file GitHub issues. |
| `scripts/linear-workflow.ts`, `scripts/ops/linear-client.ts`, `update-record.ts`, `build-linear.*`, `post-linear-comment.ts`, Linear hooks, `linear-execution` skill | Deleted |
| `packages/config/src/env.ts`, `.env.example` | `LINEAR_*` removed from `AppEnv` |
| `apps/command-center/**` governance and approvals pages | Linear references replaced with work-order references |
| `.claude/**`, `.agents/**`, `CLAUDE.md`, docs, PR template | Instructions updated to work orders |
| Tests | Rewritten around work orders, with new coverage for the missing-work-order refusal, C1 and C7, and Done-lane merge SHAs |
| `.ops/work/WORK-2026120210.md` | Work order |
| `docs/06_status/lanes/WORK-2026120210.json`, `.ops/sync/WORK-2026120210.yml`, `docs/06_status/proof/WORK-2026120210/*` | Lane files from `ops:lane-start` and `ops:lane-manifest`, and this proof |

Deliberately unchanged: `p_linear_issue` in `database.types.ts` and the approval-cleanup scripts (changing them would be production DDL); invariant registry wording for INV-0003 and INV-0005, which needs ratified registry metadata; historical proofs and archives; `docs/06_status/proof/bundle.json` (outside this lane's file scope).

## SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1876
