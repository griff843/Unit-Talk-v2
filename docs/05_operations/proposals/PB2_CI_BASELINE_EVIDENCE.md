# Proposal: platform-independent baseline evidence for lane admission

**Status: direction ADOPTED by the PM (the owner acting as PM), 2026-12-10, subject to final exact-head verification of this PR.** The decision, quoted: "adopt the H11c architectural direction in #1903, subject to final exact-head verification … Advance #1904 and #1905 through their governed implementation paths … No owner-reserved authority or production activation is conveyed." Adopting the direction does not adopt any code. Each slice in §8 lands only through its own governed lane.

**Earlier status, kept as history:**
- **Direction approved in principle by the owner acting as PM on 2026-12-10.** The approval, quoted: "PM approves the H11c architectural direction in principle. Advance the existing proposal and implementation candidates within governance. Ensure baseline evidence has trustworthy provenance and appropriate invalidation, timeouts safely release resources, and interrupted admission recovery preserves authoritative coordination. Design the capability for reuse by Agent-OS hosted execution. Avoid unnecessary sequential dependencies and duplicate infrastructure."
- **Not adopted.** The approval covers direction only. Each implementation slice in §8 goes through its own work order, lane, CI, executor receipt, Merge Gate and exact-head Codex review. Under the operating model (`CLAUDE.md`, "Operating model"), adoption of each slice is a PM disposition.

Work order: `.ops/work/WORK-2026121004.md`. Reset-plan item: H11c. Code references are to `main` at `feaee2f7d`.

## 1. Objective

Lane admission should establish one fact: **the lane starts from a green base**. A later failure can then be attributed to the lane. Today it establishes something narrower and more fragile: that this machine, today, could run the whole suite to completion. This proposal moves the baseline evidence onto the thing it is really about. That is the base commit plus the toolchain, not the admitting machine. It also makes admission bounded, honest about waivers, and recoverable after an interruption.

What does not change:
- There is one admission authority.
- The laptop lane registry, leases and scope locks stay as they are.
- Every merge gate stays as it is: the lane head still needs green CI `verify`, an executor receipt, the Merge Gate and its tier rules.
- T1 and T2 rules are untouched, and no waiver is widened without PM approval.

## 2. Current behaviour (with code references)

All references are to `scripts/ops/preflight.ts` unless marked otherwise.

1. **The baseline is redundant.** `runBaselineChecks` (line 1491) runs PB1 (`pnpm type-check`) and PB2 (`pnpm test`) on every admission. The only reuse is `--fast` (line 1511), which reads a local cache, `PreflightBaselineCache` (`scripts/ops/shared.ts:310-314`). That cache is keyed only by `head_sha`, and a lane's HEAD includes its own work-order commit. So lanes branched from the same base each rerun the same baseline, even though CI has already run `verify`, a superset of PB2, on that base.
2. **A waiver still runs the check.** `applyWaivers` (line 1580) is called at line 432, after the checks have run. It only changes a finished `fail` into `waived`. A T3 `--skip PB2` therefore pays for the whole `pnpm test`, then throws away the result.
3. **Execution is unbounded.** `runCommand` (line 2024) is a `spawnSync` with no `timeout`. The verify-slot heartbeat runs on a worker thread (`scripts/ops/verify-semaphore.ts:32`, called at line 1558). A hung `pnpm test` therefore never looks stale, and it holds a verify slot indefinitely.
4. **Even a finished admission can be dead on arrival.** The token's `generated_at` is taken when the run *starts*: `runAt` at line 243 is passed into the token at lines 1664-1665. Its TTL is 30 minutes at T3 and 15 at T1 (line 1657). A preflight that runs longer than the TTL produces a token that is already expired.
5. **An interrupted admission leaves nothing behind.** If the run is killed, there is no verdict, no token and no record of the checks that did pass. The only recovery is to rerun the whole baseline.

### Measured on 2026-12-10 (Windows control checkout, this lane)

- A T3 preflight with `--skip PB2` started at 17:29:22 local time. It finished at 19:19:01 (rc 0) with `VERDICT: PASS`: PX1 passed, PB1 passed, and PB2 was waived after `pnpm test` failed in the class-B ops/ci tests (for example the shadow-parity, deploy-config-rollback and deploy parked-mode tests).
- Wall time was 1h50m. Its token expired at 22:59:26Z, 30 minutes after it started, so `ops:lane-start` refused with `Preflight token is expired`.
- An earlier attempt the same day hung in `test:ops` for more than an hour. It was killed by tree kill, leaving no verdict, no token and an orphaned process tree.
- One identified cause of the run time: `scripts/ops/workflow-hardening.test.ts` builds `PATH` with `:`. On Windows its fake `gh` is therefore never used, and the closeout-wait test polls the real one for its 50-minute budget. That is a test bug, assigned to H11b.

## 3. Design

### 3.1 Baseline evidence resolver

The resolver is a pure module, `scripts/ops/baseline-evidence.ts`. It depends only on an injected GitHub client, a file-system adapter and a clock, not on the Unit Talk CLI.

```
resolveBaselineEvidence({ repo, baseSha, toolchainKey, policy, deps })
  -> { verdict: 'pass' | 'fail' | 'infra' | 'miss', source: 'ci' | 'local' | 'fresh', evidenceRef, key }
```

The resolver tries three sources in order, and the first that yields a definitive answer wins:

1. **CI evidence.** Use a green required `verify` check run on the exact base SHA, re-fetched from the GitHub API at admission time (§3.2).
2. **Local cache.** Use an entry keyed by the full evidence key (§3.3), recorded with `source: local`. It is evidence for this machine only, and never reported as CI.
3. **Fresh bounded run.** Run `pnpm type-check` and `pnpm test` locally under the timeout rules in §3.5.

The token records `source`, `evidenceRef` (a check-run URL and id, a cache entry digest, or a local run id) and the full key. A reviewer can then audit admission from the token alone.

PB1 stays a local `pnpm type-check` whichever source PB2 uses. It is fast and OS-independent, and it confirms that the local install and project references resolve. Together with PD1–PD4 and PX1 it covers "can this machine work on the lane".

### 3.2 CI evidence provenance

CI evidence is accepted only if **every** one of the following holds. Otherwise the resolver falls through to the next source.

- **It is a check run, not a commit status.** It comes from `GET /repos/{o}/{r}/commits/{baseSha}/check-runs?check_name=verify`. A commit status, or any context that is not a check run, can never count.
- **It is on the exact SHA:** `head_sha === baseSha`.
- **It succeeded:** `status === completed` and `conclusion === success`. If any `verify` check run on that SHA is not `success`, including a failed re-run, CI evidence is rejected.
- **It was produced by the pinned app:** `app.id === 15368` (GitHub Actions; the slug is recorded but the id is what is compared). A third-party app that posts a check called `verify` cannot qualify.
- **It came from the pinned workflow:**
  - the check suite's workflow run has `path === '.github/workflows/ci.yml'`, `event === 'push'` and `head_branch === 'main'`;
  - the run's workflow file blob SHA at `baseSha` matches `git rev-parse <baseSha>:.github/workflows/ci.yml`, which `fa7202a3…` at `feaee2f7d`.
- **The base commit is on protected `main`.** `baseSha` is an ancestor of, or equal to, `origin/main` as fetched at admission. `main` is branch-protected and `verify` is a required context on it.
- **It is fetched fresh.** The evidence is re-fetched at admission time every time. A SHA, URL or run id copied from a work order, PR comment, journal or cache file is never trusted as evidence. Such a value may only be a hint for which run to fetch.

### 3.3 Evidence key and invalidation

`key = { baseSha, lockfileDigest, nodeVersion, pnpmVersion, workflowDigest, policyVersion }`

- `lockfileDigest`: the SHA-256 of `pnpm-lock.yaml` at `baseSha`. At `feaee2f7d` that is `3b1f6496ef46d43dfd9b9d27f9485ec30d2903818eccfdfd4000562647c325e5`.
- `nodeVersion` / `pnpmVersion`: for the local sources these are the admitting machine's versions. For CI they are the versions pinned in `ci.yml`. A CI entry is valid only when the local toolchain satisfies the same `package.json` `engines` ranges that CI's pinned versions satisfy. PD1 and PD2 already check this (`preflight.ts:1050-1063`). The key records both version sets.
- `workflowDigest`: the `ci.yml` blob SHA at `baseSha`.
- `policyVersion`: a constant in `preflight.ts`, bumped whenever the baseline check set, `WAIVABLE_CHECKS` or the substitute-evidence rules change.

If any component differs, the lookup is a miss and falls through to a fresh bounded run. Nothing is reused across a changed base, lockfile, toolchain, workflow or policy.

**Out of scope: OS differences.** CI runs on Linux, and the admitting machine may be Windows. That is acceptable for the admission question because PB2 does not certify that this machine can run every test. It certifies that the base is green, so the lane's own failures are attributable. Machine fitness stays covered by PB1, PD1–PD4 and PX1. A test that fails only on one OS is a portability defect (H11b), not a red base.

### 3.4 A waiver means the check is not run

- The waiver and its reason are recorded **before** execution. A waived check is not executed. It is recorded as `waived` with its reason and `executed: false`.
- Policy, in `WAIVABLE_CHECKS` plus a new `SUBSTITUTE_EVIDENCE` map, states per tier:
  - which checks are waivable;
  - whether a bare waiver is enough or substitute evidence is required. For PB2, the proposed rule at T3 is that substitute CI evidence (§3.2) is preferred, and a bare waiver remains allowed as it is today.
- No new check becomes waivable, and no tier's waivable set grows, without a PM disposition.

### 3.5 Bounded execution and the INFRA verdict

- Each baseline command gets a timeout. The proposed defaults are 15 minutes for `type-check` and 45 minutes for `test`, configurable downward only by flag and upward only by policy.
- **The whole process tree is killed, not just the direct child.** `spawnSync`'s `timeout` kills only that child. On Windows the `cmd.exe → pnpm → tsx → node` tree survives, as the orphaned tree from today's killed run shows. The runner therefore:
  - spawns asynchronously;
  - on POSIX, starts the child in its own process group and kills the group (`process.kill(-pid, 'SIGKILL')`);
  - on win32, runs `taskkill /PID <pid> /T /F`.
- Order on timeout: kill the process tree, then stop the heartbeat, then release the verify slot, then record `INFRA`.
- An `infra` verdict is distinct from `fail`. A test failure means a red base. `infra` means the evidence could not be produced. `infra` never becomes `pass`, and it is never waived by a waiver written for `fail`. It fails closed with its own exit code and message.
- **Token TTL.** The token's `generated_at` becomes the time the verdict is issued, not the time the run started, and the TTL stays as it is. This is safe because the base SHA, the scope and the leases are all re-checked at lane-start.
- **Test requirement:** a fixture that spawns a grandchild which ignores signals. The test asserts that the grandchild is gone after the timeout, that the slot is released and that the verdict is `infra`.

### 3.6 Recovering an interrupted admission

- **The attempt journal is a cache of evidence, never an authority.**
  - It is keyed by work order, base SHA and evidence key, and lives at `.out/ops/preflight/attempts/<ID>-<baseSha>.json`.
  - It records completed check results with their evidence refs.
- On resume, preflight:
  - re-reads the lane registry and lease;
  - re-validates the work order. Today the work order is the committed `.ops/work/<ID>.md`. With Agent-OS shared lane state requirement 4, it becomes a pushed immutable ref, recorded as ref plus blob SHA;
  - re-acquires the verify slot, reclaiming a stale one with an audit line, as `onReap` already does;
  - reuses completed results only when the key matches exactly;
  - never re-runs a baseline already proven for that key.
- If the lease changed or expired, or the work-order blob changed, the journal is discarded for admission purposes.
- The journal never issues or extends a token by itself. Only a full preflight verdict issues one.

### 3.7 Reuse by Agent-OS hosted execution

- The resolver (§3.1) is the shared component. The Agent-OS hosted slice-1 path, which runs one Unit Talk T3 work order on a hosted runner, imports or ports `baseline-evidence.ts` instead of building a second resolver. There is no second admission authority: whichever authority admits records the resolver's output in its token.
- Agent-OS `docs/shared-lane-state.md` is relevant in two places:
  - **Requirement 4** (the work order is read from a pushed immutable ref, recorded as ref plus blob SHA). §3.6 re-validates against it.
  - **Requirement 5** (hosted runners run PB2 as non-root). The fresh-run source on a hosted runner must honour it.
- Its D7 (the shared-authority cutover, parked) is untouched. The Admission boundary in Agent-OS `docs/COMMERCIALIZATION_PLAN.md` applies. This proposal changes nothing in Agent-OS.

## 4. Trust argument

The question is whether a green CI `verify` on the base SHA (source a) is at least as strong as a fresh local run (source c).

| Property | Fresh local run | CI `verify` on the base SHA |
|---|---|---|
| What runs | `pnpm test` | `pnpm verify:static`, which includes `pnpm test`, plus lint, type-check, build, post-migration and command checks, `test:command-center` and a verified staging DB-proof receipt |
| Environment | the admitting machine's `node_modules`, env and OS | a clean runner with `--frozen-lockfile` and the pinned Node and pnpm versions |
| Producer | the admitting agent's own process | GitHub Actions (app 15368), outside the agent's control |
| Tamper resistance | a self-reported exit code, or a writable local cache file | a check run that only the Actions app can write, from a pinned workflow blob on protected `main` |
| Bound to | local HEAD | the exact commit SHA and workflow blob |

Two things a local run proves that CI does not:
- **"This machine can run the tests."** PB2 was never meant to certify that. PB1, PD1–PD4 and PX1 cover it.
- **"The lane's own work-order commit doesn't break anything."** The lane's own PR CI covers that at its head, and that is unchanged.

## 5. Failure modes (each fails closed)

| Failure | Behaviour |
|---|---|
| CI for the base SHA is still running | No completed evidence, so try the local cache, then a bounded fresh run. Preflight never waits on CI by itself. |
| `verify` on the base SHA failed, was cancelled, or has mixed attempts | CI evidence is rejected. A red base is never accepted from any source. |
| GitHub API unreachable or rate-limited, or no credential | CI evidence is unavailable, so fall through. |
| A `verify` check from another app, workflow, event or branch, or a commit status | Rejected (§3.2). |
| Workflow blob at the base differs from the pinned digest, or the policy version changed | Key mismatch, so a miss, so a fresh run. |
| Local delta over the base is more than the lane's own work order | CI evidence is rejected for PB2, and the fresh run is used. |
| A local command hangs | Timeout, tree kill, slot released, `INFRA`. Never `pass`. |
| Preflight is killed mid-run | The journal keeps the completed evidence. Resume re-validates the lease and work order, and only then reuses it. |
| The lease changed or expired while interrupted | The journal is discarded, and a full re-run is required. |
| Someone removes `pnpm test` from `verify:static` | A unit test asserts that `verify:static` contains it, so the drift fails CI. |

## 6. Alternatives

- **A. Status quo.** Correct, but no Windows admission is possible through the full baseline at any tier. The measured run outlives its own token. A hang holds a slot forever, and a waiver still pays the full cost.
- **B. A WSL/Linux baseline run invoked from the Windows checkout.**
  - It keeps one registry, but it needs a second `node_modules` install and a healthy WSL, and it roughly doubles install state.
  - Its result is still self-reported by the agent's process. It is weaker on tamper resistance than (a) and heavier to operate.
  - It fixes none of §2's items 2–5.
- **C. Make every test portable (H11b).** Worth doing, and it proceeds in parallel. It does not fix redundancy, waiver semantics, unbounded execution or recovery, and it leaves admission hostage to every future test's portability.

**Recommendation:** the §3 design, delivered as the four slices in §8, with H11b in parallel.

## 7. Coordination

- **H11b (Windows-portability follow-up work order).** It keeps the Windows test and ops-runtime bug fixes: the `C:\C:\` prefix, lock and temp paths in merge-wrapper, lane-start and lease-registry, and the workflow-hardening `PATH` separator. H11c does not fix tests. It makes admission stop depending on them.
- **Agent-OS.** See §3.7. That side is coordinated by the PM session, and nothing in Agent-OS is edited from this lane.

## 8. Rollout: separate implementation lanes

Each slice has its own work order, branch, draft PR, CI, receipt and exact-head Codex review, and none is adopted without a PM disposition. Slices 1 and 2 touch different functions and do not depend on each other. Slices 3 and 4 follow.

1. **Bounded execution and the INFRA verdict.**
   - Async runner with a per-command timeout and a cross-platform tree kill.
   - On timeout: stop the heartbeat, release the slot, record `infra`, and stamp `generated_at` at verdict time.
   - Grandchild-fixture test.
   - Files: `scripts/ops/preflight.ts` (`runCommand`, `runBaselineChecks`, token time), a new `scripts/ops/process-tree.ts`, and tests.
2. **A waiver means no execution.**
   - Pre-execution waiver resolution: a waived check is recorded as not executed, with its reason.
   - Add `SUBSTITUTE_EVIDENCE` with today's semantics, so a bare waiver is still allowed and no set is widened.
   - Files: `scripts/ops/preflight.ts` (`applyWaivers` and its call site, and the per-check gating in `runBaselineChecks`), and tests.
3. **CI-evidence resolver and evidence key.**
   - The `baseline-evidence.ts` module from §3.1–§3.3, with `policyVersion`.
   - The token records `source` and `evidenceRef`.
   - Mutation controls for each provenance condition.
4. **Attempt journal and resume** (§3.6).

## 9. Rollback

- Each slice is additive and confined to admission tooling. Reverting a slice's PR restores the previous behaviour exactly. No data, schema or workflow migration is involved.
- The fresh local run stays the final fallback, so an operator can force today's evidence path by admitting with no GitHub credential (PE3 is waivable at T3, and slice 3 can add `--baseline=local`).
- Tokens already issued are unaffected.

## 10. Decision

**Recorded 2026-12-10:** the PM adopted the direction, subject to final exact-head verification of this PR. Slices 1 and 2 (#1904, #1905) advance through their own governed lanes. The questions below were the ones originally put to the PM. The timeout defaults and the PB2 substitute-evidence rule are still decided per slice.

Originally requested:

1. **The design as written in §3**, or with named amendments: the timeout defaults, and whether PB2 at T3 should prefer substitute CI evidence over a bare waiver.
2. **The slice plan in §8.** Each slice is still adopted by its own disposition.
3. **This lane's admission:** see the admission disclosure in the PR body.
