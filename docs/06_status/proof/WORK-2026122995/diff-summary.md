# Diff summary: WORK-2026122995

Verified source commit: `360bccaa23c802dfde02312963f0e16126475f51`.

Against main: 20 files changed, 1507 insertions(+), 60 deletions(-), without the lane records and this proof.

| Area | Change |
|---|---|
| `supabase/migrations/20261229213000_*`, `db/migrations-rollback/20261229213000_*` | Three tables, a settlement trigger and their functions. The undo script refuses while a notice is unsent. |
| `packages/db/`, `packages/domain/`, `packages/contracts/`, `packages/config/`, `.env.example` | Repository, message wording, the `pick-updates` switch name and the worker setting, off by default. |
| `apps/worker/` | The sender and its tests. It does not start unless the setting is on. |
| `apps/api/src/grading-service.ts` | Skips the direct result message only for a settlement this module owns. |
| `.ops/work/WORK-2026122995.md` | The work order. |

Every switch is off. With the defaults, settlement and its message behave as before.

## SHA Binding

Merge SHA: pending merge
Verified source commit: 360bccaa23c802dfde02312963f0e16126475f51
PR: https://github.com/griff843/Unit-Talk-v2/pull/2085
