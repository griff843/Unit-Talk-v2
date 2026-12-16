# Unit Talk V2 — Master Modeling Sequence

**Status:** Ratified  
**Authority:** UTV2-638 — supersedes any lighter narrative elsewhere  
**Effective:** 2026-04-21

---

## Goal split

| Claim | Requires |
|---|---|
| **Elite-core** | Minimum bar to honestly claim the modeling program is elite |
| **Human-like-core** | Additional layer to honestly claim the system behaves like a sharp human analyst |

---

## Hard rules

- The modeling program **cannot honestly be called elite** until items 1–10 are materially complete and live-proven.
- It **cannot honestly be called human-like** until items 11–14 are materially complete and live-proven.

---

## Founder direction, 2026-12-16

From GitHub issue #1747. It takes effect when Griff approves this merge. It doesn't change the sequence below or
any acceptance standard.

- **Improve what we have and test challengers.** Use a shared base, with specialized models where evidence
  supports them.
- **Numbers must be reproducible.** A language model may explain evidence. It never produces a probability.
- **Test before trust:** out-of-sample results, then a shadow period. Keep every prediction, and report
  calibration, ROI, CLV, sample size and risk. Evaluation and retraining may be automated; someone
  independent verifies a model before it is promoted.
- **Griff approves each official model pick.** Only Griff may ever allow limited publication without that.
  `INTERNAL_PICK_APPROVAL_PROTOCOL.md` describes a future automatic approval by the orchestrator. This
  direction overrides it: **do not build that path.**
- **No pick quota.** A day with no good pick has no pick.
- Models help the owner find ideas. Griff's direction is that they don't have to be certified before a
  human-led launch. Griff approved a separate gate for that on 2026-12-16; its text follows in its own
  PR. Until then, `LAUNCH_GATE_DEFINITION.md` applies as written. No claim about a model's edge is allowed before certification.

---

## Elite-core sequence (items 1–10, strict order)

| # | Issue | Title | Lane |
|---|---|---|---|
| 1 | UTV2-622 | Active champion inventory and sport × market-family gap map | Shared |
| 2 | UTV2-623 | Model-owned scoring profiles by slice | Codex |
| 3 | UTV2-624 | Challenger pipeline per active sport | Shared |
| 4 | UTV2-625 | Feature-completeness enforcement standards | Shared |
| 5 | UTV2-626 | Per-slice calibration measurement | Codex |
| 6 | UTV2-627 | Model health → automatic review / demotion pressure | Codex |
| 7 | UTV2-628 | Execution-quality feedback into trust | Codex |
| 8 | UTV2-629 | Closed-loop learning ledger | Codex |
| 9 | UTV2-630 | Portfolio correlation / concentration intelligence | Codex |
| 10 | UTV2-631 | Bankroll-aware sizing and risk-adjusted ranking | Shared |

---

## Human-like-core sequence (items 11–14, after elite-core)

| # | Issue | Title | Lane |
|---|---|---|---|
| 11 | UTV2-633 | Matchup-context reasoning | Codex |
| 12 | UTV2-634 | Injury / lineup / availability reasoning | Codex |
| 13 | UTV2-636 | Contrarian disagreement tracking and review | Codex |
| 14 | UTV2-635 | Narrative-grade model explanations grounded in actual model evidence | Shared |

---

## Operating discipline

| # | Issue | Title | Lane |
|---|---|---|---|
| 15 | UTV2-632 | Live monthly portfolio review packet from live data | Codex |

---

## Shared issues — Claude standard responsibility

Claude must define the operating standard **first or alongside** implementation for shared issues — never after:

| Issue | Standard responsibility |
|---|---|
| UTV2-622 | Champion inventory schema, gap map format, staleness gate |
| UTV2-624 | Challenger acceptance bar, promotion/demotion policy |
| UTV2-625 | Feature-completeness definition per sport × market-family |
| UTV2-631 | Bankroll/risk policy, operator sizing packet standards |
| UTV2-635 | Explanation quality bar, operator-facing reasoning standard |

---

## Lane guidance

| Lane | Owns in modeling program |
|---|---|
| **Codex** | Implementation-heavy issues: live truth surfaces, model mechanics, data flows, calibration, analytics |
| **Claude** | Governance standards, acceptance framing, review packet design, explanation quality bar |
| **Shared** | Claude defines standard first; Codex implements against it |

---

## Canonical references

- The one roadmap: `docs/mission/plan.md`
- Workflow spec: `docs/05_operations/WORKFLOW_SPEC.md`
- Delegation policy: `docs/05_operations/DELEGATION_POLICY.md`
