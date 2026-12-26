# PROOF: WORK-2026122305

MERGE_SHA: pending merge

Issue: WORK-2026122305
Tier: T2
Verified source commit: 12fe3a8691f16e43e1457b92499636fdc71f482e
result: incomplete
Reason: `pnpm test:ops` passes. `pnpm verify` exits 1 because its last stage, `test:live-db`, cannot run on this machine. Every static stage passes.

## ASSERTIONS:

- [x] AC1: `gpt-6.3-astra`, `gpt-6.2-sol` and `gpt-6-luna` each passed one live `codex exec` run at low effort.
- [x] AC2: policy 4.0.0 carries the work order's table, and the catalog values come from `codex debug models`. Test: "the real canonical policy file loads and validates".
- [x] AC3: Astra low and medium resolve with no override. Astra high resolves only with a comment `verifyRoutingApproval` accepts. Tests: "the shipped policy resolves every approval-free profile on exactly its permitted tiers", "codex-astra-high is refused with no approval and with a caller-supplied override", "codex-astra-high resolves with an approval verifyRoutingApproval accepts, and records its author" and "adversarial: an approval does not unlock codex-astra-high when it is forged, stale or for other values". No command path yet: the approval check is implemented and tested in `resolveModelProfile`; `ops:lane-start` passes no approval and `codex-exec` does not re-fetch one, so both refuse the profile; wiring is a separate T1 follow-up.
- [ ] AC4, library level only: the match is implemented and tested in `reconcileObservedModelRouting`; the `reconcile-routing` command still requires an approval comment; wiring is a separate T1 follow-up. Two limits: an observation equal to the lane's unreconciled declaration is a no-op, so that observation is not stored; and a matched block has no sidecar path yet, which a test pins.
- [x] AC5: `codex-exec` passes `--model` and `--effort`, and still validates the persisted routing first. Test: "WORK-2026122305: the full codex argument list is exact and passes effort with --effort". It also refuses a Codex CLI older than 0.180.0 before invoking `codex exec`.
- [x] AC6: `model-routing.test.ts` covers the listed cases.
- [x] AC7: the manifest schema and `LANE_MANIFEST_SPEC.md` are untouched.
- [ ] AC8: `pnpm test:ops` exits 0. `pnpm verify` exits 1 locally, only because `test:live-db` was refused by the staging guard.
- [ ] AC9: implementer and reviewer models are recorded below. The reviewer's effort was not reported to the implementer, so it is not recorded.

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

### Test outside the declared scope

`scripts/codex-dispatch.test.ts` is outside this lane's `file_scope_lock` and awaits a `scope-override/v1` comment from the owner. Policy 4.0.0 enables `codex-astra-medium`, so the test that proves a disabled profile is refused now uses `codex-sol-max`, which is still disabled. The test title now says "a disabled profile":

```
-  assert.throws(() => resolveDispatchModelProfile('T1', 'codex-astra-medium'), /PROFILE_DISABLED/);
+  assert.throws(() => resolveDispatchModelProfile('T1', 'codex-sol-max'), /PROFILE_DISABLED/);
```

Before this change `pnpm test:ops` exited 1 on that assertion alone (e2622d19b: 4295 passed, 1 failed, 14 skipped).

### Fixes after independent review

- An observation equal to an unreconciled three-brain declaration now leaves the block unchanged. Before, it became a reconciled block that `codex-exec` refuses to run.
- `codex-exec` refuses a Codex CLI older than 0.180.0. That is the first stable release whose `codex exec` accepts `--effort`: openai/codex commit 96954accd2 is in tag `rust-v0.180.0` and not in `rust-v0.179.0`.
- New tests cover a disabled profile that needs no approval, an alias listed before the lane's own profile, and the missing sidecar path of a matched block.
- The code comment on the approval path now says the trust boundary is the authenticated comment fetch, which no production caller performs yet.

Each of these temporary changes made exactly one test fail, and was then reverted: skipping the `enabled` check in `matchObservedProfile`, dropping `preferredProfile`, removing the no-op check, and not calling the version guard.

### How a matched Desktop observation is stored

The manifest shape has no place for an observation except `model_routing.override`, and `override` requires `authorized_by`. A matched block therefore has `selected_by: three-brain`, and its `override` holds the declared routing, the observation with `unverified-external-session`, and `authorized_by: codex-model-routing.json@4.0.0`, which names the policy and not a person. `codex-exec` still refuses to run from it.

## Verification

Run on 12fe3a8691f16e43e1457b92499636fdc71f482e with Node v22.24.0.

```
pnpm type-check     exit 0   (a stage of pnpm verify)
pnpm lint           exit 0   (a stage of pnpm verify)
pnpm test           exit 0   (a stage of pnpm verify)
pnpm test:ops       exit 0   first part: # tests 4316  # pass 4302  # fail 0  # skipped 14
                             second part: # tests 19  # pass 19  # fail 0  # skipped 0
tsx --test scripts/ops/model-routing.test.ts scripts/ops/codex-exec.test.ts
                    exit 0   # tests 116  # pass 116  # fail 0
pnpm verify         exit 1   every static stage passed; the last stage, test:live-db, was refused
```

Across the whole `pnpm verify` log the test totals are 9977 tests, 9957 passed, 0 failed, 19 skipped, 1 todo.

`pnpm test:live-db` did not run locally. Its staging guard stopped it before any database access, because the configured database host on this machine is 127.0.0.1 and not staging:

```
[assert-staging] host=127.0.0.1 ref=unidentified expected=xskgrzbteyqdufktjrjx
[assert-staging] REFUSED: target identity could not be resolved from its URL (host=127.0.0.1).
```

This lane changes no database or runtime code.

```
tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Rules matched: (none) — no R-level artifacts required for this diff
```

## Model and reviewer record (AC9)

- implementation: Claude Opus 5.6, effort high, a subagent of the orchestrating session
- reviewer: independent review by a separate adversarial-reviewer agent on Claude Fable 5.2 (claude-fable-5-2), not the implementing agent; no authorization bypass found; minor findings 5-8 fixed; AC4 command wiring and the Astra-high command path remain open pending the owner's decision
- source of the reviewer entry: reported by the orchestrating session; the implementer did not see the review itself

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2019
