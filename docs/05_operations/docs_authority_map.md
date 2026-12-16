# Docs Authority Map

This file defines how Unit Talk V2 documentation is ranked, what is current authority, and what is historical evidence only.

## Metadata

| Field        | Value                            |
| ------------ | -------------------------------- |
| Owner        | Program Owner                    |
| Status       | Ratified                         |
| Ratified     | 2026-03-20                       |
| Last Updated | 2026-12-16 founder reconciliation (WORK-2026121548) |

## Truth Rules

Docs are authority for contracts, policies, and historical proof. Docs are not automatically proof that the runtime is currently healthy.

When current state is disputed, `docs/05_operations/EXECUTION_TRUTH_MODEL.md` §1 (canonical, T0) is the authority and wins over this file. Its order is:

1. GitHub `main`: shipped code, merge SHAs, CI on the merge.
2. The proof bundle tied to the merge SHA.
3. The lane manifest in `docs/06_status/lanes/*.json`, active statuses only.
4. Linear issue state: workflow intent, ownership and tier label; never proof that code is merged.
5. Chat, memory and agent claims: context only, never authoritative.

Runtime commands such as `pnpm runtime:health`, `pnpm pipeline:health` and `pnpm readiness:report` establish current runtime state and override any status snapshot. `docs/06_status/CURRENT_STATE.md` is the dated status snapshot (its "Last verified" line states when; it is not current runtime or readiness truth, and `docs/mission/plan.md` plus the readiness ledger are newer); `docs/06_status/PROGRAM_STATUS.md` is superseded (its first line says so, and `docs/mission/spec.md` agrees) and is audit history only, as are `ISSUE_QUEUE.md`, closed proof bundles, dated audits, archived phase evidence, and superseded schemas.

If a status doc says something is green but a live command fails, the live command wins until the status doc is regenerated.

## Tier 1 - Principles

| File                                    | Purpose                                      | Owner         |
| --------------------------------------- | -------------------------------------------- | ------------- |
| `docs/01_principles/rebuild_charter.md` | Why V2 exists and non-negotiable constraints | Program Owner |
| `docs/01_principles/system_context.md`  | Runtime systems and control boundaries       | Program Owner |

## Tier 2 - Architecture Contracts

| File                                    | Purpose                                                                                   | Owner                   |
| --------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------- |
| `docs/02_architecture/domain_model.md`  | Core entities and flows                                                                   | Architecture            |
| `docs/02_architecture/rebuild_scope.md` | What is in and out of V2 scope                                                            | Architecture            |
| `docs/02_architecture/contracts/*.md`   | Runtime, lifecycle, settlement, distribution, environment, and writer-authority contracts | Architecture / Platform |
| `docs/02_architecture/SCHEMA_FACTS.md`  | Current schema facts and gotchas                                                          | Architecture            |

## Tier 3 - Product Contracts

| File                                              | Purpose                                       | Owner        |
| ------------------------------------------------- | --------------------------------------------- | ------------ |
| `docs/03_product/PLATFORM_SURFACES_AUTHORITY.md`  | Platform surface registry. Partly superseded: its LIVE labels are from March 2026 | Product      |
| `docs/03_product/COMMERCIAL_FEATURE_LEDGER.md` | What is built, tested, deployed and accepted, with evidence; the competitor matrix | Product |
| `docs/03_product/WHOP_MEMBERSHIP_LIFECYCLE_CONTRACT.md` | Purchase, trial, expiry, roles, refunds, referrals and reconciliation | Griff / Product |
| `docs/03_product/MEMBERSHIP_PRODUCT_CONTRACT.md` | Canonical membership destination: tier entitlements, pricing authority, public settled transparency and activation rules; supersedes older conflicting tier promises | Griff / Product |
| `docs/03_product/DISCORD_SERVER_ARCHITECTURE_CONTRACT.md` | Canonical final Discord server architecture submitted under UTV2-1945: exact PM blueprint, channel jobs, permissions, capper forums and publishing boundaries. Target design, not proof of activation | Griff / Product |
| `docs/03_product/COMMAND_CENTER_PRODUCT_CONTRACT.md`  | **Sole product authority for Command Center** — purpose, users, launch scope and non-goals, information architecture, page catalog, data-truth rules, read/write boundaries, auth expectations, operator workflows, state terminology, UX behaviour, launch acceptance. No other Command Center document is product or operations authority. | Product      |
| `docs/05_operations/MEMBER_TIER_MODEL_CONTRACT.md` | Mechanics of the tier table and role sync. Entitlements come from the membership contract | Platform     |
| `docs/03_product/DISCORD_COMMAND_CATALOG.md`      | March 2026 command list, out of date. The code is the list until it is rebuilt | Product      |
| `docs/03_product/*CONTRACT.md`                    | Product-surface contracts                     | Product      |
| `docs/mission/intent.md`, `spec.md`, `plan.md` | Mission set. `intent.md` is Griff-owned (founder direction of 2026-12-16 governs the current goal); `spec.md` is an outcome and contract index; `plan.md` is the one roadmap, owned by Claude. Introduce no readiness threshold; `T1_PRODUCTION_READINESS_CONTRACT.md` stays the sole definition. | Griff / Claude |
| `docs/03_product/*/intent.md`                     | Product intent — what a product is for and must do; indexes the canonical contracts that govern it, reconciles contradictions by correcting them in place, and marks gaps. Not a contract, not a gate, introduces no threshold. Where it disagrees with a canonical contract, the contract wins. | Product      |
| `docs/discord/*.md`                               | Discord message, embed, and cadence contracts | Product      |
| `docs/03_contracts/*.md`                          | Domain consumer contracts                     | Architecture |

### Archived or superseded on 2026-12-16

Each archived path keeps a short pointer file. Originals stay in Git history; no second copy is kept.

| Old document | Use instead | Original |
| --- | --- | --- |
| `docs/03_product/MEMBER_ROLE_ACCESS_AUTHORITY.md` | Membership contract; `MEMBER_TIER_MODEL_CONTRACT.md` for mechanics | [original](https://github.com/griff843/Unit-Talk-v2/blob/7e18cef6fb3fe23da50b705a34b32822a969f2b8/docs/03_product/MEMBER_ROLE_ACCESS_AUTHORITY.md) |
| `docs/03_product/MEMBER_ROLE_ACCESS_READINESS_AUDIT.md` | Feature ledger | [original](https://github.com/griff843/Unit-Talk-v2/blob/7e18cef6fb3fe23da50b705a34b32822a969f2b8/docs/03_product/MEMBER_ROLE_ACCESS_READINESS_AUDIT.md) |
| `docs/05_operations/PS_M1_COMMERCIAL_FOUNDATION_CONTRACT.md` | Membership and Whop contracts | [original](https://github.com/griff843/Unit-Talk-v2/blob/7e18cef6fb3fe23da50b705a34b32822a969f2b8/docs/05_operations/PS_M1_COMMERCIAL_FOUNDATION_CONTRACT.md) |
| `docs/05_operations/DB_SCALING_STRATEGY.md` | `DB_MAINTENANCE_RETENTION_SPEC.md` (a draft, not approved), `WAREHOUSE_ARCHIVE_CONTRACT.md` | [original](https://github.com/griff843/Unit-Talk-v2/blob/7e18cef6fb3fe23da50b705a34b32822a969f2b8/docs/05_operations/DB_SCALING_STRATEGY.md) |
| `docs/05_operations/EXECUTION_MAP.md` | `docs/mission/plan.md` | [original](https://github.com/griff843/Unit-Talk-v2/blob/7e18cef6fb3fe23da50b705a34b32822a969f2b8/docs/05_operations/EXECUTION_MAP.md) |
| June edition of `docs/06_status/CURRENT_STATE.md` | The same path, rewritten | [original](https://github.com/griff843/Unit-Talk-v2/blob/7e18cef6fb3fe23da50b705a34b32822a969f2b8/docs/06_status/CURRENT_STATE.md) |
| November edition of `docs/mission/plan.md` | The same path, rebuilt | [original](https://github.com/griff843/Unit-Talk-v2/blob/7e18cef6fb3fe23da50b705a34b32822a969f2b8/docs/mission/plan.md) |

Superseded where they are, because their folders are outside that change:

| Document | Why |
| --- | --- |
| `docs/discord/daily_cadence_spec.md` | Recap times and cadence come from `docs/05_operations/RECAP_CONTRACT.md` |
| `docs/discord/specs/ONBOARDING_CONTENT_ARCHITECTURE.md` | Trial and tier wording comes from the membership contract |

Removed historical product files are intentionally absent from this checkout. Do not cite old filenames such as `program_surfaces.md`, `ROLE_ACCESS_MATRIX.md`, or `command_center_truth_surface_prd.md` as active references.

### Discord — product destination versus implementation evidence

For final membership entitlements and promises, `MEMBERSHIP_PRODUCT_CONTRACT.md` takes precedence
over older role-access, command, surface and message documents. The Discord architecture contract
specifies the PM-approved server destination under that membership authority; its status and
ratification dependency remain explicit in the contract. The paired
`docs/05_operations/DISCORD_SERVER_MIGRATION_PLAN.md` accounts for every audited production channel,
roles, automation, non-executed waves and acceptance requirements, including a conflict ledger.

Neither document activates a runtime target, changes a kill switch, rewrites current implementation
truth or declares a service Live. Existing routing, access, command and embed contracts retain their
implementation scope at their stated evidence dates until separately reconciled. Current code and
deployment evidence, not historical LIVE labels, establish current behavior.

### Command Center — one authority, and only one

Command Center previously accumulated more than twenty documents across `docs/03_product/`,
`docs/05_operations/` and `docs/02_architecture/contracts/`, several of which independently declared
themselves canonical, ratified or implementation-gating over overlapping scope.

All of them are now archived under `docs/archive/command-center/`, each with a deprecated pointer
stub left at its original path so that references inside sealed proof bundles and closed lane
manifests keep resolving. **A stub is not authority, and neither is the archived original.**

The single authority is `docs/03_product/COMMAND_CENTER_PRODUCT_CONTRACT.md`. Do not cite
`COMMAND_CENTER_REDESIGN_CONTRACT.md`, `COMMAND_CENTER_PHASE_2_CONTRACT.md`,
`COMMAND_CENTER_WAVE_3_CONTRACT.md`, `COMMAND_CENTER_LIFECYCLE_MINIMUM_SPEC.md`,
`T1_COMMAND_CENTER_BURNIN_TRUTH_CONTRACT.md`, `CC_IA_RATIFICATION.md`, `CC_OPERATIONS_IA.md`, or any
other `CC_*` or `*_WORKSPACE_MVP` document as an active reference.

`apps/command-center/CLAUDE.md` remains as an engineering instruction file for that package. It
defines no product behaviour and points at the contract.

## Agent Onboarding

| File | Purpose | Owner |
| ---- | ------- | ----- |
| `docs/START_HERE.md` | Canonical 10-minute agent onboarding entry point — orientation sequence, skills quick-reference, invariants checklist, common pitfalls | Program Owner |

## Tier 4 - Operational Docs

| File                                                                                                  | Purpose                                                                                                | Owner         |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------- |
| `docs/05_operations/AGENT_OPERATING_MODEL.md`                                                         | Active agent operating model                                                                           | Program Owner |
| `docs/05_operations/DISCORD_SERVER_MIGRATION_PLAN.md` | Discord architecture implementation plan: 65-channel migration accounting, role/access reconciliation, automation ownership, rollback waves and unexecuted acceptance; no production mutation authority | Discord Operations |
| `docs/05_operations/DELEGATION_POLICY.md`                                                             | Delegation and sensitive-path policy                                                                   | Program Owner |
| `docs/05_operations/LANE_MANIFEST_SPEC.md`                                                            | Lane manifest lifecycle and schema                                                                     | Program Owner |
| `docs/05_operations/TRUTH_CHECK_SPEC.md`                                                              | Truth-check gate contract                                                                              | Program Owner |
| `docs/05_operations/EVIDENCE_BUNDLE_TEMPLATE.md`                                                      | Canonical full evidence-bundle template                                                                | Program Owner |
| `docs/05_operations/R1_R5_OPERATING_RULE.md` and `docs/05_operations/r1-r5-rules.json`                | R-level verification rules                                                                             | Program Owner |
| `docs/05_operations/DB_*.md` and `docs/05_operations/SUPABASE_*.md`                                   | Database operation, migration, rollback, and Supabase policy                                           | Platform      |
| `docs/05_operations/*CONTRACT.md`, `docs/05_operations/*STANDARD.md`, `docs/05_operations/*POLICY.md` | Active operational contracts and standards unless explicitly marked historical inside the file         | Owning lane   |
| `docs/05_operations/lane-manager.md`                                                                  | Retired. Superseded by `LANE_MANIFEST_SPEC.md`; retained only because older references still exist.    | Historical    |
| `docs/05_operations/QUEUE_ORCHESTRATION_DESIGN.md`                                                    | Historical queue design. Linear and lane manifests supersede `ISSUE_QUEUE.md` as live execution truth. | Historical    |
| `docs/archive/GOVERNED_LOOP_SPEC.md`                                                                  | Archived. Governed loop is in production; spec is now implementation history.                          | Archived      |
| `docs/archive/CODEX_*_INTEGRATION_SPEC.md`                                                            | Archived. Codex integration is implemented; specs are implementation history.                          | Archived      |
| `docs/archive/codex_wave_execution_playbook.md`                                                       | Archived. Wave execution model is implemented; playbook is historical reference.                       | Archived      |

## Tier 5 - Current Status And Evidence

| File                                    | Purpose                                                                                                                                               | Authority Within Tier |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `docs/06_status/CURRENT_STATE.md`       | Dated program-status snapshot; check its "Last verified" line, live evidence overrides it                                                              | Status snapshot       |
| `docs/06_status/PROGRAM_STATUS.md`      | Superseded (its first line says so); audit history only, not a status source                                                                          | Historical only       |
| `docs/06_status/SYSTEM_STATE.md`        | Volatile generated/current checkout snapshot                                                                                                          | Current snapshot      |
| `docs/06_status/lanes/*.json`           | Repo-local lane manifests. Active state is determined by filtering to active statuses only; closed/done/merged files are historical records in place. | Execution truth       |
| `docs/06_status/proof/**`               | Proof and evidence archive. Current only when referenced by an active lane, PR, or recent closeout.                                                   | Evidence archive      |
| `docs/06_status/KNOWN_DEBT.md`          | Known-debt pointer index                                                                                                                              | Debt index            |
| `docs/06_status/INCIDENTS/**`           | Incident history                                                                                                                                      | Operational history   |
| `docs/06_status/ISSUE_QUEUE.md`         | Deprecated historical work queue. Linear is live execution state.                                                                                     | Historical only       |
| `docs/06_status/PROOF_BUNDLE_SCHEMA.md` | Superseded proof schema. New bundles use `EVIDENCE_BUNDLE_TEMPLATE.md`.                                                                               | Historical only       |
| `docs/06_status/PROOF_TEMPLATE.md`      | Historical T1 proof template. New simple proofs use `docs/06_status/proof/PROOF-TEMPLATE.md`; full bundles use `EVIDENCE_BUNDLE_TEMPLATE.md`.         | Historical template   |
| Dated audits and phase evidence bundles | Historical evidence snapshots                                                                                                                         | Historical only       |

## Conflict Rules

1. Tier 5 never overrides Tier 2 or Tier 3.
2. Operational docs must not contradict principles, contracts, or product identity.
3. Status snapshots (`CURRENT_STATE.md`; `PROGRAM_STATUS.md` is superseded history) are not runtime proof; live runtime commands win.
4. Linear is authoritative for current issue state. GitHub is authoritative for PR/check state.
5. Lane manifests are the repo-local execution record. Closed/done/merged manifests are history, not active work.
6. `ISSUE_QUEUE.md` is historical only.
7. Closed proof bundles, dated audits, and phase evidence do not prove current runtime health.
8. Legacy repo references never override V2 docs; see `docs/05_operations/legacy_repo_reference_boundary.md`.

## Doc Lifecycle

| State      | Meaning                                        |
| ---------- | ---------------------------------------------- |
| Draft      | Not ratified; not binding                      |
| Ratified   | Authoritative; changes require owner approval  |
| Deprecated | Superseded; kept with successor link           |
| Archived   | Historical only; not a current source of truth |
