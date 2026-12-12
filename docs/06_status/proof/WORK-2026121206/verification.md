# PROOF: WORK-2026121206

MERGE_SHA: cbf83a855cb7343427ab8dedf0c282a001d01425

Issue: WORK-2026121206
Tier: T1
Lane type: hygiene
result: pass. lane-start's readmission cleanliness predicate now accepts exactly what preflight's `isLaneRegistryPath` accepts. Verified on `4a3781eafd3eeb94d9a2fd2d8e683cf9f4095907` in CI (run 49030269666, event pull_request, attempt 1) and locally (focused suite, type-check, negative control).

## Summary

- `scripts/ops/lane-start.ts` `isPermittedControlRegistryPath` now accepts `(?:UTV2|WORK)-\d+`, where it accepted only `UTV2-\d+`. The patterns cover `.ops/sync/<id>.yml` and `docs/06_status/lanes/<id>.json`, the same as `scripts/ops/preflight.ts` `isLaneRegistryPath`. Nothing else is widened.
- A new test, `readmission 19b` in `scripts/ops/lane-start.test.ts`, runs both predicates over one shared 13-path fixture set:
  - 4 accepted paths: UTV2 and WORK, sync and manifest.
  - 9 refused look-alikes: `.yml.bak`, `.json.bak`, an `.ops/work/*.md` work order, `NOTES-1.json`, `arbitrary.txt`, a nested lanes path, a lowercase `work-` id, an empty id (`WORK-.yml`), and a proof path.
  - For each path it asserts preflight's expected value, then asserts that lane-start returns the same value.

## ASSERTIONS:

- [x] **The two predicates agree on the shared fixture set.** `readmission 19b` passes locally (`lane-start.test.ts` 79/79) and in CI (`ok 1844`, run 49030269666).
- [x] **The test catches the original defect.** With the old `UTV2`-only regex restored in the working tree, `readmission 19b` fails with "lane-start and preflight disagree on .ops/sync/WORK-2026121205.yml". With the fix restored, it passes.
- [x] **No other widening.** `.bak` suffixes, work orders, non-lane ids, nested paths, lowercase prefixes, empty ids and proof paths stay refused by both predicates (the fixture set above).
- [x] **Readmission semantics are otherwise unchanged.** `assertCleanMainControlCheckout` (lane-start.ts) is untouched. Only the predicate it calls changed.

## EVIDENCE:

```text
# Local, WSL worktree, code at 5c0591cbd (the same lane-start.ts and lane-start.test.ts as 4a3781eaf)
$ npx tsx --test scripts/ops/lane-start.test.ts
# tests 79
# pass 79
# fail 0
$ pnpm type-check
type-check rc=0

# Negative control: old predicate restored in the working tree, then reverted
$ npx tsx --test --test-name-pattern="19b" scripts/ops/lane-start.test.ts
    lane-start and preflight disagree on .ops/sync/WORK-2026121205.yml
# pass 0
# fail 1
NEGATIVE CONTROL (old predicate) rc=1
# fixed predicate restored
# pass 1
# fail 0
RESTORED (fixed predicate) rc=0
```

```text
# CI run 49030269666, head 4a3781eafd3eeb94d9a2fd2d8e683cf9f4095907, event pull_request, attempt 1
# job verify (150813158044): SUCCESS
event: pull_request; staging-db-proof: skipped; ephemeral-db-proof: success
# Subtest: readmission 19b: lane-start and preflight agree on lane registry paths (WORK-2026121206)
ok 1844 - readmission 19b: lane-start and preflight agree on lane registry paths (WORK-2026121206)
# pnpm test:ops suite (the suite that contains lane-start.test.ts), inside pnpm verify:static
# tests 3958
# pass 3944
# fail 0
# cancelled 0
# skipped 14
[ephemeral-proof] verify-receipt fresh: PASS: ephemeral fresh proof verified: run 49030269666 attempt 1 @ a16309c9504c5c065081a11f0778308f7986a69c, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
[ephemeral-proof] verify-receipt upgrade: PASS: ephemeral upgrade proof verified: run 49030269666 attempt 1 @ a16309c9504c5c065081a11f0778308f7986a69c, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
# ephemeral-db-proof jobs, same run, all SUCCESS:
#   Fresh install + live suites (150812393540)
#   Upgrade from production schema + live suites (150812393239)
#   Upgrade leg catches a breaking migration (mutation) (150812393505)
#   Cancellation-recovery drill (150812393549)
```

## Verification

Verification commands for code SHA `4a3781eafd3eeb94d9a2fd2d8e683cf9f4095907`:

- **`pnpm verify`:** not run locally. `ops:lane-start` copied `local.env` (live credentials) into this worktree. The standing rule forbids running `pnpm verify` or the full `pnpm test` there, because live-proof suites would read it. Before every push, `local.env` was confirmed gitignored (`.gitignore:11`), absent from `git ls-files`, and absent from the PR diff.
- **The full suite comes from CI `verify`** on the exact code SHA, run 49030269666 (above). Its `pnpm verify:static` includes `pnpm test:ops`.
- **Ran locally:**
  - `npx tsx --test scripts/ops/lane-start.test.ts`: 79/79.
  - `pnpm type-check`: rc 0.
  - The negative control (above).
- **Commits after `4a3781eaf`** touch only `docs/06_status/proof/WORK-2026121206/**`.

## Runtime Verification

This lane changes ops tooling only: one path predicate in `scripts/ops/lane-start.ts`. It has no database, worker, API or delivery surface. The required DB proof for pull requests is CI's per-runner loopback ephemeral database (`ci-ephemeral-db`). Both receipts for run 49030269666 pass (above). No hosted database was reached, and no `pnpm test:db` or live-DB command was run for this lane.

## Known gaps

- **"Check issue references" (not a required check) is red.** The branch was cut from control main and carries registration-only commits whose messages name other lanes' work orders (WORK-2026121240, WORK-2026121204, WORK-2026121221). Removing them would need a force-push, which is not permitted. Their file changes are reverted on this branch, so the PR diff is only this lane's 7 paths, and File scope lock is green.
- **Not run:** a draft-PR probe or a live readmission. After merge, #1775's readmission lane-start on the synced control main is the live confirmation.

## Merge SHA Binding

Merge SHA: `cbf83a855cb7343427ab8dedf0c282a001d01425`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1924
