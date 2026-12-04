# PROOF: WORK-2026120210

MERGE_SHA: pending merge

> `post-merge-lane-close.yml` binds the merge SHA after merge; it is not written here by hand.

Issue: WORK-2026120210
Tier: T1
result: PASS

## ASSERTIONS:

- [x] Committed work orders at `.ops/work/WORK-<n>.md` are the only source of work identity, tier, lane type and acceptance criteria. Preflight and lane-start read them, and nothing in scripts, workflows, hooks, skills or agents reads or writes Linear (rewritten preflight, lane-start, execution-packet, truth-check, lane-close, lane-finalize, reconciler, codex-* and ops-brief tests in `pnpm test`).
- [x] This lane was itself admitted on the new path: `ops:preflight` read `.ops/work/WORK-2026120210.md` from HEAD (PL1 to PL4 PASS, PE2 skipped with no tracker issue), and `ops:lane-start` returned `lane_started` with `tracker_transition: skipped`.
- [x] The track-a monitor no longer creates a duplicate monitor issue when its prior-state read fails: `main()` records `stateReadFailed` and skips posting when no issue number is known (`canPostMonitorComment`, with cases in `scripts/ci/track-a-monitor-workflow.test.ts`).
- [x] The merge gate's decision logic is unchanged; `.github/workflows/merge-gate.yml` differs only in comments.
- [x] No schema, migration or production path is touched; `p_linear_issue` in `database.types.ts` is deliberately left as is.

## EVIDENCE:

Head under test: `825195b361a107072b5b2402e8e6a37ddb7e5df4` (branch `claude/work-2026120210-retire-linear`, PR https://github.com/griff843/Unit-Talk-v2/pull/1876). The lane worktree ran on WSL Ubuntu 24.04 with Node 24.22.1 and pnpm 10.29.3. Every DB step passed `ci:assert-staging` first:

```
[assert-staging] host=xskgrzbteyqdufktjrjx.supabase.co ref=xskgrzbteyqdufktjrjx expected=xskgrzbteyqdufktjrjx
[assert-staging] OK: target is the approved staging project xskgrzbteyqdufktjrjx
```

Lane admission, on 2026-12-04 in `~/code/Unit-Talk-v2` (control checkout, local main = origin/main `46f628f69` plus the work-order commit):

```
ops:preflight WORK-2026120210 --tier T1 --lane-type governance --executor claude (173 files)   VERDICT: PASS (41 checks)
ops:lane-start WORK-2026120210 --singleton-approved ...                                        "ok": true, "code": "lane_started"
```

The owner approved the singleton lane explicitly. The scope includes 23 workflow files, `apps/worker/src/worker-runtime.test.ts` and `package.json`. `pr_url` was recorded with `ops:lane-manifest update --pr-url`.

## Verification

Run at `825195b361a107072b5b2402e8e6a37ddb7e5df4`:

```
pnpm test:db        exit 0   (31s)   tests 9, pass 9, fail 0, skipped 0   [staging xskgrzbteyqdufktjrjx]
npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD   Verdict: PASS (177 files; rules matched: lifecycle-fsm, operator-ui, discord-delivery, ingestor-provider)
```

`pnpm verify` (exit 1 in 795s) = `verify:static` + `test:live-db`:

- **`verify:static` PASS** (env:check, lint, type-check, build, test): 8,440 tests, 8,426 pass, 0 fail, 13 skipped, 1 todo.
- **`test:live-db`** against staging: 165 tests, 164 pass, 1 fail, and then the `&&` chain stopped. The failure was a missing CI-only environment precondition, not a product assertion:

```
✖ WORK-2026103007 live staging: canonical authorization/release persists one outbox; Track Only and removed allowlist cannot enqueue (0.484873ms)
  AssertionError [ERR_ASSERTION]: CI_FIXTURE_RUN_ID is required for cross-process fixture identity
```

CI sets `CI_FIXTURE_RUN_ID` in `ci.yml` and `staging-db-proof.yml`. I reran the rest of `test:t1-proof:live` on the same head behind `ci:assert-staging`, with `CI_FIXTURE_RUN_ID` set the same way. Both WORK-2026103007 files (api and worker) passed. The next file, `t1-proof-work-2026110302-artwork-metadata-live.test.ts`, refuses to run outside CI by design (`writable proof runs through CI only`), so it and the three files after it (110309, 110307, 110705) run only in CI:

```
tests 3, pass 2, fail 1   # the 1 is the CI-only refusal, not a product failure
```

This diff touches none of those test files or the code they exercise. The staging CI job "Writable DB proof (staging only)" on the PR head is the binding live-DB gate for the CI-only files.

Focused checks for the track-a monitor fix at this head: `tsx --test scripts/ci/track-a-monitor-workflow.test.ts scripts/ops/track-a-triggers.test.ts` 32/32 pass; `pnpm type-check` exit 0; eslint on the three touched files exit 0.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1876
