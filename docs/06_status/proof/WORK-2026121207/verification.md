# PROOF: WORK-2026121207

MERGE_SHA: 50f02daf57a58312af80fdefede80c6573b1ce2d

Issue: WORK-2026121207
Tier: T1
Lane type: hygiene
result: pass. delivery-ui admits `packages/presentation-cards` as a canonical app root, and admits the supporting paths a new delivery package needs. The singleton guard is unchanged and tested to stay lane-type independent. Verified on `48ba87a452706ac5636b96d2bd68f31e76969917` in CI (run 49038664092, event pull_request, attempt 1) and locally (four suites, type-check, two negative controls).

## Summary

- **`scripts/ops/shared.ts`:** `DELIVERY_UI_APP_ROOTS` gets `'presentation-cards': 'packages/presentation-cards/'`.
- **`.lane/lanes/delivery-ui.yml`:** `allowed_path_globs` gets `packages/presentation-cards/**`, `docs/discord/**`, `package.json`, `pnpm-lock.yaml`, `tsconfig.json` and `.ops/work/**`, under an "admission correction only" comment. No forbidden glob is removed.
- **`docs/governance/LANE_TAXONOMY.md` §7:** matching allowed-path lines.
- **`scripts/ops/lane-start.ts`:** `isSingletonPath` is now exported. The diff is one line, `function` → `export function`, with no behavior change.
- **Code commit:** 72bef6076. 48ba87a45 adds only the link-pr manifest change (`docs/06_status/lanes/**`).

## ASSERTIONS:

- [x] **The registered WORK-2026121220 scope derives `presentation-cards`.** That is the 10 paths of its work order's file scope, including its own `.ops/work` file. Test `deriveDeliveryUiApp admits the presentation-cards package as one canonical app (WORK-2026121207)`, `ok 3034` in CI.
- [x] **The derivation still fails closed:**
  - the scope plus a second app root (`apps/discord-bot/**`);
  - plus a forbidden path (`apps/worker/src/index.ts`, `supabase/migrations/…`, `packages/domain/src/…`);
  - supporting paths alone (`package.json`, `pnpm-lock.yaml`, `tsconfig.json`, `docs/discord/x.md`).
  All derive `null`. `ok 3035` in CI.
- [x] **The singleton guard is not weakened.** On that scope, `isSingletonPath` flags exactly `package.json` and `pnpm-lock.yaml`. Between `const singletonPaths = normalizedFiles.filter(isSingletonPath);` and the `singleton_path_conflict` refusal, lane-start's source contains `if (singletonPaths.length > 0 && !singletonApproved)` and no reference to the lane type. So a delivery-ui lane on this scope without `--singleton-approved` is refused. `ok 1845` in CI.
- [x] **Each new test fails on the defect it names** (negative controls below).
- [x] **Existing delivery-ui consumers are unaffected:** `concurrency-simulation.test.ts` 39/39 and `lane-maximizer.test.ts` 94/94 pass locally.

## EVIDENCE:

```text
# Local, WSL worktree, code identical to 72bef6076 / 48ba87a45
$ npx tsx --test scripts/ops/shared.test.ts
# tests 147
# pass 147
# fail 0
$ npx tsx --test scripts/ops/lane-start.test.ts
# tests 80
# pass 80
# fail 0
$ npx tsx --test scripts/ops/concurrency-simulation.test.ts
# tests 39
# pass 39
# fail 0
$ npx tsx --test scripts/ops/lane-maximizer.test.ts
# tests 94
# pass 94
# fail 0
$ pnpm type-check
type-check rc=0

# NC1: shared.ts and delivery-ui.yml replaced by their origin/main copies, then restored
$ npx tsx --test --test-name-pattern="WORK-2026121207" scripts/ops/shared.test.ts
not ok 1 - deriveDeliveryUiApp admits the presentation-cards package as one canonical app (WORK-2026121207)
# pass 1
# fail 1
NC1 rc=1

# NC2: singleton guard edited to `... && !singletonApproved && canonicalLaneType !== 'delivery-ui'`, then restored
$ npx tsx --test --test-name-pattern="singleton guard" scripts/ops/lane-start.test.ts
not ok 1 - singleton guard: WORK-2026121220 delivery-ui scope still needs --singleton-approved (WORK-2026121207)
# pass 0
# fail 1
NC2 rc=1

# Restored
$ npx tsx --test --test-name-pattern="WORK-2026121207" scripts/ops/shared.test.ts scripts/ops/lane-start.test.ts
# pass 3
# fail 0
POS rc=0
```

```text
# CI run 49038664092, head 48ba87a452706ac5636b96d2bd68f31e76969917, event pull_request, attempt 1
# job verify (150840745430): SUCCESS
event: pull_request; staging-db-proof: skipped; ephemeral-db-proof: success
ok 1845 - singleton guard: WORK-2026121220 delivery-ui scope still needs --singleton-approved (WORK-2026121207)
ok 3034 - deriveDeliveryUiApp admits the presentation-cards package as one canonical app (WORK-2026121207)
ok 3035 - deriveDeliveryUiApp still fails closed for presentation-cards with a second app or a forbidden path (WORK-2026121207)
# pnpm test:ops suite (contains shared.test.ts and lane-start.test.ts), inside pnpm verify:static
# tests 3961
# pass 3947
# fail 0
# cancelled 0
# skipped 14
[ephemeral-proof] verify-receipt fresh: PASS: ephemeral fresh proof verified: run 49038664092 attempt 1 @ 9ea18af1667bbfc0d7113cc5dacae4f257e99261, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
[ephemeral-proof] verify-receipt upgrade: PASS: ephemeral upgrade proof verified: run 49038664092 attempt 1 @ 9ea18af1667bbfc0d7113cc5dacae4f257e99261, loopback 127.0.0.1, 35 suites re-derived from their logs, gate passes
# ephemeral-db-proof jobs, same run, all SUCCESS:
#   Fresh install + live suites (150839679065)
#   Upgrade from production schema + live suites (150839679300)
#   Upgrade leg catches a breaking migration (mutation) (150839679331)
#   Cancellation-recovery drill (150839679312)
```

## Verification

Verification commands for SHA `48ba87a452706ac5636b96d2bd68f31e76969917`:

- **`pnpm verify`:** not run locally. `ops:lane-start` copied `local.env` (live credentials) into this worktree, and the standing rule forbids running `pnpm verify` or the full `pnpm test` there. Before every push, `local.env` was confirmed gitignored, absent from `git ls-files`, and absent from the PR diff.
- **The full suite comes from CI `verify`** on the exact SHA, run 49038664092 (above). Its `pnpm verify:static` includes `pnpm test:ops`.
- **Ran locally:** the four suites above, `pnpm type-check`, and NC1 and NC2.
- **Commits after `48ba87a45`** touch only `docs/06_status/proof/WORK-2026121207/**`.

## Runtime Verification

This lane changes lane-admission policy and ops tooling only: one map entry, one yml allowlist and one export. It has no database, worker, API or delivery surface. The required DB proof for pull requests is CI's per-runner loopback ephemeral database (`ci-ephemeral-db`), and both receipts for run 49038664092 pass (above). No hosted database was reached, and no `pnpm test:db` or live-DB command was run for this lane.

## Known gaps and follow-ups

- **Follow-up (PM ruling, 2026-12-12):** narrow `.ops/work/**` to the lane's own `.ops/work/<issue_id>.md`. `deriveDeliveryUiApp` receives only the file scope, not the issue id, and the yml allowlist cannot express a per-lane glob. The narrower form needs a signature change across `concurrency-rules.ts`, which is outside this lane's scope.
- **`tsconfig.json` is not a singleton path,** and per the PM it stays that way. Only `package.json` and `pnpm-lock.yaml` trigger `--singleton-approved` for this scope.
- **The LANE_TAXONOMY §7 allowed-paths list did not already name `apps/web/**`,** which the yml admits under an earlier correction. This lane does not change that.
- **Not run:** a live delivery-ui `ops:lane-start` for WORK-2026121220. After merge, its admission is the live confirmation, and it needs `--singleton-approved`.

## Merge SHA Binding

Merge SHA: `50f02daf57a58312af80fdefede80c6573b1ce2d`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1926
