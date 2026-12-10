# Unit Talk V2 — Agent Brief

Repo-specific traps that have caused real incidents. `scripts/ops/execution-packet.ts` puts the sections a lane needs into its execution packet, chosen from lane type and file scope; sections 11, 13 and 16 go to every lane. Nobody needs to prepend this whole file to a dispatch.

Keep the numbered headings: the packet selects sections by number and falls back to the whole file if a selected heading is missing or duplicated. When a trap is fixed in code or enforced by CI, shorten or remove its section in the same PR as the fix; incident history stays in git.

---

## 1. InMemory-vs-Database drift is a recurring quality hole

Unit tests run on InMemory repositories, which do not enforce Postgres CHECK constraints, promotion-pipeline state, audit cascades or atomic-RPC semantics. UTV2-519 and UTV2-521 both passed unit tests and broke in production.

**Rule:** a T1 runtime change to lifecycle, promotion, audit, distribution or review flow lands with a `pnpm test:db` case that goes through the real submission/review pipeline, not hand-built fixtures (`proof-coverage-guard` enforces this). Pattern: `apps/api/src/t1-proof-awaiting-approval.test.ts`.

---

## 2. Worktree credential transport — use the helper, never copy

Copying `local.env` into a worktree once silently re-enabled the scanner by shadowing the main checkout's quiesced settings.

**Rule:** never copy `local.env` or `supabase/.temp/**` into a worktree. Link them with `npx tsx scripts/link-worktree-env.ts <worktree-path>` (`ops:lane-start` already does), or run the live-DB step from the main checkout.

---

## 3. Scanner quiescence posture (as of Phase 7A)

`SYSTEM_PICK_SCANNER_ENABLED=false`. When `true`, the scheduled `system-pick-scanner` in `apps/api/src/index.ts` starts with the API and produces autonomous picks that go through the governance brake.

**Rule:** do NOT flip this flag or re-enable the scanner without an explicit PM directive. If your task needs the scanner to run, stop and ask.

---

## 4. Stranded rows — do not touch

Rows in `picks.status='awaiting_approval'` without matching `pick_lifecycle` events are leftovers of the pre-UTV2-519 brake path; their remediation is a separate, approved decision.

**Rule:** your task cannot mutate stranded rows: no UPDATE, DELETE, INSERT or backfill on another lane's `awaiting_approval` picks unless your packet explicitly authorizes it. Fixtures your test creates are yours.

---

## 5. Merge → deploy discipline

Never apply migrations or DDL to the live Supabase project before merge (UTV2-519 did, through the Management API, and it was recorded as a policy breach). Author locally, verify on a disposable or branch database if needed, merge, then deploy through the normal path. If you cannot run `test:db` without a pre-merge apply, stop and escalate.

---

## 6. Lifecycle state vs approval/promotion state — separate dimensions

`picks.status` is the lifecycle state (`draft → validated → queued → posted → settled`, plus `awaiting_approval` from the brake and `voided`). `picks.approval_status` is the promotion gate (`pending | approved | rejected | hold`); brake-source picks get `approval_status='approved'` with `promotion_status='not_eligible'`. The review lane is triggered by `status='awaiting_approval'` whatever `approval_status` says.

**Rule:** say which dimension you change and why; never read one column as a stand-in for the other.

---

## 7. `GOVERNANCE_BRAKE_SOURCES` — canonical set

`GOVERNANCE_BRAKE_SOURCES` in `apps/api/src/distribution-service.ts` is the single brake set: `system-pick-scanner`, `alert-agent`, `model-driven` and `board-construction`. `automated-write-boundary.ts` asserts at module load that every source it classifies as automated is in the set.

**Rule:** do not remove a source or create a parallel brake set elsewhere. Read the set from code rather than from this brief.

---

## 8. Atomic lifecycle transitions — use the RPC path

`transitionPickLifecycle` in `packages/db/src/lifecycle.ts` calls the atomic RPC (`transitionPickLifecycleAtomic`, required on the repository interface since UTV2-520) and falls back to two sequential writes only on InMemory.

**Rule:** move picks between lifecycle states only through `transitionPickLifecycle`. Never write `picks.status` and `pick_lifecycle` directly; that path is not atomic and has orphaned rows in production.

---

## 9. Schema invariants — get these right on first touch

- `picks.status` is the lifecycle column (not `lifecycle_state`); `pick_lifecycle` is the events table (not `pick_lifecycle_events`).
- `audit_log.entity_id` points to the event's primary entity, not the pick; `audit_log.entity_ref` is the pick id as text (some actions also set `payload->>'pickId'`).
- `submission_events.event_name` (not `event_type`).
- `settlement_records.corrects_id` links a correction; the original row is never mutated.
- `picks.source` is the `pickSources` union in `packages/contracts/src/submission.ts`.

Check `packages/db/src/database.types.ts` before writing SQL or types.

---

## 10. Idempotency collisions in proof scripts

`computeSubmissionIdempotencyKey` (`apps/api/src/submission-service.ts`) hashes `source | market | selection | line | odds | eventName`. A proof with a static payload collides with its own earlier fixtures, gets back an old pick and fails with a spurious `INVALID_LIFECYCLE_TRANSITION` or 400.

**Rule:** any live-DB proof that submits picks puts a per-run unique marker in one of those fields (e.g. `randomUUID()` in `selection`).

---

## 11. Dangling commit trap (worktrees + origin divergence)

Worktrees branch from `origin`, so a file committed only to local `main` is missing in a new lane.

**Rule:** before dispatching a lane that relies on an existing file, check it is on `origin/main` (`git ls-tree -r origin/main --name-only | grep <path>`); otherwise land it by PR first or carry it in the packet.

---

## 12. `pnpm --filter @unit-talk/api test` has known pre-existing failures

The filtered API run lacks env the root aggregate sets, so it can fail for reasons unrelated to your change. Prefer `pnpm test`, or `UNIT_TALK_APP_ENV=local pnpm --filter @unit-talk/api test`.

**Rule:** if a failure reproduces on a clean baseline, report it as pre-existing with the evidence and move on; do not fix it inside your task or hide it.

---

## 13. Test runner is `node:test` + `tsx --test`

Use `import { test } from 'node:test'` and `import assert from 'node:assert/strict'`; run one file with `npx tsx --test <path>`. Never add Jest, Vitest, Mocha or `describe`/`it`/`expect`.

---

## 14. SGO market key formats

Live SGO keys use underscore_camelCase for MLB/NHL/NFL (`batting_homeRuns-all-game-ou`), `+` for combo stats (`points+rebounds+assists-all-game-ou`) and camelCase for NBA specials (`threePointersMade-all-game-ou`). The canonical map is `SGO_MARKET_KEY_TO_CANONICAL_ID` in `apps/ingestor/src/results-resolver.ts`.

**Rule:** grep that map before adding a key; never use the old hyphen-only shapes or invent new ones.

---

## 16. Stop conditions — when to report truth

Stop and report with evidence, rather than widening the change, when:

- scope is ambiguous or overlaps active work;
- the task needs a missing contract or file, or a file outside your allowed list;
- the baseline fails in a new way, or you find a schema gap, runtime bug or unreachable branch;
- verification fails after your change and the cause is not obvious.

---

## 18. Proof files must be `.md`; `lane_type: verification` does not cover `apps/api/src/**`

- `verification.md` needs a `## Verification` heading (the gate looks for it and otherwise reports "No runtime-verification file found") and must mention `pnpm type-check` and `pnpm test`.
- `lane_type: verification` allows only `apps/api/src/database-smoke.test.ts` under `apps/api/src/`; use `lane_type: runtime` for other API test files.
- `expected_proof_paths` in the manifest and `proofs:` in `.ops/sync/<ID>.yml` reference `.md`, not `.log`.

Spec: `docs/05_operations/LANE_MANIFEST_SPEC.md` §14.
