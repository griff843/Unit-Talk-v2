# PROOF: WORK-2026122104

MERGE_SHA: pending merge

Issue: WORK-2026122104
Tier: T2
result: partial

## ASSERTIONS:

- [x] The production monitor compares fresh worker heartbeats with a reviewed official-picks-only policy. Missing or extra destinations and unverifiable heartbeats fail the check. Critical receipt findings now fail even with correct worker routing. Delivery settings and workflows are unchanged.
- [x] The draft covers missing and extra destinations, stale or missing heartbeats, deployment parity, isolated CLI exit tests, the recap receipt, 32 historical canary rows and independent queue failures. Removing each of the five guards separately failed its test. All guards were restored.
- [ ] Full verification on an authorized staging target.

## EVIDENCE:

```text
pnpm exec tsx --test scripts/ops/pipeline-health-classification.test.ts
1..40
# tests 40
# suites 0
# pass 40
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1816.976394
Guard removal failures
missing 36
extra 36, 39
validation 36
heartbeat 36, 39
exit 38, 39
```

## Verification

Static verification, including lint, type-check, build and tests, passed at 4a96a8fc4b6958cec1dd6393f0e107fb6c72abaa. Full pnpm verify exited 1 at ci:assert-staging because the local fixture points to loopback. No writable live proof ran. M19 remains open. Desktop observation was gpt-6.3-astra / medium, declared codex-sol-medium (gpt-6.1-sol / medium). Routing reconciliation is pending.

```text
pnpm verify
[lint-migrations] Skipping schema baseline replay-root 00000000000000_baseline_live_schema.sql (snapshot, not a forward migration; fidelity verified by Live Schema Parity).
[lint-migrations] 140 migration file(s) checked — no findings.

> @unit-talk/v2@0.1.0 test:live-db <checkout>
> pnpm test:db && pnpm test:t1-proof:live


> @unit-talk/v2@0.1.0 test:db <checkout>
> pnpm ci:assert-staging && tsx --test apps/api/src/database-smoke.test.ts


> @unit-talk/v2@0.1.0 ci:assert-staging <checkout>
> tsx scripts/ci/assert-staging-target.ts

[staging target redacted]
[staging target redacted]
 ELIFECYCLE  Command failed with exit code 1.
 ELIFECYCLE  Command failed with exit code 1.
 ELIFECYCLE  Command failed with exit code 1.
 ELIFECYCLE  Command failed with exit code 1.
pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 9
Rules matched: (none)
```

Claude PM confirmed the provisional ID was taken by #1994. The approved order SHA-256 was 4d0b822866012e7696c43ff99a0abfca889558e04875721e4c640b2796af1d4f. Updating the ID, base and approval status produced 78c9b246f1b83979bf2da33f80e34d240fd842c444f0ca94b91b577f2397f6d2. Capitalizing the required Acceptance Criteria heading produced 22da0a3e4e14741f5b369f5215e3de48892977a590cd86a0aef09be683eff6b8.

## Merge SHA Binding

Merge SHA: pending merge
PR: #1996
