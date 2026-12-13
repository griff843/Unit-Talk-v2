# PROOF: WORK-2026121101

MERGE_SHA: 11118d7f59a15ee8ca59d4727db945a13ebd88e5

> Pre-merge the merge row is intentionally the placeholder; the Execution SHA row carries
> the verified implementation identity. `post-merge-lane-close.yml` rebinds merge
> authority only after GitHub supplies the merged-PR attestation.

Issue: WORK-2026121101
Tier: T3
Lane type: governance
Branch: claude/work-2026121101-guard-hooks-fail-closed
PR URL: https://github.com/griff843/Unit-Talk-v2/pull/1914
Head SHA: e0fd98b8ce1da1fbe62e97cea2977aa194141399
result: pass

## ASSERTIONS:

- [x] bash-safety-guard, pre-proof-validator and tier-c-path-guard deny when the hook payload cannot be parsed (invalid JSON, no tool_input, non-string field) or when node is broken.
- [x] A missing or broken Python (python3/py/python all stubbed to exit 49) no longer turns a deny into an allow in any of the three hooks.
- [x] pre-proof-validator detects a wrapped commit on a drive-colon path (`git -C C:/... commit`); the commit regex accepts `:`.
- [x] tier-c-path-guard classifies drive-letter paths (`C:\`, `c:/`, `/c/`) case-insensitively and denies absolute paths it cannot place.
- [x] Normal deny and normal allow behaviour is unchanged for all three hooks.
- [x] Mutation control: with each hook reverted to origin/main, its fail-closed tests fail.
- [x] Independent review B1 fixed: non-canonical Tier C paths (./, .., //, upper-cased tail on Windows, relative x/../) deny; with the pre-fix hooks the regression tests fail (3 tier-c tests).
- [x] Independent re-review B2 fixed: device-namespace, root-relative, drive-relative, NTFS-stream and subdirectory-relative spellings deny; pnpm workspace links are matched as their target. With the previous hook-input.mjs the regression tests fail (2 tier-c tests).
- [x] Independent review B3 fixed: a planted or nested .git no longer hides a Tier C path; git failure under a .git ancestor denies, and the path is classified against every enclosing root. With the previous hook the regression test fails.
- [x] scripts/ops/proof-check.test.ts: mutated hook copies now carry hook-input.mjs and resolve-python.sh (Linux verify failure at b4a5466: Cannot find module .../hook-input.mjs). Outside the declared lock; scope-override/v1 requested from PM.

## EVIDENCE:

```
$ npx tsx --test scripts/ops/workflow-hardening.test.ts      (Windows host)
ℹ tests 119
ℹ pass 119
ℹ fail 0
ℹ skipped 0

$ mutation: each hook replaced by origin/main's version, then
$ npx tsx --test --test-name-pattern="^<hook>:" scripts/ops/workflow-hardening.test.ts
bash-safety-guard reverted to main:   pass 1, fail 2  (python stubs exit 49; broken node / malformed payload)
pre-proof-validator reverted to main: pass 2, fail 3  (python stubs; broken node / malformed payload; drive-colon wrapped commit)
tier-c-path-guard reverted to main:   pass 1, fail 3  (drive-letter paths; python stubs; broken node / malformed payload)
(the passing cases are the normal allow/deny tests, which must pass on both versions)

$ mutation for review B1: hook-input.mjs and tier-c-path-guard.sh at the pre-fix PR head b4a5466
tier-c-path-guard tests: pass 2, fail 3 (malformed/array payload; dot segments in relative paths; drive-letter and non-canonical paths)

$ hook tests at this head: npx tsx --test --test-name-pattern="^(bash-safety-guard|pre-proof-validator|tier-c-path-guard):" scripts/ops/workflow-hardening.test.ts
tests 13, pass 13, fail 0
$ mutation for re-review B2: hook-input.mjs at 1cda9da
tier-c-path-guard tests: pass 3, fail 2 (relative/subdirectory/link cases; device, root-relative, drive-relative and stream spellings)

$ full file at the B3 head: npx tsx --test scripts/ops/workflow-hardening.test.ts
tests 120, pass 120, fail 0
$ mutation for review B3: tier-c-path-guard.sh at 1092390
"a planted or nested .git ...": pass 0, fail 1
$ npx tsx --test scripts/ops/proof-check.test.ts (Windows, with this PR's hooks)
tests 57, pass 57, fail 0
```

## Verification
- [x] workflow-hardening.test.ts: 119/119 on the Windows host
- [x] mutation control above
- [ ] `pnpm test` / `pnpm verify`: delegated to CI `verify` on the PR (Windows host `pnpm test` is not yet green; preflight PB2 waived at T3)

## Runtime Verification
- The hooks run for real in the tests (bash, node, git, temp repos); no mocks of the hook logic.

## Merge SHA Binding

Merge SHA: 11118d7f59a15ee8ca59d4727db945a13ebd88e5
PR: https://github.com/griff843/Unit-Talk-v2/pull/1914
Approved PR head: pending merge
Execution SHA: e0fd98b8ce1da1fbe62e97cea2977aa194141399
