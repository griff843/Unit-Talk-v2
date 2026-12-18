# Diff summary: WORK-2026121582

Code commit `1907cae9026b8b5bdfde0dffdfc12f07add6908f`. It is one reviewed patch applied unchanged: `WORK-2026121582.patch` (sha256 `44a0fae4e70f3a83e2556ade47230842e26c597a9fd8b90bdd906919dae5d006`), reviewed by aos-workforce on 2026-12-16 (`review-WORK-2026121582-final-2026-12-16.md` in the shared notes).

Figures from `git diff --stat e7225edf3 1907cae90 -- . ':!docs/06_status' ':!.ops'`: 3 files, 290 insertions, 133 deletions. Scope of this figure: code and tests only, without the order, the lane records and this proof.

| File | Change |
|---|---|
| `apps/api/src/clv-service.ts` | The game for a closing price is chosen by grading's own rule (`chooseEventForPick`): the game id saved with the pick unless that game is on another day than the pick, a game total's feed game id next, then name and date with exactly one game fitting, and the exact start time when two or more fit. Otherwise there is no closing price (`missing_event_context`) and the settlement goes through as before. The old fallbacks (first game of that name, nearest game to when the pick was made) are removed. |
| `apps/api/src/grading-service.ts` | `chooseEventForPick` is exported. Nothing else changes. |
| `apps/api/src/clv-service.test.ts` | 18 new tests named `WORK-2026121582: …`. 23 existing test picks gain their game's date, and the pick in WORK-2026121581's closing-price test gets its game's real name. One older rule changes (UTV2-1264): a game total with no date now gets no closing price, and its test says so. |

No migration, data change, deploy or switch release. Saved settlements are not changed.

## SHA Binding

Merge SHA: 32fff15d45b9f32b57e66e3230a53748f395637f
Verified source commit: 1907cae9026b8b5bdfde0dffdfc12f07add6908f
