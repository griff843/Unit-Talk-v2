# PROOF: WORK-2026121557

MERGE_SHA: pending merge

Issue: WORK-2026121557
Tier: T1
result: pass
Verified source commit: 850b635c974b2d1442d36daf4484720c17f7a9fd
Full test suite: NOT RUN on this commit before the PR (runs in PR CI)
Deploy: NOT RUN

## ASSERTIONS:

- [x] From the project folder, a subfolder, a lane worktree and an unrelated empty folder, each guard gives the same answer to the same call.
- [x] The proof guard and the push guard check the repository of the current folder, not the project.
- [x] A missing file, a missing Node, an empty project folder, the time limit and an unexpected exit code each refuse the call, name the guard and print their own text.
- [x] The printed restore command brings back one file and leaves another hook's unsaved edit alone.
- [x] An ordinary refusal shows only the guard's own reason.
- [x] A failing reminder never blocks, and both state reminders read the project from an unrelated folder.
- [x] The new spellings are refused. A soft reset and removing one named file are allowed.
- [x] An edit to a hook is refused without a lane that lists it, and allowed with one.
- [x] Ordinary commands, a commit, `ops:lane-start` and `ops:lane-close` are allowed by every hook.
- [x] Each test fails when its rule is removed.
- [ ] **Not proven here:** the full suite on this commit (PR CI), and a refusal in a real session from another folder. That needs the owner's laptop checkout updated after the merge.

## EVIDENCE:

### Tests on Linux, on 850b635c974b2d1442d36daf4484720c17f7a9fd

```text
scripts/ops/workflow-hardening.test.ts # tests 129 # pass 129 # fail 0 # skipped 0 
scripts/ops/proof-check.test.ts # tests 57 # pass 57 # fail 0 # skipped 0 
eslint ok
type-check rc=0
```

### Tests on Windows

The 31 hook tests, in a clone with the same seven files. The project folder has backslashes there.

```text
# tests 31
# pass 31
# fail 0
```

### Broken on purpose

Each line changes one rule in a copy of the same files, then runs the hook tests.

```text
unchanged: fail 0
caught: a reminder by relative path
caught: no outer time limit on the guards
caught: no check for a missing file
caught: no check for a missing node
caught: no check for an empty project folder
caught: no text for the time limit
caught: a guard that breaks lets the call through
caught: no inner time limit
caught: guards run in the project folder
caught: restore command names the whole folder
caught: a reminder may block
caught: session start reads the current folder
caught: post-compact reads the current folder
caught: old reset rule
caught: old delete rule
caught: no scratch copy hint
caught: hooks not on the protected list
caught on Windows: backslashes kept in session start
caught on Windows: backslashes kept in post-compact
```

The last two lines only matter for a Windows path, so Linux doesn't catch them. Windows does.

### Ordinary commands

Each command went through all four Bash hooks, from the project folder. All except the commit also went through from an unrelated folder: the proof guard refuses a commit there, because that folder isn't a repository. Nothing was executed: the hooks only read the command.

```text
allowed 8 hook runs: ls -la
allowed 8 hook runs: git status
allowed 4 hook runs: git commit -m "WORK-2026121557: example"
allowed 8 hook runs: pnpm ops:lane-start WORK-2026121557
allowed 8 hook runs: pnpm ops:lane-close WORK-2026121557
allowed 8 hook runs: pnpm type-check
allowed 8 hook runs: git reset --soft HEAD~1
allowed 8 hook runs: rm notes.txt
```

### Time added to a shell call

Median of nine runs per hook on Windows, old command against new.

```text
bash-safety-guard.sh       old 478 ms  new 517 ms
commit-msg-linear-check.sh old 171 ms  new 185 ms
pre-proof-validator.sh     old 161 ms  new 191 ms
agent-os-git-guard.mjs     old 114 ms  new 206 ms
```

That is 175 ms in total if they run one after another.

### Full static check

`pnpm verify:static` ran in a clean copy of 850b635c974b2d1442d36daf4484720c17f7a9fd, with made-up settings from the CI file. That commit is the reviewed code with main merged in, including WORK-2026121570.

```text
$ pnpm verify:static
verify:static rc=0
133 test summaries with # fail 0, none with a failure
```

**Two earlier runs failed,** one test each, on the reviewed code before WORK-2026121570 was merged: "lane-start main() completes an offline resume without corrupting the lane contract" and "lane-start main() persists one contract to both roots, merging each against its own record". Both read `docs/governance/CONCURRENCY_CONFIG.json` while another test was rewriting it. That clash was already on main, and WORK-2026121570 removed it.

### Type check and R-level check

```text
pnpm type-check
rc=0

npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 12
Rules matched: (none) — no R-level artifacts required for this diff
```

### Independent review

The reviewer approved 4dda00deaff828c515b19979124f0a1ad525bc54 as a patch, sha256 059e2f0213230d4f13d18b5745917c8f7dc33fe795488b5ce0a63e4ecdab5996, with no required changes. They ran both test files in a clean copy and tried six breakages of their own.

## Verification

The commands and their output are above. **Not run locally:** `pnpm verify`, `pnpm test` and `pnpm test:db`. PR CI runs `pnpm verify` on the PR head.

## Runtime Verification

None before the merge, on 850b635c974b2d1442d36daf4484720c17f7a9fd. The change affects only agent sessions. Nothing was deployed, and no staging or production system was read or changed.

## Known limits

- A session opened in another folder loads none of these hooks.
- The safety guard covers the Bash tool only, not PowerShell.
- A guard can't see inside a script that a command starts.
- The push guard allows a call whose payload it can't read.
- A hard reset after an option whose quotes start in the middle of a word isn't caught. The old guard missed it too.
- `.claude/settings.local.json` isn't on the protected list.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1956
