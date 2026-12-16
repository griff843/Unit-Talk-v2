# Validation report: WORK-2026121531

Verification lane for WORK-2026121501. Verdict: **not complete**. Objectives 4 and 9 are on hold.

| Objective | State | Where it runs |
|---|---|---|
| 1 Fixture odds through the real path, no network call | Tested | Both databases |
| 2 Open and close prices read back | Tested | Both databases |
| 3 CLV through settlement | Tested with a total only (see finding 1) | Both databases |
| 4 Closing recovery | **ON HOLD, not tested** | none |
| 5 Usage limit, abort | Tested | Both databases. The recorded stop runs on the disposable database only. |
| 6 Team and date | Tested | Both databases |
| 7 No delivery, no outside call | Tested | Both databases |
| 8 Storage limit | Tested | Both databases. The saved stop is read back on the disposable database only. |
| 9 Stale close | **ON HOLD, not tested** | none |
| 10 Monitor | Tested, with open limits below | The real grading process runs on the disposable database only |
| 11 Results off | Tested | Both databases |
| 12 Target guard | Unchanged | Both databases |
| 13 Nothing left on shared staging | Tested | Both databases |

"Both databases" means the disposable database in pull request CI, and shared staging, which runs only on `main` after a merge.

## Findings

1. **Moneyline and spread picks settle without CLV, even when their closing price is stored.** The status saved is `missing_selection_side`. `buildCLVContextFromGradingEvent` in `apps/api/src/settlement-service.ts` does not pass the pick's side, and `clv-service.ts` needs it. This needs its own product order. Nothing here hides it: the CLV test uses a total and says so.
2. **Neither test database has the SGO name for `game_total_ou`.** Without it a total gets no CLV. The test supplies the name and prints that it did. This does not show whether production has it.

## Open limits, not passes

- An empty game-day feed raises no alert.
- A dead host or grading container raises no alert.

Other monitoring must cover both before unattended live running.
