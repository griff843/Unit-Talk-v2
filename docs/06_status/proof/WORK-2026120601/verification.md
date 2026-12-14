# PROOF: WORK-2026120601

MERGE_SHA: pending merge

Issue: WORK-2026120601
Tier: T1
Verified source: d3ab7b31386369c006d83fa2db2b428af9b94621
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
# tests 331
# pass 331
# fail 0
# skipped 0

pnpm verify:static: exit 0; 8890 passed, 0 failed, 17 skipped, 1 todo across 8908 tests
pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Changed files: 36
Rules matched: (none) — no R-level artifacts required for this diff
```

The rework adds ten tests to the initial 321-test focused baseline. Tests verify each identity field separately, CLI receipt scope and immutability, retained release, failed-closeout cleanup and wrapper replacement protection. Existing fence, crash-recovery and protocol coverage remains.

## Verification

Writable live-DB proof is blocked/deferred: target identity could not be resolved from its URL (host=unparseable). Writable DB verification requires xskgrzbteyqdufktjrjx. Run it through the staging-ci GitHub environment with CI_SUPABASE_* credentials.

No pnpm verify, test:db or live-DB suite was run locally in this rework epoch, per the PM interim rule. Hosted exact-head CI, PM approval, Griff final approval and the first post-merge writer smoke are pending. Shared admission and handover are not activated.

Logs: /tmp/WORK-2026120601-focused.log and /tmp/WORK-2026120601-verify-static.log.

The existing model-routing.json describes a prior outer-wrapper run. Current provenance and any executor-result/v1 publication remain the outer wrapper's responsibility. The schema-v2 pre-merge evidence contract validation passes. The known ops:proof-check diagnostic was reproduced: pr_number, source_sha, reviewed_head_sha and gate_results are expected as flat fields instead of the existing sha_binding contract; no truth-check success or lane finalization is claimed.

Historical CI at 228778ba7 reported CEP-M3: manifest.pr_url was missing or unparseable. Existing commit d3ab7b313 restores that binding; the hosted exact-head gate must confirm it. PM verdict/label and the outer executor attestation remain absent as expected. The proof auditor heading finding was corrected in this artifact.

Current epoch: no runtime edits. The inherited held-lock receipt refusal and explicit local original-acquisition recovery passed the focused suite, including stale local recovery against a replacement. Native proof-check was reproduced at the current local source and still exits 1 with the four recorded schema diagnostics.
