# Mission Spec — required outcomes and canonical contract index

This file states what the mission must produce and points at the contracts that already hold
authority for each area. It is an **index plus outcome statement**, not a specification.

Nothing here overrides a canonical doc. If this file and a canonical doc disagree, **the canonical
doc wins and this file is stale** — fix the index, never the contract.

Rule: do not write a new contract when one exists. Extend the canonical one.

---

## Required outcomes

The mission is complete when all four hold at once:

1. **The production-readiness contract passes on its own terms.**
   `docs/05_operations/T1_PRODUCTION_READINESS_CONTRACT.md` passes using the live evidence it
   requires, across every dimension it defines, at the thresholds it sets. This document introduces
   no threshold of its own and no alternate scoring.

2. **Milestone 1 has actually been performed**, by Griff, end to end, against the deployed system —
   not simulated, not asserted from tests. The seven steps are enumerated in `intent.md`. This is
   **historically satisfied** (2026-09-09, pick `dfcd9486`; re-proved 2026-09-28) and is evidence,
   not the remaining finish line. The intermediate outcomes below carry the current work.

3. **The system is operationally usable as the intended product** — a capper can submit, the
   pipeline grades and settles, an operator can observe it through the intended surface, and
   delivery behaves as the delivery contracts specify.

4. **The safety boundaries still hold**, demonstrably: reserved actions still require Griff,
   production containment is still fail-closed unless a milestone authorized otherwise, and the
   direct-`main` prohibition has not been bypassed.

An individual PR merging, a ticket closing, CI turning green, or a subtask completing satisfies
none of these.

### Intermediate outcomes (ratified by Griff 2026-10-13, issue #1747)

These are stepping stones toward the four outcomes above. They are **not** readiness thresholds and
define no alternate scoring; the sole readiness definition stays the T1 contract.

- **A. Quantity-driven internal operating milestone.** Real Track Only picks from authorized
  identities persist with truthful provenance, are observed in the governed Command Center, are
  manually settled and corrected where real, and capper history and statistics reconcile to the
  persisted rows — with zero member delivery. Success is measured by quantity, diversity, truthful
  completion and reconciliation, never by a calendar window. The working measurement lives in
  `plan.md`; Griff decides whether it is satisfied. Submitting and manually settling a Track Only
  pick requires neither SGO nor an event feed.
- **B. Pre-SGO engineering completion.** Every meaningful data-independent P0/P1 prerequisite for
  provider ingestion, event/result matching, automated grading, CLV plumbing, models, operator
  views, security, observability, recovery and commerce is built and proven on staging and fixtures
  before paid SGO activation is requested. Parked ingestion and stale grading are distinguished from
  implementation defects.
- **C. SGO activation is a separate Griff gate**, taken only after an evidence-backed minimal
  usage, coverage, cost and rollback plan. It is never implied by A or B.

Sections below that carry a "Milestone 1" heading index the contracts that governed that historical
milestone; they remain the canonical contracts for Smart Form submission and Track Only semantics.

---

## Readiness authority

| Question | Canonical doc |
|---|---|
| Is Unit Talk production-ready? | `docs/05_operations/T1_PRODUCTION_READINESS_CONTRACT.md` |
| Elite / syndicate-tier thresholds (**not** production readiness) | `docs/05_operations/SYNDICATE_PROOF_STANDARD.md`, `T1_SYNDICATE_READINESS_CONTRACT.md` |
| Canary mechanics for the readiness rollout | `docs/05_operations/PRODUCTION_READINESS_CANARY_PLAN.md` |
| Launch gate definition | `docs/05_operations/LAUNCH_GATE_DEFINITION.md` |

No competing readiness threshold may be introduced anywhere else.

## Product and commercial

| Concern | Canonical doc |
|---|---|
| Founder direction, 2026-12-30 (current) and 2026-12-16 | `docs/mission/intent.md` |
| Tiers, entitlements, customer promises | `docs/03_product/MEMBERSHIP_PRODUCT_CONTRACT.md` |
| Purchase, trial, expiry, roles, refunds, referrals | `docs/03_product/WHOP_MEMBERSHIP_LIFECYCLE_CONTRACT.md` |
| What is built, tested, deployed and accepted; competitors | `docs/03_product/COMMERCIAL_FEATURE_LEDGER.md` |
| Discord areas, access and game-day threads | `docs/03_product/DISCORD_SERVER_ARCHITECTURE_CONTRACT.md` |
| Command Center and owner research | `docs/03_product/COMMAND_CENTER_PRODUCT_CONTRACT.md` |
| Smart Form product intent | `docs/03_product/smart-form/intent.md` |
| Recaps | `docs/05_operations/RECAP_CONTRACT.md` |
| Capper program | `docs/05_operations/T1_CAPPER_ONBOARDING_CONTRACT.md` |

## Milestone 1 — Smart Form "Track Only" pilot

| Concern | Canonical doc |
|---|---|
| Smart Form v1 behavior | `docs/05_operations/T1_SMART_FORM_V1_CONTRACT.md` |
| Operator submission semantics | `docs/05_operations/SMART_FORM_V1_OPERATOR_SUBMISSION_CONTRACT.md` |
| Capper / provider identity | `docs/05_operations/SMART_FORM_PROVIDER_IDENTITY_REQUIREMENTS.md`, `T1_CAPPER_ONBOARDING_CONTRACT.md` |
| Sportsbook constraints | `docs/05_operations/SMART_FORM_SPORTSBOOK_CONSTRAINT_CONTRACT.md` |
| Live offer UX | `docs/05_operations/T1_SMART_FORM_LIVE_OFFER_UX_CONTRACT.md` |
| Internal pick approval | `docs/05_operations/INTERNAL_PICK_APPROVAL_PROTOCOL.md` |
| Delivery must not fire (Track Only) | `docs/05_operations/DELIVERY_KILL_SWITCH.md`, `delivery_operating_model.md` |
| Runtime mode / containment semantics | `docs/05_operations/RUNTIME_MODE_CONTRACT.md`, `SIMULATION_MODE_CONTRACT.md` |

## Domain and pipeline

| Concern | Canonical doc |
|---|---|
| Canonical pick shape and metadata | `docs/05_operations/PICK_METADATA_CONTRACT.md`, `SYSTEM_PICK_CONTRACT.md` |
| Betting taxonomy | `docs/05_operations/T1_CANONICAL_BETTING_TAXONOMY_CONTRACT.md` |
| Score provenance | `docs/05_operations/SCORE_PROVENANCE_STANDARD.md` |
| Grading / settlement | `docs/05_operations/T1_AUTOMATED_GRADING_CONTRACT.md`, `T2_CLV_SETTLEMENT_WIRING_CONTRACT.md` |
| CLV / closing line | `docs/05_operations/T1_CLV_CLOSING_LINE_WIRING_CONTRACT.md` |
| Delivery / outbox | `docs/05_operations/DELIVERY_ADAPTER_HARDENING_CONTRACT.md`, `DISCORD_CIRCUIT_BREAKER_CONTRACT.md` |
| Provider ingestion | `docs/05_operations/T1_PROVIDER_INGESTION_CONTRACT.md`, `PROVIDER_AUTHORITY_LOCK.md` |
| Reference data | `docs/05_operations/T1_REFERENCE_DATA_SEEDING_AND_RECONCILIATION_POLICY.md` |

## Architecture and data

| Concern | Canonical doc |
|---|---|
| Architecture reference | `docs/CODEBASE_GUIDE.md` |
| DB architecture | `docs/05_operations/DB_ARCHITECTURE_SPEC.md` |
| Migration workflow | `docs/05_operations/DB_MIGRATION_WORKFLOW.md` |
| Retention and archive | `docs/05_operations/DB_MAINTENANCE_RETENTION_SPEC.md` (draft), `WAREHOUSE_ARCHIVE_CONTRACT.md` |
| Postgres roles / privileges | `docs/05_operations/POSTGRES_ROLE_MODEL.md` |
| Live schema types | `packages/db/src/database.types.ts` (generated — `pnpm supabase:types`) |

## Execution and governance — mostly history

**Changed 2026-12-30:** lanes, tiers and proof bundles are retired. `CLAUDE.md`, "Merging", decides how work merges. The
lane, truth-check, closeout, three-lane, delegation, operating-model, evidence-bundle, R-level and concurrency documents
below are history. The roadmap, the modeling sequence and the docs authority map still apply.

| Concern | Canonical doc |
|---|---|
| Execution truth model and truth hierarchy | `docs/05_operations/EXECUTION_TRUTH_MODEL.md` |
| Lane manifest schema and lifecycle | `docs/05_operations/LANE_MANIFEST_SPEC.md` |
| Done-gate (`ops:truth-check`) | `docs/05_operations/TRUTH_CHECK_SPEC.md` |
| Closeout truth | `docs/05_operations/CLOSEOUT_TRUTH_POLICY.md` |
| Three-lane workflow | `docs/05_operations/WORKFLOW_SPEC.md` |
| Delegation policy (tiers, reshaping) | `docs/05_operations/DELEGATION_POLICY.md` |
| Operating model | `docs/05_operations/OPERATING_MODEL_SONNET5.md` |
| Evidence bundle template | `docs/05_operations/EVIDENCE_BUNDLE_TEMPLATE.md` |
| R-level evidence rule | `docs/05_operations/R1_R5_OPERATING_RULE.md`, `r1-r5-rules.json` |
| Lane concurrency limits | `docs/governance/LANE_CONCURRENCY_POLICY.md` |
| The one roadmap | `docs/mission/plan.md` (replaced `EXECUTION_MAP.md`, archived 2026-12-16) |
| Modeling sequence | `docs/05_operations/MODELING_SEQUENCE.md` |
| Docs authority map | `docs/05_operations/docs_authority_map.md` |

## Safety boundaries

| Boundary | Canonical doc |
|---|---|
| Merge authority (mechanical) | `.github/workflows/merge-gate.yml` |
| Direct-`main` bypass prohibition | `docs/05_operations/DIRECT_MAIN_BYPASS_POLICY.md` |
| Standing guardrails | `docs/05_operations/STANDING_GUARDRAILS.md` |
| Break-glass | `docs/05_operations/BREAK_GLASS_PROTOCOL.md` |
| Required CI checks | `docs/05_operations/REQUIRED_CI_CHECKS.md` |
| Incident response (**DRAFT — non-binding**, see below) | `docs/05_operations/INCIDENT_RUNBOOK.md`, `SUPABASE_WRITE_PATH_INCIDENT_RUNBOOK.md` |

### The incident runbooks are not binding authority

Both incident runbooks declare their own status as **DRAFT** in their second line —
`INCIDENT_RUNBOOK.md` says "DRAFT — PM ratification required before treated as binding process", and
`SUPABASE_WRITE_PATH_INCIDENT_RUNBOOK.md` says "DRAFT". Listing them in a table of safety boundaries
without that qualification would promote them, by placement alone, to an authority their own text
refuses. They are **useful procedure, not binding authority**, until PM ratifies them.

Neither grants any permission. Both state that live production writes remain operator-owned and that
they authorize nothing beyond existing policy. The **ratified** authority for what an agent or
operator may actually do during an incident is:

| Question | Ratified authority |
|---|---|
| What may be run against a live database, and by whom | `docs/05_operations/DB_ENVIRONMENT_OPERATOR_POLICY.md` (RATIFIED) |
| Merging or acting under emergency conditions | `docs/05_operations/BREAK_GLASS_PROTOCOL.md` (Active) |
| What no agent may do regardless of a directive | `docs/05_operations/STANDING_GUARDRAILS.md` |
| Reserved decisions requiring Griff | `docs/mission/intent.md` |

## Program state

| Concern | Doc |
|---|---|
| Program status snapshot (dated; see its "Last verified" line) | `docs/06_status/CURRENT_STATE.md` |
| Program status before 2026-05-20 (**superseded, audit history only**) | `docs/06_status/PROGRAM_STATUS.md` |
| Known debt | `docs/06_status/KNOWN_DEBT.md` |
| Current execution plan | `docs/mission/plan.md` |

`PROGRAM_STATUS.md` declares itself SUPERSEDED in its own first line and names
`docs/06_status/CURRENT_STATE.md` as current state. It is listed here so an agent who finds it knows
what it is, never as a status source to read.

**Live evidence overrides every status snapshot in this table**, including `CURRENT_STATE.md`. Each
of these is a document written at a moment; `main`, the running system, the database and the
readiness ledger are the system itself. Where a snapshot and live evidence disagree, the snapshot is
stale by definition — re-measure, and fix the snapshot rather than reasoning from it.
