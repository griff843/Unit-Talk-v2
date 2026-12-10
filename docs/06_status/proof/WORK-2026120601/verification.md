# PROOF: WORK-2026120601

MERGE_SHA: pending merge

Issue: WORK-2026120601
Tier: T1
result: blocked
Verified source: 49f1abc67b50fb4c0d4b86d9685a639e0094652d
PR: https://github.com/griff843/Unit-Talk-v2/pull/1899 (draft)

## ASSERTIONS:

- [x] Native mutex tests cover persisted fence refusal, legitimate drain, crash recovery, serialization and refusal of cleanup against a replacement acquisition.
- [x] Crash recovery and cross-process serialization invoke the pinned Agent-OS registry-lock implementation in child processes.
- [x] Both vendored files match the packet's hashes. Initial authority is local and matches the control checkout's .ops/leases/.registry-id.
- Shared admission, delegation, hosted merges and production changes remain unauthorized by this proof.

## EVIDENCE:

```text
pnpm exec tsx --test scripts/ops/lane-close.test.ts scripts/ops/merge-mutex.test.ts
220 passed, 0 failed, 0 skipped

pnpm lint: exit 0 (rerun after final test edits)
pnpm type-check: exit 0 (rerun after final test edits)
pnpm test:db: exit 0; 9 passed, 0 failed
pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS; no matching rules
```

## Verification

The static portion of pnpm verify completed with 8,591 passes, zero failures and 14 skips across 8,605 reported tests. The standalone pnpm verify:static run exited 0 on final source. The full pnpm verify exited 1 in apps/api/src/t1-proof-work-2026103007-human-capper-delivery-live.test.ts:47 because CI_FIXTURE_RUN_ID is required for cross-process fixture identity. Writable fixture proof remains deferred to the canonical staging-ci path; no fixture identity was invented and no live test was changed.

The current staging target guard resolves xskgrzbteyqdufktjrjx and the DB smoke passes. This supersedes the captured host=unparseable blocker for smoke. Writable live-DB receipt proof remains deferred to the staging-ci GitHub environment with CI_SUPABASE_* credentials; prior-head CI is historical evidence only.

Logs: /tmp/WORK-2026120601-focused.log, /tmp/WORK-2026120601-verify.log, /tmp/WORK-2026120601-final-static.log, /tmp/WORK-2026120601-db.log.

The native wrapper published observed model-routing receipts and returned INCOMPLETE_PHASE_PROGRESSION with verify and closeout incomplete. The resumed run changed only the routing receipt. No READY_FOR_REVIEW executor result was published.

Hosted CI 48549364635 passed static Verify, writable staging and the T1 live suites at a2a324a537064f8766bf59fca4c9f02a9740b47a. The ephemeral database run 48549364435, T1 Proof Gate 48549364411, and Close Eligibility Preflight 48549364994 also passed on that head. The prior local combined verification failed for the fixture ID reason recorded above. The current proof commit requires fresh hosted CI.

The schema-v2 bundle anchors its evidence at the verified source SHA and leaves merge authority pending. The legacy ops:proof-check expects incompatible flat fields and exact equality with the containing Git head. Its diagnostic remains recorded. Owner approval, post-merge smoke, and governed lane finalization remain pending.

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1899
