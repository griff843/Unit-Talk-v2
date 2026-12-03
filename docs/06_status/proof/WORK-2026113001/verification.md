# PROOF: WORK-2026113001

MERGE_SHA: 8882bb86fd12476d802d8cac436a1750ba02b3e9

> Pre-merge the merge row is intentionally the placeholder; the code commit below carries
> the verified implementation identity. `post-merge-lane-close.yml` binds the merge SHA.

Issue: WORK-2026113001
Tier: T2
Lane type: governance
Branch: claude/work-2026113001-agent-os-core
Code commit: 8046c3c800f902e92a5d912ba0ebf14e55dd1e8f (base `main` 415164ddc), re-pinned to agent-os-core 0.2.1 in the commit that adds this line
result: pass. Lint, type-check and the full `pnpm test` exit 0; r-level-check PASS. The adopted files match the pinned Agent-OS release `capabilities-2026.12.02` (agent-os-core 0.2.1).

## ASSERTIONS:

- [x] The 7 adopted files (`.claude/settings.json`, `.claude/hooks/agent-os-git-guard.mjs`, the four `.agents/skills/*/SKILL.md` files and `.agent-os/capabilities.lock.json`) are Agent-OS Core 0.2.1 from `capabilities-2026.12.02` (Agent-OS `main` `a795153`, #30). Running `capabilities status --target .` from that commit reports no outdated, modified or missing files.
- [x] The re-pin from 0.2.0 changes only the hook and the lock. The skills and `.claude/settings.json` are byte-identical to the reviewed #1861 head `1cda023f2`.
- [x] The two Codex findings on this PR are fixed: redirections or comments after `git push origin`, and a `cd` into a checkout on `main` before a bare push. The follow-up Codex findings on Agent-OS #30 are also fixed: a failed `cd`, `pushd`/`popd`, and a subshell followed by a redirection.
- [x] The guard blocks pushes to `main` that the existing deny rules miss (a bare `git push` and `git push origin HEAD` on `main`, `--all`, `--mirror`). It also blocks every `MUST_DENY` case in `direct-main-push-guard.test.ts`, and it allows every `MUST_STILL_RUN` push and lane-branch pushes.
- [x] `.claude/settings.json` changes only by one appended `PreToolUse` entry. Permissions (39 deny / 3 ask) and the 11 existing hooks are unchanged.
- [x] `pnpm lint`, `pnpm type-check` and `pnpm test` exit 0, and `scripts/ci/r-level-check.ts` passes with no rules matched.

## EVIDENCE:

```text
$ git diff --stat 1cda023f2 HEAD -- .agents .claude/settings.json
(empty)

$ node <agent-os@a795153>/scripts/capabilities.mjs status --target .
{"ok":true,"code":"installed","plugins":{"agent-os-core":"0.2.1"},"outdated":[],"modified":[],"missing":[]}

Hook process (0.2.1) run with cwd on a `main` checkout; exit 2 = blocked, 0 = allowed:
  git push origin 2>&1                      => 2
  git push origin # publish changes         => 2
  git push                                  => 2
  cd ../does-not-exist || git push          => 2
  git push origin HEAD:claude/x-1           => 0
From the lane checkout:
  cd ../<main checkout> && git push          => 2
  git push -u origin claude/work-2026113001-agent-os-core 2>&1  => 0

Agent-OS hook suite at a795153: 36 tests pass (node --test plugins/agent-os-core/hooks/git-guard.test.mjs); Agent-OS `pnpm verify` exit 0 and CI verify green on ubuntu-latest and windows-latest.

Guard on main, pushes pointed at a local bare repo:
  blocked 13/13 MUST_DENY cases from direct-main-push-guard.test.ts
  blocked: git push (on main), git push origin HEAD (on main), --all, --mirror, +refspec
  allowed 3/3 MUST_STILL_RUN pushes; allowed git push and HEAD:claude/work-x from a lane branch
  from apps/ with CLAUDE_PROJECT_DIR set: still blocks `git push origin main`
```

## Verification

Run on code commit `8046c3c80` in the lane worktree (WSL Ubuntu 24.04, node 24, pnpm 10.29.3):

```text
$ pnpm ops:preflight  # PASS (skips: PF1, PE2, PR7, PR8)
$ pnpm lint           # exit 0
$ pnpm type-check     # exit 0
$ pnpm test           # exit 0
# tests 8248
# pass 8234
# fail 0
# skipped 13
```

R-level check on the PR branch:

```text
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 12
Rules matched: (none) — no R-level artifacts required for this diff
```

Re-run on the re-pinned head `0243341f3fc6815dae892d42f8656dc86536b0c8` in the same lane worktree, after `git merge --ff-only`:

```text
$ pnpm lint          # exit 0
$ pnpm type-check    # exit 0
$ pnpm test          # exit 0
# tests 8248
# pass 8234
# fail 0
# skipped 13
```

Canonical gate, run on `8046c3c80` in the lane worktree (WSL Ubuntu 24.04, node 24), staging target asserted (`xskgrzbteyqdufktjrjx`):

```text
$ pnpm verify        # exit 1 after 351 s, blocked only in test:live-db
verify:static        # PASS (db-client-boundary, sync-check, system-alignment, automation-coverage, env:check, lint, type-check, build)
pnpm test            # PASS: 8,511 tests, 8,497 pass, 0 fail, 13 skipped, 1 todo
test:live-db
  ci:assert-staging  # OK: target is the approved staging project xskgrzbteyqdufktjrjx
  test:db            # 9 skipped: SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY not configured
  test:t1-proof:live # t1-proof-awaiting-approval.test.ts: 11 tests, 9 pass, 2 fail
✖ UTV2-1672: a Track Only submission persists as track-only and creates no outbox row (12613.989215ms)
  Error: Failed to query promotion board state: canceling statement due to statement timeout
      at DatabasePickRepository.getPromotionBoardState (packages/db/src/runtime-repositories.ts:3929:13)
✖ UTV2-1672: DatabaseOutboxRepository refuses to enqueue the persisted Track Only pick (62.900153ms)
  AssertionError [ERR_ASSERTION]: the Track Only fixture must exist before the chokepoint is attacked
```

The first failure is a staging database statement timeout in `getPromotionBoardState`. The second fails only because the first never created its fixture. The same file passed in the WORK-2026113002 run. This diff touches no application, database or test code. Because the live-db files run chained with `&&`, the later files did not run, including the one that needs the CI-only `CI_FIXTURE_RUN_ID`. The full gate is not claimed green locally. CI's `verify` job, which runs the staging live-DB stage with the fixture identity, is the authoritative result for this head.

## Branch update from main

PM verdict (comment 7367865637) approved head `350feab67` and asked that the branch be updated from `main`, with proof reconciled to the resulting head. The merge commit that carries this section merges `origin/main` at `59fd5a178` ("ops(readiness): refresh ledger [skip ci]"). The only file it brings in is `docs/06_status/readiness/readiness-score.json`. Nothing under this lane's scope changes: the hook, lock, skills, settings and work order are identical to `0243341f3`, where lint, type-check, the full test suite and CI `verify` passed. CI on the merge commit is the current-head evidence. No failure is waived:
- The `Writable DB proof (staging only)` / `verify` failures on `350feab67` were staging timeouts and a `fetch failed`.
- The RED-to-RED readiness evaluation is recorded as is.

The first update (`ba938e835`) passed every required check: `verify`, `Writable DB proof (staging only)`, Merge Gate, P0 Protocol and the runtime verifier. Readiness Regression Gate was neutral, which means the debt was inherited and not caused by this PR. `main` then moved by #1866 (`ed1d441d9`, WORK-2026120202: the `ops:brief` test on Windows), so the branch was updated again. That second merge commit, which carries this paragraph, adds only #1866's files. None of them is in this lane's scope.

GitHub's update-branch then produced `dc99805` (main at `2c4038e`) and `0dc6dc3` (main at `4b5300465`, another readiness-ledger refresh). On `dc99805`, `Writable DB proof (staging only)` first failed on a staging statement timeout in test 38 (main at `2c4038e` failed the same test the same way). The one allowed re-run passed and `verify` went green. Neither failure is waived.

The executor-result posted for `0dc6dc3` failed validation because `evidence.json` declared `sha_binding.merge_sha` as the string "pending merge". The pre-merge contract requires an explicit `null` there. The commit that carries this paragraph sets it to `null` and changes nothing else. `proof-schema.ts proof-identity --phase pre-merge` now reports no failures, with provenance anchor `0243341f3`.

## Merge SHA Binding

Merge SHA: `8882bb86fd12476d802d8cac436a1750ba02b3e9`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1865
