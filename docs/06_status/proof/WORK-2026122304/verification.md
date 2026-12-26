# PROOF: WORK-2026122304

MERGE_SHA: pending merge

Issue: WORK-2026122304
Tier: T2
Verified source commit: 81199d8fa464fa6b43a6c5631dcd1fa8fec97bea
Full local verify run commit: fd1ea7a0868a4c01b4896363b905e2c6c1409e35
result: static checks pass; the live database phase was refused locally
Scope: static checks and tests. This lane changes no runtime code.

## ASSERTIONS:

- [x] AC1: the four aliases are accepted. `inherit` and unknown values fail A5. The five earlier pinned IDs still pass.
- [x] AC2: `effort` accepts low, medium, high, xhigh and max. Any other value, including an empty one, fails A8. A repeated `model` or `effort` field fails A9.
- [x] AC3: contract-validator.test.ts covers each alias, `inherit`, bad efforts, and a governance agent on opus with a forbidden tool.
- [x] AC4: all eight agent files validate with the routed model and effort, and no pinned Claude ID remains.
- [x] AC5: three-brain.md carries the planning and critique routing, the hardest-problem definition, the Fable fallback and `model_tier`. The "no tier above Sonnet 5" text is gone.
- [x] AC6: dispatch.md selects planning, implementation and critique models by the same rule, keys every hardest-problem step on `hardest_problem: true`, passes `model: "fable"` to pr-risk-reviewer there, and records the model and effort that ran.
- [x] AC7: the Codex table names profiles only, and no profile requires a cheaper one to fail first.
- [x] AC8: the operating model and both contract documents match the validator.
- [x] AC9: the Rule 9 section is byte-identical. Hashes below.
- [x] AC10: `pnpm test:ops` exits 0 and workflow-hardening.test.ts passes unedited. `pnpm verify` exits 1 locally, only at the staging identity guard. The required CI `verify` check passed on 9373d4265, before the review fixes, and must pass again on the final head.
- [x] AC11: both agents are recorded below. The re-review returned APPROVE at 153dd2126.

## EVIDENCE:

Rule 9 in three-brain.md, sha256 of the text from `### Rule 9` up to the next `---` line:

```
before (6d3b12e5f)  7ba85f996795abcaff90384a152b4d67d3c0738d33726ffeae79b81f1acae4f7
after  (81199d8fa)  7ba85f996795abcaff90384a152b4d67d3c0738d33726ffeae79b81f1acae4f7
```

The Rule 1 and Rule 2 sections, compared the same way up to the next heading, are also identical:

```
Rule 1  19ac76030362d9320a42d62847fd0e962b40906b980a8332863b4af8133b6e61  before and after
Rule 2  a7c618e38a073666766d2268bdcf3a58f290dbd00b75d7f3003ed5437f903d93  before and after
```

Agent validation, `pnpm exec tsx scripts/ops/contract-validator.ts`, exit 0 (agent rows and summary extracted from its JSON):

```
ci-triage              valid  sonnet  medium
codex-return-reviewer  valid  sonnet  medium
db-proof-reviewer      valid  opus    high
lane-governor          valid  sonnet  medium
lane-reconciler        valid  sonnet  medium
pr-risk-reviewer       valid  opus    high
proof-auditor          valid  opus    high
runtime-verifier       valid  sonnet  medium
agentsValid 8, agentsInvalid 0
```

Mutation check. Each change was made alone, contract-validator.test.ts was run, and the file was restored:

```
allow inherit                 exit 1  # fail 1
drop fable                    exit 1  # fail 1
disable the effort check      exit 1  # fail 5
disable the governance rule   exit 1  # fail 6
re-pin pr-risk-reviewer       exit 1  # fail 1
drop the duplicate check      exit 1  # fail 6   (review fixes)
add a model ID                exit 1  # fail 1   (review fixes)
```

## Changes after review

- M1: routing returns an explicit `hardest_problem` flag. Fable planning and review follow that flag, never the model tier or the Codex profile. Bounded recovery is always false. Replanning after a rejected plan is the one other Fable step, as the work order requires.
- M3: every hardest-problem lane, whatever its tier, gets a Fable plan, an `opus` critique at `high`, and a required Fable risk review whose `RISK: HIGH` blocks merge. T2 and T3 record the plan in the PR body. This goes further than the work order's routing table, which names T1 planning only and leaves the critique on the Tier C rule.
- M3: both documents state that operating-model changes still need Griff's decision in their own PR.
- m1, m2: duplicate `model` or `effort` fields fail A9, and a test pins the accepted model list.
- m3: a T1 lane is always implemented on `opus`.
- m7: `codex-astra-high` is T1 only, and "verified approval" is defined. The Codex table takes effect with WORK-2026122305.
- m9: the changed-file count below is from the current diff.

## Model record (AC11)

- implementation agent: Claude Opus 5.6, effort high, a subagent of the orchestrating session
- reviewer: independent review by a separate adversarial-reviewer agent on Claude Fable 5.2 (claude-fable-5-2), not the implementing agent; findings M1, M3, m1, m2, m3, m7, m9 fixed in follow-up commits; re-review at 153dd2126badcac568ff7ab4c9bf6bc1926975b2 returned APPROVE on technical merits, with merge after WORK-2026122305 and the owner's decision on the M3 additions outstanding

## Verification

Node v22.24.0. On 81199d8fa464fa6b43a6c5631dcd1fa8fec97bea, the last source commit:

```
pnpm type-check                                      exit 0
pnpm lint                                            exit 0
pnpm exec tsx scripts/ops/contract-validator.ts      exit 0
scripts/ops/contract-validator.test.ts               exit 0  # pass 85   # fail 0
scripts/ops/workflow-hardening.test.ts               exit 0  # pass 135  # fail 0
```

pnpm test:ops on the same commit, exit 0 (two test runs):

```
# tests 4330  # pass 4316  # fail 0  # skipped 14
# tests 19    # pass 19    # fail 0  # skipped 0
```

The full local run below is on fd1ea7a0868a4c01b4896363b905e2c6c1409e35, before the review fixes. It was not repeated locally; CI covers the final head.

pnpm verify, exit 1. `pnpm verify` is `verify:static && test:live-db`. The static phase (lint, type-check, build, all tests, smart-form, migration checks) completed, with these totals summed over the log:

```
tests 9983  pass 9963  fail 0  cancelled 0  skipped 19  todo 1
```

`pnpm lint`, `pnpm type-check`, `pnpm build` and `pnpm test` ran inside that phase, on the same commit. Each exited 0: the phase is one && chain and it reached its last step.

The live phase then stopped before any database access:

```
[assert-staging] host=127.0.0.1 ref=unidentified expected=xskgrzbteyqdufktjrjx
[assert-staging] REFUSED: target identity could not be resolved from its URL (host=127.0.0.1).
```

tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD, exit 0:

```
Verdict: PASS
Changed files: 21
Rules matched: (none) — no R-level artifacts required for this diff
```

## Not covered

- The Codex Astra profiles named in three-brain.md depend on WORK-2026122305. This PR merges after it. Without that policy change, lane-start rejects them.
- `codex-exec.ts` has no input for an Outcome Contract, so nothing passes a Fable plan to a Codex lane automatically.
- The `RISK: HIGH` merge block is an orchestrator rule. The merge gate does not check it.
- No lane has been dispatched under the new routing. These checks do not show which model a live Fable, Opus or Sonnet subagent call resolves to.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2020
