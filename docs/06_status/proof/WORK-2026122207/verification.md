# PROOF: WORK-2026122207

MERGE_SHA: pending merge

Issue: WORK-2026122207
Tier: T2
result: pass

Verified source e212b25add0b6affa8ac28ac8fc03780b9212457 against main 333e6895c947a182ae71df089634db832ee97cc4. [PR #2008](https://github.com/griff843/Unit-Talk-v2/pull/2008). It carries the change first opened as pull request 2010, and one test change first made in pull request 2019.

## ASSERTIONS:

- [x] Part A, AC1: only github.com `owner/name` remotes are accepted. `preflight.test.ts` test 97.
- [x] Part A, AC2 and AC3: a checkout whose `gh` refuses GraphQL still finds the repository, and any other origin falls back once and fails closed. Test 98.
- [x] Part A, AC2a: the canonical name is used only when it names the same repository. Test 99.
- [x] Part A, AC4: `preflight.test.ts` passes in full, and lint and type-check pass.
- [x] Part B, AC1: a lease reserve is refused, and writes nothing, while the registry is closed or its fence can't be read. `lease-registry.test.ts` test 44.
- [x] Part B, AC2: a delegation guard blocks overlapping scope only. Test 45. This documents existing behaviour.
- [x] Part B, AC3: a reserve fails closed while another live process holds the registry lock. Test 46.
- [x] Part B, AC4: with main's `lease-registry.ts`, tests 44 and 46 fail.
- [x] Part B, AC6: the six listed test files pass.
- [x] Part C, C1, on this branch: the disabled-profile test passes and still expects `PROFILE_DISABLED`.
- [ ] Part A, AC5 and Part B, AC5 were not repeated here. They were measured earlier in cloud sessions, on the heads of pull requests 2008 and 2010.
- [ ] Part C with pull request 2019 merged in was not run.

## EVIDENCE:

On the verified source, 2026-12-29 ET, on the owner PC:

```text
scripts/ops/preflight.test.ts               99 pass, 0 fail
scripts/ops/lease-registry.test.ts          46 pass, 0 fail
scripts/codex-dispatch.test.ts              16 pass, 0 fail
scripts/ops/lane-start.test.ts              84 pass, 0 fail
scripts/ops/lane-resume.test.ts              2 pass, 0 fail
scripts/ops/lane-close.test.ts             206 pass, 0 fail
scripts/ops/substrate-guard.test.ts         18 pass, 0 fail
scripts/ops/concurrency-simulation.test.ts  39 pass, 0 fail
pnpm type-check                             exit 0
eslint on the five changed scripts          exit 0
R-level verdict: PASS (rules matched: none)
```

With the guarded file put back to main's version:

```text
main's lease-registry.ts    44 pass, 2 fail (tests 44 and 46)
main's preflight.ts         96 pass, 3 fail (tests 97, 98 and 99)
```

## Verification

- `pnpm exec tsx --test <file>` for each of the eight files above passed.
- `pnpm type-check` passed after the worktree's dependencies were refreshed to the current lockfile. Before that it failed on missing `sharp` types, because the worktree held an older `sharp`.
- `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` passed.
- `pnpm test` and `pnpm verify` were not run in full on this branch locally. CI runs `verify` on the PR head.

Not done: no live lease registry, lane handover or cloud session was used for this proof.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/2008
