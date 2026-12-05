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
- [x] Retiring the tracker does not relax closeout runtime proof. A lane requires it when it is T1, its manifest says `runtime_proof_required: true`, or its work order says `Runtime proof: required`. A legacy tracker lane whose labels were never recorded in the repo (UTV2-1517, 1523, 1826, 1828, 1895 were not retrievable) is unknown and fails closed: C6 refuses static-only proof and static-profile evidence, judged by the profile the evidence contract resolves. Only a recorded `runtime_proof_required: false` releases such a lane below T1 (`scripts/ops/truth-check-lib.test.ts`).
- [x] The T1 tie check fails closed. With the PR branch it refuses a branch no lane manifest names, a branch two manifests name, another lane's shared bundle, lane evidence whose `issue_id` is not the lane, and evidence bound to a commit already on the base branch. Ancestry it cannot read fails (`scripts/ci/bundle-sha-check.test.ts`, plus a negative run: this lane's evidence rebound to the merge base exits 1 with `--base-sha`).
- [x] The merge gate's decision logic is unchanged; `.github/workflows/merge-gate.yml` differs only in comments.
- [x] No schema, migration or production path is touched; `p_linear_issue` in `database.types.ts` is deliberately left as is.

## EVIDENCE:

Head under test: `7c99a01ba9a6b8ba9e898786c32b2643107e1d2a` (branch `claude/work-2026120210-retire-linear`, PR https://github.com/griff843/Unit-Talk-v2/pull/1876). The lane worktree ran on WSL Ubuntu 24.04 with Node 24.22.1 and pnpm 10.29.3. Every DB step passed `ci:assert-staging` first:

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

Run at `7c99a01ba9a6b8ba9e898786c32b2643107e1d2a`, the append-only head on top of `aa0057b10` (tree identical to `09c4f843e`, where the same results were also obtained):

```
pnpm test:db        exit 0   (27s)   tests 9, pass 9, fail 0, skipped 0   [staging xskgrzbteyqdufktjrjx]
npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD   Verdict: PASS (rules matched: lifecycle-fsm, operator-ui, discord-delivery, ingestor-provider)
```

`pnpm verify` (exit 1 in 692s) = `verify:static` + `test:live-db`:

- **`verify:static` PASS** (env:check, lint, type-check, build, test): 8,459 tests, 8,445 pass, 0 fail, 13 skipped, 1 todo.
- **`test:live-db`** against staging: 165 tests, 164 pass, 1 fail, and then the `&&` chain stopped. The failure was a missing CI-only environment precondition, not a product assertion:

```
✖ WORK-2026103007 live staging: canonical authorization/release persists one outbox; Track Only and removed allowlist cannot enqueue (0.434705ms)
  AssertionError [ERR_ASSERTION]: CI_FIXTURE_RUN_ID is required for cross-process fixture identity
```

CI sets `CI_FIXTURE_RUN_ID` in `ci.yml` and `staging-db-proof.yml`. I reran the rest of `test:t1-proof:live` on the same head behind `ci:assert-staging`, with `CI_FIXTURE_RUN_ID` set the same way. Both WORK-2026103007 files (api and worker) passed. The next file, `t1-proof-work-2026110302-artwork-metadata-live.test.ts`, refuses to run outside CI by design (`writable proof runs through CI only`), so it and the three files after it (110309, 110307, 110705) run only in CI. This diff touches none of those test files or the code they exercise. The staging CI job "Writable DB proof (staging only)" on the PR head is the binding live-DB gate for the CI-only files.

Focused checks at this tree: `tsx --test scripts/ci/bundle-sha-check.test.ts scripts/ops/truth-check-lib.test.ts scripts/ops/lane-start.test.ts scripts/ops/lane-close.test.ts scripts/ops/proof-repair.test.ts` 442/442 pass; `tsx --test scripts/ci/track-a-monitor-workflow.test.ts scripts/ops/track-a-triggers.test.ts` 32/32 pass; `pnpm type-check` exit 0; eslint on the touched files exit 0.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1876
