# Diff summary: WORK-2026121255

This summary covers SHA `1775b1d8ec3e870037b44d7cd287cc3b6a792e2b`. The figures come from `git diff --stat origin/main...HEAD -- scripts/`, implementation files only, excluding `docs/06_status/**`:

```text
 scripts/ops/codex-exec.test.ts           | 137 ++++++++++
 scripts/ops/codex-exec.ts                |  14 +-
 scripts/ops/execution-checkpoint.test.ts | 312 ++++++++++++++++++++++
 scripts/ops/execution-checkpoint.ts      | 445 +++++++++++++++++++++++++++++++
 scripts/ops/execution-packet.test.ts     | 406 ++++++++++++++++++++++++++++
 scripts/ops/execution-packet.ts          | 381 +++++++++++++++++++++++++-
 6 files changed, 1692 insertions(+), 3 deletions(-)
```

| File | Change |
|---|---|
| `scripts/ops/execution-packet.ts` | Adds `TaskContractAmendment`, `AmendTaskContractResult`, `AmendGitRunner`, `syncContentWithAmendment` and `amendTaskContract`; the CLI gains `--amend-contract --reason --authority [--actor]`. One rollback covers every write, the commit (files and index) and the checkpoint re-admission, refused or thrown, restoring the checkpoint byte-for-byte; an amendment on a lane with an idle checkpoint re-admits validation authority at the amendment commit. Resolution is unchanged (first valid wins, no automatic recapture). |
| `scripts/ops/execution-packet.test.ts` | Seven WORK-2026121255 tests on real git repositories: the amendment end to end, the refusal matrix, a real rejecting pre-commit hook, a failed later root write, re-admission of an idle checkpoint, and refusal on an open attempt, an unreadable checkpoint or a failed re-admission. |
| `scripts/ops/execution-checkpoint.ts` | Adds `AuthorityReadmission` (`authority_readmissions`, carried across epochs), `recordAuthorityReadmission`, `checkpointPresence`, `EpochReconstruction`, `reconstructRejectedEpoch`, `resolveReconstructionHeads`, `parseReconstructFindings` and the `reconstruct` CLI command. `beginAttempt` refuses to resume a reconstructed epoch and archives its provenance on rework. `buildReworkBrief` renders carried findings. |
| `scripts/ops/execution-checkpoint.test.ts` | Eleven WORK-2026121255 tests: validity, rework carry-through, ordinary brief rendering, refusal matrix, no replacement of existing state, never resumed, parsing, real-git head resolution, first re-admission on reconstruct, re-admissions carried across epochs, re-admission refusals. |
| `scripts/ops/codex-exec.ts` | `originalAdmissionBaseline` is exported and returns the latest `authority_readmissions` baseline when one exists; otherwise unchanged. |
| `scripts/ops/codex-exec.test.ts` | Three WORK-2026121255 tests: end-to-end authority at the reconstruction head versus the rejected head, end-to-end authority with and without a contract-amendment re-admission, and `originalAdmissionBaseline` unit cases. |
| `.ops/work/WORK-2026121255.md` | The lane's own work order. |
| `docs/06_status/lanes/WORK-2026121255.json`, `.ops/sync/WORK-2026121255.yml` | The lane manifest and sync metadata. |
| `docs/06_status/proof/WORK-2026121255/*` | This proof bundle. |

Not changed: `package.json`, lane-start, preflight, admission, tiering, merge authority, CI, and any other lane's files.

## SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1930
