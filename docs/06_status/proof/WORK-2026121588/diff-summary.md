# Diff summary: WORK-2026121588

Code commit `e584bfb89766fbd7e365363f50b69e7f722fa8a1`, on main `ecdee6df43f89d60a94ff8e074554d1f9f59a06c`.

Figures from `git diff --stat ecdee6df4 e584bfb89 -- . ':!docs/06_status' ':!.ops'`: 2 files, 0 insertions, 78 deletions.

| File | Change |
|---|---|
| `.github/workflows/ingestor-scheduled-run.yml` | Deleted. It ran the odds collector on a GitHub machine and could be started by hand from any branch. Its sha256 on main before the change was `fd54ef645003940b53de7278ec20df887aca411574d0fe15ec4e188d587aa2f6`. |
| `docs/05_operations/REQUIRED_SECRETS.md` | The deleted workflow is taken out of the two `used_by` lists. The keys stay listed, because the deploy uses them. |
| `.ops/work/WORK-2026121588.md` | The approved order. |

The change is the approved patch `WORK-2026121588.patch` (sha256 `1c0cd202e7488a40872a11236a11b46dc77fcef3e5de4ee574155b4b0a1ba5ea`), applied unchanged.

No migration, data change or deploy. No workflow was started, and no secret or key was added, removed, read or used.

## SHA Binding

Merge SHA: 7048d91e3da6d629953e173780c9875ed2cadbb3
Verified source commit: e584bfb89766fbd7e365363f50b69e7f722fa8a1
