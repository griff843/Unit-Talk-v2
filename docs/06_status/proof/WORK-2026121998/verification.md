# PROOF: WORK-2026121998

MERGE_SHA: a2d7c04964a17f968759fcdaa0da06339d9ad4bd

Issue: WORK-2026121998
Tier: T1
result: blocked

## ASSERTIONS:

- [x] Signed deployment, advance twice and rollback to the original stack passed in the offline fixture. Reconciliation after interruption retains the original stack. Authorized restoration preserves the prior split.
- [x] Signature, payload, provenance, window, replay, revocation, split and lock refusal cases passed. The fixture uses in-memory synthetic keys and ssh-keygen. No private key is stored.
- [x] Facts use only general evidence. Missing or stale evidence, route or main disagreement, old sources, nonzero counters and loss of isolation refuse. No collector is installed.
- [x] Build workflow tests cover pinned manual main-only publication, unique tags and removal of the old transport. Full writer regression checks passed.
- [ ] No signed image exists. GitHub provenance verification used a stub. Real image publication, live compatibility, staging and deployment remain outside this run.

- [x] The corrected signed fixture rejects a valid JSON change through ssh-keygen and replays the ID after removing release state and restoring the original digest. It checks signed time bounds, exact host payload bytes, activity-only discrepancies, deployment-local ID store refusal, wrong reconciliation SHA and the 256 KiB boundary.

## EVIDENCE:

Source `afffba3812eb8da770f0c3767f63b1bfa8b9ee99`. The following output comes from the isolated release suite, combined deployment regressions, credential guard and R-level check in that order.

```text
1..61
# tests 61
# suites 0
# pass 61
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 17139.224974
1..251
# tests 251
# suites 0
# pass 251
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 130333.137923
1..37
# tests 37
# suites 0
# pass 37
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1039.512358
Verdict: PASS
Changed files: 15
Rules matched: (none) — no R-level artifacts required for this diff
```

## Verification

- Static verification, including pnpm type-check, build and pnpm test, passed as part of pnpm verify. Both pnpm verify and pnpm test:db stopped at ci:assert-staging on the containment placeholder before writable tests. PR checks use disposable databases. Staging remains due at a separately authorized merge.
- PASS - `pnpm exec tsx --test scripts/ci/cc-discord-off.test.ts` and focused ESLint.
- PASS - `pnpm exec tsx --test scripts/ci/{cc-discord-off,deploy-config-rollback,deploy-discord-commands,deploy-parked-mode,nextjs-deploy-wiring}.test.ts` plus `pnpm exec tsx --test scripts/ci/workflow-production-credential-guard.test.ts` (288 total, including the 61 focused tests).
- PASS - `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` and `git diff --check origin/main...HEAD`.
- Owner [routing approval](https://github.com/griff843/Unit-Talk-v2/pull/1991#issuecomment-7892522257) covers original head 11e077f83f4bf0aec666232d4cfd08bfc7ba771f. Commit 1aaa94c55 reconciles the codex-sol-medium declaration with the Desktop observation of gpt-6.3-astra / medium. External execution remains independently unverified. No T1 verdict or merge approval.
- See the draft PR for checks on the subsequent proof commit. All release and delivery holds remain.

## Merge SHA Binding

Merge SHA: `a2d7c04964a17f968759fcdaa0da06339d9ad4bd`
PR: https://github.com/griff843/Unit-Talk-v2/pull/1991
