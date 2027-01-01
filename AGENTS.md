# AGENTS.md — Unit Talk V2

This is the compact, always-loaded instruction set. Load deeper context only when the task requires
it. The assigned work packet remains the bounded implementation authority.

## Start with current state

Read `docs/06_status/CURRENT_STATE.md` before advising on or changing anything members see. It says what is live, off or
not built, which Discord channel gets what, and which documents are out of date. If it is silent, check the code and
the live setting, or say you don't know.

Run `pnpm ops:brief -- --static` at session start and after context loss. Use full `pnpm ops:brief`
only for work that needs tracker, PR, runtime, database, or production truth.

Read mission documents progressively:

- Read `docs/mission/intent.md` and `docs/mission/spec.md` for product behavior, mission, readiness,
  governance, or operating-model decisions.
- Read relevant sections of `docs/mission/plan.md` only when the work packet or brief identifies a
  current-plan dependency. Claude owns this file; Codex does not edit it unless explicitly assigned.
- Never modify `docs/mission/intent.md` or redefine the mission. The current goal is in `CLAUDE.md`, under
  "Mission — mandatory context".

For product-behavior changes, including backend behavior that changes what a product can do or
record, read the product intent and the contracts it indexes:

- Smart Form: `docs/03_product/smart-form/intent.md` and its indexed submission, sportsbook,
  live-offer, confidence, runtime-mode, and delivery-kill-switch contracts.
- Command Center: `apps/command-center/CLAUDE.md` and the canonical Command Center contract.
- Pipeline/grading/settlement/CLV: the applicable automated-grading and closing-line contracts.
- Recaps: `docs/05_operations/RECAP_CONTRACT.md`.

Canonical contracts win over intent documents. Report disagreement; do not silently choose.

## Workspace and execution

- The legacy `unit-talk-production` repository is read-only reference; never copy behavior without
  V2 re-ratification.
- Work in your own branch. Look at open pull requests for the same files first.
- For a separate folder, use the Claude or Codex app's own worktree option. If you create one with
  `git worktree add`, run `git worktree remove <path>` once its pull request has merged or closed. Git deletes
  ignored files such as `local.env` with it, so save any you need first. Never add `--force`, and never run
  `git worktree prune`.
- Merge rules are in the "Merging" section of `CLAUDE.md`. Lanes, tiers and proof bundles are retired.
- Prefer OpenAI developer-docs MCP for OpenAI APIs/Codex and Linear MCP for Linear workflows; use repo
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

- Run `pnpm test:db` when changed files include migrations, `packages/db/**`, or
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
- Only `apps/api` code creates and settles picks. The worker and ingestor write their own records: delivery and
  receipts, prices and results.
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

Traps that have caused real incidents are listed by topic in `.claude/agent-brief.md`. Read the sections your
change touches. Use the relevant repository skill for detailed domain, lifecycle, promotion, delivery, Smart Form,
operator-surface, migration, or DB-proof invariants. Do not load unrelated skills.

## Scope and ownership

Codex owns bounded runtime implementation, endpoints, service wiring, repository implementations,
schema/type updates, migrations, tests, and CI changes.

Codex does not own general documentation, program/status files, readiness decisions, orchestration,
proof templates, or tracker/Notion synchronization. Do not edit `docs/**` unless acceptance criteria
explicitly require a named proof or document. Never widen the issue beyond its acceptance criteria.

## Sensitive paths

Keep changes here small, test them against a database, and say in the pull request what they affect.
Paths in `.github/CODEOWNERS` also need Griff before they merge:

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

Never activate blocked Discord targets. Blocked in code: `discord:exclusive-insights`,
`discord:game-threads` and `discord:strategy-room`. Kill-switched: `discord:best-bets`, `discord:trader-insights` and
`discord:exclusive-insights`. Approval and
promotion remain separate concepts; never collapse them.

## Done when

- `pnpm verify` is green.
- Every changed file is in scope, no test count dropped, and no unjustified `any` cast was added.
- The PR follows `.github/pull_request_template.md`.

Never claim completion with a red gate. Report unrelated baseline debt with evidence rather than fixing
it, and keep the assigned scope bounded.
