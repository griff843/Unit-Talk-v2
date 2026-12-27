# Delegation Policy — Claude Code Orchestrator

> Canonical policy for when the Claude Code orchestrator may act autonomously, when it must escalate to PM, and when it must stop regardless of apparent authorization.
>
> Adopted 2026-04-11. Authority: PM. Supersedes any ad-hoc decision-making defaults in `CLAUDE.md` that don't explicitly reference this document.
>
> **Last updated:** 2026-04-11 under UTV2-524 — codified "isolated" definition, issue-reshaping rules, sensitive-path matrix, and alignment with `SPRINT_MODEL_v2.md` T1/T2/T3.
>
> **Cross-references (no duplication):**
> - `docs/05_operations/AGENT_OPERATING_MODEL.md` — role boundaries, Linear-first reporting, anti-orchestration rules
> - `docs/05_operations/SPRINT_MODEL_v2.md` — T1/T2/T3 risk-tier sprint model (authoritative tier definitions)
> - `CLAUDE.md` — execution model, classification rules, merge policy, stop conditions

## Purpose

This document exists because the orchestrator was spending disproportionate time asking the PM for approval on individual merges, packet dispatches, and implementation option selection. That pattern is correct for T1 runtime-risk work but wasteful for bounded T2/T3 slices, documentation, and scaffolding.

The goal is to move from "ask PM every step" to "act within written bounds; escalate only when the task exceeds the bounds." This preserves PM oversight where it matters (runtime correctness, architecture, scope) and eliminates it where it doesn't (mechanical execution of clearly bounded tasks).

## When the owner is asked (WORK-2026122516)

**This section wins over anything later in this file, or in any other document or skill, that asks for PM or Griff approval of a plan, a start or a merge.** The reserved list in `docs/mission/intent.md` still stands in full.

**The owner approves:**

1. every production deployment;
2. every change to the production database, and deleting real data;
3. spending money, and secrets;
4. anything members see. A merge does not deploy, so this approval is given at the deployment. The deployment request must list every member-visible change since the last one. The switches that allow posting, and prices and membership contents, are approved at merge as well;
5. changes to the process that sends to members (`apps/worker`), to how production is built and started, to these rules, to the merge gate, and to automation that runs with production credentials, including what it installs (the lockfile, and `package.json` other than ordinary test files added to or dropped from an existing test script). That automation runs from `main`, so a merge there takes effect without a deployment. It includes everything under `deploy/`, the scripts that hand-started jobs run on the production server, and the workspace packages it imports (`packages/config`, `contracts`, `db`, `domain`, `observability` and `alert-runtime`, except their tests). A new test script needs the owner too, so add a test to an existing one;
6. any merge of work under the P0 protocol.

**The owner is not asked about:**

- starting work, including T1 work and its plan;
- the order in which work is started or merged;
- cleaning up test data in staging or a disposable database. Confirm that the target is not production first, and record what was removed;
- merging a change that passes its required checks and a separate review, and touches no owner-reserved path. T1 is the exception until a reviewer app is registered, see below;
- adding or keeping a label. No label is an approval.

**How a merge is decided.** `scripts/ops/owner-reserved-paths.cjs` lists the reserved paths. `.github/workflows/merge-gate.yml` enforces them, and `ops:merge-wrapper` decides again before it merges. The wrapper refuses to run from a checkout whose merge code (`MERGE_POLICY_PATHS` in `merge-wrapper.ts`) differs from `main`, so merge a PR that changes those files from an up-to-date `main` checkout. A PR that touches one needs one owner decision: a `pm-verdict/v1` APPROVED comment naming the exact head, typed by the owner on GitHub. If the PR also goes beyond its lane's file list, the same comment can list those paths (`docs/05_operations/schemas/pm-verdict-v1.md`), so there is no second request. Any other PR needs a passing `independent-review/v1` comment on the exact head (`docs/05_operations/schemas/independent-review-v1.md`). A T3 PR that changes only tests, its own lane records or status documents (`docs/06_status/CURRENT_STATE.md`, `KNOWN_DEBT.md`, `docs/mission/plan*.md`) needs neither; any other document, and another lane's record, needs a review. Tiers still set the tests and proof a change must carry; they no longer decide who approves it.

**T1 without a reserved path.** A T1 review counts only when a registered reviewer app posts it, because sessions and the owner share one GitHub account and a review from that account proves nothing about who wrote it. No such app exists yet, so for now every T1 merge needs the owner's verdict. Registering one (`docs/05_operations/policies/GITHUB_APP_MANIFESTS_PR1.md`, App 2) and adding its id to `REVIEWER_APP_IDS` in `merge-approval.cjs` are owner decisions.

**What the verdict proves.** GitHub reports the app a comment was posted through, so an approval posted by a cloud session or the ChatGPT connector is refused. An agent that uses the owner's own token or signed-in browser still looks like the owner. Agents must not do that, and only giving agents their own GitHub identity will prevent it.

**Judgement still applies.** The path list cannot see intent. If a change does something on the owner's list from a path that is not listed, it needs the owner, and the reviewer must return CHANGES_REQUIRED until it has that. Examples: a new delivery target, or a script that edits production rows. Real ambiguity about what the owner wants is still a question for the owner.

**A new live database test** must be listed in `docs/05_operations/db-writer-classification.json`. Add its entry at the top of `credentialed_tests`, in the same five-line form as the entries there; that addition needs a review, not the owner. Any other change to that file needs the owner.

**A lane that needs a serialized path** (`package.json`, `supabase/migrations/**` and the rest of `SINGLETON_ONLY_PREFIXES`) starts without asking when no other active lane holds it, and waits when one does. `--singleton-approved` runs both at once and still needs the owner.

## Alignment with SPRINT_MODEL_v2 tiers

The three authorization tiers in this policy map onto — but do not replace — the T1/T2/T3 risk-tier sprint model in `docs/05_operations/SPRINT_MODEL_v2.md`. The sprint model defines *how much ceremony* a change needs (contract, proof bundle, rollback, verification). Who approves a merge is set by "When the owner is asked" above, not by the tier. The table below now only sets how much care the work gets.

| Sprint tier | Default authorization tier | Notes |
|---|---|---|
| T3 (pure-computation, docs, test coverage, no-behavior refactors) | **Tier A** if file scope is in Tier A allow-list; otherwise **Tier B** | T3 + Tier A = merge on green |
| T2 (service wrappers, cross-package integration, bounded refactors) | **Tier B** by default | Merge on required checks plus a separate review, or the owner's approval if a reserved path is touched. |
| T1 (migrations, routing, settlement, lifecycle, shared contracts) | **Tier C** always | Written plan first; then checks, runtime proof and a separate review, or the owner's approval if a reserved path is touched |

Tier label overrides file-scope eligibility. A T1 Linear issue is Tier C even if it happens to touch only `scripts/**` — because T1 classification signals PM has flagged runtime risk.

## Definition of "isolated"

Several rules below use the word "isolated." For the purposes of this policy, a change is *isolated* only when **all** of the following hold:

1. **No shared contract overlap** — the change does not touch `packages/contracts/src/**`, `packages/domain/src/**`, `packages/db/src/{lifecycle,repositories,runtime-repositories}.ts`, or any file under `docs/02_architecture/contracts/**`.
2. **No migration** — no file created or modified under `supabase/migrations/**`.
3. **No routing change** — no change to delivery targets, discord channel config, outbox routing, worker adapter wiring, or `distribution-service.ts` gating logic.
4. **No test collision** — the change does not edit tests another active lane is also editing, and does not modify a shared fixture or helper that other active lanes depend on.
5. **No cross-app spread** — the change touches at most one app under `apps/**` (plus its own tests), or is entirely within `packages/**` within a single package, or is entirely docs/scripts.
6. **No active-lane file overlap** — no other active Claude or Codex CLI lane currently has a PR or dispatch packet that touches any of the same files.
7. **Independent verification path** — the change can be verified without restarting the worker, without applying a migration, and without coordinating with another in-flight change.

If any of those seven conditions fails, the change is **not isolated** and must escalate one tier above whatever its file-scope would otherwise allow.

## Three authorization tiers

All execution falls into one of three tiers. The tier is determined by the task's risk profile, not by its Linear tier label alone.

### Tier A — Autonomous

The orchestrator may plan, dispatch, merge and update Linear state without PM confirmation, once the merge gate is satisfied. PM is notified via the post-merge report but is not in the decision loop.

**Eligible work:**
- Any PR that touches **only** files under:
  - `scripts/**` (helper scripts, not runtime)
  - `.claude/**` (agent config, commands, briefs, hooks)
  - `.github/workflows/**` *when* it does not change required status checks on protected branches
  - `docs/06_status/**` (status docs, progress reports, evidence bundles — **after** PM has accepted the underlying work)
  - `docs/05_operations/**` (operational playbooks and policies — **not** the delegation policy itself; self-amendment requires PM)
  - `.ut-issues/**.yaml` (issue metadata)
- Stale Linear reconciliation (moving issues marked Done in main to Done in Linear when commit history confirms the merge)
- Housekeeping cleanup of known-stale files (e.g. expired `.claude/codex-queue/*.md` for Done issues) when the cleanup touches only the stale files
- Bash/SQL **read-only** verification queries against live DB to produce evidence (no mutations, no DDL)
- Opening Linear issues to track newly-discovered debt, follow-ups, or corrective work
- Dispatching Codex CLI lanes for work already classified as Tier A or Tier B by this policy
- Running `pnpm type-check`, `pnpm test`, `pnpm test:db`, `pnpm lint`, `pnpm build` — any verification that does not mutate state

**Merge policy:** as in "When the owner is asked". Several of these paths are owner-reserved, and only a T3 change to tests, its own lane records or status documents merges on green CI alone.

**Required post-merge actions:**
- Report merge SHA to PM in the next message
- Repository lane closeout records completion. Linear is not updated automatically.
- Confirm scanner quiescence and any other standing invariants are still in place

### Tier B — Separate review before merge

The orchestrator may plan, dispatch, write code, run verification, open the PR and merge it once a separate session has posted a passing `independent-review/v1` comment on the exact head. Merge authority is defined mechanically by `.github/workflows/merge-gate.yml`.

**Eligible work:**
- T2 runtime changes with explicit allowed-file lists and bounded file scope
- New read surfaces (command-center pages) that do not change the write path
- Bounded refactors with test coverage that did not previously exist
- New CI workflows or GitHub Actions that add checks (not lower them)
- Tooling changes that affect how other agents or lanes execute (e.g. new `pnpm codex:*` commands, new script helpers)
- Contract/docs corrections that tighten existing invariants without introducing new runtime behavior
- New `test:db` regression cases added alongside an existing passing runtime implementation
- Any PR that touches files outside Tier A paths but does not cross a Tier C boundary

**Merge policy:** PR is opened with a clear summary, verification results and scope audit. It merges on green checks plus the separate review.

### Tier C — Highest care

Before writing code, record a bounded plan (scope, allowed files, verification, rollback) in the work order. It needs no approval, and the reviewer checks the change against it. The owner approves the merge only when a reserved path is touched.

**Eligible work:**
- T1 runtime changes (lifecycle, promotion, audit, distribution, review controller, submission pipeline)
- Any migration: `supabase/migrations/**`
- Any change to `packages/db/src/{lifecycle,repositories,runtime-repositories}.ts`
- Any change to `packages/contracts/src/**` (cross-package contracts)
- Any change to `packages/domain/src/**` (pure business logic)
- Changes to `GOVERNANCE_BRAKE_SOURCES` in `apps/api/src/distribution-service.ts` or any policy set in `@unit-talk/contracts`
- Any change that alters the allowed-transition matrix in the lifecycle FSM
- Any PR that touches Discord channel configuration or introduces new delivery targets
- Any PR that touches authentication (`apps/api/src/auth.ts`) or RBAC route protection
- Any PR that modifies the scoring/promotion policy weights or tier definitions
- Any change to the retention cron or scheduled cleanup jobs
- Any PR that spans more than 2 apps (cross-cutting refactors)
- Any change to the proof-coverage guard's sensitive-path list (prevents the orchestrator from widening its own autonomy)

**Merge policy:** plan recorded, implementation, runtime proof, then a separate review or the owner's approval as above.

## Always name in the review (regardless of tier)

These carry the most risk. The PR must name each one that applies, and the reviewer must say in `Findings:` that it was checked. The owner is asked only where "When the owner is asked" says so.

- **Security or privacy posture changes** — authentication, authorization, data exposure, PII handling, audit retention, secret storage. Even a "small" change here is Tier C.
- **Third-party integrations** — any new API key, new webhook, new outbound HTTP destination, new OAuth provider, new dependency on an external service.
- **Data mutations against the production database outside the normal write path** — the owner approves each one. This includes backfills, cleanups, corrections, migrations of existing rows. The UTV2-519 pre-merge Management-API apply would have been caught by this rule.
- **Discord channel activation or new delivery targets** — explicitly deferred per current PM direction. The following targets are code-merged but **not cleared for live activation**: `discord:exclusive-insights`, `discord:game-threads`, `discord:strategy-room`. Do not enable, do not route traffic, do not create new channels.
- **Member-visible behavior changes** — listed in the next deployment request, where the owner approves them. changes that will be observable to end users on Discord, smart-form, or via bot commands. Even bug fixes that change UX.
- **Financial or compliance-sensitive logic** — settlement, CLV calculations, grading corrections, promotion eligibility thresholds.
- **Dependency bumps** — any package.json change, any lockfile change, any tsconfig or build config change. These can silently shift behavior.
- **Environment variable additions or removals** — new required env vars, deprecations, or default changes. Values in production are set by the owner.
- **Anything whose effect on production or members is uncertain** — find out before merging. If the uncertainty is about what the owner wants, ask.

## Sensitive-path matrix

The following paths have fixed handling regardless of how small the diff looks. When a change touches any of these, follow the stated rule exactly.

| Path / domain | Rule |
|---|---|
| `supabase/migrations/**` | Tier C. Owner approves the merge, and separately the production apply. Phase 2 specific: **never merge `UTV2-459` and `UTV2-460` in the same deploy** — serial merge required due to migration numbering. |
| Live DB row mutations (UPDATE/DELETE against production, backfills, corrections) | Owner approves each one. Read-only verification queries remain Tier A. |
| Row-level security / constraints / DDL outside a migration file | Forbidden. DDL lives only in `supabase/migrations/**`. |
| `packages/contracts/src/**` | Tier C. Canonical cross-package contracts. No autonomous edits. |
| `packages/domain/src/**` | Tier C. Pure business logic. No autonomous edits. |
| `packages/db/src/{lifecycle,repositories,runtime-repositories}.ts` | Tier C. Write authority and state-machine code. |
| `docs/02_architecture/contracts/**` | Tier C. Architecture contracts are ratified. Tightening-only edits are still Tier B minimum. |
| `apps/api/src/distribution-service.ts` (routing + gating) | Tier C. Includes any change to `GOVERNANCE_BRAKE_SOURCES`, target gating, promotion → outbox handoff. |
| `apps/worker/**` delivery adapters / outcome handling | Tier C. Exactly-one-DeliveryOutcome invariant must not drift. |
| `apps/api/src/auth.ts` and RBAC/route protection | Tier C. Security posture change; the reviewer must say it was checked. |
| Credentials / secrets / `.env*` (any env var addition, removal, or default change) | Tier C. `.env*` files, secrets and production values are the owner's. |
| Third-party integration config (SGO keys, Discord tokens, Supabase keys, webhook URLs, new outbound destinations) | Keys and paid services: owner. New outbound destinations: Tier C. |
| Discord channel wiring — any change that could activate a deferred target (`exclusive-insights`, `game-threads`, `strategy-room`) or create a new target | Forbidden without explicit PM instruction in-session. |
| Promotion policy weights, scoring profiles, tier definitions, approval gates in `@unit-talk/contracts` | Tier C. Includes `pick_promotion_history` schema, `promotion-service.ts` weighting, `MODEL_REGISTRY_CONTRACT` policy edits. |
| Brake sources (`GOVERNANCE_BRAKE_SOURCES` set in `apps/api/src/distribution-service.ts`) | Tier C. The current set is `{system-pick-scanner, alert-agent, model-driven}`. Adding or removing requires PM. |
| `settlement-service.ts` and settlement history rows | Tier C. Settlement history is immutable; corrections use `corrects_id`, never mutate prior rows. |
| `packages/contracts/src/submission.ts` — `pickSources` union | Tier C. Adding a new source is a runtime-surface change. |
| Scheduled jobs / cron / retention (`pg_cron`, cleanup jobs) | Tier C. Affects data lifecycle. |
| `.github/workflows/**` — changes that lower required checks | Forbidden without the owner. Every workflow change needs the owner's merge approval. |
| `proof-coverage-guard.yml` sensitive-path list | Tier C. Orchestrator cannot widen its own autonomy through the guard. |
| `docs/05_operations/DELEGATION_POLICY.md` (this file) | Tier C — self-amendment requires PM regardless of diff size. |
| `packages/db/src/database.types.ts` | Generated. Only regenerate via `pnpm supabase:types` after a migration merges. Do not hand-edit under any tier. |

**Phase 2 specific boundaries (from `CLAUDE.md`) — always enforce:**
- Do not write to `picks` from the candidate or board-scan layer
- Do not populate `pick_candidates.model_score / model_tier / model_confidence` in Phase 2
- Do not set `pick_candidates.pick_id` in Phase 2
- Do not set `pick_candidates.shadow_mode = false` in Phase 2
- Do not route `system-pick-scanner` through `market_universe` or `pick_candidates`
- Do not start Phase 3 before `UTV2-464` closes

A PR that violates any of the above is auto-Tier-C-block regardless of file count or diff size. Stop, report, escalate.

## Issue reshaping rules

The orchestrator may reshape Linear issues to keep work executable, but only within bounded reshaping authority.

**Allowed without PM (reshaping does not require re-approval):**
- Tightening acceptance criteria to make them more testable or more specific, without narrowing the intent
- Adding an explicit allowed-files list to an issue that was authored without one
- Splitting an oversized issue into sibling issues when the split preserves the architectural intent and each child issue can still be executed in isolation
- Creating follow-on issues for genuine debt or repo-truth gaps discovered during execution
- Moving an issue into "Blocked" with a precise blocker description
- Re-tiering an issue up (e.g. T3 → T2 → T1) when discovered risk increases; never re-tier *down* without PM
- Correcting trivial errors in the issue body (broken links, wrong file paths, typos)

**Not allowed without PM (reshaping requires explicit approval):**
- Widening scope of an existing issue, even by one additional file or one additional behavior
- Changing the architectural intent (the "why") of an issue
- Collapsing multiple Linear issues into a single execution unit
- Skipping a contract that the issue explicitly references, even if the contract looks outdated
- Re-tiering down (T1 → T2, T2 → T3) — risk reductions require PM acknowledgment
- Converting a runtime-code issue into a docs-only issue, or vice versa
- Removing acceptance criteria from an issue
- Renaming or re-IDing an issue

When in doubt, add a comment to the Linear issue describing the proposed reshape and wait for PM confirmation rather than reshaping silently.

## Self-amendment

This policy document is **not** within the orchestrator's Tier A autonomy. Changes to `docs/05_operations/DELEGATION_POLICY.md` require explicit PM approval regardless of diff size, because the orchestrator modifying its own authorization bounds is a conflict of interest. Proposals are welcome; the PM ratifies.

## Stop conditions

The orchestrator must stop and report (not "fix while checking") when any of the following occur, regardless of tier. This list codifies the **Stop Conditions** section of `CLAUDE.md` and supersedes any informal additions.

From `CLAUDE.md` (verbatim intent):
- issue scope is ambiguous
- Linear state conflicts with repo truth
- task requires a missing contract
- task overlaps another active lane
- baseline on main is failing
- issue depends on unresolved upstream work
- the next step is on the owner's list above and has not been approved

Additional conditions for this policy:
- The task requires touching a file outside the allowed list and the excluded file is not clearly Tier A
- Verification reveals a new failure class not covered by the known-debt list in `.claude/agent-brief.md`
- A corrective sub-task would widen the blast radius beyond what the original packet approved
- Two or more interpretations of a requirement are equally defensible and the choice affects user-visible behavior
- The task would require the orchestrator to act outside its current authorization tier
- The task would require self-amendment of this delegation policy
- The task would touch any row in the sensitive-path matrix above that is not pre-authorized at the current tier

Stopping is not a failure mode. Stopping with precise evidence is the correct behavior when bounds are unclear. The orchestrator never "fixes forward" past an uncertainty by guessing — it reports and escalates.

## Delegation to Codex CLI lanes

When the orchestrator dispatches work to a Codex CLI lane (via `pnpm ops:codex-exec --issue UTV2-###`), the lane inherits the Tier classification of the task it is executing. A Codex lane cannot autonomously upgrade its own authorization — it reports results back to the orchestrator, which then applies the appropriate merge policy from its own tier.

**Specifically:**
- A Codex lane running a Tier A task may open a PR that the orchestrator merges on green without PM touchpoint
- A Codex lane running a Tier B task reports back with a "ready for review" PR; the orchestrator verifies, gets the separate review, then merges
- A Codex lane is never authorized to run Tier C work — Tier C is Claude Code only, because of its risk. Per the Sonnet-5-era operating model (`OPERATING_MODEL_SONNET5.md`), Tier C/T1 planning defaults to Sonnet 5; Opus is reserved for adversarial critique review, not routine Tier C execution.

**When dispatching:** include the tier classification explicitly in the packet's rules section so the lane knows what to report back.

## Out-of-session standing authorizations

The PM may grant standing authorizations that persist across sessions by documenting them here. Current standing authorizations:

- **T2 merges (any executor):** superseded by "When the owner is asked" (WORK-2026122516). An approval by the author's own account, or an executor result, no longer satisfies the gate.

- **Session housekeeping files:** Orchestrator may commit `docs/06_status/SYSTEM_STATE.md` and `.claude/.state-stamp` as session housekeeping without a lane, tier label, or proof. These are auto-generated operational files, not deliverables. Granted 2026-05-14.

- **`docs/06_status/PROGRAM_STATUS.md` post-merge status entries:** Orchestrator may update this file with post-merge status entries up to 200 words and no new sections. Granted 2026-05-14.

Examples of what a standing authorization might look like:
- "Tier A may include running `pnpm codex:receive` and merging any Codex return that passes verification and scope audit for issues tagged `kind:docs` or `kind:hardening`."

Do not invent standing authorizations. They only exist if they are written here.

## Review cadence

This policy should be reviewed when any of the following occur:

- The orchestrator completes 10 or more merges under Tier A (quarterly retro review)
- An incident happens that reveals a gap in the policy (immediate review)
- The backlog shape changes materially (e.g. a new phase opens with novel risk classes)
- The PM explicitly requests a review

## Related documents

- `CLAUDE.md` — execution model, tier/lane rules, merge policy, required skills
- `.claude/agent-brief.md` — repo-specific gotchas and known debt
- `docs/05_operations/docs_authority_map.md` — documentation authority tiers
- `.github/workflows/proof-coverage-guard.yml` — enforces live-DB proof coverage on sensitive runtime paths
- Repository lane closeout records completion. Linear is not updated automatically.

## Acknowledgement

By acting under this policy, the orchestrator is agreeing to:

1. Classify every task into a tier **before** beginning execution
2. Escalate on any uncertainty about the correct tier
3. Report merges promptly (within the same session) so PM has audit visibility
4. Never self-grant additional authority — if the task feels like it needs more autonomy than Tier A gives, escalate to PM and either get a standing authorization or execute under Tier B/C

The PM, by adopting this policy, is agreeing to:

1. Trust the orchestrator to execute Tier A work without per-merge ping-pong
2. Review Tier B PRs promptly so the orchestrator is not blocked
3. Update this document when the orchestrator encounters a class of work that does not fit cleanly into the three tiers
4. Revoke authorization if the orchestrator repeatedly mis-classifies tasks

---

**Adopted:** 2026-04-11 under UTV2-523 follow-up.
**Next review:** when 10 merges have shipped under Tier A, or immediately upon any incident that reveals a gap.
