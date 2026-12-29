# Diff summary: WORK-2026121592

Code commit `f5f5bd7b225c09fff696006be7b57a4318633da6`: the reviewed patch (sha256 `cb17f5e6ba7d98b55e16e12ed1a256ec7b5338e8b88de35e6355b530fcd85f89`) applied unchanged, plus three `pnpm-lock.yaml` lines.

Figures from `git diff --stat d16c1d342 f5f5bd7b2 -- . ':!docs/06_status' ':!.ops'`: 16 files, 2,268 insertions, 19 deletions.

| File | Change |
|---|---|
| `apps/api/src/recap-service.ts` | `computeRecapDetail` returns the summary plus the shown rows, every settlement read for the window, and whether the read hit its limit. ROI is worked out from unrounded units and stakes, then rounded once. `postRecapSummary` keeps the messages it posted. Only when this run posted every page does it queue the card step, after the text is recorded as sent. Steps run one after another, and the step is loaded only when the `recap-cards` switch row exists and is not killed. Adds `RECAP_CARDS_CONTROL` and `recapCardsReleased`. |
| `apps/api/src/recap-card-step.ts` | New. Reads the window's settlements and cappers, decides whether a recap stays text only (each case logs a fixed reason code), draws the cards within the time limits, reads the switch and the stop again, then sends one edit with the images to the first message. No retry. |
| `apps/api/src/recap-card-cases.ts` | New tests, loaded by `recap-service.test.ts`. |
| `apps/api/src/recap-service.test.ts` | Loads `recap-card-cases.ts` (one line). |
| `apps/api/src/routes/kill-switch.ts` | `POST /api/discord/kill-switch` also accepts `recap-cards`. The contracts list of delivery controls does not change. |
| `apps/api/package.json`, `apps/api/tsconfig.json` | The API depends on `@unit-talk/presentation-cards`, with a project reference. |
| `pnpm-lock.yaml` | The workspace link for that dependency (3 lines), written offline. It matches `WORK-2026121592-lockfile-expected.diff` line for line. |
| `Dockerfile` | The API stage sets `FONTCONFIG_FILE` to the card package's `fonts.conf`, as the worker stage already does (3 lines). |
| `packages/presentation-cards/src/recap-cards.ts` | New. The summary card and the capper cards, and their totals. |
| `packages/presentation-cards/src/recap-cards.test.ts` | New tests. |
| `packages/presentation-cards/src/pick-facts.ts` | New. A copy of the worker's rules that turn a saved pick into card facts and teams, because the API cannot import from the worker. |
| `packages/presentation-cards/src/pick-facts.test.ts` | New tests, including that the copy matches the worker's rules. |
| `packages/presentation-cards/src/official-pick.ts` | Adds `export` to `Drawing`, `picture` and `glow` (3 lines). No other change. |
| `packages/presentation-cards/src/index.ts` | Exports the two new modules. |
| `docs/05_operations/RECAP_CONTRACT.md` | New section 12, "Recap Cards". |
| `.ops/work/WORK-2026121592.md` | The approved order. |

A second commit, `201394813ddbced4609bbee8b9779848f571afaf`, adds five tests to `apps/api/src/recap-card-cases.ts` (71 lines) and `packages/presentation-cards/src/recap-cards.test.ts` (59 lines added, 1 changed) and changes no other file (`git diff --stat f5f5bd7b2 201394813`: 2 files, 129 insertions, 1 deletion).

No migration, data change, deploy, post or switch release. This change creates no `recap-cards` switch row, and a missing row means text only.

## SHA Binding

Merge SHA: bba61924e7f88688910bdc86f95a9e7819553028
Verified source commit: 201394813ddbced4609bbee8b9779848f571afaf
