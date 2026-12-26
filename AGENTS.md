# AGENTS.md — Unit Talk V2

## Start with current state

Stay inside the assigned packet. Run `pnpm ops:brief -- --static` at session start and after context loss. Use full `pnpm ops:brief` only for live PR, tracker, runtime, database or production state.

For product, mission, readiness or governance decisions, read `docs/mission/intent.md` and `docs/mission/spec.md`. Never change the mission or its intent file. Read only relevant sections of Claude-owned `docs/mission/plan.md` when the packet or brief depends on them. Edit the plan only by explicit assignment.

For behavior changes, including backend changes, compare the relevant product intent and indexed contracts with actual code. Canonical contracts control. Report conflicts. Verify deployment and outcomes separately from merged code.

- Smart Form uses `docs/03_product/smart-form/intent.md` and its indexed contracts.
- Command Center uses `apps/command-center/CLAUDE.md` and the canonical Command Center contract.
- Pipeline, grading, settlement and CLV use the automated grading and closing-line contracts.
- Recaps use `docs/05_operations/RECAP_CONTRACT.md` for schedules and reporting windows.

## Workspace and execution

- The legacy `unit-talk-production` repository is read-only reference; never copy behavior without
  V2 re-ratification.
- The main checkout is control/merge only. Execute implementation in the worktree created or resumed
  by `pnpm ops:lane-start`; never branch-switch the main checkout for lane work.
- Read active limits, singleton types and exclusions from `docs/governance/CONCURRENCY_CONFIG.json`. Never infer or hard-code them.
- Merge, branch refresh, tracker completion, and lane closeout remain serialized by the merge mutex.
- Prefer OpenAI developer-docs MCP for OpenAI APIs/Codex and Linear MCP for legacy tracker issues; use repo
  CLI fallbacks only when MCP is unavailable.

## Package and test rules

```bash
pnpm install
pnpm test
pnpm type-check
pnpm build
pnpm lint
pnpm verify
pnpm test:db
pnpm exec tsx --test path/to/file.test.ts
```

- `pnpm verify` is the required final gate; never skip it.
- Tests use `node:test`, `node:assert/strict`, and `tsx --test`. Never install or use Jest, Vitest,
  Mocha, `describe`, `it`, or `expect`.
- New runtime behavior requires focused tests, and every new test must run directly with
  `tsx --test <path>`.
- This is a TypeScript project-references build. Never hand-edit generated `dist/`, `*.js`, `*.d.ts`,
  or `*.map` artifacts under `src/`.

Live DB verification:

- T1 always requires `pnpm test:db`.
- T2/T3 require it when changed files include migrations, `packages/db/**`, or
  `apps/api/src/**-service.ts`; when uncertain, run it.

## Architecture boundaries

Dependency direction is strict:

```text
@unit-talk/contracts <- @unit-talk/domain <- @unit-talk/db <- apps/*
```

- Apps never import from other apps. Packages never import from apps.
- `packages/domain` is pure business logic with no I/O.
- Services use repository interfaces and must work with InMemory and Database implementations.
  Services never call Supabase directly.
- `apps/api` is the only canonical DB writer.
- Add no package without explicit issue justification.

Persistent-data invariants:

- Lifecycle column is `picks.status`; lifecycle table is `pick_lifecycle`.
- Lifecycle is `validated -> queued -> posted -> settled`, with allowed transitions to `voided`.
- `submission_events.event_name` is the event field.
- `audit_log.entity_id` points to the primary entity; `entity_ref` carries the pick ID as text.
- `audit_log` is immutable and append-only: never UPDATE or DELETE it.
- Settlement corrections insert a new row linked by `corrects_id`; never mutate the original.
- `packages/db/src/database.types.ts` is generated; regenerate with `pnpm supabase:types`.
- Env load order is `local.env` -> `.env` -> `.env.example`; add new variables to `.env.example`.

Use the relevant repository skill for detailed domain, lifecycle, promotion, delivery, Smart Form,
operator-surface, migration, or DB-proof invariants. Do not load unrelated skills.

## Scope and ownership

Codex owns bounded runtime implementation, endpoints, service wiring, repository implementations,
schema/type updates, migrations, tests, and CI changes.

Codex does not own general documentation, program/status files, readiness decisions, orchestration,
proof templates, or tracker/Notion synchronization. Do not edit `docs/**` unless acceptance criteria
explicitly require a named proof or document. Never widen the issue beyond its acceptance criteria.

## Tier C — stop and report before editing

These paths require PM plan approval and PM merge approval. If the assigned task does not explicitly
authorize them, stop with the exact decision needed and leave the tree clean:

- `supabase/migrations/**`
- `packages/contracts/src/**`
- `packages/domain/src/**`
- `packages/db/src/lifecycle.ts`
- `packages/db/src/repositories.ts`
- `packages/db/src/runtime-repositories.ts`
- `packages/db/src/database.types.ts` (generated; never hand-edit)
- `apps/api/src/distribution-service.ts`
- `apps/api/src/auth.ts`
- `apps/worker/**`

Never activate blocked Discord targets. Currently blocked: `discord:trader-insights`,
`discord:exclusive-insights`, `discord:game-threads`, and `discord:strategy-room`. Approval and
promotion remain separate concepts; never collapse them.

## Done when

- `pnpm verify` is green, and `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD`
  reports PASS (it applies `docs/05_operations/r1-r5-rules.json`).
- Every changed file is in scope, no test count dropped, and no unjustified `any` cast was added.
- The PR follows `.github/pull_request_template.md` with the verification and R-level evidence, and
  carries the issue's tier label (`gh pr edit <PR> --add-label "tier:T#"`).

Never claim completion with a red gate. Report unrelated baseline debt with evidence rather than fixing
it, and keep the assigned scope bounded.
