# Diff summary: WORK-2026102205

Tier: T1. Verified source anchor: `ba672fd6f204c12d264233783ce464618f86b0ee`.

This lane adds a fail-closed alternate for migrations that only change one existing
view's `security_invoker` option and table privileges. It does not modify PR #1775,
any migration, merge authority, production state, kill switch, or Discord recap.

| File                                                 | Change                                                                                                                                                                                                                                                    |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/migration-reversibility-gate.yml` | Runs the scratch-Postgres adversarial suite, routes a valid privilege-only marker before the unchanged legacy marker greps, and retains fail-closed proof binding for canonical UTV2/UNI/WORK lane IDs.                                                   |
| `scripts/ci/privilege-only-view-drill.ts`            | Adds the anchored marker parser, comment/string-aware statement splitter, strict single-view classifier, exact-template role-guard `DO` match (after seven review rounds showed token allowlists were bypassable), and positive up/down/up scratch drill. |
| `scripts/ci/privilege-only-view-drill.test.ts`       | Copies the PR #1775 migration text inline and covers valid classification, forbidden SQL, state tampering, rollback failure, and unresolved/non-view targets.                                                                                             |
| `docs/06_status/proof/WORK-2026102205/*`             | Records measured T1 evidence and model-routing provenance.                                                                                                                                                                                                |

The primary implementation commit contains four files and 1,193 insertions; the
follow-up source commit fixes canonical `WORK-*` proof identity recognition found
by the first protected workflow run. Existing
`migration-precondition-drill.test.ts` and `participant-catalog-seed-drill.test.ts`
remain unchanged and pass in the focused combined run.

Re-anchor note (2026-12-13): readmission merged main into this branch at `ba672fd6f204c12d264233783ce464618f86b0ee`. The six lane source files are byte-identical at the old anchor `a3aef1fce` and the new one. Claude re-anchored the proof on the PM's decision; codex-cli remains the code executor.

## SHA Binding

Verified source SHA: `ba672fd6f204c12d264233783ce464618f86b0ee`

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1776

Scope note (2026-11-13, PM-approved): the `test:privilege-only-view-drill` alias was removed from `package.json` and `package.json` was released from this lane's lock via `ops:lane-manifest scope-release`. CI runs the drill with `pnpm exec tsx` directly in `migration-reversibility-gate.yml`, nothing referenced the alias, and `ops:automation-coverage-check` output is identical with and without it.
