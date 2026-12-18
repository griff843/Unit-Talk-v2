# PROOF: WORK-2026121255

MERGE_SHA: b1d22aced9b0f625d935881e84e42cd032f8fdaa

Issue: WORK-2026121255
Tier: T1
Lane type: governance
result: pass. A started lane's task contract can now be amended through one recorded, orchestrator-only command that also moves `codex-exec`'s validation authority to the amendment commit. A rejected epoch whose checkpoint was lost can be reconstructed, so `codex-exec --rework` carries the review findings and validates against the orchestrator's current authority. Verified on `520618631c47c16e7bb0fe287406fab59af4672d`, in CI (run 49082475314, event pull_request, attempt 1) and locally (three suites, type-check, eslint, twenty-three negative controls).

## Summary

- **`scripts/ops/execution-packet.ts`:** `amendTaskContract` and the CLI mode `ops:execution-packet <WORK-ID> --amend-contract --reason --authority [--actor]`.
  - Recaptures from `.ops/work/<ID>.md` as committed at the lane worktree's branch head (`git show HEAD:<path>`), never the working tree.
  - Writes the new contract to both roots with an append-only `task_contract_amendments` entry (`syncContentWithAmendment`): previous and new contract hash, previous and new description sha256, source branch, commit and path, reason, authority, actor, time.
  - Commits only `.ops/sync/<ID>.yml` in the lane worktree (`git commit --only`).
  - If the lane has an idle execution checkpoint, appends an orchestrator-only `contract-amendment` entry to the checkpoint's `authority_readmissions` at the amendment commit, so `codex-exec` result validation reads the amended scope and acceptance criteria. The result reports `authority_readmission: recorded` or `no_checkpoint`.
  - Every write, the commit and the re-admission sit inside one rollback: a failed write of any root, a failed commit (including a rejecting hook) or a failed re-admission restores both roots' files, resets the staged sync record in the index, and (for a failed re-admission, refused or thrown) undoes the amendment commit. The amendment never writes checkpoint files itself.
  - Refuses, writing nothing: empty reason or authority; an executor identity (`UNIT_TALK_EXECUTION_EPOCH_ID`); a non-`WORK-` ID; the worktree not on the lane branch; a dirty lane sync record; the work order not committed at the branch head; origin/main holding a different blob; conflicting valid contracts across roots; no captured contract; a no-op (same description hash, code `task_contract_amend_noop`); an open executor attempt; an unreadable checkpoint.
- **`scripts/ops/execution-checkpoint.ts`:**
  - `AuthorityReadmission` and the optional checkpoint field `authority_readmissions`, validated by `readCheckpointState` and carried across every later epoch (rework and resume).
  - `recordAuthorityReadmission` (exported for the amendment command only, deliberately not a CLI command): refuses under an executor identity, with no state, with an open attempt, on a short SHA or empty reason, authority or actor. It checks state, snapshots, writes and, only on its own failed write, restores the checkpoint byte-for-byte, all inside the shared checkpoint mutation lock, and reports every failure (busy lock, active state, write error, a throw before writing) as a refusal. A restore can therefore never erase another writer's state. `checkpointPresence` classifies state as none, unreadable, active or idle.
  - `reconstructRejectedEpoch` and `ops:exec-checkpoint reconstruct --issue --rejected-head --findings-file --reason --authority [--actor]`. Writes one sealed, valid checkpoint (status `completed`, baseline = the rejected head, findings from the file) with an `EpochReconstruction` record and a first `reconstruction` re-admission at the lane branch head. Refuses under an executor identity, when any primary or sidecar file exists (valid or not), on a short SHA, an unverified head relation, a bad digest, empty or malformed findings, an unknown phase or a duplicate ID.
  - `resolveReconstructionHeads` proves, with real git, that the worktree is on the lane branch and the rejected head is an ancestor of its head.
  - `parseReconstructFindings` accepts `{ "findings": [...] }` or a bare array.
  - `beginAttempt`: a reconstructed epoch can be reworked but never resumed; on rework its `reconstruction` is archived with it in `prior_epochs`.
  - `buildReworkBrief` now renders every carried finding verbatim (`id`, phase, summary), plus the reconstruction provenance when present. Before this lane it rendered rulings only, so a rework prompt never showed the findings.
- **`scripts/ops/codex-exec.ts`:** `originalAdmissionBaseline` (now exported) returns the latest `authority_readmissions` entry's baseline when one exists, and otherwise the first fresh epoch's baseline as before. Both writers refuse under an executor identity and during an open attempt, so an executor still cannot move its own frozen authority.
- **Review history:** the Codex review at `37292317e` raised three P2 findings (index left staged on a failed commit; no rollback when a later root write fails; amendments not reaching validation for a lane whose checkpoint still exists). All three are fixed in `d3671c70f`. The review at `d3fec5921` raised one more P2 (a persistence error thrown by the re-admission bypassed the rollback), fixed in `1775b1d8e`. The review at `dda69d088` raised another (that fix's checkpoint restore ran outside the mutation lock and could erase another writer's newly opened attempt), fixed in `91e3d8c04` by moving the restore inside the lock. The review at `96933e997` raised another (a rework started between the amendment commit and the re-admission could bind that commit, which a refused re-admission then removed), fixed in `520618631` by holding the checkpoint mutation lock across the whole amendment. Each fix has a test and a negative control.

## ASSERTIONS:

- [x] **AC1, AC2, AC4:** an amendment recaptures the committed work order, records all fields in both roots, commits only the lane sync record, leaves a clean tree, resolves afterwards to the amended hash with no conflict and no tracker call, and a second amendment appends to the history. `ok 1355`.
- [x] **AC3:** all eleven matrix cases (ten refusals and the no-op) leave both roots byte-identical and HEAD unmoved (`ok 1356`). A commit rejected by a real pre-commit hook restores the files and the index (`ok 1357`). A failed later root write rolls back the earlier one (`ok 1358`). An open attempt, an unreadable checkpoint, a refused re-admission, or a re-admission that throws, refuses with roots, index, HEAD and the checkpoint directory untouched (`ok 1360`).
- [x] **AC4, existing checkpoint:** an amendment on a lane with an idle checkpoint records a `contract-amendment` re-admission at the amendment commit, and the checkpoint still validates. `ok 1359`. End to end in `codex-exec`: with the re-admission an amended-scope rework returns `SUCCESS`; without it, `REWORK_NO_SOURCE_CHANGE`. `ok 997`.
- [x] **AC5:** reconstruct writes one checkpoint that `readCheckpointState` validates, with the expected baseline, findings, provenance and first re-admission. `ok 1233`, `ok 1241`.
- [x] **AC6:** eleven input refusals write no primary or sidecar; a valid, corrupt or sidecar-only state is never replaced. `ok 1236`, `ok 1237`.
- [x] **AC7:** a rework from the reconstructed epoch carries every finding verbatim (IDs, summaries, `source_epoch_id`), the brief contains each summary, and the provenance is archived. `ok 1234`. End to end in `codex-exec`: authority read at the reconstruction head returns `SUCCESS`; with authority at the rejected head, `REWORK_NO_SOURCE_CHANGE`. `ok 995`, `ok 996`.
- [x] **Re-admission:** carried across rework and resume (`ok 1242`); `recordAuthorityReadmission` refusals leave the checkpoint byte-identical (`ok 1243`); a write that fails part-way is restored inside the lock (`ok 1244`); the amendment holds the checkpoint mutation lock end to end, so an executor attempt racing it on the amendment commit is refused (`ok 1361`), and an amendment refuses with nothing written while another process holds the lock (`ok 1362`).
- [x] **Never resumed:** `ok 1238`. **Ordinary rework brief renders findings:** `ok 1235`. **Parsing and real-git head resolution:** `ok 1239`, `ok 1240`.
- [x] **AC8:** each new guard fails its own test when removed (twenty-three negative controls below).
- [x] **AC9:** existing behaviour unchanged: all pre-existing tests in the three files pass, and all of test:ops passes in CI.

## EVIDENCE:

```text
# Local, WSL worktree, code identical to 520618631
$ npx tsx --test scripts/ops/execution-packet.test.ts
# tests 118
# pass 118
# fail 0
$ npx tsx --test scripts/ops/execution-checkpoint.test.ts
# tests 58
# pass 58
# fail 0
$ npx tsx --test scripts/ops/codex-exec.test.ts
# tests 57
# pass 57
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
NC13 rollback resets the staged sync record: CAUGHT (exit 1, pass 0, fail 1)
NC14 a failed later write rolls back earlier roots: CAUGHT (exit 1, pass 0, fail 1)
NC15 an amendment re-admits an idle checkpoint: CAUGHT (exit 1, pass 0, fail 1)
NC16 an open attempt refuses the amendment: CAUGHT (exit 1, pass 0, fail 1)
NC17 a failed re-admission undoes the amendment commit: CAUGHT (exit 1, pass 0, fail 1)
NC18 re-admissions carried across epochs: CAUGHT (exit 1, pass 0, fail 1)
NC19 codex-exec honours a contract-amendment re-admission: CAUGHT (exit 1, pass 0, fail 1)
NC20 a thrown re-admission is caught and rolled back: CAUGHT (exit 1, pass 0, fail 1)
NC21 a part-way re-admission write is restored inside the lock: CAUGHT (exit 1, pass 0, fail 1)
NC22 re-admission refuses a checkpoint that is not idle: CAUGHT (exit 1, pass 0, fail 1)
NC23 the amendment holds the checkpoint lock across commit and re-admission: CAUGHT (exit 1, pass 0, fail 1)
worktree restored byte-for-byte
```

In the full run, NC4 reported "MUTATION NOT APPLICABLE (matches=0)": its search text named the pre-review restore call, which the rollback replaced. It was retargeted to the rollback's file restore and rerun alone, with the result above. (In the earlier round NC6 needed the same treatment for a double match.)

```text
# CI run 49082475314, head 520618631c47c16e7bb0fe287406fab59af4672d, event pull_request, attempt 1
# job verify (150981292135): SUCCESS
ok 995 - WORK-2026121255 AC7: rework from a reconstructed epoch is validated against authority at the reconstruction head
ok 996 - WORK-2026121255: originalAdmissionBaseline keeps the first fresh epoch unless an orchestrator re-admitted
ok 997 - WORK-2026121255: a contract-amendment re-admission on an existing checkpoint moves validation authority
ok 1233 - WORK-2026121255 AC5: reconstruct writes one sealed, valid rejected epoch with its provenance
ok 1234 - WORK-2026121255 AC7: a rework from the reconstructed epoch carries every finding verbatim and archives the provenance
ok 1235 - WORK-2026121255: a rework brief from an ordinary rejected epoch now renders its findings too
ok 1236 - WORK-2026121255 AC6: every reconstruct refusal writes nothing
ok 1237 - WORK-2026121255 AC6: reconstruct never replaces existing state, valid, corrupt or a lone sidecar
ok 1238 - WORK-2026121255: a reconstructed rejected epoch can be reworked but never resumed
ok 1239 - WORK-2026121255: parseReconstructFindings accepts the wrapped and bare forms and rejects malformed input
ok 1240 - WORK-2026121255: resolveReconstructionHeads proves the rejected head is on the lane branch (real git)
ok 1241 - WORK-2026121255: reconstruct records the reconstruction head as the first authority re-admission
ok 1242 - WORK-2026121255: authority re-admissions are carried across rework and resume epochs
ok 1243 - WORK-2026121255: recordAuthorityReadmission refuses without state, during an attempt, or on bad input
ok 1244 - WORK-2026121255: a re-admission write that fails part-way restores the checkpoint inside the lock
ok 1355 - WORK-2026121255 AC1/AC2/AC4: an amendment recaptures from the committed work order, records itself, and resolves
ok 1356 - WORK-2026121255 AC3: every refusal writes nothing to either root and commits nothing
ok 1357 - WORK-2026121255 AC3: a commit rejected by a real pre-commit hook restores the files AND the index
ok 1358 - WORK-2026121255 AC3: a failed write of a later root rolls back the earlier one
ok 1359 - WORK-2026121255 AC4: an amendment on a lane with an idle checkpoint re-admits validation authority at the amendment commit
ok 1360 - WORK-2026121255 AC3: an open attempt, an unreadable checkpoint or a failed re-admission refuses with nothing kept
ok 1361 - WORK-2026121255: no executor attempt can start while an amendment holds the lock, so none binds a commit it may remove
ok 1362 - WORK-2026121255 AC3: an amendment refuses, writing nothing, while another process holds the checkpoint lock
# pnpm test:ops suite (contains all three test files), inside pnpm verify:static
# tests 3990
# suites 21
# pass 3976
# fail 0
# cancelled 0
# skipped 14
# todo 0
[ephemeral-proof] verify-receipt fresh: PASS: ephemeral fresh proof verified: run 49082475314 attempt 1 @ 358a98b90261dfbf6538e9823e93732dbe8eb7b5, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
[ephemeral-proof] verify-receipt upgrade: PASS: ephemeral upgrade proof verified: run 49082475314 attempt 1 @ 358a98b90261dfbf6538e9823e93732dbe8eb7b5, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
# ephemeral-db-proof jobs, same run, all SUCCESS:
#   Fresh install + live suites (150980382326)
#   Upgrade from production schema + live suites (150980382310)
#   Upgrade leg catches a breaking migration (mutation) (150980382125)
#   Cancellation-recovery drill (150980382301)
```

CI history at an earlier head, for the record: at `d3671c70f`, run 49072136984 passed only on attempt 3. Attempt 1 failed the upgrade leg population of `apps/api/src/t1-proof-atomicity.test.ts` on production code (`tests 16, pass 15, fail 1`), code this lane does not touch. Attempt 2 re-ran only failed jobs, and `verify` then failed with "Artifact not found for name: ephemeral-db-proof-fresh-49072136984-2". The run above is on the current source SHA and passed on its first attempt.

## Verification

Verification commands for SHA `520618631c47c16e7bb0fe287406fab59af4672d`:

- **`pnpm verify`:** not run locally. `ops:lane-start` linked `local.env` (live credentials) into this worktree, and the standing rule forbids running `pnpm verify` or the full `pnpm test` there. Before every push, `local.env` was confirmed gitignored, absent from `git ls-files`, and absent from the PR diff.
- **The full suite comes from CI `verify`** on the exact SHA, run 49082475314 attempt 1 (above). Its `pnpm verify:static` includes `pnpm test:ops`.
- **Ran locally:** the three suites above, `pnpm type-check`, eslint on the six changed files, and NC1 to NC23.
- **Commits after `520618631`** touch only `docs/06_status/proof/WORK-2026121255/**`.

## Runtime Verification

This lane changes lane tooling only: how a task contract is amended, how a lost execution checkpoint is reconstructed, and which commit `codex-exec` reads frozen authority from. It has no database, worker, API or delivery surface. The required DB proof for pull requests is CI's per-runner loopback ephemeral database (`ci-ephemeral-db`), and both receipts for run 49082475314 attempt 1 pass (above). No hosted database was reached, and no `pnpm test:db` or live-DB command was run for this lane.

## Known gaps and follow-ups

- **Not yet used live.** After merge, its first use is PR #1899's rework: amend that lane's work order with the PM ruling, `--amend-contract`, `reconstruct` with the rejected head, then `codex-exec --rework`. That is a separate, PM-authorized step.
- **Checkpoint location:** checkpoints default to `<checkout running the command>/.out/ops/execution-checkpoints/`, so `--amend-contract` and `reconstruct` must run from the same checkout that will run `codex-exec`. An amendment run from another checkout finds no checkpoint there and reports `authority_readmission: no_checkpoint`.

## Merge SHA Binding

Merge SHA: `b1d22aced9b0f625d935881e84e42cd032f8fdaa`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1930
