# Required CI Checks — Canonical Inventory

**Status:** Canonical, implementation-usable
**Authority:** `docs/05_operations/CI_DOCTOR_SPEC.md` §3.4 (`CR*`), `EXECUTION_TRUTH_MODEL.md` §5
**Consumed by:** `scripts/ops/ci-doctor.ts` (checks `CA2`, `CW3`, `CR1`, `CR2`, `CR3`, `CR4`)
**Update policy:** Additions append. Entries here must reflect **shipped truth** — only checks that are (a) produced by a workflow currently in `.github/workflows/` and (b) intended to be configured as required status checks on `main` branch protection.

---

## 1. Purpose

This file is the **single source of truth** for which GitHub Actions check runs the repo considers canonically required at merge. `ci-doctor` parses the fenced JSON block below and uses it to:

1. Verify that every referenced workflow file exists under `.github/workflows/` (`CW3`).
2. Verify that every declared check name is configured as a required status check on `main` branch protection (`CR2`).
3. Cross-check configured required checks on `main` against workflows that actually produce those names (`CR1`, `CR3`).
4. Cross-check declared check names against workflow run history to confirm they actually fire (`CR4`).

Drift in any direction is a `fail`. This file is therefore a contract: what is listed here must match live branch-protection configuration and actual workflow output names.

---

## 2. Name matching contract

`ci-doctor` uses two name pools to validate required checks:

- `workflowDocs.flatMap(doc => [doc.name, ...doc.jobs])` — every workflow's top-level `name:` plus every job key under `jobs:`. A declared check `name` must match one of these values (either the workflow display name or a job id).
- `required_status_checks.contexts` / `required_status_checks.checks[].context` on `main` branch protection (read live via the GitHub API).

The `name` field in this inventory is the **status check context name** as GitHub reports it — typically the workflow job id (e.g. `verify`), **not** the workflow file name. The `workflow` field is the path to the workflow file on disk relative to repo root. The `job` field is the exact job key under `jobs:` in that workflow, and is metadata only (not used for matching by `ci-doctor` today, but preserved so future enforcement can bind a check name to an exact job).

Use the workflow's job id as the `name` — GitHub's branch protection UI lists job ids for reusable-job-style required checks.

---

## 3. Canonical inventory (machine-readable)

```json
{
  "schema_version": 1,
  "checks": [
    {
      "name": "verify",
      "workflow": ".github/workflows/ci.yml",
      "job": "verify",
      "always_required": true,
      "tier_applicability": ["T1", "T2", "T3"],
      "purpose": "Requires static checks, Command Center tests and event-specific DB proof for the same run and attempt. Primary merge gate for every tier."
    },
    {
      "name": "proof-regression",
      "workflow": ".github/workflows/proof-regression.yml",
      "job": "proof-regression",
      "always_required": true,
      "tier_applicability": ["T1", "T2", "T3"],
      "purpose": "Runs proof scripts affected by proof-relevant runtime and domain changes. Non-zero proof script exits fail CI when required Supabase secrets are available."
    }
  ]
}
```

---

## 4. Check-by-check detail

### 4.1 `verify`

- **Owning workflow:** `.github/workflows/ci.yml`
- **Job:** `verify`
- **Trigger** — Pull requests and pushes to `main`.
- **Pull requests** — `pr-static` runs alongside `ephemeral-db-proof`. The read-only static job installs frozen dependencies, writes placeholder CI settings, checks the DB client boundary and writer inventory, reports the advisory dependency audit, and runs `pnpm test:command-center` and every part of `pnpm verify:static` except the two long test groups. `pr-static-apps` (`pnpm test:apps`) and `pr-static-ops` (`pnpm test:ops`) build first, then run those two at the same time on their own runners. `scripts/ci/static-shard.mjs` reads the parts from `package.json`, so a command added to `verify:static` or `test` runs in `pr-static` unless the script assigns it elsewhere. None of the three jobs has DB credentials or a deployment environment.
- **Required result** — `verify` always runs. It requires the three static jobs and the ephemeral proof to succeed and staging to be skipped. It checks each static job’s run ID, attempt, checked-out SHA and required step outcomes, then verifies the current fresh and upgrade receipts. Missing, stale, cancelled or skipped required evidence fails the check. The dependency audit remains advisory.
- **Pushes to main** — The three static jobs and the ephemeral producer must be skipped. The required job runs `pnpm verify:static` whole, inline, and verifies the serialized staging proof. A skipped staging proof is accepted only after independent confirmation of a lane-record-only push.
- **Recovery** — Rerun all jobs together. Rerunning only failed jobs can leave successful producers bound to a previous attempt. Jobs may consume runner time even when a parallel producer fails.
- **Merge relevance** — Every tier requires `verify`. The new producer adds no branch protection requirement.

### 4.2 `proof-regression`

- **Owning workflow:** `.github/workflows/proof-regression.yml`
- **Job:** `proof-regression`
- **Trigger:** `pull_request` when proof-relevant runtime, domain, or repository files change
- **What it does:** Detects affected proof scripts from the PR diff, confirms live proof secrets are available, then runs each affected script with `npx tsx`.
- **Required on main:** yes, always. Applies to T1, T2, T3 lanes without exception when the workflow is triggered.
- **Merge relevance:** proof regression gate for lifecycle, submission, settlement, promotion, scoring, delivery, recap, and member-lifecycle changes.
- **Notes:** live proof execution requires Supabase credentials; when they are absent, the workflow reports a notice and skips live proof scripts.

### 4.3 `Merge Gate`

- **Owning workflow:** `.github/workflows/merge-gate.yml`
- **Job:** `gate`
- **Trigger:** `pull_request` (synchronize, reopened, labeled), `pull_request_review` (submitted), `issue_comment` containing `PM_VERDICT:`, `workflow_dispatch`
- **Required on main:** yes, always.
- **Merge relevance:** tier-aware authorization gate. Enforces approval policy per tier before merge is allowed.

**Tier approval policy (solo-maintainer context, ratified 2026-05-18, UTV2-979):**

| Tier | Canonical approval path | Also accepted |
|------|------------------------|---------------|
| T1 | `t1-approved` label + `PM_VERDICT: APPROVED` (schema: pm-verdict/v1) from CODEOWNERS | none — both required |
| T2 | `PM_VERDICT: APPROVED` comment (schema: pm-verdict/v1) from CODEOWNERS | GitHub PR review approval |
| T3 | Auto-pass | — |

**pm-verdict/v1 comment format:**
```
PM_VERDICT: APPROVED
schema: pm-verdict/v1
Issue: UTV2-###
```
Must be posted by a member listed in `.github/CODEOWNERS`. Bot-authored comments are rejected.

**Auto-merge:** Repository auto-merge is enabled (`allow_auto_merge: true`). After pm-verdict/v1 triggers a Merge Gate re-evaluation and all required checks pass, the PR merges automatically. Enable auto-merge when opening each T2 PR: `gh pr merge --auto --squash <PR>`.

---

## 5. Workflows present but NOT in the required inventory

The following workflows exist under `.github/workflows/` but are intentionally **not** declared as required checks in §3. Each exclusion is deliberate. Do not add them to the fenced JSON without a corresponding branch-protection change and a ratified policy decision.

### 5.1 `Supabase PR DB Branch` (`supabase-pr-db-branch.yml`) — DELETED (UTV2-1629)

- **Status:** removed 2026-07-30. The workflow file no longer exists; do not re-add it as a required check.
- **Why removed:** dormant (`vars.SUPABASE_BRANCHING_ENABLED` unset, so `validate` never ran) and structurally unable to pass once UTV2-1630 put `ci:assert-staging` in front of `pnpm test:db` — a preview branch is its own project ref, which that gate refuses by design. Its `teardown` job was not behind the branching gate and so held `SUPABASE_ACCESS_TOKEN` (org-wide management API) on every closed migration PR, with nothing to tear down; four preview branches parented on production were nonetheless still live.
- **What replaces it:** `live-schema-parity.yml` replays every repo migration against a fresh Supabase local stack and diffs the result against live — a full replay, stronger than the preview branch's pending-only push, and holding no management token. `ci.yml` / `staging-db-proof.yml` run `pnpm test:db` against the staging project via the `staging-ci` environment.
- **`ci-doctor` impact:** checks `CV1`–`CV6` degrade to `skip` when the preview workflow is absent — this is the designed behaviour of `runPreviewChecks`, not a regression.

### 5.2 `doc-truth-gate` (`doc-truth-gate.yml`)

- **Job:** `doc-truth-audit`
- **Why excluded:** workflow exists and runs on pull requests, but its canonical role in merge gating has not yet been ratified in policy. Marking it always-required here without that ratification would conflict with `EXECUTION_TRUTH_MODEL.md`.
- **Status:** Planned — promote to required once policy confirms doc-truth audit is a hard merge gate. Tracked as exposed gap in §7.

### 5.3 `Proof Coverage Guard` (`proof-coverage-guard.yml`)

- **Job:** `proof-coverage`
- **Why excluded:** runs on pull requests but is advisory under current policy. Evidence bundles are enforced by `/t1-proof` and `ops:truth-check` at the tier level, not by a blanket required check.
- **Status:** Planned — promote to required if/when proof-coverage gating is ratified as a universal merge gate. Tracked as exposed gap in §7.
- **Bounded classification (WORK-2026101102):** the guard treats exactly one pairing as covered — the migration `supabase/migrations/20261010170000_ncaaf_participant_catalog.sql` together with `packages/db/src/canonical-reference-schema.test.ts` in the same change set. Both are fixed literals in the workflow, not derived from PR input. Every other migration and sensitive path keeps the accepted-proof patterns, which are unchanged (no generic `packages/db` test glob). This does not change the guard's advisory status or branch protection.

### 5.4 `CI Doctor` (`ci-doctor.yml`)

- **Job:** `ci-doctor`
- **Why excluded:** cadence control, not a per-PR gating control. Per `CI_DOCTOR_SPEC.md` §9, ci-doctor is a daily airbag, not a merge gate. It runs on `schedule` and `workflow_dispatch` only; it has no `pull_request` trigger to produce a check run against.
- **Status:** permanently excluded by design. Do not add.

### 5.5 Linear Auto-Close (retired)

WORK-2026122201 retired this post-merge workflow. Repository lane closeout remains active. The required checks are unchanged.

### 5.6 `Proof Auditor Gate` (`proof-auditor-gate.yml`) — required check candidate

- **Job:** `proof-auditor-gate`
- **Trigger:** `pull_request` (opened, synchronize, reopened, labeled) when `docs/06_status/proof/**`, `docs/06_status/*EVIDENCE*`, or `docs/06_status/*PROOF*` paths change
- **What it does:** For each proof directory changed in the PR diff, runs `scripts/ops/proof-auditor-gate.ts` with `--sha` bound to the PR HEAD SHA. Fails if any proof directory has: placeholder text (TODO/TBD/PLACEHOLDER), missing required sections (## Summary / ## Evidence / ## Verification), invalid SHA format, SHA not found in proof files, or missing R-level artifact keywords. Uploads a machine-readable `proof-auditor-gate/v1` JSON artifact on every run.
- **Required on main:** candidate — promote to required after the first full green run is confirmed on a proof-bearing PR. Configure as `Proof Auditor Gate` in branch protection.
- **Merge relevance:** structural proof validity gate. Catches incomplete or placeholder proof files, stale SHA bindings, and missing required evidence sections before merge.
- **db-proof-reviewer scope:** `db-proof-reviewer` remains an operator advisory tool for T1 evidence narrative review. This gate owns automated blocking structural checks. No functional overlap on required checks.
- **Notes:** only runs when proof directories are changed in the PR diff. PRs that do not touch proof paths are not checked (gate passes trivially). Rationale: UTV2-1046.

---

## 6. Change procedure

1. **Adding a required check:**
   - Ensure the workflow exists and its job id is stable.
   - Add the entry to §3 JSON with full metadata.
   - Add or update the detail block in §4.
   - In the same or a follow-up PR, configure the check as required on `main` branch protection. The two must align or `CR2` will fail.
   - Run `pnpm ops:ci-doctor -- --scope required-checks` locally to confirm alignment.

2. **Removing a required check:**
   - Remove from branch protection first.
   - Then remove from §3 JSON and the §4 detail in the same PR as the branch-protection change.

3. **Renaming a job that produces a required check:**
   - This rotates the check name. Treat as "add new, remove old" with a transient overlap window. Update §3 and branch protection atomically.

Every change runs through `pnpm ops:ci-doctor` before merge.

---

## 7. Known drift and exposed gaps

This section is **load-bearing** — it documents the intentional gap between what this file declares and what live branch protection configures, so `ci-doctor` readers can interpret `CR*` results correctly.

- **`doc-truth-audit` and `proof-coverage` are workflows without canonical required-check status.** If live branch protection on `main` lists either as required but this file does not, `CR1` and `CR3` will still pass (because the names map to known job ids), but there will be no cross-verification that the check is intended. Promotion into §3 should follow a policy decision, not an observation of drift.
- **`CR2` may report additional configured required checks** that are not in §3. Those are surfaced by `CR1`/`CR3` only if they are stale (not mapped to any workflow). If branch protection drifts ahead of this file, update this file.
- **`CR2` depends on live GitHub API access.** If `GITHUB_TOKEN` is unavailable, the check returns `infra_error`, not `fail`.

---

## 8. Related documents

| Topic | Document |
|---|---|
| ci-doctor spec | `docs/05_operations/CI_DOCTOR_SPEC.md` |
| Required secrets (companion inventory) | `docs/05_operations/REQUIRED_SECRETS.md` |
| Execution truth model (merge policy) | `docs/05_operations/EXECUTION_TRUTH_MODEL.md` |
| Truth-check spec (merge-time gate) | `docs/05_operations/TRUTH_CHECK_SPEC.md` |
| Preflight spec (lane-start gate) | `docs/05_operations/PREFLIGHT_SPEC.md` |
| Delegation policy (tier matrix) | `docs/05_operations/DELEGATION_POLICY.md` |
