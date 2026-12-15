# PROOF: WORK-2026121302

MERGE_SHA: b293f3a666f749e46e7fd24713722e81cfa97d27

Issue: WORK-2026121302
Tier: T1
Lane type: governance
result: pass. Three defects stopped #1775 from producing passing evidence: an unpinned Supabase CLI, an empty-scratch requirement that a privilege-only migration cannot meet, and a lane-authority check that refused the lane's own work order. All three are fixed, and so is the Linear triage step that failed on #1775's lane check. Every change fails closed.

ASSERTIONS: 6
EVIDENCE: verification.md, evidence.json, diff-summary.md

## Summary

- **Authority.** Griff approved this lane in session on 2026-12-13 with "Approve both": the singleton approval for `.github/workflows/`, and the merge-gate policy-input change to `scripts/ops/proof-schema.ts` (CLAUDE.md reserved item 7). Lane-start ran with `--singleton-approved`.
- **`.github/workflows/live-schema-parity.yml`:**
  - `supabase/setup-cli` is pinned to `version: 3.1.0`, with a comment giving the reason, the evidence runs and the conditions for revisiting it.
  - No extension allowlist is added.
- **`scripts/ops/proof-schema.ts`:**
  - **When the new path applies:** the precondition drill has no empty-scratch case and the evidence carries `runtime_proof.privilege_only_drill`.
  - **Which migrations the PR adds:** read from GitHub's PR file list, not from the evidence file. Pre-merge it uses the open PR; post-merge, the merged-PR attestation.
  - **Classification:** each added file's contents are read at the PR head and passed to `classifyPrivilegeOnlyViewMigration`.
  - **When the receipt replaces the empty-scratch case:** only if every changed migration is an added `.sql` that classifies `valid`, and the receipt is `PASS` with exact run and job ids, all six named cases `pass`, no failing case of any name, and every added migration named.
  - **Otherwise:** `migration_empty_scratch_missing` stands, with the reason appended.
  - **Without a receipt:** the message is unchanged and no GitHub call is made.
- **`scripts/lane-contract.ts` and `scripts/lane-check.ts`:**
  - `validateLaneAuthority` takes an optional issue id. It admits exactly `.ops/work/<ID>.md` after the forbidden-glob check and before the allowed-glob check.
  - A malformed id throws.
  - `lane:check --issue` forwards the id.
- **`.github/workflows/lane-check.yml`:**
  - Passes `--issue "$ISSUE_ID"`.
  - The Linear triage step now skips and logs an id Linear does not know. Any other Linear error still fails the step, and the job still fails on any lane-authority failure.

## Assertions

- [x] AC1-AC4: `live-schema-parity.yml` pins `supabase/setup-cli` to 3.1.0 with the reason, evidence runs and revisit conditions in a comment; no extension allowlist was added; a test fails if the version is `latest`, missing or not exact (NC1-NC2).
- [x] AC5: the `workflow_dispatch` run on this branch passed the comparison against production with CLI 3.1.0 (run 49111410295).
- [x] AC6-AC8: privilege-only status comes from classifying the added migration files, never from a claim in the evidence. The drill receipt replaces the empty-scratch case only for those migrations, and the old requirement stays for every other one. One deviation from AC7's wording: `down script` is not a required case, because the drill records it only when it fails. Any `down script` failure still refuses the receipt (NC14).
- [x] AC9: each listed check has a negative control that fails when the check is removed (NC3-NC17).
- [x] AC10-AC11: the lane-authority check admits exactly the lane's own work order, refuses any other, and behaves as before without `--issue` (NC18-NC24).
- [x] AC12-AC13: the Linear triage step skips only an id Linear does not know (NC25-NC26), and no other workflow, threshold or required context changed.

## Evidence

AC5: Live Schema Parity `workflow_dispatch` on the lane branch.
- Run: https://github.com/griff843/Unit-Talk-v2/actions/runs/49111410295
- Head: c0d9648373bb30b3a8d80a45e57e7f8c2a3a4bbb. `live-schema-parity.yml` is unchanged between that commit and 6311b256e526e7030e664362bf863334b98fe420, and the pull-request run at 6311b256e526e7030e664362bf863334b98fe420 (49583875425) also passed.
- Event and conclusion: `workflow_dispatch success`
- Pasted from the job log (job 151071840253):

```
supabase CLI: 3.1.0
public.ecr.aws/supabase/postgres:17.11.0.018
Schema drift gate
Verdict:    PASS
Expected:   repo-migrations
Actual:     supabase-live
Findings:   1
Allowed:    1
Unauthorized: 0
```

The CLI evidence table was re-derived from run logs with `gh run view <id> --log | grep -oE "supabase CLI: [0-9]+\.[0-9]+\.[0-9]+"` and the `public.ecr.aws/supabase/postgres:` image line:

| Run | Date (UTC) | Conclusion | CLI | Image | Vault drift line |
|---|---|---|---|---|---|
| 43735117728 | 2026-11-15 | success | 3.1.0 | postgres:17.11.0.018 | absent |
| 43941254389 | 2026-11-16 | failure | 3.2.0 | postgres:17.12.0.000 | `extensions changed vault.supabase_vault` |
| 49049751843 | 2026-12-13 | failure | 3.6.0 | postgres:17.12.0.006 | `extensions changed vault.supabase_vault` |
| 49111410295 (this lane) | 2026-12-13 | success | 3.1.0 | postgres:17.11.0.018 | absent |

The work order gives the date of run 49049751843 as 2026-12-12. GitHub records it as 2026-12-13 UTC.

AC12: #1775's lane-check run 49081095085 failed in its Linear triage step with `Error: Issue not found: <its issue id>` at `scripts/ci/post-linear-comment.ts:42`. That failure is what the new skip handles.

## Verification

Verified source commit: 6311b256e526e7030e664362bf863334b98fe420. It is the branch after main `c45596135` was merged in on 2026-12-15 (parents c86285937 and c45596135). The merge changed no file of this lane: the PR diff against main hashes identically before and after it.

Local, in the WSL lane worktree at 6311b256e526e7030e664362bf863334b98fe420:

```
type-check rc=0
scripts/ci/live-schema-parity-workflow.test.ts rc=0
# tests 4 # pass 4 # fail 0 # skipped 0
scripts/ops/proof-schema.test.ts rc=0
# tests 120 # pass 120 # fail 0 # skipped 0
scripts/lane-contract.test.ts rc=0
# tests 21 # pass 21 # fail 0 # skipped 0
scripts/ci/temp-workspace-cleanup-guard.test.ts rc=0
# tests 8 # pass 8 # fail 0 # skipped 0
scripts/ops/lane-start.test.ts rc=0
# tests 84 # pass 84 # fail 0 # skipped 0
eslint rc=0
```

The last two suites import the changed modules.

`pnpm verify` and the full `pnpm test` were **not** run locally, because the worktree holds `local.env` (live credentials). The full suite comes from CI `verify` on the exact SHA; see `## Runtime Verification`.

Negative controls (`/mutation-test`): 26 mutations, each disabling one check. Each was run against its target test, and each target test failed. The worktree diff hash was identical before and after.

```
NC1 live-schema-parity pins an exact CLI: CAUGHT
NC2 the pin check requires MAJOR.MINOR.PATCH: CAUGHT
NC3 classifier gate: every added migration must classify valid: CAUGHT
NC4 classifier gate: only added .sql migrations: CAUGHT
NC5 classifier gate: unreadable records fail closed: CAUGHT
NC6, NC8-NC12 drill case required (each of the six names): CAUGHT
NC7 required cases match the producer's pass cases: CAUGHT
NC13 drill receipt needs PASS and exact run and job ids: CAUGHT
NC14 any failing case refuses whatever its name: CAUGHT
NC15 the receipt names every added migration: CAUGHT
NC16 empty-scratch kept for a non-privilege-only lane: CAUGHT
NC17 no receipt: the old rule, with no GitHub call: CAUGHT
NC18 own work order admitted: CAUGHT
NC19 only the exact own work-order path: CAUGHT
NC20 no --issue: unchanged: CAUGHT
NC21 forbidden still wins: CAUGHT
NC22 malformed issue id refused: CAUGHT
NC23 lane-check.yml passes --issue: CAUGHT
NC24 lane:check CLI forwards --issue: CAUGHT
NC25 a missing Linear id is skipped: CAUGHT
NC26 only a missing id is skipped: CAUGHT
ALL NEGATIVE CONTROLS CAUGHT
worktree restored byte-for-byte
```

Review fix: Codex reviewed 4df7dedea and found (P2, comment 4904162893) that the profile required a `down script` pass case that `runPrivilegeOnlyViewDrill` emits only as a failure, so a genuine passing receipt was refused. Fixed in a340995877341a5129a70b39284cab2229158be3: the required list is the six cases a passing run emits, and a test derives them from the producer's source.

A known limit, stated rather than fixed: the static classifier accepts a migration whose marker contradicts its grants (marker `anon=none` together with `GRANT SELECT ... TO anon` classified PASS when checked locally). That is why the profile requires the drill receipt as well. The drill's `declared post-state` case checks the real privilege state on Postgres.

## Runtime Verification

CI run https://github.com/griff843/Unit-Talk-v2/actions/runs/49583875439, attempt 1, at PR head 6311b256e526e7030e664362bf863334b98fe420, the verified source commit. The `verify` job is 152684606593, conclusion `success`.

`pnpm test:ops` (inside `pnpm verify:static`), pasted from the job log:

```
# tests 4071
# suites 21
# pass 4057
# fail 0
# cancelled 0
# skipped 14
```

The receipts, from the same job:

```
[ephemeral-proof] verify-receipt fresh: PASS: ephemeral fresh proof verified: run 49583875439 attempt 1 @ 0cae44cc25e727c0383ceb0031bad1ae7a2a5cc2, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
[ephemeral-proof] verify-receipt upgrade: PASS: ephemeral upgrade proof verified: run 49583875439 attempt 1 @ 0cae44cc25e727c0383ceb0031bad1ae7a2a5cc2, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
```

0cae44cc25e727c0383ceb0031bad1ae7a2a5cc2 is the merge commit GitHub built for that run.

On the same head, the Lane Authority Check (run 49583875522) passed, and so did the pull-request Live Schema Parity run (49583875425).

Lane state, disclosed: commit c86285937202c83c8e2653ecf63302ced1612b80 (proof files only) was pushed on 2026-12-15 while the control manifest still had this lane `parked` (since 2026-12-14 22:05Z), and before its lease was renewed. The PM then directed the resume. The manifest went `parked`, `in_progress`, `in_review` through `ops:lane-manifest update`, and the lease was reclaimed and reserved again. Everything that commit claimed is superseded by this verification at 6311b256e526e7030e664362bf863334b98fe420.

Not done here:
- There is no live-database proof. This lane changes CI and proof tooling and touches no database, worker, API or delivery surface.
- The one live read is the AC5 Live Schema Parity dispatch above, which only reads production schema metadata through the existing workflow.
- No production data was written, and no DDL was run.

## Merge SHA Binding

Merge SHA: `b293f3a666f749e46e7fd24713722e81cfa97d27`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1933
