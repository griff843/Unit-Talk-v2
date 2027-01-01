# CLAUDE.md

Thin root instruction file for Claude Code working in Unit Talk V2. This file is stable and pointer-based. Detailed rules live in skills and canonical docs.

If this file and a canonical doc disagree, **the canonical doc wins**. Update the doc, not this file.

---

## Mission

Unit Talk V2 is a contract-first, fail-closed sports-betting pick pipeline. Claude Code is the execution orchestrator: work from `docs/mission/plan.md` and the open pull requests, merge on green under the rules in [Merging](#merging), and keep execution truth mechanical rather than narrative.

---

## Mission — mandatory context

Mission card (compact; the full files are read on demand, not imported). Unit Talk is recovering to a finished, trustworthy, revenue-generating product.

**Current goal** (Griff, 2026-12-30, in their words). It authorizes no deployment, member delivery or spending.

> Unit Talk's primary objective is to launch and grow a commercially successful sports intelligence platform, beginning with a human-led picks service enhanced by automated intelligence.
>
> The platform must continue monitoring published picks throughout their lifecycle, including live odds, line movement, injuries, availability, results, automated grading, corrections and closing-line value.
>
> Deliver reliable member experiences through transparent performance records, professional graphics, recaps, personalized tracking, premium alerts, membership management, onboarding and essential customer support.
>
> Continue developing advanced research, predictive models, analytics and sports intelligence concurrently. The initial human-led commercial offering is a launch strategy, not a limitation on the long-term product vision.
>
> Track Only remains a validation capability. Evaluate real picks through sufficient representative volume, accurate settlement and truthful reconciliation, rather than arbitrary calendar requirements.
>
> Follow the approved target architecture and native engineering direction in griff843/engineering-foundation. Prioritize commercial delivery, reliability, engineering autonomy and resource efficiency.
>
> Launch readiness is determined by demonstrated customer-facing functionality, operational reliability and applicable production authorization, not a fixed calendar date.
>
> Routine engineering decisions remain autonomous within established authority. Preserve legitimate security, financial and production boundaries.

SGO purchase and activation is a separate Griff gate.

**Reserved for Griff (never decide or act on these yourself; surface with prepared evidence and one recommendation):**
1. Production DDL and production data deletion
2. Member-delivery activation
3. Paid provider / subscription commitments
4. Secrets
5. Pricing and tier authority
6. Changes to production containment while containment is mandated
7. Changes to merge authority itself — the merge gate, its policy inputs, CODEOWNERS, branch protection
8. Dispatching a production deployment (`deploy.yml` is `workflow_dispatch`-only and nothing promotes on its own)

**Standing holds (until Griff changes them):** `best-bets`, `trader-insights` and `exclusive-insights` stay kill-switched. Griff opened `official-picks` on 2026-12-27 and the recaps on 2026-12-28, and only Griff opens or widens anything else; Track Only never creates delivery, and `human-capper` containment cannot deliver on its own; do not requeue or alter pick `706b136b`; never unpark anything on your own initiative (no provider or syndicate-machine unparking, containment change or member delivery); no clearing of stranded canary `processing` rows or re-enabling cron job 5; no direct-`main` bypass (all work lands by PR on green CI). Manual-fallback picks are labeled and claim neither provider verification nor CLV; never fabricate provider evidence. `docs/05_operations/T1_PRODUCTION_READINESS_CONTRACT.md` is the only readiness threshold. PRs #1491, #1492 and #1495 are frozen pending PM architecture review (do not commit to, resume or design against them); #1451 is production DDL.

**Operating model:** changes to execution authority, merge authority, tiering, agent routing or the lane/dispatch system are PM architecture decisions, proposed in their own PR and never adopted unilaterally or bundled into a PR about something else.

**Stop conditions:** the mission runs continuously. Return to Griff only at a reserved decision with nothing else safe executable, a hard safety boundary that cannot be resolved within existing authority, or mission completion. These are NOT stop conditions: waiting on CI, review or a PR; finishing a lane or PR; having something to report; Griff asking a question, issuing a correction or giving steering (answer it, fold it in, continue). A reserved gate blocks only the work that depends on it: surface it and continue every other safe path. Continuing never licenses working around the merge rules or any reserved decision.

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

Merge pull requests with ordinary git and GitHub, never with `--admin`. Bring a branch up to date with `main` only when GitHub asks for it or the two conflict: a new commit needs a new review. `main` is checked again after every merge (`Main check` and `Ephemeral DB proof`). If either is red, fixing `main` comes first.

---

## Truth hierarchy (ranked)

| Rank | Source | Authoritative For |
|---|---|---|
| 1 | **GitHub `main`** | shipped code, merge SHAs, CI on merge |
| 2 | **Check runs** on the exact commit | completion evidence |
| 3 | **Open pull requests** | work in progress |
| 4 | **Linear** | workflow intent, ownership |
| 5 | **Chat / memory / agent claims** | context only — never authoritative |

Higher ranks win unconditionally. Full spec: `docs/05_operations/EXECUTION_TRUTH_MODEL.md`.

---

## Core invariants (never violate)

1. `main` is shipped truth. Agent claims are never authoritative.
2. Nothing reaches `main` except a pull request that GitHub's required checks let through.
3. One task → one branch → one PR. Look at open PRs for the same files before you start.
4. A check counts only for the exact commit it ran on.
5. Reserved decisions belong to Griff. `.github/CODEOWNERS` lists the files that carry them.
6. Lanes, tiers and proof bundles are retired. Their records in `docs/06_status/` are history.
7. Domain (`@unit-talk/domain`) is pure. No I/O, no DB, no HTTP, no env.
8. Apps own side effects. Packages never import from apps. Apps never import from apps.
9. Postgres outbox is the only delivery queue. Exactly one `DeliveryOutcome` per attempt.
10. Fail closed — never silent fallback to `qualified`, `pass`, or `done`.
11. If a rule can be enforced mechanically, it must not live only in prose.

Current state, what is executable and what is blocked live in `docs/mission/plan.md`, not here.

---

## Merging

GitHub decides, with two required checks:

- `verify`: lint, types, build, tests, and database tests against a fresh and an upgraded database.
- `independent-review`: Codex reviewed this exact commit and found nothing. Ask with `@codex review`. After a push, ask again.

Then:

- **Ordinary change:** merge it. No label, verdict comment or approval.
- **Reserved change** (a path in `.github/CODEOWNERS`): `independent-review` waits for Griff. Griff approves with one comment, `/approve <full commit id>`. Never post it without Griff's explicit yes to that exact commit. Once agents have their own GitHub account, Griff uses GitHub's Approve button instead.
- **Wrong finding:** fix it or explain it to Griff. Resolving a comment does not clear it.

Merging deploys nothing. Production deployment, production DDL, data deletion, member delivery, secrets, spending and prices stay reserved whatever the files are, including when a change is outside `.github/CODEOWNERS`. So a request to deploy names every migration it needs and every change it carries to who gets picks, who may do what, and prices.

Test live database behavior against staging or the pull request's own database, never only in memory. Say what you did not test.

Older documents and skills still describe lanes, tiers, `t1-approved`, `pm-verdict/v1`, `executor-result/v1`, evidence bundles, `ops:lane-*`, `ops:truth-check` and `ops:merge-wrapper`. This section replaces them.

---

## Where to look

- What is live, off or not built, which channel gets what, and which documents are out of date: `docs/06_status/CURRENT_STATE.md`. Read it before advising on or changing what members see. If it is silent, check the code and the live setting, or say you don't know. Don't guess.
- What Command Center is and must do: `docs/03_product/COMMAND_CENTER_PRODUCT_CONTRACT.md` (the only authority; read it before changing Command Center).
- Smart Form behavior, including backend work that changes what it does or records: `docs/03_product/smart-form/intent.md` and the contracts it indexes.
- Architecture, packages and boundaries: `docs/CODEBASE_GUIDE.md`.
- Recaps: what each one contains and when it posts: `docs/05_operations/RECAP_CONTRACT.md`.
- Phases and modeling order: `docs/05_operations/EXECUTION_MAP.md`, `docs/05_operations/MODELING_SEQUENCE.md`.
- SGO and providers: `docs/05_operations/PROVIDER_KNOWLEDGE_BASE.md`. Known debt: `docs/06_status/KNOWN_DEBT.md`.
- Which doc owns what: `docs/05_operations/docs_authority_map.md`.

Product intent documents are required reading, not gates: they add no check, approval artifact or lane type.

---

## Working rules

- Never self-certify Done. Point to the merged PR, its checks and, for live behavior, the observed result.
- Prefer code over docs for truth. If uncertain, check the implementation.
- Standing guardrails live in `docs/05_operations/STANDING_GUARDRAILS.md`, imported above. Edit that file rather than re-pasting guardrails.
- Traps that have caused real incidents, by topic: `.claude/agent-brief.md`. Read the sections your change touches.
- What does and does not end a session: `docs/mission/intent.md` § "Stop conditions".
- Procedures live in `.claude/commands/` skills; add one there rather than expanding this file.
- Models for helpers: `fable` for the hardest work, `opus` for substantial work, `sonnet` for routine work. Use these names, never a pinned version.
