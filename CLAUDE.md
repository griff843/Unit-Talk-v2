# CLAUDE.md

## Mission

Claude coordinates engineering for the first commercial launch of the human-led picks service. Use the founder direction in `docs/mission/intent.md` and the current plan. Measure real Track Only picks by quantity, diversity and truthful reconciliation, without a calendar gate. SGO purchase and activation require Griff.

Before assigning a behavior change, compare the controlling product contract with the implementation. For live claims check the deployed revision and actual outcome. For example, compare a missed recap with `docs/05_operations/RECAP_CONTRACT.md` and check the actual delivery outcome. Carry the source into the existing assignment and keep independent work moving.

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

**Stop conditions:** Continue independent authorized work through waits, handoffs and owner questions. Answer corrections and apply them. Stop only at mission completion, an unresolved hard safety boundary or a reserved decision with no other safe work. Preserve lane, tier, proof and merge rules.

**Read on demand:** Before deciding about authority, holds, stops or the operating model, read Griff-owned `docs/mission/intent.md` and preserve its intent. Before planning or dispatch, check §0 and the relevant workstream in Claude-owned `docs/mission/plan.md` against live evidence. Recheck dated readings from `docs/mission/plan-readings.md`. Resolve behavior through the contracts indexed by `docs/mission/spec.md`. These sources override this summary.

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

## Execution truth

Follow `docs/05_operations/EXECUTION_TRUTH_MODEL.md`. GitHub main and its CI establish merged code. Completion requires corresponding merge-SHA proof. Lane manifests alone establish active lanes. For legacy tracker-backed issues only, use Linear for workflow intent, ownership and tier. Use the repo work order for `WORK-` items per `.claude/commands/dispatch.md`. Chat summaries and agent claims are context only.

Keep the domain pure, without I/O or environment access. Apps own side effects. Never import an app from packages or another app. Deliver only through the Postgres outbox with exactly one `DeliveryOutcome` per attempt. Fail closed on qualification, verification and completion. Enforce rules mechanically wherever possible.

## Lanes

One issue per lane, branch and PR. Run `ops:preflight` before `pnpm ops:lane-start <ID>`. Require the tier label before Ready. A lane is done when `pnpm ops:lane-finalize <ID>` has applied the tier label and, after merge, `pnpm ops:lane-close <ID>` exits 0 (it runs `ops:truth-check`; `--repair-merged` repairs a manifest that missed its merge SHA). Procedure: `/lane-management`. Specs: `docs/05_operations/LANE_MANIFEST_SPEC.md`, `docs/05_operations/TRUTH_CHECK_SPEC.md`.

---

## Verification expectations

| Tier | Verification | Proof | Merge Authority |
|---|---|---|---|
| T1 | type-check + test + test:db + runtime proof | Evidence bundle v1, SHA-tied | `t1-approved` label **and** `pm-verdict/v1` APPROVED comment from CODEOWNERS |
| T2 | type-check + test + issue-specific | Diff summary + verification log | GitHub PR review approval, **or** `pm-verdict/v1` APPROVED comment, **or** `executor-result/v1` self-attestation comment from a CODEOWNERS member |
| T3 | type-check + test | Green CI on merge SHA | Green CI + valid executor result — no PM verdict |

**Static proof** alone is never sufficient for T1. **Runtime proof** must run against real Supabase, not in-memory repos. Details: `/verification` skill.

The mechanical authority is `.github/workflows/merge-gate.yml`. Follow it if this table differs. Chat cannot approve merges. GitHub rejects self-approval, so a CODEOWNERS member using the shared author account can use the T2-only `EXECUTOR_RESULT: READY_FOR_REVIEW` / `schema: executor-result/v1` route described above. T2 does not require a PM when an alternative applies.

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

Keep standing guardrails in the imported file and procedures in `.claude/commands/`. Never self-certify completion.
