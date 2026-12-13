# Diff summary: WORK-2026121255

This summary covers SHA `8ddc33d65d0d9e9461d11a052ca1a471fe15505f`. The figures come from `git diff --stat origin/main...HEAD -- scripts/`, implementation files only, excluding `docs/06_status/**`:

```text
 scripts/ops/codex-exec.test.ts           | 100 ++++++++++
 scripts/ops/codex-exec.ts                |  18 +-
 scripts/ops/execution-checkpoint.test.ts | 238 +++++++++++++++++++++++
 scripts/ops/execution-checkpoint.ts      | 316 +++++++++++++++++++++++++++++++
 scripts/ops/execution-packet.test.ts     | 276 +++++++++++++++++++++++++++
 scripts/ops/execution-packet.ts          | 282 ++++++++++++++++++++++++++-
 6 files changed, 1227 insertions(+), 3 deletions(-)
```

| File | Change |
|---|---|
| `scripts/ops/execution-packet.ts` | Adds `TaskContractAmendment`, `AmendTaskContractResult`, `AmendGitRunner`, `syncContentWithAmendment` and `amendTaskContract`; the CLI gains `--amend-contract --reason --authority [--actor]`. Resolution is unchanged (first valid wins, no automatic recapture). |
| `scripts/ops/execution-packet.test.ts` | Three WORK-2026121255 tests on real git repositories: the amendment end to end, the refusal matrix, and restore on a failed commit. |
| `scripts/ops/execution-checkpoint.ts` | Adds `EpochReconstruction`, `reconstructRejectedEpoch`, `resolveReconstructionHeads`, `parseReconstructFindings` and the `reconstruct` CLI command. `beginAttempt` refuses to resume a reconstructed epoch and archives its provenance on rework. `buildReworkBrief` renders carried findings. |
| `scripts/ops/execution-checkpoint.test.ts` | Eight WORK-2026121255 tests: validity, rework carry-through, ordinary brief rendering, refusal matrix, no replacement of existing state, never resumed, parsing, real-git head resolution. |
| `scripts/ops/codex-exec.ts` | `originalAdmissionBaseline` is exported and returns the latest reconstruction's authority baseline when one exists; otherwise unchanged. |
| `scripts/ops/codex-exec.test.ts` | Two WORK-2026121255 tests: end-to-end authority at the reconstruction head versus the rejected head, and `originalAdmissionBaseline` unit cases. |
| `.ops/work/WORK-2026121255.md` | The lane's own work order. |
| `docs/06_status/lanes/WORK-2026121255.json`, `.ops/sync/WORK-2026121255.yml` | The lane manifest and sync metadata. |
| `docs/06_status/proof/WORK-2026121255/*` | This proof bundle. |

Not changed: `package.json`, lane-start, preflight, admission, tiering, merge authority, CI, and any other lane's files.

## SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1930
