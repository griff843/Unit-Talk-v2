# Proposal: preflight PB2 accepts exact-SHA CI `verify` on the base commit

MERGE_SHA: pending merge

Status: **PROPOSED, not adopted.** This is a lanes/admission change. Under the operating model in `CLAUDE.md` it is a PM architecture decision. Nothing here is in force until the PM records a disposition and a separate implementation lane lands.

Work order: `docs/06_status/proof/WORK-2026121004/work-order.md`. Reset-plan item: H11, option 3.

## 1. Problem

Lane admission runs `pnpm ops:preflight`. Its baseline check PB2 runs the full `pnpm test` chain on the admitting machine (`runBaselineChecks` in `scripts/ops/preflight.ts`). PB2 is waivable only at T3 (`WAIVABLE_CHECKS`): T2 allows only PE3 and PL4, and T1 only PE3.

So PB2 tests two things at once:

1. **Is the base commit green?** This is what PB2 exists to establish: a lane must not start from a broken baseline, so that later failures are attributable to the lane.
2. **Can this machine's OS run every test?** This is incidental.

On the canonical Windows control checkout the answer to (2) is no. A per-step scan on 2026-12-10 found about 45 test files that fail only on Windows. WORK-2026121003 fixed the 13 that were test-portability bugs. The roughly 30 left (class B) test POSIX-only subjects (bash heredocs, docker, signals, sockets), or they expose Windows path and lock behaviour in `scripts/ops` runtime code. Because `pnpm test` is a single `&&` chain, one failure fails PB2.

The result is that **no T1 or T2 lane can be admitted from the Windows control checkout**, even when the base commit is green on Linux CI.

Even a T3 admission that waives PB2 pays the full cost. The waiver only changes how PB2's result is recorded: preflight still runs `pnpm test`, and `runCommand` has no timeout. After the class-A fixes the chain no longer stops early. On 2026-12-10 a T3 preflight on the Windows control checkout ran for about 1h50m (17:28 to 19:19 local) before it reported `VERDICT: PASS` with PB2 waived. Its token was already expired by then:
- the token's `generated_at` is when preflight started;
- T3 tokens live 30 minutes (T1 tokens live 15);
- so `ops:lane-start` refused with `Preflight token is expired`.

**A full-baseline preflight on Windows therefore can never admit a lane, at any tier and with or without a waiver.** The only Windows admission path left is the T3 docs-only fast path, which this lane itself had to use. One identified contributor to the run time is `scripts/ops/workflow-hardening.test.ts`. Its closeout-wait tests build `PATH` with `:`, which Windows does not treat as a separator, so the fake `gh` is never found. With the real `gh` they poll for their full 50-minute budget. That is a class-B item in the Windows-portability follow-up work order. The only other admitting checkout available is WSL, and the PM has ruled that out because it is a second admission registry (its own lease registry and merge lock).

## 2. Current behaviour (code references)

- `runBaselineChecks(...)` runs PB1 (`pnpm type-check`), then PB2 (`pnpm test`), under the full-verify semaphore (`acquireVerifySlot`).
- There are two existing PB2 shortcuts:
  - **Docs-only fast path:** T3 only, and only for `docs/06_status/**`, `docs/03_product/**` and `.claude/commands/*.md`. It skips PB1 and PB2.
  - **`--fast`:** it skips PB1 and PB2 when `.ops` holds a *local* trusted cache (`PREFLIGHT_BASELINE_CACHE_PATH`) for the current HEAD. It is allowed for all of T3, and for T2 only with certain tracker labels. Repo-owned `WORK-*` identities have no tracker labels, so `--fast` is never available to them at T2. The cache is local evidence produced by an earlier local run.
- `headSha` is the control checkout's `HEAD`. For a repo-owned identity that is always `origin/main` plus one local commit adding `.ops/work/<ID>.md`, because PL1 requires the work order to be committed at HEAD.

## 3. Proposed design

Add a third PB2 evidence source: **a green CI `verify` check run on the lane's base commit.** PB2 passes on that evidence only when every condition below holds. Otherwise it falls back to today's local run, with the same pass or fail semantics as now.

1. **Base commit.** `base = git merge-base HEAD origin/main`, after the existing PG3 check has established that local `main` is not behind `origin/main`.
2. **Inert delta only.** `git diff --name-only base HEAD` must be empty, or exactly `.ops/work/<ISSUE>.md` for the issue being admitted. Any other path means local HEAD differs from what CI tested, and the local run is required.
3. **Exact SHA, right producer.** Query `GET /repos/{owner}/{repo}/commits/{base}/check-runs?check_name=verify`. Accept only a check run that meets all of these:
   - `head_sha === base` (exact);
   - `status === completed` and `conclusion === success`;
   - produced by the GitHub Actions app (`app.slug === "github-actions"`);
   - belongs to a run of `.github/workflows/ci.yml` triggered by `push` on `main`. Resolve this through the check suite's workflow run, and compare its `path` and `event`.
4. **Every attempt green.** If any `verify` check run for `base` is not `success` (for example a re-run that failed), do not use CI evidence.
5. **PB1 stays local.** `pnpm type-check` is OS-independent and fast, and it keeps confirming that the local install and project references resolve on the admitting machine (PD3 and PD4 cover the rest).
6. **Recorded evidence.** The PB2 detail and the preflight token record the run URL, check-run id, `base` SHA, and the inert-delta result. A reviewer can then audit admission from the token alone.
7. **Tier scope.** The source is available at T1, T2 and T3, because it is not a waiver: it replaces one baseline proof with a stronger one. If the PM prefers, the first step could be T2/T3 only, with T1 keeping the local run.

There is no new flag. If the conditions hold, CI evidence is used. If they don't, PB2 behaves exactly as today. The output names which source was used.

## 4. Trust argument

CI `verify` on the base SHA is **at least as strong** as a local `pnpm test`:

| Property | Local PB2 run | CI `verify` on base SHA |
|---|---|---|
| What runs | `pnpm test` | `pnpm verify:static`: db-client boundary, sync and alignment checks, env check, lint, type-check, build, **`pnpm test`**, post-migration tests, smart-form verify, command checks. Plus `pnpm test:command-center` and a verified staging DB-proof receipt. |
| Environment | Whatever the admitting machine has: local `node_modules`, local env, OS | Clean runner, `pnpm install --frozen-lockfile`, pinned Node and pnpm |
| Who produces the result | The admitting agent's own process | GitHub Actions, outside the agent's control |
| Tamper resistance | The process reports its own exit code; the cache lives in a writable local file | The check run is written by the Actions app; an agent cannot forge `app.slug = github-actions` on a `push` run of `ci.yml` |
| Bound to the code | HEAD of the local checkout, including any untracked or dirty state that PG2 tolerates | The exact commit SHA |
| Requiredness | Local only | `verify` is a required status check on `main` (UTV2-1630) |

The one thing a local run proves and CI does not is "**this machine** can run the tests". PB2 was never meant to certify that, and other checks cover the parts that matter for admission:
- PD1 and PD2: toolchain versions;
- PD3: dependency resolution;
- PD4: project references;
- PB1: local type-check;
- PX1: local `verify:quick`.

The lane's own PR is then gated by CI `verify` on its head, which is unchanged.

The inert-delta rule (condition 2) closes the gap between `base` and local HEAD. That gap is a single markdown work order, which no test reads as code.

## 5. Failure modes (each fails closed to today's behaviour)

| Failure | Behaviour |
|---|---|
| CI for the newest `main` commit is still running (for example a lane-close commit just landed) | No completed `verify` yet, so the local run is used. If that fails, PB2 fails as today. Waiting for CI, or admitting from the previous `main` commit, is the operator's choice. Preflight never waits by itself. |
| `verify` on `base` failed or was cancelled | CI evidence is rejected; the local run is used. A red base is never accepted from either source. |
| GitHub API unreachable, rate-limited, or no credential (PE3) | CI evidence is unavailable; the local run is used. |
| Local HEAD has non-inert changes on top of `base` | CI evidence is rejected (condition 2); the local run is used. |
| Local `main` is behind `origin/main` | PG3 fails first, as today. |
| A `verify` check from another app, workflow or event (for example a `pull_request` run, or a third-party app with the same check name) | Rejected by condition 3. |
| Mixed attempts (one success, one failure) | Rejected by condition 4. |
| Flaky test that happens to pass on CI | Same exposure as today's local run, and the lane's own PR CI re-tests. |
| CI coverage drifts below `pnpm test` (someone removes `pnpm test` from `verify:static`) | Mitigation: an implementation test asserts that `verify:static` contains `pnpm test`, so the drift fails a unit test. |

## 6. Alternatives

- **A. Keep today's behaviour.** Correct, but T1 and T2 lanes stay unadmittable from the Windows control checkout until every class-B test is portable. Class B is about 30 files, some testing inherently POSIX subjects, and some needing runtime changes in lane and dispatch code (merge-wrapper, lane-start, lease-registry). That is several lanes of work, and it adds a permanent requirement that every new test be Windows-portable.
- **B. WSL or Linux baseline run for PB2 only.** Preflight on Windows would shell into WSL to run `pnpm test` against an export of the same commit. This keeps local evidence and avoids a second registry, because admission still happens in the Windows checkout. But:
  - it needs a separate Linux install of `node_modules` (`/mnt/c` holds Windows builds);
  - it couples admission to WSL being installed and healthy;
  - it roughly doubles install state;
  - it is still self-reported by the agent's own process.
  It is weaker than the proposed design on tamper resistance, and heavier to operate.
- **C. Make class B portable (the class-B work order).** Worth doing on its own merits, especially the possible runtime path and lock bugs. It does not replace this proposal, because it reaches the same end state much later and adds a portability burden on every future test.
- **D. Allow a PB2 waiver at T2.** Rejected: it removes the baseline proof rather than replacing it.
- **E. Make a waived PB2 skip the test run.** This is a separable fix for the cost problem in §1: a T3 waiver would then not spend an hour producing a result it ignores. It does not help T1 or T2, and it is a lane/admission change, so it would be its own decision. With the §3 design adopted it matters less, because CI evidence makes most runs unnecessary.

**Recommendation: adopt the proposed design (§3), and run class C alongside it as normal backlog.**

## 7. Rollback

- The change is additive and confined to `runBaselineChecks` and one helper in `scripts/ops/preflight.ts`, plus its tests. Reverting the implementation PR restores today's behaviour exactly; no data, schema or workflow migration is involved.
- Because the local run remains the fallback, an operator can force today's behaviour at any time with no code change: admit with no GitHub credential (PE3 is waivable). Alternatively the implementation can honour a `--baseline=local` flag. That flag is a detail for the implementation lane.
- Preflight tokens already issued are unaffected: the evidence source only changes how PB2 is satisfied at admission time.

## 8. Implementation outline (for a later lane, after disposition)

- **Files:** `scripts/ops/preflight.ts` (new `resolveCiBaselineEvidence(base, issueId, deps)` with an injected GitHub client) and `scripts/ops/preflight.test.ts`.
- **Tests:**
  - each acceptance condition and each failure mode in §5, as unit tests with a stubbed GitHub client;
  - a mutation control that removing the producer check (condition 3) admits a forged `verify`;
  - an assertion that `verify:static` still runs `pnpm test`.
- **Tier:** T2 governance (lane and dispatch code). This is a merge-authority-adjacent change, so the PM reviews it.

## 9. Decision requested

PM disposition, one of:
1. **Adopt** the §3 design. A T2 implementation lane follows. Optionally T2/T3 only at first, with T1 keeping the local run.
2. **Adopt alternative B** (WSL/Linux baseline run).
3. **Reject:** keep today's behaviour and rely on the class-B portability work.
