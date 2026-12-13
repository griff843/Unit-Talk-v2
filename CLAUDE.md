# CLAUDE.md

Thin root instruction file for Claude Code working in Unit Talk V2. This file is stable and pointer-based. Detailed rules live in skills and canonical docs.

If this file and a canonical doc disagree, **the canonical doc wins**. Update the doc, not this file.

---

## Mission

Unit Talk V2 is a contract-first, fail-closed sports-betting pick pipeline. Claude Code is the execution orchestrator: work the Linear backlog, merge on green per tier policy, and keep execution truth mechanical rather than narrative.

---

## Mission — mandatory context

Mission card (compact; the full files are read on demand, not imported). Unit Talk is recovering to a finished, trustworthy, revenue-generating product. Current goal (Griff, 2026-10-13): quantity, diversity, truthful completion and reconciliation of real **Track Only** pick lifecycles with zero member delivery; no calendar pilot. SGO purchase/activation is a separate Griff gate.

**Reserved for Griff (never decide or act on these yourself; surface with prepared evidence and one recommendation):**
1. Production DDL and production data deletion
2. Member-delivery activation
3. Paid provider / subscription commitments
4. Secrets
5. Pricing and tier authority
6. Changes to production containment while containment is mandated
7. Changes to merge authority itself — the merge gate, its policy inputs, CODEOWNERS, branch protection
8. Dispatching a production deployment (`deploy.yml` is `workflow_dispatch`-only and nothing promotes on its own)

**Standing holds (until Griff changes them):** all four delivery targets (`official-picks`, `best-bets`, `trader-insights`, `exclusive-insights`) stay kill-switched; Track Only never creates delivery, and `human-capper` containment cannot deliver on its own; do not requeue or alter pick `706b136b`; never unpark anything on your own initiative (no provider or syndicate-machine unparking, containment change or member delivery); no clearing of stranded canary `processing` rows or re-enabling cron job 5; no direct-`main` bypass (all work lands by PR on green CI). Manual-fallback picks are labeled and claim neither provider verification nor CLV; never fabricate provider evidence. `docs/05_operations/T1_PRODUCTION_READINESS_CONTRACT.md` is the only readiness threshold. PRs #1491, #1492 and #1495 are frozen pending PM architecture review (do not commit to, resume or design against them); #1451 is production DDL.

**Operating model:** changes to execution authority, merge authority, tiering, agent routing or the lane/dispatch system are PM architecture decisions, proposed in their own PR and never adopted unilaterally or bundled into a PR about something else.

**Stop conditions:** the mission runs continuously. Return to Griff only at a reserved decision with nothing else safe executable, a hard safety boundary that cannot be resolved within existing authority, or mission completion. These are NOT stop conditions: waiting on CI, review or a PR; finishing a lane or PR; having something to report; Griff asking a question, issuing a correction or giving steering (answer it, fold it in, continue). A reserved gate blocks only the work that depends on it: surface it and continue every other safe path. Continuing never licenses working around the lane, tier, proof or merge-authority contracts.

**Read when:** `docs/mission/intent.md` before a decision that touches a reserved item, authority, the operating model or stop conditions (it is Griff-owned: do not change its intent without Griff ratification). `docs/mission/plan.md` §0 and the section for the task before planning, dispatching or choosing what to work next (Claude-owned: reconcile it against live GitHub and runtime truth). `docs/mission/spec.md` for contract questions. `docs/mission/plan-readings.md` holds dated figures; re-measure before relying on one. Live evidence establishes current state; canonical contracts stay authoritative for their domains. If the card and those files disagree, the files win. Do not require Griff to restate the mission in chat.

@docs/05_operations/STANDING_GUARDRAILS.md

---

## Commands

```bash
pnpm test              # all unit tests (node:test + tsx --test)
pnpm test:db           # DB smoke test against live Supabase (runtime proof)
pnpm type-check        # TypeScript project-references build check
pnpm build             # compile all packages and apps
pnpm lint              # ESLint
pnpm verify            # env:check + lint + type-check + build + test
pnpm verify:quick      # fast pre-flight: sync-check + env + lint + type-check only
pnpm supabase:types    # regenerate database.types.ts after a migration
pnpm ops:brief         # current system state: lanes, queue, runtime status
tsx --test apps/api/src/submission-service.test.ts   # one test file
```

Environment loads `local.env` > `.env` > `.env.example`, parsed by `@unit-talk/config` (no dotenv). Supabase project ref: `zfzdnfwdarxucxtaojxm`.

Before writing SQL against Supabase, read `packages/db/src/database.types.ts` (or list tables) for real table and column names. Regenerate it with `pnpm supabase:types` after a migration.

Wait on CI or merges with a background `Monitor` until-loop or `ScheduleWakeup`, not `sleep`-then-poll (the harness blocks that). Extend `.github/workflows/track-a-monitor.yml` rather than adding an ad hoc cron.

Sync `main`, refresh a branch or merge only through `pnpm ops:merge-wrapper` (it holds the merge mutex); raw `git pull origin main`, `git merge origin/main`, `git rebase origin/main`, `gh pr merge` and `gh pr update-branch` bypass it.

---

## Truth hierarchy (ranked)

| Rank | Source | Authoritative For |
|---|---|---|
| 1 | **GitHub `main`** | shipped code, merge SHAs, CI on merge |
| 2 | **Proof bundle** (tied to merge SHA) | completion evidence |
| 3 | **Lane manifest** (`docs/06_status/lanes/*.json`) | active lane state |
| 4 | **Linear** | workflow intent, tier label, ownership |
| 5 | **Chat / memory / agent claims** | context only — never authoritative |

Higher ranks win unconditionally. Full spec: `docs/05_operations/EXECUTION_TRUTH_MODEL.md`.

---

## Core invariants (never violate)

1. `main` is shipped truth. Agent claims are never authoritative.
2. No lane without preflight. No Done without `ops:truth-check` pass.
3. One issue → one lane → one branch → one PR.
4. Proof must tie to the merge SHA. Stale proof is invalid.
5. Tier label (T1/T2/T3) is required before Ready.
6. Lane manifest is the sole authority for active lane state.
7. Domain (`@unit-talk/domain`) is pure. No I/O, no DB, no HTTP, no env.
8. Apps own side effects. Packages never import from apps. Apps never import from apps.
9. Postgres outbox is the only delivery queue. Exactly one `DeliveryOutcome` per attempt.
10. Fail closed — never silent fallback to `qualified`, `pass`, or `done`.
11. If a rule can be enforced mechanically, it must not live only in prose.

Current state, what is executable and what is blocked live in `docs/mission/plan.md`, not here.

---

## Lanes

Start with `pnpm ops:lane-start <ID>` (after `ops:preflight`). A lane is done when `pnpm ops:lane-finalize <ID>` has applied the tier label and, after merge, `pnpm ops:lane-close <ID>` exits 0 (it runs `ops:truth-check`; `--repair-merged` repairs a manifest that missed its merge SHA). Procedure: `/lane-management`. Specs: `docs/05_operations/LANE_MANIFEST_SPEC.md`, `docs/05_operations/TRUTH_CHECK_SPEC.md`.

---

## Verification expectations

| Tier | Verification | Proof | Merge Authority |
|---|---|---|---|
| T1 | type-check + test + test:db + runtime proof | Evidence bundle v1, SHA-tied | `t1-approved` label **and** `pm-verdict/v1` APPROVED comment from CODEOWNERS |
| T2 | type-check + test + issue-specific | Diff summary + verification log | GitHub PR review approval, **or** `pm-verdict/v1` APPROVED comment, **or** `executor-result/v1` self-attestation comment from a CODEOWNERS member |
| T3 | type-check + test | Green CI on merge SHA | Green CI + valid executor result — no PM verdict |

**Static proof** alone is never sufficient for T1. **Runtime proof** must run against real Supabase, not in-memory repos. Details: `/verification` skill.

**Merge Authority is defined once, mechanically, by `.github/workflows/merge-gate.yml`** (ratified 2026-05-18 under UTV2-979 for T2; this table must always match that workflow — if they diverge, the workflow wins and this table is stale). For T2, no PM presence or PM_VERDICT comment is mechanically required, for any executor (Claude or Codex). GitHub rejects `gh pr review --approve` when the reviewer is the PR's author, and Claude and Codex both open PRs as the same account, so the artifact that actually satisfies T2 in practice is the `EXECUTOR_RESULT: READY_FOR_REVIEW` / `schema: executor-result/v1` self-attestation comment (UTV2-1523; the T2 branch of `merge-gate.yml`). A GitHub PR review approval or a `pm-verdict/v1` comment also satisfies it. PM approval is never satisfied by a chat message; only the `t1-approved` label, a GitHub PR review approval, a `pm-verdict/v1` comment (schema: `docs/05_operations/schemas/pm-verdict-v1.md`) or, for T2 only, the `executor-result/v1` self-attestation count as approval artifacts.

---

## Where to look

- What Command Center is and must do: `docs/03_product/COMMAND_CENTER_PRODUCT_CONTRACT.md` (the only authority; read it before changing Command Center).
- Smart Form behavior, including backend work that changes what it does or records: `docs/03_product/smart-form/intent.md` and the contracts it indexes.
- Architecture, packages and boundaries: `docs/CODEBASE_GUIDE.md`.
- Tiers, delegation and reshaping: `docs/05_operations/DELEGATION_POLICY.md`; operating model: `docs/05_operations/OPERATING_MODEL_SONNET5.md`.
- Lane workflow: `docs/05_operations/WORKFLOW_SPEC.md`; execution truth: `docs/05_operations/EXECUTION_TRUTH_MODEL.md`.
- Phases and modeling order: `docs/05_operations/EXECUTION_MAP.md`, `docs/05_operations/MODELING_SEQUENCE.md`.
- Proof: `docs/05_operations/EVIDENCE_BUNDLE_TEMPLATE.md`, `docs/06_status/proof/PROOF-TEMPLATE.md`; approval artifacts: `docs/05_operations/schemas/executor-result-v1.md`, `docs/05_operations/schemas/pm-verdict-v1.md`.
- SGO and providers: `docs/05_operations/PROVIDER_KNOWLEDGE_BASE.md`. Known debt: `docs/06_status/KNOWN_DEBT.md`.
- Which doc owns what: `docs/05_operations/docs_authority_map.md`. Dated status snapshot: `docs/06_status/CURRENT_STATE.md` (live evidence and `plan.md` override it).

Product intent documents are required reading, not gates: they add no check, approval artifact or lane type.

---

## Working rules

- Never self-certify Done. The done-gate is `ops:truth-check`, not narrative.
- PM reviews artifacts, not narrative summaries. T1 approval is a GitHub label, not a chat message.
- Prefer code over docs for truth. If uncertain, check the implementation.
- Standing guardrails live in `docs/05_operations/STANDING_GUARDRAILS.md`; the `UserPromptSubmit` hook injects them and the system state. Edit that file rather than re-pasting guardrails.
- What does and does not end a session: `docs/mission/intent.md` § "Stop conditions".
- Procedures live in `.claude/commands/` skills; add one there rather than expanding this file.
