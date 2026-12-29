# PROOF: WORK-2026121588

MERGE_SHA: 7048d91e3da6d629953e173780c9875ed2cadbb3
ASSERTIONS: 6
EVIDENCE: docs/06_status/proof/WORK-2026121588/verification.md, docs/06_status/proof/WORK-2026121588/diff-summary.md, docs/06_status/proof/WORK-2026121588/evidence.json

Issue: WORK-2026121588
Tier: T1
result: pass
Verified source commit: e584bfb89766fbd7e365363f50b69e7f722fa8a1
Hosted staging: NOT RUN
Production: NOT READ OR CHANGED

## Summary

`.github/workflows/ingestor-scheduled-run.yml` is deleted, so nobody can start the odds collector on a GitHub machine any more. `docs/05_operations/REQUIRED_SECRETS.md` no longer names it, and its JSON is still valid. The approved patch was applied unchanged on main `ecdee6df4`, where the workflow's sha256 was `fd54ef645003940b53de7278ec20df887aca411574d0fe15ec4e188d587aa2f6`, as named in Griff's singleton approval. No workflow was started, and no key or secret was read, used or changed.

## ASSERTIONS:

- [x] **AC1, the file is gone and the list no longer names it:** at `e584bfb89` the workflow path returns 404 from the GitHub contents API, and `REQUIRED_SECRETS.md` has 0 mentions of `ingestor-scheduled-run`.
- [x] **AC2, the list is valid JSON:** the one JSON block in `REQUIRED_SECRETS.md` at `e584bfb89` parses (1 of 1). `scripts/ops/ci-doctor.test.ts`, which reads the file, passes.
- [x] **AC3, `pnpm verify` passes in PR CI:** run 50431154114 on `e584bfb89`, with all four database jobs (below).
- [x] **The patch is the approved one:** `WORK-2026121588.patch` matched sha256 `1c0cd202e7488a40872a11236a11b46dc77fcef3e5de4ee574155b4b0a1ba5ea` before it was applied with `git apply --index`, and the commit holds exactly its two files.
- [x] **The workflow was the approved one:** its sha256 on main `ecdee6df4` was `fd54ef645003940b53de7278ec20df887aca411574d0fe15ec4e188d587aa2f6` when the lane started.
- [x] **`pnpm type-check` passes**, locally on `e584bfb89`.

AC4 (merged before any SGO key is active or NBA goes on, and nobody starts the workflow until then) is met at merge time: no SGO key is active and NBA is off. The order's two read-only checks after the merge go in the post-merge record.

## EVIDENCE:

### Local, in the lane's worktree (WSL Ubuntu 24.04, Node 22, commit e584bfb89766fbd7e365363f50b69e7f722fa8a1)

No database, and no environment file was read.

```text
$ pnpm type-check
type-check rc=0
$ npx tsx --test scripts/ops/workflow-hardening.test.ts scripts/ops/ci-doctor.test.ts
# tests 133
# pass 133
# fail 0
# skipped 0
$ pnpm ops:automation-coverage-check
automation-coverage rc=0
```

Lane start, on main `ecdee6df4`: preflight `VERDICT: PASS (41 checks)`.

### On GitHub, at e584bfb89

```text
GET contents/.github/workflows/ingestor-scheduled-run.yml?ref=e584bfb89  -> 404 Not Found
REQUIRED_SECRETS.md: json blocks parsed: 1 of 1 ; mentions of ingestor-scheduled-run: 0
```

### PR CI on e584bfb89766fbd7e365363f50b69e7f722fa8a1 (run 50431154114)

```text
verify (job 155605921311):                                        success, 137 test summaries, none with "# fail" above 0, no "not ok" line
Fresh install + live suites (job 155604697251):                  success, PASS: all 38 gated baseline suites pass on the disposable database.
Upgrade from production schema + live suites (job 155604697212): success, PASS: all 38 gated baseline suites pass on the disposable database.
Cancellation-recovery drill (job 155604696989):                   success
Upgrade leg catches a breaking migration (mutation) (job 155604697203): success
```

In verify's log: `[system-alignment] verdict=PASS fail=0` and `[automation-coverage] verdict=PASS fail=0`. The databases are the temporary ones on the runner, not staging or production.

## Verification

Command: pnpm verify. It passed in this PR's CI on Linux on e584bfb89766fbd7e365363f50b69e7f722fa8a1 (run 50431154114), with all four database jobs. It was not run locally. The local commands above ran on the same commit.

## Runtime Verification

This lane deletes a workflow file and edits a document. Nothing runs differently in the services. The effect is shown by the file's absence at the source commit and by CI on the same commit. No workflow was started, nothing was deployed, no key or secret was read or used, and neither staging nor production was read or changed.

## Merge SHA Binding

Merge SHA: `7048d91e3da6d629953e173780c9875ed2cadbb3`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1984
