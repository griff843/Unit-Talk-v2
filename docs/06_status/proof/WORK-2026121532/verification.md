# PROOF: WORK-2026121532

MERGE_SHA: dff13f59e664d860a4f50c7031a95549c727fe2d

Issue: WORK-2026121532
Tier: T1
Lane type: governance
Branch: claude/work-2026121532-lane-close-skips-staging-proof
Verified source SHA: 24dafa7956f38cd057dd2277b6287cf792978deb (later commits touch only this proof directory and the lane manifest)
Hosted staging: NOT RUN (runs on `main` after the merge)

## Summary

Each merge is followed by an automatic commit that closes the lane, and both run the staging database proof, one at a time. This skips the proof for the close commit only.

## ASSERTIONS:

- [x] The skip needs one ordinary commit that changes only one lane's records and takes that lane from open to `done`. Anything else runs the full proof.
- [x] The skip also needs the lane's product commit to have passed both its staging proof and `verify`, read from GitHub.
- [x] A merged pull request never skips, even if it changes only lane files.
- [x] `verify` repeats the decision itself before it accepts a skipped proof.
- [x] Every part of the rule, when removed, fails a named test.
- [x] Over the last 600 commits on `main`, only lane closes qualify.
- [ ] **Not proven until after the merge:** a real push to `main`. This lane's own merge must run the full proof, and a later close must skip it.

## EVIDENCE:

### Replay over real history, on 24dafa7956f38cd057dd2277b6287cf792978deb

```text
600 { 'close commit -> qualifies': 165, 'other commit -> full proof': 435 }
full proof 73b48e2e2 "Writable DB proof (staging only)" on 559d08848004629f642f0c653a3e7c9eb0d61192 is cancelled, not success
full proof 70c68eea2 "Writable DB proof (staging only)" on bcaeede71d124cc06d95e02b39397a35bf22c23a is cancelled, not success
full proof c45596135 "verify" on 8647d11ee5b6f9f8d651aeba6e375e4984302bb8 is failure, not success
full proof 542dc3735 "Writable DB proof (staging only)" on 5bbe25dcf9426911bf2f012dec3fe024bdd6cb1b is cancelled, not success
newest 30 closes, skip 26
```

Checks are read as they stand now, not as they stood when each close was pushed, so a close pushed before its product proof finished would have run its own proof.

### Rules broken on purpose

Each change below was made to `lane-record-push.mjs` alone, then `staging-path-enforcement.test.ts` was run. This was done in a scratch copy of the reviewed patch, before the lane opened. The same patch is commit 24dafa795. All 30 were caught, and the script ended with `problems 0`.

```text
caught   any path under proof
caught   nested lanes dir
caught   unmatched file ignored
caught   modes ignored
caught   many lanes allowed
caught   deleted manifest allowed
caught   renames followed
caught   forced ignored
caught   commit count ignored
caught   status ignored
caught   manifest id ignored
caught   ancestry ignored
caught   product sha ignored
caught   errors skip
caught   --require ignored
caught   empty push allowed
caught   zero before allowed
caught   truncated diff accepted
caught   summary omits product commit
caught   PR merge allowed
caught   already closed lane allowed
caught   only staging is read
caught   only verify is read
caught   check result ignored
caught   conclusion ignored
caught   check never ran is fine
caught   partial page accepted
caught   another app, name or commit accepted
caught   unreadable checks skip
caught   refusal without reading checks
problems 0
```

### Token

No permission was added. In run https://github.com/griff843/Unit-Talk-v2/actions/runs/49653003418 a token without the `checks` scope read the `verify` check result. If that read ever fails, the full proof runs.

### Independent review

The aos-workforce session asked for two changes on the first version, then approved the final patch (sha256 `9e7808ff58b46676ea2175132fede40230c8fa41f32949f6122b9c7124edf015`) with no findings left.

## Verification

Run in the lane worktree on 24dafa7956f38cd057dd2277b6287cf792978deb.

```text
pnpm verify:static   exit 1   (pnpm test: one failure, below)
```

Everything before `pnpm test` passed: the boundary, sync, alignment, coverage and env checks, lint, type-check and build. The one failure was `WORK-2026121006: on a PB2 timeout the REAL verify slot is released and its live heartbeat stops writing`, in `scripts/ops/preflight.test.ts`, which this change does not touch. It expects a heartbeat within 400 ms, and the machine was busy. `pnpm test` stops at the first failing command, so that command and every later step were run again, with no code change:

```text
exit 0 | pnpm test:ops                             (tests 4102, pass 4088, fail 0, skipped 14)
exit 0 | pnpm test:t1-proof:local                  (tests 177, pass 177, fail 0, skipped 0)
exit 0 | warehouse retention tests                 (tests 8, pass 7, fail 0, skipped 1)
exit 0 | pnpm test:presentation-cards              (tests 59, pass 59, fail 0, skipped 0)
exit 0 | pnpm test:production-post-migration       (tests 14, pass 14, fail 0, skipped 0)
exit 0 | pnpm --filter @unit-talk/smart-form verify (tests 249, pass 249, fail 0, skipped 0)
exit 0 | pnpm verify:commands
exit 0 | staging-path-enforcement.test.ts          (tests 65, pass 65, fail 0, skipped 0)
exit 0 | workflow-hardening.test.ts                (tests 120, pass 120, fail 0, skipped 0)
exit 0 | production-credential-guard.test.ts       (tests 37, pass 37, fail 0, skipped 0)
exit 0 | ephemeral-proof.test.ts, workflow.test.ts (tests 46, pass 46, fail 0, skipped 0)
```

There was no single passing local run of the whole command. These runs were in the lane worktree, beside a `local.env` with staging credentials; they should have been in a copy without one. Every real-database test skipped, and the logs show no contact with a hosted service, but logs alone can't rule it out.

CI's `verify` job ran the whole command on 927877e769c991278bc4e41ee412ffd9f7760525 and passed, with all four temporary-database jobs: https://github.com/griff843/Unit-Talk-v2/actions/runs/49690917323, attempt 3. Attempt 1 failed on `apps/api/src/t1-proof-risk-score.test.ts`, which that job runs from the live release's code. It is a known flaky test. The most likely cause, not confirmed, is the unordered score comparison since fixed on `main`. Attempt 2 reran only the failed jobs, and `verify` could not find the other jobs' files. `pnpm verify` and the live-database suites were not run locally.

```text
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Rules matched: (none)
```

## Runtime Verification

No application, worker, database schema or delivery code changed. SHA 24dafa7956f38cd057dd2277b6287cf792978deb. The workflow change only takes effect on pushes to `main`, so it is checked there after the merge: this lane's merge commit must run the full staging proof, and the first later close whose product proof has finished must skip it.

## Merge SHA Binding

Merge SHA: `dff13f59e664d860a4f50c7031a95549c727fe2d`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1942
