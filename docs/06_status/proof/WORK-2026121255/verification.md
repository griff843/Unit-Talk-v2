# PROOF: WORK-2026121255

MERGE_SHA: pending merge

Issue: WORK-2026121255
Tier: T1
Lane type: governance
result: pass. A started lane's task contract can now be amended through one recorded, orchestrator-only command, and a rejected epoch whose checkpoint was lost can be reconstructed so `codex-exec --rework` carries the review findings and validates against the orchestrator's current authority. Verified on `8ddc33d65d0d9e9461d11a052ca1a471fe15505f`, in CI (run 49070291695, event pull_request, attempt 1) and locally (three suites, type-check, eslint, twelve negative controls).

## Summary

- **`scripts/ops/execution-packet.ts`:** `amendTaskContract` and the CLI mode `ops:execution-packet <WORK-ID> --amend-contract --reason --authority [--actor]`.
  - Recaptures from `.ops/work/<ID>.md` as committed at the lane worktree's branch head (`git show HEAD:<path>`), never the working tree.
  - Writes the new contract to both roots with an append-only `task_contract_amendments` entry (`syncContentWithAmendment`): previous and new contract hash, previous and new description sha256, source branch, commit and path, reason, authority, actor, time.
  - Commits only `.ops/sync/<ID>.yml` in the lane worktree (`git commit --only`), so the amendment is committed lane state. The execution packet and prompt use it immediately. `codex-exec` result validation uses it once a re-admission point at or after that commit exists, which today means a reconstruction (see Known gaps). A failed commit restores both roots.
  - Refuses, writing nothing: empty reason or authority; an executor identity (`UNIT_TALK_EXECUTION_EPOCH_ID`); a non-`WORK-` ID; the worktree not on the lane branch; a dirty lane sync record; the work order not committed at the branch head; origin/main holding a different blob; conflicting valid contracts across roots; no captured contract; a no-op (same description hash, code `task_contract_amend_noop`).
- **`scripts/ops/execution-checkpoint.ts`:**
  - `reconstructRejectedEpoch` and `ops:exec-checkpoint reconstruct --issue --rejected-head --findings-file --reason --authority [--actor]`. Writes one sealed, valid checkpoint (status `completed`, baseline = the rejected head, findings from the file) with an `EpochReconstruction` record: reason, authority, actor, rejected head, authority baseline (the lane branch head at reconstruction), findings-file sha256, time. Refuses under an executor identity, when any primary or sidecar file exists (valid or not), on a short SHA, an unverified head relation, a bad digest, empty or malformed findings, an unknown phase or a duplicate ID.
  - `resolveReconstructionHeads` proves, with real git, that the worktree is on the lane branch and the rejected head is an ancestor of its head.
  - `parseReconstructFindings` accepts `{ "findings": [...] }` or a bare array.
  - `beginAttempt`: a reconstructed epoch can be reworked but never resumed; on rework its `reconstruction` is archived with it in `prior_epochs` and not copied to the new epoch.
  - `buildReworkBrief` now renders every carried finding verbatim (`id`, phase, summary), plus the reconstruction provenance when present. Before this lane it rendered rulings only, so a rework prompt never showed the findings.
- **`scripts/ops/codex-exec.ts`:** `originalAdmissionBaseline` (now exported) returns the latest reconstruction's `authority_baseline_sha` when one exists, and otherwise the first fresh epoch's baseline as before. Only the orchestrator CLI writes a reconstruction, so an executor still cannot move its own frozen authority.
- **Code commit:** a4945326e. `8ddc33d65` adds only the link-pr lane metadata.

## ASSERTIONS:

- [x] **AC1, AC2, AC4:** an amendment recaptures the committed work order, records all fields in both roots, commits only the lane sync record, leaves a clean tree, resolves afterwards to the amended hash with no conflict and no tracker call, and a second amendment appends to the history. `ok 1350` in CI.
- [x] **AC3:** all eleven matrix cases (ten refusals and the no-op), plus a failed commit, leave both roots byte-identical and HEAD unmoved. `ok 1351`, `ok 1352`.
- [x] **AC5:** reconstruct writes one checkpoint that `readCheckpointState` validates, with the expected baseline, findings and provenance. `ok 1232`.
- [x] **AC6:** eleven input refusals write no primary or sidecar; a valid, corrupt or sidecar-only state is never replaced. `ok 1235`, `ok 1236`.
- [x] **AC7:** a rework from the reconstructed epoch carries every finding verbatim (IDs, summaries, `source_epoch_id`), the brief contains each summary, and the provenance is archived. `ok 1233`. End to end in `codex-exec`: authority read at the reconstruction head returns `SUCCESS`; the same work with authority at the rejected head returns `REWORK_NO_SOURCE_CHANGE`. `ok 995`, `ok 996`.
- [x] **Never resumed:** `ok 1237`. **Ordinary rework brief renders findings:** `ok 1234`. **Parsing and real-git head resolution:** `ok 1238`, `ok 1239`.
- [x] **AC8:** each new guard fails its own test when removed (twelve negative controls below).
- [x] **AC9:** existing behaviour unchanged: all pre-existing tests in the three files pass, and all of test:ops passes in CI.

## EVIDENCE:

```text
# Local, WSL worktree, code identical to a4945326e / 8ddc33d65
$ npx tsx --test scripts/ops/execution-packet.test.ts
# tests 113
# pass 113
# fail 0
$ npx tsx --test scripts/ops/execution-checkpoint.test.ts
# tests 54
# pass 54
# fail 0
$ npx tsx --test scripts/ops/codex-exec.test.ts
# tests 56
# pass 56
# fail 0
$ pnpm type-check
type-check rc=0
$ pnpm exec eslint <the six changed files>
eslint rc=0

# Negative controls: each mutation applied, its target test run with --test-name-pattern, the file restored;
# the worktree diff hash was identical before and after the run
NC1 amend: executor refusal: CAUGHT (exit 1, pass 0, fail 1)
NC2 amend: origin/main mismatch: CAUGHT (exit 1, pass 0, fail 1)
NC3 amend: no-op refusal: CAUGHT (exit 1, pass 0, fail 1)
NC4 amend: restore on failed commit: CAUGHT (exit 1, pass 0, fail 1)
NC5 amend: amendment history append: CAUGHT (exit 1, pass 0, fail 1)
NC6 reconstruct: existing-state refusal: CAUGHT (exit 1, pass 0, fail 1)
NC7 reconstruct: executor refusal: CAUGHT (exit 1, pass 0, fail 1)
NC8 rework brief renders findings: CAUGHT (exit 1, pass 0, fail 1)
NC9 reconstructed epoch never resumed: CAUGHT (exit 1, pass 0, fail 1)
NC10 provenance archived on rework: CAUGHT (exit 1, pass 0, fail 1)
NC11 rejected head must be an ancestor: CAUGHT (exit 1, pass 0, fail 1)
NC12 codex-exec reads authority at the reconstruction head: CAUGHT (exit 1, pass 0, fail 1)
worktree restored byte-for-byte
```

NC6 first reported "MUTATION NOT APPLICABLE (matches=2)": its search text occurred twice, so the harness refused to guess. It was made specific and rerun alone, with the result above.

```text
# CI run 49070291695, head 8ddc33d65d0d9e9461d11a052ca1a471fe15505f, event pull_request, attempt 1
# job verify (150942899798): SUCCESS
ok 995 - WORK-2026121255 AC7: rework from a reconstructed epoch is validated against authority at the reconstruction head
ok 996 - WORK-2026121255: originalAdmissionBaseline keeps the first fresh epoch unless an orchestrator reconstruction re-admitted
ok 1232 - WORK-2026121255 AC5: reconstruct writes one sealed, valid rejected epoch with its provenance
ok 1233 - WORK-2026121255 AC7: a rework from the reconstructed epoch carries every finding verbatim and archives the provenance
ok 1234 - WORK-2026121255: a rework brief from an ordinary rejected epoch now renders its findings too
ok 1235 - WORK-2026121255 AC6: every reconstruct refusal writes nothing
ok 1236 - WORK-2026121255 AC6: reconstruct never replaces existing state, valid, corrupt or a lone sidecar
ok 1237 - WORK-2026121255: a reconstructed rejected epoch can be reworked but never resumed
ok 1238 - WORK-2026121255: parseReconstructFindings accepts the wrapped and bare forms and rejects malformed input
ok 1239 - WORK-2026121255: resolveReconstructionHeads proves the rejected head is on the lane branch (real git)
ok 1350 - WORK-2026121255 AC1/AC2/AC4: an amendment recaptures from the committed work order, records itself, and resolves
ok 1351 - WORK-2026121255 AC3: every refusal writes nothing to either root and commits nothing
ok 1352 - WORK-2026121255 AC3: a failed commit restores both roots
# pnpm test:ops suite (contains all three test files), inside pnpm verify:static
# tests 3980
# pass 3966
# fail 0
# cancelled 0
# skipped 14
# todo 0
[ephemeral-proof] verify-receipt fresh: PASS: ephemeral fresh proof verified: run 49070291695 attempt 1 @ 31665db572f37c53dc2ac02b8819f88ee7394e49, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
[ephemeral-proof] verify-receipt upgrade: PASS: ephemeral upgrade proof verified: run 49070291695 attempt 1 @ 31665db572f37c53dc2ac02b8819f88ee7394e49, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
# ephemeral-db-proof jobs, same run, all SUCCESS:
#   Fresh install + live suites (150942168373)
#   Upgrade from production schema + live suites (150942168339)
#   Upgrade leg catches a breaking migration (mutation) (150942168224)
#   Cancellation-recovery drill (150942168463)
```

## Verification

Verification commands for SHA `8ddc33d65d0d9e9461d11a052ca1a471fe15505f`:

- **`pnpm verify`:** not run locally. `ops:lane-start` linked `local.env` (live credentials) into this worktree, and the standing rule forbids running `pnpm verify` or the full `pnpm test` there. Before every push, `local.env` was confirmed gitignored, absent from `git ls-files`, and absent from the PR diff.
- **The full suite comes from CI `verify`** on the exact SHA, run 49070291695 (above). Its `pnpm verify:static` includes `pnpm test:ops`.
- **Ran locally:** the three suites above, `pnpm type-check`, eslint on the six changed files, and NC1 to NC12.
- **Commits after `8ddc33d65`** touch only `docs/06_status/proof/WORK-2026121255/**`.

## Runtime Verification

This lane changes lane tooling only: how a task contract is amended, how a lost execution checkpoint is reconstructed, and which commit `codex-exec` reads frozen authority from. It has no database, worker, API or delivery surface. The required DB proof for pull requests is CI's per-runner loopback ephemeral database (`ci-ephemeral-db`), and both receipts for run 49070291695 pass (above). No hosted database was reached, and no `pnpm test:db` or live-DB command was run for this lane.

## Known gaps and follow-ups

- **Not yet used live.** After merge, its first use is PR #1899's rework: amend that lane's work order with the PM ruling, `--amend-contract`, `reconstruct` with the rejected head, then `codex-exec --rework`. That is a separate, PM-authorized step.
- **Amendment on a lane with an intact checkpoint:** the amended contract reaches the packet and prompt immediately, but `codex-exec` result validation keeps reading frozen authority at the original admission until a re-admission point exists. Today the only re-admission point is a reconstruction. Whether an amendment should itself become one is a separate decision.
- **Checkpoint location:** checkpoints default to `<checkout running the command>/.out/ops/execution-checkpoints/`, so `reconstruct` must run from the same checkout that will run `codex-exec`.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1930
