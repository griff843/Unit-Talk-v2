# Current State — Unit Talk V2

> **Last verified:** 2026-12-16, from GitHub (`main` at `75c14313e`, pull requests, workflow runs) and existing
> records. Production was not read for this edition.
>
> This is a dated snapshot. Live evidence overrides it. For what happens next, read `docs/mission/plan.md`.
> For each feature, read `docs/03_product/COMMERCIAL_FEATURE_LEDGER.md`. The June edition is in Git history:
> [this file at commit `7e18cef6f`](https://github.com/griff843/Unit-Talk-v2/blob/7e18cef6fb3fe23da50b705a34b32822a969f2b8/docs/06_status/CURRENT_STATE.md).

---

## Now

| Question | Answer on 2026-12-16 |
|---|---|
| What is live? | Release `f93394e1e`, promoted 2026-12-16 by deploy run 49841615876. The run then ended **failed** at a late settings check. Nothing was rolled back |
| Is it healthy? | API, worker and Discord bot: yes, with 0 restarts. The switched-off ingestor keeps restarting (status run 49881659874, 2026-12-16 2:13 PM ET). The fix, WORK-2026121551, is required before the next deploy |
| Are recaps on? | US Eastern times are live. A Griff-approved test window in the private channel may be open until the Thursday 2026-12-17 11 AM ET recap is checked |
| Is member delivery on? | **No.** All four pick targets are kill-switched |
| Is odds collection on? | **No.** New odds last arrived on 2026-06-30 |
| Are system picks on? | **No** |
| Can a capper submit a pick? | Yes, on the deployed Smart Form. It is stored without delivery while the switches are off |
| Has a real pick gone through? | Yes. Two were delivered to a private channel on 2026-12-12 and settled on 2026-12-13 |
| Can someone buy a membership? | Not proved in our records. Trial, VIP and VIP+ each have a price set up in Whop, and Trial shares VIP's product. Griff reports that Codex has already tested Whop extensively (2026-12-16; results not located) |
| Is Unit Talk production-ready? | **No claim is made.** The only test is `docs/05_operations/T1_PRODUCTION_READINESS_CONTRACT.md` |

The GREEN verdict of 2026-06-25 is history. It must not be quoted as today's readiness.

---

## Program states

These are owner-ratified. `docs/00_constitution/CANONICAL_PROGRAM_STATE.md` decides them, and this edition
changes none.

| Program | Status | Note |
|---|---|---|
| P1 Truth Convergence | `ACTIVE_CERTIFIED` | The re-certification date, 2026-08-25, has passed. No record of a re-certification was found for this edition |
| P2 Governance Convergence | `ACTIVE_CERTIFIED` | |
| P3 Decision Integrity Convergence | `ACTIVE_NOT_CERTIFIED` | No edge claim is allowed. Past results may be published as facts, under the rules in the launch gate |
| P4 Execution & Economic Truth Convergence | `CONDITIONAL_NOT_CERTIFIED` | |
| P5 Institutional Runtime Convergence | `FROZEN_NOT_CERTIFIED` | Covers holding, betting or investing a customer's money. Membership payments need the human-led launch gate and Griff's approval instead |

---

## Main blockers to a commercial launch

1. No live data: the safe collection work isn't fully merged or deployed, its full test on staging
   (WORK-2026121531) hasn't passed yet, and the plan and key need Griff.
2. No updates on published picks, no proven injury or lineup source. Game-day thread code exists in the
   previous platform and still has to be ported.
3. Whop handles member access and its products are set up. Trial end, buying VIP early and role removal still have to
   be matched to the tests Griff reports Codex ran. Trial still needs its own product and role.
4. No public results or capper profiles on the website.
5. The human-led launch gate hasn't been passed. It is in `docs/05_operations/LAUNCH_GATE_DEFINITION.md`.

Owners and order: `docs/mission/plan.md` sections 3, 4 and 7.

---

## Where to look

| Question | Source |
|---|---|
| Shipped code | GitHub `main` |
| Running release | The `Ops — Supervisor Status` workflow. The newest `Deploy` run's job log shows what was promoted, even if the run failed later |
| Active lanes | `docs/06_status/lanes/*.json`, active statuses only |
| Readiness measurements | `docs/06_status/readiness/readiness-score.json`, with its own date |
| Known debt | `docs/06_status/KNOWN_DEBT.md` |
| Gap registers as they stood in June | `docs/00_constitution/CERTIFICATION_GAP_REGISTER.md` and the June edition linked above |
