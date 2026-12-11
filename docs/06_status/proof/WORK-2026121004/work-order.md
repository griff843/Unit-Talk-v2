# WORK-2026121004 — Proposal: preflight PB2 accepts exact-SHA CI `verify` on the base commit

MERGE_SHA: pending merge

Tier: T3 · Lane type: governance · Executor: claude

Repo-owned work order (tracker independence, ratified 2026-09-05). No Linear issue exists for this identity by design.

## Authority

- PM disposition on the Windows baseline (H11 in the reset plan, 2026-12-10): prepare option 3 as its own proposal PR. This is a lanes/admission change, which under CLAUDE.md's operating model is a PM architecture decision, so the PR proposes it and does not adopt it.
- Proposal only. No code, gate, workflow or policy file changes in this lane.

## Scope amendment (2026-12-10, owner acting as PM)

The owner approved the H11c architectural direction in principle and widened the scope. This lane now delivers a platform-independent admission architecture proposal:
- baseline-evidence provenance and invalidation;
- a waiver meaning the check does not run;
- bounded execution, with a process-tree kill and an INFRA verdict;
- recovery after an interrupted admission that preserves the authoritative registry;
- reuse by Agent-OS hosted execution;
- a four-slice rollout.

The lane's deliverable is still one proposal document, and the file scope is unchanged. The original objective below is kept as history.

## Objective

Write a decision-ready proposal for how lane admission's baseline-test check (preflight PB2) can stop depending on the admitting machine's OS. The candidate is that PB2 accepts a green, exact-SHA CI `verify` check run on the lane's base commit as the baseline evidence. The proposal must cover:

- the trust argument: why CI on the base SHA is equal or stronger evidence than a local `pnpm test`;
- the failure modes and how each fails closed;
- the alternatives: a WSL/Linux baseline run, or keeping today's behaviour;
- rollback.

The PR asks the PM for a disposition in a comment and is not merged without one.

## Acceptance Criteria

- `docs/06_status/proof/WORK-2026121004/PB2_CI_BASELINE_EVIDENCE.md` exists and covers objective, current behaviour (with code references), design, trust argument, failure modes, alternatives, rollback, and the decision requested.
- The PR carries a PM disposition request and an exact-head Codex review.
- No change to `scripts/**`, `.github/**`, `.lane/**` or any policy document.

## Admission note

A full preflight on the Windows control checkout runs `pnpm test` for about 1h50m (measured 2026-12-10). That is longer than the 30-minute T3 preflight token lives, and the token expired before lane-start could use it. This lane is therefore admitted through the T3 docs-only fast path, following the WORK-2026092406 (#1648) precedent:
- the proposal lives under the lane's own proof directory;
- this work order lands as `docs/06_status/proof/WORK-2026121004/work-order.md`, not under `.ops/work/`.

If the PM adopts the proposal, the implementation lane moves the document to `docs/05_operations/`.

## File scope

- `docs/06_status/proof/WORK-2026121004/PB2_CI_BASELINE_EVIDENCE.md`
- `docs/06_status/proof/WORK-2026121004/work-order.md`
