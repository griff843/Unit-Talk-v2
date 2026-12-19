# Validation report: WORK-2026121531

MERGE_SHA: pending merge

Verification lane for WORK-2026121501. Verdict: **not complete**. Objectives 4 and 9 are on hold and untested: both depend on WORK-2026121554's closing-price changes. Objective 3 moved to WORK-2026121563. It may merge by PM decision (2026-12-18), with these recorded as they are. It is not merged yet. **Later check:** test objectives 4 and 9 through this same staging path right after WORK-2026121554 merges, and record the result against that merge SHA.

| Objective | State | Where it runs |
|---|---|---|
| 1 Fixture odds through the real path, no network call | Tested | Both databases |
| 2 Open and close prices read back | Tested | Both databases |
| 3 CLV through settlement | **NOT PASSED. Moved to its own product order, WORK-2026121563** (findings 3 and 4). Tested here: a CLV is saved for the right pick, against the right closing price, book and time, and an opening price alone gives none. With a total only (finding 1) | Both databases |
| 4 Closing recovery | **ON HOLD, not tested**; needs WORK-2026121554 | none yet; later check after 1554 merges |
| 5 Usage limit, abort | Tested | Both databases. The recorded stop runs on the disposable database only. |
| 6 Team and date | Tested | Both databases |
| 7 No delivery, no outside call | Tested | Both databases |
| 8 Storage limit | Tested | Both databases. The saved stop is read back on the disposable database only. |
| 9 Stale close | **ON HOLD, not tested**; needs WORK-2026121554 | none yet; later check after 1554 merges |
| 10 Monitor | Tested, with open limits below | The real grading process runs on the disposable database only |
| 11 Results off | Tested | Both databases |
| 12 Target guard | Unchanged | Both databases |
| 13 Nothing left on shared staging | Tested | Both databases |

"Both databases" means the disposable database in pull request CI, and shared staging, which runs only on `main` after a merge.

## Findings

1. **Moneyline and spread picks settle without CLV, even when their closing price is stored.** Run in memory, this suite shows it for a moneyline pick: it saves `missing_closing_line`, because there is no SGO name for `moneyline`, though the price is there as `points-all-game-ml`. With that name it would stop at the next step, `missing_selection_side`: `buildCLVContextFromGradingEvent` in `apps/api/src/settlement-service.ts` does not pass the pick's side, and `clv-service.ts` needs it. That second step, and spreads, were read in the code and not run. The status on the two CI databases was not read back. This needs its own order.
2. **Neither test database has the SGO name for `game_total_ou`.** Without it a total gets no CLV. The test supplies the name and prints that it did. This does not show whether production has it.

3. **The sign of CLV is reversed.** A pick that beat the close is saved as having lost to it. In this suite a pick at +120, closing at -112, is saved with a negative CLV. The formula is in `computeClvFromClosingLine` (`apps/api/src/clv-service.ts`). The wiring contract asks for both directions at once: its formula gives this sign, and its AC-6 asks for the opposite. The number also moves a capper's trust score by up to 10 points.
4. **CLV ignores the line.** Over 7.5 and over 8.5 get the same CLV against the same close, because only prices are compared.
5. **The count of new prices is wrong on a repeat.** On a real database, `upsertBatch` counts every repeated row as new, because it compares two spellings of the same time. No row is added twice; the test reads the rows back.

**The size is wrong too.** The close has the book's margin taken out and the pick's price does not. No test here requires today's value, its sign or its size; the test prints that they are not passed. The fix and its acceptance check, through this same staging path, belong to the product order. Findings 3 and 4 are wrong numbers, not missing ones.

## Open limits, not passes

- An empty game-day feed raises no alert.
- A dead host or grading container raises no alert.

Other monitoring must cover both before unattended live running.
