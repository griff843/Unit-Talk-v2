---
description: "Use before any merge claim or ops:truth-check: tier-aware verification that fails closed."
---

# /verification

Run tier-aware verification before any merge claim or `ops:truth-check`. Fail-closed: if a check is missing, uncertain, or stale, the verdict is FAIL.

**Specs:** `EXECUTION_TRUTH_MODEL.md` (tier matrix), `TRUTH_CHECK_SPEC.md` (static vs runtime), `EVIDENCE_BUNDLE_TEMPLATE.md` (T1 bundle)

---

## Tier matrix

| Tier | Required Verification | Required Proof | Merge Authority |
|---|---|---|---|
| **T1** | `type-check` + `test` + `test:db` + runtime proof | Evidence bundle v1 (static + runtime), SHA-tied | The owner, until a reviewer app is registered; then as T2 |
| **T2** | `type-check` + `test` + issue-specific | Diff summary + verification log | Independent review, or the owner if a reserved path is touched |
| **T3** | `type-check` + `test` | Green CI on merge SHA | As above; none for tests, its own lane records or status documents only |

Merge Authority is defined mechanically by `.github/workflows/merge-gate.yml` (WORK-2026122516). This table must always match that workflow — if they diverge, the workflow wins and this table is stale.

Two artifacts can let a merge through:

1. an `independent-review/v1` PASS on the exact head, from a session that wrote none of the PR's commits (`docs/05_operations/schemas/independent-review-v1.md`). It is not accepted when the PR touches a path in `scripts/ops/owner-reserved-paths.cjs`, and for T1 only from a registered reviewer app (none exists yet);
2. the owner's approval of the exact head: a `pm-verdict/v1` APPROVED comment the owner typed on GitHub. No label or GitHub review stands in for it.

An `executor-result/v1` comment is still required by its own check, but it no longer approves a merge.

---

## Verification scope

Choose additional behavioral checks from changed paths and concrete failure risks. Required tier, R-level, CI, and proof obligations below still apply; this skill grants no waiver. Do not add a second verification pass solely because work was delegated. Preserve independent review where policy requires it. Stop optional testing once acceptance evidence is sufficient.

## Pre-merge checklist

**Step 0 — R-level lookup (run before any other check, all tiers):**
- [ ] Read `docs/05_operations/r1-r5-rules.json`
- [ ] Identify which rules are triggered by the changed file paths (match `paths[]` globs)
- [ ] For each triggered rule: verify every artifact in `artifactRequirements[]` is present at the corresponding path in `artifactPaths`
- [ ] If any mandatory artifact is absent → verdict is **FAIL** (not INCOMPLETE — missing artifacts block merge)
- [ ] Items listed in `pmGated[]` are advisory warnings only — emit the warning, do NOT block on absence alone

**Step 0 execution (concrete command):**
```
Run: tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
If verdict is FAIL: generate the missing artifacts listed in the output, then re-run until PASS.
Do not proceed to ops:truth-check without a PASS from r-level-check.ts.
```

**All tiers:**
- [ ] `pnpm type-check` — green
- [ ] `pnpm test` — green, count did not decrease
- [ ] diff reviewed for scope bleed
- [ ] files changed within `file_scope_lock`
- [ ] CI on PR is green

**T2 additions:**
- [ ] issue-specific verification captured in verification log
- [ ] diff summary written

**T1 additions:**
- [ ] `pnpm test:db` against live Supabase — green
- [ ] runtime proof captured (row counts, receipts, audit entries — SHA-tied)
- [ ] evidence bundle generated: `pnpm evidence:new UTV2-###`
- [ ] evidence bundle validated: `pnpm evidence:validate <path>`
- [ ] both `static_proof` and `runtime_proof` populated
- [ ] `verifier.identity` distinct from implementing agent

**Migrations:**
- [ ] serial migration number (no collision)
- [ ] `pnpm supabase:types` regenerated
- [ ] rollback note documented

---

## Proof rules

- **Static proof** = verifiable without running merged code (CI, diffs, schema validation, grep guards)
- **Runtime proof** = requires merged code against real infra (test:db, row counts, receipts, audit entries)
- **T1 requires both.** Neither substitutes for the other.
- Proof must reference the merge SHA. Stale proof (pre-merge mtime or wrong SHA) is invalid.
- A verification claim requires inspectable output, provenance, and valid source/environment/SHA binding under the current proof policy. A session change alone does not invalidate evidence. Re-run when relevant inputs changed, freshness expired, or a required gate demands it.

---

## Verdicts

- `PASS` — commands ran, outputs captured, all green
- `FAIL` — specific check failed (name it)
- `INCOMPLETE` — required check could not run (name missing input)
- `STALE` — proof doesn't tie to current merge SHA

---

## PM verdict format (owner-reserved changes and T1)

Needed when a PR touches an owner-reserved path, and for every T1 PR until a reviewer app is registered. Only the owner posts it. It must name the PR and its exact head:

```
PM_VERDICT: APPROVED
schema: pm-verdict/v1
Issue: WORK-NNN
PR: NNN
Head SHA: <40 characters>
```

Replace each `NNN`. Replace `APPROVED` with `CHANGES_REQUIRED` to block. See full schema: `docs/05_operations/schemas/pm-verdict-v1.md`.

---

## Completion discipline

**Forbidden completion language** — never use these when claiming work is done:
- "should work", "probably", "seems to", "I believe", "looks good"

**Required instead:** state the result, cite the evidence and applicable SHA, and disclose limitations. Keep raw logs in the proof artifact; include only excerpts needed to explain a failure or decision.

**When receiving review feedback:**
- Never respond with "Great point!", "You're absolutely right!", or "Thanks for catching that!"
- Verify the feedback against actual code before implementing — reviewers can be wrong
- Push back with technical reasoning if feedback is incorrect or unnecessary
- YAGNI check: if a reviewer suggests adding something, grep for actual usage first

---

## Rationalization resistance

| You might think… | But actually… |
|---|---|
| "Tests pass, so it's done" | Tests passing is necessary but not sufficient. truth-check requires SHA-tied proof. |
| "CI is green on the branch" | Branch CI ≠ merge CI. Proof must reference the merge SHA on `main`. |
| "I ran this last session" | Inspect the recorded evidence and its binding. Reuse it only if applicable policy and unchanged inputs permit it. |
| "It's only T3, I can skip the checklist" | T3 still requires type-check + test + green CI. No tier skips verification. |
| "The proof file exists" | Existence ≠ validity. Check the header SHA matches the merge SHA. |
