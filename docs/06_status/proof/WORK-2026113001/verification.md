# PROOF: WORK-2026113001

MERGE_SHA: pending merge

> Pre-merge the merge row is intentionally the placeholder; the code commit below carries
> the verified implementation identity. `post-merge-lane-close.yml` binds the merge SHA.

Issue: WORK-2026113001
Tier: T2
Lane type: governance
Branch: claude/work-2026113001-agent-os-core
Code commit: 8046c3c800f902e92a5d912ba0ebf14e55dd1e8f (base `main` 415164ddc)
result: pass. Lint, type-check and the full `pnpm test` exit 0; r-level-check PASS. The adopted files match the pinned Agent-OS release `capabilities-2026.12.01`.

## ASSERTIONS:

- [x] The 7 adopted files (`.claude/settings.json`, `.claude/hooks/agent-os-git-guard.mjs`, four `.agents/skills/*/SKILL.md` and `.agent-os/capabilities.lock.json`) are Agent-OS Core 0.2.0 from tag `capabilities-2026.12.01` (`2c4ecb0`). `capabilities status --target .` at that tag reports no outdated, modified or missing files.
- [x] They are byte-identical to the reviewed #1861 head `1cda023f2`. `git diff --stat` over `.agent-os .agents .claude` is empty.
- [x] The guard blocks pushes to `main` that the existing deny rules miss (a bare `git push` and `git push origin HEAD` on `main`, `--all`, `--mirror`). It also blocks every `MUST_DENY` case in `direct-main-push-guard.test.ts`, and it allows every `MUST_STILL_RUN` push and lane-branch pushes.
- [x] `.claude/settings.json` changes only by one appended `PreToolUse` entry. Permissions (39 deny / 3 ask) and the 11 existing hooks are unchanged.
- [x] `pnpm lint`, `pnpm type-check` and `pnpm test` exit 0, and `scripts/ci/r-level-check.ts` passes with no rules matched.

## EVIDENCE:

```text
$ git diff --stat 1cda023f2 8046c3c80 -- .agent-os .agents .claude
(empty)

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

Canonical gate (`pnpm verify`) on `8046c3c80`: pending. The laptop run is in progress, and its result will be recorded here verbatim.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1865
