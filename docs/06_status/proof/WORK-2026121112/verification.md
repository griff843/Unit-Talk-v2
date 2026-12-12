# PROOF: WORK-2026121112

MERGE_SHA: 6440feca565f608eb4137925a7f6aac9f6f48de0

> Pre-merge the merge row is intentionally the placeholder; the Execution SHA row carries
> the verified implementation identity. `post-merge-lane-close.yml` rebinds merge
> authority only after GitHub supplies the merged-PR attestation.

Issue: WORK-2026121112
Tier: T3
Lane type: hygiene
Branch: claude/work-2026121112-flaky-t1-live-suites
PR URL: https://github.com/griff843/Unit-Talk-v2/pull/1912
Head SHA: 5cff61e0e4a172f3427c0d56c670338a8d6ee2e1
result: pass

## ASSERTIONS:

- [x] `t1-proof-risk-score` determinism test reads every promotion-history row per pick, ordered by target, and compares like targets; it requires equal scores whenever scoreInputs, weightsUsed and boardStateAtDecision are equal.
- [x] Each run creates fresh determinism picks (run id in the selection); previously every run after the first compared a previous run's stale rows.
- [x] Mutation control: a random term added to every decision score in `promotion-service.ts` (local, uncommitted, reverted) is killed 3/3. Before the selection fix the same mutant survived 0/3.
- [x] `t1-proof-atomicity` no longer prints from inside tests with `console.log`; its 16 lines go through `t.diagnostic()`; all assertions unchanged.
- [x] Each suite repeat-run 10x against a real (throwaway loopback) database with 0 failures and 0 skips.
- [ ] Not proven: that the atomicity runner crash (Linux CI only) is gone. The old suite also passed 20/20 on this Windows host, so the crash does not reproduce here. Evidence will be its absence in later CI runs.

## EVIDENCE:

Throwaway database: `supabase start` with Supabase CLI 3.5.0 (as CI; official release, sha256 verified against checksums.txt), the repo's migrations, `scripts/ci/ephemeral-db/start-stack.sh` and `write-local-env.sh`; target asserted loopback (`ephemeral-proof.ts assert`: "target http://127.0.0.1:54321 is a loopback ephemeral database"), then `ephemeral-proof.ts seed`. No shared or live database was used. Stack stopped afterwards.

```
$ for i in 1..10: npx tsx --test apps/api/src/t1-proof-risk-score.test.ts
t1-proof-risk-score: pass=10 fail=0; per run: tests 2, pass 2, fail 0, skipped 0
10x  ℹ determinism: 3 target(s) compared, 3 with identical scoring inputs
determinism picks in db after the runs: 28 (2 from the first, pre-fix runs + 6 mutant + 20 from these 10 runs)

$ for i in 1..10: npx tsx --test apps/api/src/t1-proof-atomicity.test.ts
t1-proof-atomicity: pass=10 fail=0; per run: tests 20, pass 20, fail 0, skipped 0

$ mutation: promotion-service.ts decisions -> score + random(0..10), 3 runs (after selection fix)
mutant runs failing: 3/3
AssertionError [ERR_ASSERTION]: promotion scores not deterministic for best-bets: 38.7 vs 34.17
$ same mutation before the selection fix
mutant runs failing: 0/3   (stale picks reused; exposed the second defect)

$ control: origin/main t1-proof-atomicity.test.ts, 20 runs
old atomicity: pass=20 fail=0 (crash not reproducible on this host)

$ npx eslint apps/api/src/t1-proof-atomicity.test.ts apps/api/src/t1-proof-risk-score.test.ts
(clean)
$ npx tsc --noEmit -p apps/api/tsconfig.json
(exit 0)
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS — no R-level artifacts required for this diff
```

## Verification
- [x] type-check (apps/api, includes both test files): exit 0
- [x] lint of both files: clean
- [x] repeat-run and mutation evidence above
- [ ] `pnpm test` / `pnpm verify`: delegated to CI `verify` on the PR (Windows host `pnpm test` is not yet green; preflight PB2 waived at T3)

## Runtime Verification
- Live-DB suites ran against a real Postgres/PostgREST stack (loopback), not in-memory repositories. CI's staging DB proof and ephemeral proof on this PR run both suites again.

## Merge SHA Binding

Merge SHA: 6440feca565f608eb4137925a7f6aac9f6f48de0
PR: https://github.com/griff843/Unit-Talk-v2/pull/1912
Approved PR head: pending merge
Execution SHA: 5cff61e0e4a172f3427c0d56c670338a8d6ee2e1
