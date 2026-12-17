# Diff summary: WORK-2026121566

Code commits `dd5b8bc77` and `99b6a6db14dae8fd3229de46fbb63ab17ec8e5d0`, on main `a93c23acecdb323ca27ee903668e071de96358c1`.

Figures from `git diff --stat a93c23ace 99b6a6db1 -- . ':!docs/06_status' ':!.ops'`: 5 files, 801 insertions, 10 deletions.

| File | Change |
|---|---|
| `.github/workflows/deploy.yml` | `verify` gets the step "Choose the worker's pick card and game thread switches", which hands `pick_cards` (`show`/`hide`) and `game_threads` (`open`/`closed`) to `canary` and `promote`. Both "Write .env.production to server" steps read the channel secret, check it again, and write three lines. The production check reads the three settings from the worker through `compose exec` and `docker inspect`, and never prints the channel id. |
| `deploy/rollback.sh` | After restoring, both switches are set to `false`, separately from the ingestion edit. Every matching line, including duplicates and `export` lines, is changed, and a missing one is added. If the edit can't be proven, the file is left as restored, every service starts, and a warning is printed. |
| `scripts/ci/deploy-parked-mode.test.ts` | Tests for verify's choice, the handover, the written file in all four modes and both jobs, and the production check in every mode. Also a test that follows a submitted player prop from the API's submission route to the worker. The existing stand-in readings include the three new settings. |
| `scripts/ci/deploy-config-rollback.test.ts` | Tests for the rollback edit, its failure, and its independence from the ingestion edit. The existing expected files include the two added switch lines. |
| `docs/05_operations/RUNTIME_MODE_REF.md` | The three settings in the modes table, and the steps for turning a switch on or off. |
| `.ops/work/WORK-2026121566.md` | The approved order. |

No migration, data change or deploy. No GitHub variable or secret was created, and neither switch was turned on.

## SHA Binding

Merge SHA: a0a1c2d0f0af5dbe80d128a30e3d9db2fe353fcd
Verified source commit: 99b6a6db14dae8fd3229de46fbb63ab17ec8e5d0
