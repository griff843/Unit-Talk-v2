# PROOF: WORK-2026122001

MERGE_SHA: 5a114e9f9e1ab546040b4898b7ae3162341acc54

Issue: WORK-2026122001
Tier: T2
result: partial

## ASSERTIONS:

- [x] The comparison calls the existing admission and board functions. The first three tests cover advisory and mandatory limits.
- [x] Tests 4–17 exercise the resource table, all eight workflow surfaces, pushed drafts, missing inputs, and heavy work.
- [x] Tests 18–24 exercise original scope, readmissions, optional evidence, duplicate collection, two concurrent writers, missing signals, routine setup and light versus heavy work.
- [x] Repeated replay produces the same bytes. The control checkout receives only the required ignored collection log.
- [x] The routing-only record references https://github.com/griff843/Unit-Talk-v2/pull/1992#issuecomment-7894174879 at 7f9d30e6c. No merge approval. Hosted checks run separately.

## EVIDENCE:

```text
pnpm exec tsx --test scripts/ops/capacity-shadow.test.ts
# tests 24
# suites 0
# pass 24
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 941.133146
pnpm exec tsx scripts/ops/capacity-shadow.ts replay --main 7422e825cd4150c4fcc526708d0c212569b67f21 --since 2026-11-20
4408bbf608dcf0a7fc5fa6b19aef8966de83289b622f85cd686e7c2d4dc3450e
pnpm exec tsx scripts/ops/capacity-shadow.ts collect --since 2026-12-19
{"found": 9, "unique_standard": 7, "only_alternate": 1, "uncertain_intervals": ["WORK-2026120601"], "standard": 7, "alternate": 1, "no_start_record": ["WORK-2026122001"], "with_token": 1, "with_sample": 0, "refused_or_abandoned": "not_covered", "unknown_board": true, "incomplete_intervals": 2}
```

## Verification

Local source acca9997bcc0fb9bab1822d5b8a93b01baba7fdb. Claude PM reviewed cd8d638cf. The revision distinguishes heavy checks from ordinary editing, narrows missing intervals, and avoids treating generic setup commands and the per-run GITHUB_TOKEN as shared project resources. Revision 3 requires unknown for expression-based groups and compares repository write permission.

- `pnpm exec eslint scripts/ops/capacity-shadow.ts scripts/ops/capacity-shadow.test.ts` passed.
- `pnpm verify` on the first implementation passed static checks including `pnpm type-check`, build and `pnpm test`, then exited 1 at the staging guard with the local CI fixture. No staging credentials or live database access.
- On acca9997b, the static stage of the full rerun passed, including pnpm type-check and pnpm test. Full pnpm verify again exited 1 at the staging guard. Hosted PR CI is required. The PM found no remaining source blockers on review of the delta. Only routing reconciliation is approved after start. No merge permission.

```text
pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 10
Rules matched: (none) — no R-level artifacts required for this diff
pnpm verify
> tsx scripts/ci/assert-staging-target.ts
[assert-staging] REFUSED: target identity could not be resolved from its URL (host=unparseable).
```

### Closed lanes and start events

The full summary and source commits are in replay.json. The independent final-manifest check used the first-parent merge diff, excluding .ops/ and lane and proof records. At 7422e825cd4150c4fcc526708d0c212569b67f21, 91 started and closed in the window. Five had no remaining file. The other 86 yield 147 overlapping pairs and a peak of five. Including the five empty diffs gives a peak of six. Only WORK-2026121111 and WORK-2026121113 share a changed file, scripts/ci/ephemeral-db/ephemeral-proof.test.ts.

The start records recover 82 standard lanes and nine alternate-only lanes. WORK-2026120601 has three further readmissions. Those 94 events include 89 with changes. WORK-2026102205 was merged with no close record. Both modes use its merge time as an approximate end and list the gap. This adds one alternate start for 92 lanes, 95 admissions and 90 events with changes. Original timestamps, earlier lanes still open and repeated admissions yield 233 possible event pairs. Peak 7 is an upper bound. Protected counts use isTierCPath across those event pairs, unlike the older count of selected folders among 85 lanes. WORK-2026102205 has no close time. WORK-2026120601 and WORK-2026121992 widened scope.

The two additional shared-file cases for 0601 against 1103 and 1121 are possible overlaps across an unresolved gap. The recorded park is excluded. The known 1111/1113 pair has no declared overlap. Current rules flag the singleton approval requirement and a subsequent hard board conflict. The candidate blocks as unknown. Neither the overlap nor the board proves a start refusal. Workflow comparisons use approximate merge heads. Of 16 workflow lanes, 2 also changed workflow-hardening.test.ts.

The upper bound flags Claude capacity on WORK-2026121117, WORK-2026121120 and WORK-2026121121. These are conditional comparisons. Waiting status and refused starts are unavailable. No recorded candidate admission missed a known shared file or workflow surface in this replay. 33 integration outcomes are unknown. Missing historical load and lease observations remain unmeasured. Refused and abandoned attempts are absent. These records support no change to admission.

### Side effects and coverage

The harness hashed leases, lock files, manifests and tokens in the control and linked checkouts and compared local branches, worktrees and lane status. The first revised replay overlapped the fixture commit acca9997b, so the local branch SHA, status and worktree listing changed. The second replay matched byte for byte with all 5,571 entries unchanged. Collection had 5,571 entries before and after with no difference. The initial collection wrote eight lines to the ignored control log. The repeat over the same range added zero and left the log byte-identical. WORK-2026122001 had no published start yet. UTV2-1980 is parked. Six stale leases predate the window, including five without matching active manifests. The live board remains unknown, so all eight outcomes are unknown. One matching token, no samples. See collect.json. No schedule or live comparison.

### Isolated mutation runs

Each run used a temporary source copy with one candidate result suppressed and unchanged fixtures. Control passed. Each deletion below caused an assertion failure. The subprocess append test uses the original writer. The fixture correction followed a surviving duplicate-target mutation.

```text
control_run exit 0
total_cap_exceeded exit 1 not ok 2 - type quotas reported without blocking, total retained
singleton_type_conflict exit 1 not ok 22 - singleton alone and missing signal cases
forbidden_combination exit 1 not ok 3 - scope, singleton, forbidden, app, verification and unclassified protections remain
delivery_ui_app_conflict exit 1 not ok 3 - scope, singleton, forbidden, app, verification and unclassified protections remain
verification_target_conflict exit 1 not ok 3 - scope, singleton, forbidden, app, verification and unclassified protections remain
verification_target_missing exit 1 not ok 22 - singleton alone and missing signal cases
file_overlap exit 1 not ok 3 - scope, singleton, forbidden, app, verification and unclassified protections remain
unclassified_protected_path exit 1 not ok 3 - scope, singleton, forbidden, app, verification and unclassified protections remain
shared_push exit 1 not ok 16 - PR draft privilege makes the push shared
incomplete_inputs exit 1 not ok 3 - scope, singleton, forbidden, app, verification and unclassified protections remain
missing_pressure exit 1 not ok 22 - singleton alone and missing signal cases
machine_pressure exit 1 not ok 17 - pressure waits only for heavy work; staging and closeout wait only for integration
integration_busy exit 1 not ok 17 - pressure waits only for heavy work; staging and closeout wait only for integration
integration_unknown exit 1 not ok 22 - singleton alone and missing signal cases
shared_environment exit 1 not ok 6 - workflow surface environment
shared_group exit 1 not ok 7 - workflow surface group
shared_call exit 1 not ok 8 - workflow surface call
shared_secret exit 1 not ok 9 - workflow surface secret
shared_trigger exit 1 not ok 10 - workflow surface trigger
shared_write exit 1 not ok 11 - workflow surface write
shared_script exit 1 not ok 12 - workflow surface script
shared_test exit 1 not ok 13 - workflow surface test
contracts exit 1 not ok 4 - disjoint files can still contend at integration
workflow-tests exit 1 not ok 5 - distinct workflows, same file, and hardening file are separate cases
schema exit 1 not ok 4 - disjoint files can still contend at integration
dependencies exit 1 not ok 4 - disjoint files can still contend at integration
production exit 1 not ok 4 - disjoint files can still contend at integration
control exit 1 not ok 4 - disjoint files can still contend at integration
```

## Merge SHA Binding

Merge SHA: `5a114e9f9e1ab546040b4898b7ae3162341acc54`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1992
