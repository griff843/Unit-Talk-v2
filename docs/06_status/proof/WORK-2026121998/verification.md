# PROOF: WORK-2026121998

MERGE_SHA: pending merge

Issue: WORK-2026121998
Tier: T1
result: blocked

## ASSERTIONS:

- [x] Signed deployment, advance twice and rollback to the original stack passed in the offline fixture. Reconciliation after interruption retains the original stack. Authorized restoration preserves the prior split.
- [x] Signature, payload, provenance, window, replay, revocation, split and lock refusal cases passed. The fixture uses in-memory synthetic keys and ssh-keygen. No private key is stored.
- [x] Facts use only general evidence. Missing or stale evidence, route or main disagreement, old sources, nonzero counters and loss of isolation refuse. No collector is installed.
- [x] Build workflow tests cover pinned manual main-only publication, unique tags and removal of the old transport. Full writer regression checks passed.
- [ ] No signed image exists. GitHub provenance verification used a stub. Real image publication, live compatibility, staging and deployment remain outside this run.

## EVIDENCE:

Source `10fc0d413f7fca90a2b21fe4453de6d7914cb389`. The following output comes from the isolated release suite, combined deployment regressions, credential guard and R-level check in that order.

```text
1..61
# tests 61
# suites 0
# pass 61
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 13368.01612
1..251
# tests 251
# suites 0
# pass 251
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 124407.321292
1..37
# tests 37
# suites 0
# pass 37
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 2457.253319
Verdict: PASS
Changed files: 13
Rules matched: (none) — no R-level artifacts required for this diff
```

## Verification

- Static verification, including pnpm type-check, build and pnpm test, passed as part of pnpm verify. Both pnpm verify and pnpm test:db stopped at ci:assert-staging on the containment placeholder before writable tests. PR checks use disposable databases. Staging remains due at a separately authorized merge.
- PASS ? `pnpm exec tsx --test scripts/ci/cc-discord-off.test.ts` and focused ESLint.
- PASS ? `pnpm exec tsx --test scripts/ci/{cc-discord-off,deploy-config-rollback,deploy-discord-commands,deploy-parked-mode,nextjs-deploy-wiring}.test.ts` plus `pnpm exec tsx --test scripts/ci/workflow-production-credential-guard.test.ts` (288 total, including the 61 focused tests).
- PASS ? `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` and `git diff --check origin/main...HEAD`.
- The lane declares codex-sol-medium (gpt-6.1-sol / medium). Desktop list_threads reports gpt-6.3-astra / medium, an external session observation without independent attestation. Owner routing reconciliation is pending. No override claimed.
- See the draft PR for checks on the subsequent proof commit. All release and delivery holds remain.

## Merge SHA Binding

Merge SHA: pending merge
PR: pending
