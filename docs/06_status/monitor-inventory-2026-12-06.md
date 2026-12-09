# Stage 1 monitor inventory — 2026-12-06

Work order: `.ops/work/WORK-2026120603.md`. Measured 2026-12-06 against `origin/main` `1ca5fc6ae`,
the GitHub Actions REST API, and read-only SQL on production `zfzdnfwdarxucxtaojxm`. Each figure is a
reading taken at that instant; re-measure before relying on it.

Provider ingestion is intentionally **parked** (Griff standing hold). The last `game_results` row was
written 2026-06-30 07:27 UTC. Nothing in this inventory or its PR unparks anything.

Classifications:

- **real fault**: the monitor is right, or the monitor itself is broken in a way that is not about data.
- **false positive**: the monitor alarms on a healthy condition.
- **expected-because-parked**: the alarm is caused by parked ingestion alone.
- **needs Griff decision**: the cure is a reserved decision (retention/deletion, production DDL, containment, merge-policy inputs).

## All scheduled workflows on `main`

Last five `schedule` runs, newest first.

| Workflow | Cron | Last 5 scheduled conclusions |
|---|---|---|
| `ci-doctor.yml` | `0 6 * * *` | failure ×5 |
| `db-health-tripwire.yml` | `0 */6 * * *` | failure ×5 |
| `grading-staleness-check.yml` | `0 6 * * *` | failure ×5 |
| `live-schema-parity.yml` | `17 9 * * *` | failure ×5 |
| `pipeline-health-monitor.yml` | `0 10 * * *` | failure ×5 |
| `ingestor-staleness-alert.yml` | `*/5 * * * *` | failure ×5 |
| `worktree-cleanup.yml` | `7 3 * * *` | failure ×5 |
| `model-performance-monitor.yml` | `7 6 * * *` | success ×5 |
| `ops-reconcile.yml` | `0 6 * * *` | success ×5 |
| `readiness-refresh.yml` | `0 */6 * * *` | success ×5 |
| `state-ttl-enforcer.yml` | scheduled | success ×5 |
| `ci-dispatch-watchdog.yml` | `*/15 * * * *` | success ×5 |
| `ops-burn-in-monitor.yml` | `0 */6 * * *` | success ×5 |
| `ops-daily-digest.yml` | `7 17 * * 1-5` | success ×5 |
| `queue-grooming.yml` | `7 2 * * *` | success ×5 |
| `reconcile-stale-lanes.yml` | `0 */6 * * *` | success ×5 |
| `warehouse-archive-conveyor.yml` | scheduled | success ×5 |
| `stale-lane-alerter.yml` | `0 */6 * * *` | success ×5 |
| `track-a-monitor.yml` | `23 */6 * * *` | success ×5 |

`required-check-refresh.yml` is not scheduled. It runs on `issue_comment` and `repository_dispatch`,
and is included below because it is one of the eight monitors in scope.

## The eight monitors in scope

| # | Monitor | Last 5 runs (newest first) | Failing step | Root cause (from logs) | Classification | This PR |
|---|---|---|---|---|---|---|
| 1 | DB Health Tripwire (`db-health-tripwire.yml`) | failure ×5 (47609539647, 47583153837, 47532818100, 47481652045, 47414224428) | Report DB health verdict | 11 checks tripped. Five `autovacuum_staleness` and two `toast_bloat` criticals are false: no manual `last_vacuum` was scored critical, idle ingest tables read "never run" after the 2026-09-23 stats reset, `provider_offer_history` is a partitioned parent with no stats, and an append-only jsonb table keeps ~99% of its bytes in TOAST. Four `table_size` findings are real: `provider_offer_history` 8106 MB, `system_runs` 1752 MB, `raw_payloads` 694 MB, `odds_snapshots` 427 MB. The alert path was also dead: `Linear API error: Entity not found: Issue`. | false positive (7 checks) + **real fault (4 size checks) that needs a Griff decision** on retention | Ported #1847 (trigger-based autovacuum against effective per-relation reloptions, partition-tree members, TOAST dead-tuple ratio). Alerts now go to the GitHub issue in `vars.DB_TRIPWIRE_ALERT_ISSUE`; Linear wiring removed. Size thresholds unchanged, so the monitor **stays red on size** until Griff decides retention. |
| 2 | Grading staleness (`grading-staleness-check.yml`) | failure ×5 (47535550111, 47354364157, 47050775280, 46788237740, 46486804359) | Check grading staleness | "84 of 84 grading.run(s) in the last 24h completed with 0 picks graded." Read-only SQL: 82 runs `outcome_class=degraded_stale_input`, input `stale`, no errors; 1 in-flight run with input `missing`; 2 runs recorded `Failed to load event by id: TypeError: fetch failed` (picks `4d85680d`, `9ce2f5af`). No game result since 2026-06-30. | expected-because-parked (82–83 runs) + **real fault** (2 runs with transient fetch errors) | With `PROVIDER_INGESTION_POSTURE=parked`, error-free zero-graded runs with stale or missing input report PARKED. Runs that recorded errors still fail the run, so today's reading would stay red on the 2 fetch failures. |
| 3 | Live schema parity (`live-schema-parity.yml`) | failure ×5 (47551183425 scheduled; 47529888822, 47528245894, 47454957992, 47454531309 on PRs) | Authorize schema drift gate | All relations, columns, constraints, indexes, policies and triggers match. Extensions: expected 5, live 6. One unauthorized finding: `extensions changed vault.supabase_vault`. `pg_net` and `pg_cron` are already allowlisted. | **needs Griff decision** | Reported only. Allowlisting `vault.supabase_vault` changes a drift gate policy input, and the alternative is production DDL. Both are reserved for Griff. |
| 4 | Pipeline health (`pipeline-health-monitor.yml`) | failure ×5 (47555259735, 47402185227, 47105230449, 46835186195, 46534621916) | Generate pipeline health report | Nine criticals, all from 3 `discord:canary` outbox rows `pending` for ~184,000 minutes (~128 days) on a target the deployed worker does not poll. SLO `queue_age`, `delivery_freshness` and `queue_availability` read BREACHED. Also warns about 32 `processing` rows on `utv2-1497-canary-*` targets. Delivery truth and the authority boundary are CLEAN. | **needs Griff decision** | Reported only. The only cure is to clear, reroute or disposition stranded canary rows, and that is a standing hold. |
| 5 | Ingestor freshness (`ingestor-staleness-alert.yml`) | failure ×5 (47640903640, 47599401055, 47571565143, 47526219082, 47478959051) | Check ingestion and alert-system freshness | `cycle`, `offers` and `results` are ~228,800 minutes (~159 days) stale. The latest cycle failure is `zero_offers` for `sgo/NFL`, from before parking. `alert.detection` and `alert.notification` are OK. The alerting-pass job is green. | expected-because-parked | With `PROVIDER_INGESTION_POSTURE=parked`, stale provider freshness and an old cycle failure report PARKED, annotated and not paged. Fresh provider data while parked, a missing timestamp, a recent cycle failure and any alert-system fault stay CRITICAL. |
| 6 | CI Doctor (`ci-doctor.yml`) | failure ×5 (47536007254, 47355092750, 47052133314, 46789969950, 46488333343) | Run ci-doctor | Local reproduction exits 1 with verdict FAIL. CW4 flags `pull_request_target`, `repository_dispatch` and `workflow_run` as unsupported triggers. CW5 flags the local composite action `./.github/actions/supabase-pooler-url` as an invalid `uses` ref. CW6 flags secrets missing from the inventory. CS1/CP1–7 hit 401, because the job token cannot list secrets or branch protection. CR2 reports `verify` and `proof-regression` missing from main's required checks. CH1–3 report no run history. | **real fault in the monitor** (stale rule inventories and insufficient token scope), mostly false positives on the repository | Not changed here. The inventories it validates (required checks, branch protection, secret inventory) are merge-authority policy inputs. Needs its own work order, and the CR2 inventory question needs Griff. |
| 7 | Worktree cleanup (`worktree-cleanup.yml`) | failure ×5 (47645191232, 47515982331, 47263939315, 47015908257, 46741892529) | Remove stale worktrees | `[lane-clean] fatal: Missing --issue UTV2-####`. `ops:lane-clean` became a per-issue, validator-first dry run that requires `--issue <ID> --dry-run` and deletes nothing. A fresh runner has no `.out/worktrees/` anyway. The job also bound a retired `LINEAR_API_TOKEN`. | real fault (workflow/CLI contract drift); not a risk control | Schedule removed: it never removed a worktree, it only produced a red run every night. Kept as an on-demand, read-only cleanup plan for one lane (`--issue "$ISSUE" --dry-run --json`, `contents: read`, no Linear). |
| 8 | Required Check Refresh (`required-check-refresh.yml`) | failure, failure, success, success, success (47657568923, 47650507207, 47616634178, 47616632235, 47616506636) | Resolve trusted signal and retry exact-head native run | `issue_comment does not identify a pull request; refusing refresh.` A comment on a plain issue (not a PR) fails the run. This is a known non-signal run. | false positive | Not changed here. PR #1871 (WORK-2026120303) owns this fix. See its status below. |

## PR #1871 status (WORK-2026120303)

Head `1a2d247f5`, draft, base `32f8bd24e`. It is 9 commits behind `origin/main` and merges cleanly.
It was **not** updated, because merging `main` would not clear its blockers:

- No lane manifest `docs/06_status/lanes/WORK-2026120303.json`. This fails Sync tier label, WFR-v2 Validators, T1 Proof Gate, Return review packet and File scope lock. Fix: run `ops:lane-start` on the laptop.
- No `executor-result/v1` comment (Executor Result Validation).
- `verify` failed closed because `staging-db-proof` was cancelled.
- Check issue references read a PR body that, at run time, cited WORK-2026120301 and WORK-2026120302. The body now cites only WORK-2026120303, but that check runs only on a new event.
- Merge Gate is blocked for all of the above. As a T1 PR it also needs `t1-approved` and a `pm-verdict/v1`.

## What stays red after this PR, on purpose

- **DB tripwire:** the four table-size findings. Retention and deletion (cron job 5) are reserved for Griff.
- **Grading staleness:** any run that recorded grader errors, even while parked.
- **Live schema parity:** `vault.supabase_vault` (Griff).
- **Pipeline health:** the stranded `discord:canary` rows (Griff; standing hold).
- **CI Doctor:** a separate work order.

## Operator configuration after merge (repository variables, not secrets)

- `DB_TRIPWIRE_ALERT_ISSUE`: a GitHub issue number in this repository. Unset means tripwire findings are annotated but no comment is posted.
- `PROVIDER_INGESTION_POSTURE`: set it to `parked` to declare the current posture. Unset keeps today's fail-closed behaviour. Setting it is a declaration only. It changes no runtime, containment or delivery state, and it must be reset to `active` (or unset) at any SGO reactivation.
