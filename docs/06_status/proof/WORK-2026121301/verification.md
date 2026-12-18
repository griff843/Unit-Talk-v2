# PROOF: WORK-2026121301

MERGE_SHA: a7f776b7441fdb0d8e9f9cc94419cd09e81293d7

Issue: WORK-2026121301
Tier: T1
result: pending_final_ci

Implementation commit: 28846175d9d78120a79b9abc83c2ee9563d6ea5c

## ASSERTIONS:

- [x] lane-start.test.ts covers the writer and schema, including invalid prior history.
- [x] lane-link-pr.test.ts checks all eight fixed identity fields and proves every permitted path or time change using the preserved parent.
- [x] A reset to the original values cannot erase an intervening unexplained change.
- [x] The historical reader preserves the original CI database obligation. It creates no token.
- [x] Full static verification on Linux at the implementation SHA.
- [ ] Live database verification and final-head CI.
- [ ] PM-authorized post-merge close of #1776. This is a separate action after merge.

## EVIDENCE:

The admitted checkout ran `node_modules/.bin/tsx --test scripts/ops/{lane-link-pr,lane-start,historical-closeout,lane-close}.test.ts`.

```text
1..351
# tests 351
# suites 0
# pass 351
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 352079.513962
```

The original reader refused the historical checkout and #1899. The candidate read #1776 through recoverHistoricalMergedPreflight using the GitHub merge identity in memory and #1899 through readImmutablePreflightEvidence. Removing all legacy pins caused #1899 to fail as expected. No live close or metadata edit occurred.

```text
Original refused. Historical reader: {
  source_commit: '0d805919fa3916a6a98e49796786cc8a770d0a46',
  head_sha: '44cf6556772b179cd361548659ce1291f10ccbb6',
  merge_sha: '7b287649dc97cf1c480740b091071358a8fe8864',
  token_recreated: false
} deferred_to_ci
WORK-2026120601 e9d4cdd9123ffa134b39abddb8103ac4fe46f57d
original refused, candidate { sourceCommit: 'a84546e75dba89e321ace0dbd082b732503eb8f8' }
```

### Origin inventory

Enumerated published heads and required each tip to resolve to a commit locally. Filtered the log to exact readmission subjects. The list records candidates only. A pinned SHA still needs a valid parent and post-image at runtime.

```bash
set -eo pipefail
git ls-remote --heads origin | cut -f1 | sort -u | git log --stdin --format='%H %s' --grep='existing branch readmission metadata' | grep -E '^[0-9a-f]{40} chore\(lanes\): [A-Z0-9]+-[0-9]+ existing branch readmission metadata$'
```

```text
1636 published heads
baa8b224751a474328bdef192ba4c749b46e2e0c WORK-2026120601
ea19378c21b61e3500b5eda0248cc8542334ee37 WORK-2026120601
8abdcef59426de1370e6f473e90e775a9ff8c39d WORK-2026102205
6439ba8941d3d909fe84f4d1036044a5152bc5d0 UTV2-1980
1a8d841fc0e7fa13ef59eeec8f56317bb76b9061 WORK-2026102501
aadec694df03e85e60d5341a4c5f9a7e5feabcd3 WORK-2026102506
c390204d687eb30f99ca5f0d0d905b7b4067b586 WORK-20260929
28c0ed7196a34e8e436af9a83e09216bf9259e56 WORK-2026092302
05342081ee838b696ff2947232b648b9ac21e0a1 UTV2-1892
522ef1cc14e94ff282ab1297679483eaf789ac7e UTV2-1950
04c45f5cfb520660b7283b53b9f1b243db020a8f UTV2-1684
```

### Negative controls

In a disposable fixture, each run changed a single reader condition and ran the targeted real-Git regression with `tsx --test --test-name-pattern`. Each named test failed after its corresponding mutation. The reader source matches the admitted commit.

```text
recorded caught
legacy caught
unlisted caught
parent caught
subject caught
prefix caught
gap caught
first time caught
last path caught
head caught
time caught
ordinary caught
reset caught
```

## Verification

- `pnpm type-check` passed.
- ESLint on the five changed TypeScript files passed.
- `git diff --check` passed before commit.
- `tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` on the implementation commit

```text
Verdict: PASS
Changed files: 9
Rules matched: (none) — no R-level artifacts required for this diff
```

The initial static command stopped at a missing local.env. The repository's non-database CI fixture passed the environment validator. No live database credentials were linked.

### Static run at 28846175d9d78120a79b9abc83c2ee9563d6ea5c

The mounted checkout passed the build and repository lint. During the app tests, startup probes exceeded the unchanged 10-second subprocess timeout. A retry moved the failures to different probes. On a clean Linux snapshot of the identical commit, all six original startup tests passed in 2.146 s. No source edits or timeout changes were used.

The snapshot was checked against the commit before and after the run. It used frozen offline dependencies and the credential-free local.env from the verify job. The full run completed with exit code 0.

```text
pnpm verify:static
TAP totals across suites
pass 8923
fail 0
skipped 17
todo 1
14 command definitions verified
139 migration files verified with no duplicate versions
138 forward migration files checked with no findings
```

Live DB testing remains deferred to an authorized isolated target. No staging or production write was attempted. This is evidence of the static pass only. The final PR head requires independent CI.

## Resumed executor verification (2026-12-15)

Review-test commit: 8f5e8389ca1cf57e1e201d543428fabeb9d95692. Runtime implementation remains 28846175d9d78120a79b9abc83c2ee9563d6ea5c. Added a dated post-cutoff forgery and exercised all eight fixed fields through both recorded and pinned paths, including intervening edits that are restored later. No historical manifest was edited by hand.

The Linux snapshot has exactly one tracked difference from implementation commit 28846175d: lane-link-pr.test.ts, byte-for-byte the admitted checkout's test file. All five runtime and test files are checked against the admitted checkout.

Commands:

```bash
pnpm exec tsx --test scripts/ops/lane-link-pr.test.ts scripts/ops/lane-start.test.ts scripts/ops/historical-closeout.test.ts scripts/ops/lane-close.test.ts
pnpm type-check
pnpm exec eslint scripts/ops/lane-link-pr.ts scripts/ops/lane-link-pr.test.ts scripts/ops/lane-start.ts scripts/ops/lane-start.test.ts scripts/ops/shared.ts
pnpm verify
pnpm test:db
pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
```

Expanded four-suite result (Linux snapshot and admitted checkout):

```text
1..360
# tests 360
# pass 360
# fail 0
# skipped 0
```

Type-check and changed-file ESLint exited 0. Final source tests passed 360/360 with no skips after the intervening-field assertions were added. All 81 mutations were caught. Full static verification passed; final-head CI remains pending.

Writable DB guard output, exit 1 before database access:

```text
[assert-staging] host=unparseable ref=unidentified expected=xskgrzbteyqdufktjrjx
[assert-staging] REFUSED: target identity could not be resolved from its URL (host=unparseable). Writable DB verification requires xskgrzbteyqdufktjrjx. Run it through the staging-ci GitHub environment with CI_SUPABASE_* credentials.
```

### Historical branch-head dry check

The immutable branch head itself lacks the original deferral. The unchanged historical-closeout reader restores that obligation in memory from the introduction blob, after independent GitHub merged-PR identity checks; then the immutable-evidence reader verifies it. Running the low-level reader on the unhydrated blob correctly still refuses the missing deferral. No file write, token recreation, close, dispatch or finalization occurred.

```text
WORK-2026102205 branch head: 44cf6556772b179cd361548659ce1291f10ccbb6
WITHOUT FIX: Error: Immutable preflight evidence does not match current lane identity at worktree_path
HISTORICAL RECOVERY: {"source_commit":"0d805919fa3916a6a98e49796786cc8a770d0a46","head_sha":"44cf6556772b179cd361548659ce1291f10ccbb6","merge_sha":"7b287649dc97cf1c480740b091071358a8fe8864","token_recreated":false}
RESTORED OBLIGATION: deferred_to_ci
WITH FIX: {"sourceCommit":"0d805919fa3916a6a98e49796786cc8a770d0a46","t1LiveDbPrecondition":"deferred_to_ci"}
WITHOUT LEGACY PINS: Error: Immutable preflight evidence does not match current lane identity at started_at / readmission_history (worktree_path, started_at): unrecorded readmission
```

### Expanded mutation receipts

Each control writes a disposable source copy, runs `tsx --test --test-name-pattern=<target>`, and requires exit 1 plus a named `not ok` result. The reader controls disable one predicate (or the proof invocation for an entire traversal path); fixed-field controls remove the field from the identity list. The writer controls disable append/carry-forward or substitute previous identity values. Schema controls remove each required-value predicate. The admitted source is untouched.

```text
accepts two continuous: exit=1 CAUGHT; not ok 1 - readmission accepts two continuous recorded transitions followed by ordinary PR binding
accepts recorded drift limited to started_at: exit=1 CAUGHT; not ok 1 - readmission accepts recorded drift limited to started_at
accepts recorded drift limited to worktree_path: exit=1 CAUGHT; not ok 1 - readmission accepts recorded drift limited to worktree_path
legacy acceptance: exit=1 CAUGHT; not ok 1 - readmission accepts only the exact pinned legacy commit even with a backdated commit time
unpinned backdated: exit=1 CAUGHT; not ok 1 - readmission accepts only the exact pinned legacy commit even with a backdated commit time
unpinned after cutoff: exit=1 CAUGHT; not ok 1 - readmission refuses an unlisted exact legacy shape created after the frozen cutoff
issue_id record: exit=1 CAUGHT; not ok 1 - readmission cannot change issue_id even with a valid record
issue_id legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change issue_id even with a valid legacy pin
lane_type record: exit=1 CAUGHT; not ok 1 - readmission cannot change lane_type even with a valid record
lane_type legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change lane_type even with a valid legacy pin
executor record: exit=1 CAUGHT; not ok 1 - readmission cannot change executor even with a valid record
executor legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change executor even with a valid legacy pin
tier record: exit=1 CAUGHT; not ok 1 - readmission cannot change tier even with a valid record
tier legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change tier even with a valid legacy pin
branch record: exit=1 CAUGHT; not ok 1 - readmission cannot change branch even with a valid record
branch legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change branch even with a valid legacy pin
base_branch record: exit=1 CAUGHT; not ok 1 - readmission cannot change base_branch even with a valid record
base_branch legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change base_branch even with a valid legacy pin
preflight_token record: exit=1 CAUGHT; not ok 1 - readmission cannot change preflight_token even with a valid record
preflight_token legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change preflight_token even with a valid legacy pin
created_by record: exit=1 CAUGHT; not ok 1 - readmission cannot change created_by even with a valid record
created_by legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change created_by even with a valid legacy pin
chain first path: exit=1 CAUGHT; not ok 1 - readmission refuses broken recorded chain: first path
chain first time: exit=1 CAUGHT; not ok 1 - readmission refuses broken recorded chain: first time
chain gap: exit=1 CAUGHT; not ok 1 - readmission refuses broken recorded chain: gap
chain lost prefix: exit=1 CAUGHT; not ok 1 - readmission refuses broken recorded chain: lost prefix
chain altered prefix: exit=1 CAUGHT; not ok 1 - readmission refuses broken recorded chain: altered prefix
chain last path: exit=1 CAUGHT; not ok 1 - readmission refuses broken recorded chain: last path
chain last time: exit=1 CAUGHT; not ok 1 - readmission refuses broken recorded chain: last time
chain wrong head: exit=1 CAUGHT; not ok 1 - readmission refuses broken recorded chain: wrong head
chain wrong PR: exit=1 CAUGHT; not ok 1 - readmission refuses broken recorded chain: wrong PR
chain wrong readmission time: exit=1 CAUGHT; not ok 1 - readmission refuses broken recorded chain: wrong readmission time
other lane: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with other lane
wrong parent: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with wrong parent
duplicate parent: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with duplicate parent
fake prefix: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with fake prefix
missing PR: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with missing PR
zero PR: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with zero PR
wrong status: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with wrong status
bound PR: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with bound PR
nonempty commit: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with nonempty commit
stale heartbeat: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with stale heartbeat
changed files: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with changed files
active blocker: exit=1 CAUGHT; not ok 1 - readmission rejects pinned metadata with active blocker
pin changed a different commit: exit=1 CAUGHT; not ok 1 - readmission a later pinned lookalike cannot legitimize an earlier unpinned change
retroactive history: exit=1 CAUGHT; not ok 1 - readmission rejects a retroactive history change without an identity transition
unexplained started_at: exit=1 CAUGHT; not ok 1 - readmission refuses unexplained started_at
unexplained worktree_path: exit=1 CAUGHT; not ok 1 - readmission refuses unexplained worktree_path
later edit or reversion: exit=1 CAUGHT; not ok 1 - readmission rejects later edits even when a subsequent commit reverses them
reset recorded: exit=1 CAUGHT; not ok 1 - readmission refuses a complete identity reset after recorded drift
reset unpinned: exit=1 CAUGHT; not ok 1 - readmission refuses a complete identity reset after unpinned drift
unparsable post-image: exit=1 CAUGHT; not ok 1 - readmission refuses an unreadable intermediate manifest even if the final blob parses
writer append: exit=1 CAUGHT; not ok 1 - readmission appends to preserved branch history (prior count 0)
writer carry-forward: exit=1 CAUGHT; not ok 1 - readmission appends to preserved branch history (prior count 1)
writer prior path: exit=1 CAUGHT; not ok 1 - readmission appends to preserved branch history (prior count 0)
writer prior time: exit=1 CAUGHT; not ok 1 - readmission appends to preserved branch history (prior count 0)
validator hook: exit=1 CAUGHT; not ok 1 - readmission appends to preserved branch history (prior count 0)
schema readmitted timestamp: exit=1 CAUGHT; not ok 1 - readmission schema requires each identity field, full SHA and positive integer PR
schema previous timestamp: exit=1 CAUGHT; not ok 1 - readmission schema requires each identity field, full SHA and positive integer PR
schema new timestamp: exit=1 CAUGHT; not ok 1 - readmission schema requires each identity field, full SHA and positive integer PR
schema previous path: exit=1 CAUGHT; not ok 1 - readmission schema requires each identity field, full SHA and positive integer PR
schema new path: exit=1 CAUGHT; not ok 1 - readmission schema requires each identity field, full SHA and positive integer PR
schema SHA: exit=1 CAUGHT; not ok 1 - readmission schema requires each identity field, full SHA and positive integer PR
schema PR: exit=1 CAUGHT; not ok 1 - readmission schema requires each identity field, full SHA and positive integer PR
```

Additional controls selectively remove only the intervening-commit fixed-field check (the endpoint check stays enabled), and remove one known production pin:

```text
intermediate issue_id record: exit=1 CAUGHT; not ok 1 - readmission cannot change issue_id even with a valid record
intermediate issue_id legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change issue_id even with a valid legacy pin
intermediate lane_type record: exit=1 CAUGHT; not ok 1 - readmission cannot change lane_type even with a valid record
intermediate lane_type legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change lane_type even with a valid legacy pin
intermediate executor record: exit=1 CAUGHT; not ok 1 - readmission cannot change executor even with a valid record
intermediate executor legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change executor even with a valid legacy pin
intermediate tier record: exit=1 CAUGHT; not ok 1 - readmission cannot change tier even with a valid record
intermediate tier legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change tier even with a valid legacy pin
intermediate branch record: exit=1 CAUGHT; not ok 1 - readmission cannot change branch even with a valid record
intermediate branch legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change branch even with a valid legacy pin
intermediate base_branch record: exit=1 CAUGHT; not ok 1 - readmission cannot change base_branch even with a valid record
intermediate base_branch legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change base_branch even with a valid legacy pin
intermediate preflight_token record: exit=1 CAUGHT; not ok 1 - readmission cannot change preflight_token even with a valid record
intermediate preflight_token legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change preflight_token even with a valid legacy pin
intermediate created_by record: exit=1 CAUGHT; not ok 1 - readmission cannot change created_by even with a valid record
intermediate created_by legacy pin: exit=1 CAUGHT; not ok 1 - readmission cannot change created_by even with a valid legacy pin
production pin: exit=1 CAUGHT; not ok 1 - readmission production cutoff includes the known full immutable receipts
```

### Final static gate on review source

`pnpm verify` on the Linux snapshot completed every `verify:static` stage successfully and then exited 1 at `ci:assert-staging`. No static failure occurred. The five changed TypeScript files were compared byte-for-byte against the admitted checkout after verification. The snapshot's only tracked source difference from implementation commit 28846175d was the final lane-link-pr.test.ts in review-test commit 8f5e8389ca1cf57e1e201d543428fabeb9d95692. Proof-only edits do not change the tested runtime or test source.

```text
TAP totals across static suites
pass 8932
fail 0
skipped 17
todo 1
14 command definitions verified
139 migration files verified with no duplicate versions
138 forward migration files checked with no findings
[assert-staging] host=unparseable ref=unidentified expected=xskgrzbteyqdufktjrjx
[assert-staging] REFUSED: target identity could not be resolved from its URL (host=unparseable). Writable DB verification requires xskgrzbteyqdufktjrjx. Run it through the staging-ci GitHub environment with CI_SUPABASE_* credentials.
```

The redundant mounted-checkout verify invocation was stopped after the identical-source Linux run completed, because filesystem traversal on the Windows mount was still in early static checks. The mounted focused four-suite run independently passed 360/360. This is a local static pass with live DB deferred, not a green full `pnpm verify`.

Evidence contract: `{"valid":true,"profile":"static","failures":[]}`.

Final R-level result before review publication:

```text
Verdict: PASS
Changed files: 10
Rules matched: (none) — no R-level artifacts required for this diff
```

### Native draft binding

The automatic Lane PR Binding workflow failed at startup: https://github.com/griff843/Unit-Talk-v2/actions/runs/49444384491 . Its four preceding runs also report startup_failure; no workflow change is in this issue's scope. The existing validated admission token was absent in this reconstructed worktree. `mirrorPreflightTokenToWorktree` copied the original token from the control checkout without changing it; `pnpm ops:lane-link-pr -- --issue WORK-2026121301 --branch codex/work-2026121301-readmission-closeout --base main --pr https://github.com/griff843/Unit-Talk-v2/pull/1934` then emitted:

```json
{"ok":true,"code":"lane_linked","issue_id":"WORK-2026121301","pr_url":"https://github.com/griff843/Unit-Talk-v2/pull/1934","status":"in_review","preflight_recovered":false}
```

Only native `pr_url`, `status` and `heartbeat_at` changed. Immutable identity fields and historical manifests were not edited. The PR is a draft; `in_review` records its binding, not PM approval. CI's Executor Result Validator correctly refuses the absent wrapper-owned attestation while this child is running, and close eligibility correctly refuses the not-yet-written model-routing sidecar. Neither gate is bypassed.

### Final review handoff

`model-routing.json` is written, committed and pushed by the outer codex-exec wrapper after this child returns (scripts/ops/codex-exec.ts:1395). The child does not manufacture telemetry or publish a READY_FOR_REVIEW attestation. The wrapper must preserve its measured provenance and rerun/confirm final-head CI. PM approval, merge, lane finalization, orchestration reconciliation, and the #1776 post-merge dispatch remain pending.

## Merge SHA Binding

Merge SHA: `a7f776b7441fdb0d8e9f9cc94419cd09e81293d7`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1934
