# PROOF: WORK-2026120601

MERGE_SHA: pending merge

Issue: WORK-2026120601
Tier: T1
Verified source: 76b4b667aa07f161118d8836323bbc445f8f2aa4
PR: https://github.com/griff843/Unit-Talk-v2/pull/1899 (draft)

## ASSERTIONS:

- [x] Non-force release without acquisition identity is refused with merge_lock_identity_required.
- [x] Acquired timestamp, owner host, pid and session each independently fence stale cleanup; explicit force retains its existing meaning.
- [x] Closeout records an immutable receipt scoped to workflow run, attempt, issue and branch. A separate CLI process releases the retained acquisition and refuses absent or stale receipts.
- [x] Failed-closeout cleanup releases its own acquisition and cannot release a replacement; both wrappers pass their own acquisition at all nine release sites.
- [x] Native and pinned Agent-OS protocol tests cover persisted fence refusal, drain, crash recovery and cross-process serialization.
- [x] Vendor bundle SHA256 and registry-lock Git blob match the packet pins. Authority configuration and workflow files are unchanged by this rework.

## EVIDENCE:

```text
pnpm exec tsx --test scripts/ops/lane-close.test.ts scripts/ops/merge-mutex.test.ts scripts/ops/merge-wrapper.test.ts scripts/ops/ops-merge-wrapper.test.ts
# tests 329
# pass 329
# fail 0
# skipped 0

pnpm verify:static: exit 0; 8888 passed, 0 failed, 17 skipped, 1 todo across 8906 tests
pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 35
Rules matched: (none) — no R-level artifacts required for this diff
```

The rework adds eight tests to the initial 321-test focused baseline. Tests verify each identity field separately, CLI receipt scope and immutability, retained release, failed-closeout cleanup and wrapper replacement protection. Existing fence, crash-recovery and protocol coverage remains.

## Verification

Writable live-DB proof is blocked/deferred: target identity could not be resolved from its URL (host=unparseable). Writable DB verification requires xskgrzbteyqdufktjrjx. Run it through the staging-ci GitHub environment with CI_SUPABASE_* credentials.

No pnpm verify, test:db or live-DB suite was run locally in this rework epoch, per the PM interim rule. Hosted exact-head CI, PM approval, Griff final approval and the first post-merge writer smoke are pending. Shared admission and handover are not activated.

Logs: /tmp/work-2026120601-focused.log and /tmp/work-2026120601-static.log.

The existing model-routing.json describes a prior outer-wrapper run. Current provenance and any executor-result/v1 publication remain the outer wrapper's responsibility. The schema-v2 pre-merge evidence contract validation passes. The known ops:proof-check diagnostic was reproduced: pr_number, source_sha, reviewed_head_sha and gate_results are expected as flat fields instead of the existing sha_binding contract; no truth-check success or lane finalization is claimed.

Exact-head CI at 228778ba7 also reports CEP-M3: manifest.pr_url is missing or unparseable. Lane metadata is outside this rework scope. PM verdict/label and the outer executor attestation remain absent as expected. The proof auditor heading finding was corrected in this artifact.
