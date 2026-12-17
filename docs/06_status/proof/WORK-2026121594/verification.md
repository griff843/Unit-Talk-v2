# PROOF: WORK-2026121594

MERGE_SHA: a93c23acecdb323ca27ee903668e071de96358c1

Issue: WORK-2026121594
Tier: T2
result: pass
Verified source commit: 9be92b80ca93502b7e103f9350b1a6e4641da049
Full test suite: NOT RUN on this commit before the PR (`pnpm verify` runs in PR CI)

## Summary

`scripts/ops/verify-supervisor.sh` prints each running `unit-talk-` container's memory peak, current use and limit, and saves them in `supervisor-status.json` under `memory`. The code is the patch aos-workforce approved (sha256 `1e07425d224f270960143f7592f3b5b2605bb12025c94f709579a6603f2e11a4`), applied unchanged.

## ASSERTIONS:

- [x] On cgroup v2, both layouts, the check prints and saves peak, current use and limit. Tests in `scripts/ci/ops-api-diagnose-workflow.test.ts`.
- [x] On cgroup v1 it uses the v1 peak and names the file it read. Same file.
- [x] Without `memory.peak`, or with no memory files, it says so plainly and the verdict doesn't change. Same file.
- [x] Only `unit-talk-` containers are listed, and no container id appears. Same file.
- [x] If `docker ps` fails, the four existing services are still reported. Same file.
- [ ] **Not proven here:** a run on the server or any real Linux host with Docker, and the workflow itself. Whether the server has `memory.peak` shows on the first approved run.

## EVIDENCE:

Run in the lane's worktree on WSL Ubuntu 24.04, on commit 9be92b80ca93502b7e103f9350b1a6e4641da049, with a stand-in `docker` and cgroup folder from the tests. No server, staging or production was touched.

```text
$ bash -n scripts/ops/verify-supervisor.sh
bash -n ok
$ npx tsx --test scripts/ci/ops-api-diagnose-workflow.test.ts
# tests 17 # pass 17 # fail 0 # skipped 0
$ npx eslint scripts/ci/ops-api-diagnose-workflow.test.ts
eslint ok
$ pnpm type-check
rc=0 (166 s, on 040e7b677, whose code matches 9be92b80c)
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 8
Rules matched: (none) — no R-level artifacts required for this diff
```

`pnpm test` was not run locally: it runs in this PR's CI as part of `pnpm verify`.

**Deliberate breakages: not rerun here.** The order's author, recap-windows, reports 7 deliberate breakages, each caught by a test, on Windows. aos-workforce reviewed the patch (`review-WORK-2026121594-2026-12-17.md`). That result is theirs, not measured in this lane.

## Verification

Command: pnpm verify. It runs in this PR's CI on Linux and is not run locally. The local commands and results are above, on commit 9be92b80ca93502b7e103f9350b1a6e4641da049.

## Merge SHA Binding

Merge SHA: `a93c23acecdb323ca27ee903668e071de96358c1`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1960
