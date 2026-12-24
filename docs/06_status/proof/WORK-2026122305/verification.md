# PROOF: WORK-2026122305

MERGE_SHA: pending merge

Issue: WORK-2026122305
Tier: T2
Verified source commit: e2622d19b779ed84005169f8e1123004184c2fc2
result: fail
Reason: AC8 is not met. One test outside this lane's file scope still expects the previous policy.

## ASSERTIONS:

- [x] AC1: `gpt-6.3-astra`, `gpt-6.2-sol` and `gpt-6-luna` each passed one live `codex exec` run at low effort.
- [x] AC2: policy 4.0.0 carries the work order's table, and the catalog values come from `codex debug models`. Test: "the real canonical policy file loads and validates".
- [x] AC3: Astra low and medium resolve with no override. Astra high resolves only with a comment `verifyRoutingApproval` accepts. Tests: "the shipped policy resolves every approval-free profile on exactly its permitted tiers", "codex-astra-high is refused with no approval and with a caller-supplied override", "codex-astra-high resolves with an approval verifyRoutingApproval accepts, and records its author" and "adversarial: an approval does not unlock codex-astra-high when it is forged, stale or for other values".
- [ ] AC4: met in `reconcileObservedModelRouting`, not yet from the command. `reconcile-routing` in `scripts/ops/lane-manifest.ts` (outside file scope) still requires `--approval-comment` and does not pass the lane tier.
- [x] AC5: `codex-exec` passes `--model` and `--effort`, and still validates the persisted routing first. Test: "WORK-2026122305: the full codex argument list is exact and passes effort with --effort".
- [x] AC6: `model-routing.test.ts` covers the listed cases.
- [x] AC7: the manifest schema and `LANE_MANIFEST_SPEC.md` are untouched.
- [ ] AC8: `pnpm test:ops` and `pnpm verify` exit 1 on one test, `scripts/codex-dispatch.test.ts:145`.
- [ ] AC9: implementer recorded below. The reviewer is pending.

## EVIDENCE:

### AC1 smoke runs

Codex CLI version: `codex-cli 0.180.0`. Date: 2026-12-23. One run per slug, no retries, each from its own empty directory with stdin closed.

```
codex exec --model <slug> --effort low --sandbox read-only --skip-git-repo-check --json "Reply with the single word OK and nothing else."

slug            exit  reply  session                               recorded model / effort
gpt-6.3-astra   0     OK     01a2a608-8e9d-7d01-9e7c-95793dfde046  gpt-6.3-astra / low
gpt-6.2-sol     0     OK     01a2a608-a3d2-7032-8de6-6580af891d3b  gpt-6.2-sol / low
gpt-6-luna      0     OK     01a2a608-b826-73a0-ad05-c684d40d6835  gpt-6-luna / low
```

The JSON events do not name the model. The recorded values come from the `turn_context` entry in each run's Codex session file, the same source `codex-exec` observes. Each run also logged that the Linear MCP server was unavailable because it needs sign-in; that did not affect the result.

### Failing test

```
not ok 783 - codex-dispatch fails closed when the resolved Astra profile is disabled
  error: 'Missing expected exception.'

scripts/codex-dispatch.test.ts:145
  assert.throws(() => resolveDispatchModelProfile('T1', 'codex-astra-medium'), /PROFILE_DISABLED/);
```

The approved policy enables `codex-astra-medium` for T1, so this assertion can no longer hold. `codex-sol-max` is still disabled and would keep the test's purpose.

### How a matched Desktop observation is stored

The manifest shape has no place for an observation except `model_routing.override`, and `override` requires `authorized_by`. A matched block therefore has `selected_by: three-brain`, and its `override` holds the declared routing, the observation with `unverified-external-session`, and `authorized_by: codex-model-routing.json@4.0.0`, which names the policy and not a person. `codex-exec` still refuses to run from it.

## Verification

Run on e2622d19b779ed84005169f8e1123004184c2fc2 with Node v22.24.0.

```
pnpm type-check                                        exit 0
eslint on the changed scripts                          exit 0
tsx --test model-routing.test.ts codex-exec.test.ts    exit 0   # tests 110  # pass 110  # fail 0
pnpm test:ops                                          exit 1   # tests 4310  # pass 4295  # fail 1  # skipped 14
pnpm verify                                            exit 1   stopped at the same test:ops failure
```

`pnpm verify` stops at the first failing stage, so the later static stages were run separately on the same commit:

```
test:ops second part (2 files)     exit 0
pnpm test:t1-proof:local           exit 0
warehouse retention tests          exit 0
pnpm test:presentation-cards       exit 0
pnpm test:production-post-migration  exit 0
smart-form verify                  exit 0
pnpm verify:commands               exit 0
```

`pnpm test:live-db` did not run. `pnpm ci:assert-staging` exits 1 on this machine because the configured database host is 127.0.0.1, not staging. This lane changes no database or runtime code.

```
tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Rules matched: (none) — no R-level artifacts required for this diff
```

## Model and reviewer record (AC9)

- implementation: Claude Opus 5.6, effort high, a subagent of the orchestrating session
- reviewer: pending independent review

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2019
