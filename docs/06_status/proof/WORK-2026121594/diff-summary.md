# Diff summary: WORK-2026121594

| File | Change |
|---|---|
| `scripts/ops/verify-supervisor.sh` | Reads each `unit-talk-` container's memory peak, current use and limit from the host's cgroup files and Docker, prints them in MiB, and saves them in bytes under `memory`. Falls back to "unavailable" with a note. Memory never affects the verdict or exit code. |
| `scripts/ci/ops-api-diagnose-workflow.test.ts` | Three new tests with a stand-in `docker` and cgroup folder: cgroup v2 and v1, missing files, the `unit-talk-` filter with no container id, and a failing `docker ps`. |
| `.ops/work/WORK-2026121594.md` | The approved order. |

No workflow, `package.json` or runtime code changes. No deploy, workflow run or switch.

## SHA Binding

Merge SHA: a93c23acecdb323ca27ee903668e071de96358c1
Verified source commit: 9be92b80ca93502b7e103f9350b1a6e4641da049
